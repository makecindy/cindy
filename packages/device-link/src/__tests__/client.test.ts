import { ORCA_REMOTE_WORKER_WORKTREE_CHANNEL } from '../orcaRemoteWorker.js';
import { diagnosticOperation, diagnosticResourceCollection } from '../stallDiagnostics.js';
import { createHash } from 'node:crypto';
import { PROVIDER_SHARE_DIRECT_SIGNAL_CAPABILITY } from '@cindy/device-link-protocol';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, it, expect, vi } from 'vitest';
import { REMOTE_AGENT_CHANNEL, REMOTE_AGENT_READ_WAIT_MS } from '../remoteAgent.js';
import { DeviceLinkClient, isPeerOfflineUnconfirmedError, LINK_OPEN_LOST, PEER_NOT_REACHED_MESSAGE, PEER_NOT_REACHED_UNSENT_MESSAGE, PEER_UNREACHABLE, DeviceLinkUnsentInvokeError, DeviceLinkRegistrationRemovedError, SERVER_RETRY_MAX_WAIT_MS, SYSTEM_SUSPEND_RECONNECT_HOLD_MS, computeReconnectDelayMs, type WsLike, type WsWireGuard } from '../client.js';
import {
  PROTOCOL_VERSION,
  SERVER_CAPABILITY_NOTIFY,
  DeviceLinkError,
  sharedTaskHostPeer,
  SHARED_TASK_RELAY_CAPABILITY,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type PushPayload,
  type LinkClosePayload,
  type LinkAcceptPayload,
} from '../protocol.js';
import {
  DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
  DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2,
  DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
  TRANSPORT_DELAYED_ACK_MS,
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  MAX_TRANSPORT_PENDING_MESSAGES,
  MAX_TRANSPORT_REASSEMBLIES,
  MAX_TRANSPORT_REASSEMBLY_BYTES,
  MAX_TRANSPORT_CHUNK_BYTES,
  MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES,
  TRANSPORT_PENDING_PUSH_MAX_AGE_MS,
  TRANSPORT_RETRY_INTERVAL_MS,
  TRANSPORT_RETRY_PASS_BUDGET,
  encodeReliableFrames,
  makeTransportSkipPayload,
  isTransportSkipPayload,
  parseTransportAck,
  parseTransportPayload,
} from '../transport.js';
import { PLUGIN_SYNC_CHANNEL } from '../pluginSyncProtocol.js';
import { DL_REMOTE_TERMINAL_EVENT_CHANNEL } from '../remoteTerminal.js';
import { deflateRawBase64Sync, inflateRawBase64TextBounded } from '../nodeCompression.js';
import {
  DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1,
  decodePushTransfer,
  encodePushTransfer,
  pushDeflateCapabilities,
  selectPushDeflateDictionary,
} from '../pushTransfer.js';
import { BACKLOG_WARN_MESSAGES, summarizeBacklog } from '../transportBacklog.js';
import { diagnosticRef } from '../stallDiagnostics.js';
import { sharedTaskGuestPeer } from '../sharedTaskPeer.js';
import { DIRECT_LINK_CAPABILITY, DIRECT_LINK_SIGNAL, type DirectRuntime, type DirectRuntimeEvents } from '../directNegotiation.js';
import { providerShareGuestPeer, providerShareHostPeer } from '../providerSharePeer.js';
import { createDirectRuntimeBridge, createDirectRuntimeHost } from '../directRuntimeBridge.js';
import { isPeerResetRetryableInvoke, resolveRemoteInvokeTimeoutMs } from '../invokePolicy.js';
import { InvokeScheduler } from '../invokeScheduler.js';
import { RemoteListingReadCoalescer } from '../listingReadCoalescer.js';
import { parseRemoteActionInvokeRequest } from '../remoteResources.js';
import { MAKER_EVENT_BATCH_CHANNEL, SESSION_ACTIVITY_CHANNEL } from '../topics.js';
import { resolveDesktopIceServers, REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS } from '../remoteDesktopIceConfig.js';
import { REMOTE_DESKTOP_ICE_SERVERS } from '../remoteDesktopIce.js';
import { nodeRelayAuthCrypto } from '../nodeRelayCrypto.js';
import { createRelaySigningKey, issueRelayDeviceCert, RELAY_AUTH_CHANNEL, RelayFrameAuthenticator } from '../selfHostedRelayAuth.js';
import {
  DIRECT_PATH_HIGH_WATER_BYTES,
  DIRECT_PATH_SIGNALING_GRACE_MS,
  type DeviceLinkDirectChannel,
  type DeviceLinkDirectPathHandle,
  type DeviceLinkPeerPathChanged,
} from '../directPath.js';

type Handler = (...args: unknown[]) => void;

class FakeWs implements WsLike {
  sent: Envelope[] = [];
  bufferedAmount = 0;
  closed: { code?: number; reason?: string } | null = null;
  terminated = false;
  prepareRedial?: (deviceId: string) => (() => void) | undefined;
  setControllerRedialHandler(prepare: (deviceId: string) => (() => void) | undefined): void { this.prepareRedial = prepare; }
  private handlers = new Map<string, Handler[]>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Envelope);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.emit('close', code ?? 1000);
  }
  terminate(): void {
    this.terminated = true;
  }
  on(event: string, cb: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(cb as Handler);
    this.handlers.set(event, list);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  push(env: Envelope): void {
    this.emit('message', { toString: () => JSON.stringify(env) });
  }
  ack(capabilities?: string[]): void {
    this.emit('open');
    this.push({
      v: PROTOCOL_VERSION,
      kind: 'hello-ack',
      payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1', capabilities },
    });
  }
}

interface Harness {
  client: DeviceLinkClient;
  sockets: FakeWs[];
  current(): FakeWs;
}

function makeHarness(opts?: {
  token?: string | null;
  timing?: ConstructorParameters<typeof DeviceLinkClient>[0]['timing'];
  logger?: ConstructorParameters<typeof DeviceLinkClient>[0]['logger'];
  peerFailurePolicy?: ConstructorParameters<typeof DeviceLinkClient>[0]['peerFailurePolicy'];
  reliablePeerTransport?: ConstructorParameters<typeof DeviceLinkClient>[0]['reliablePeerTransport'];
  backoffOfflineLinkOpen?: boolean;
  coalesceControllerOpens?: boolean;
  peerResetReadRetry?: ConstructorParameters<typeof DeviceLinkClient>[0]['peerResetReadRetry'];
  invokeMetrics?: ConstructorParameters<typeof DeviceLinkClient>[0]['invokeMetrics'];
  frameAuth?: ConstructorParameters<typeof DeviceLinkClient>[0]['frameAuth'];
  waitUntilOnlineAllowed?: () => boolean;
  transportAllowed?: () => boolean;
  retainDirectPathsOnRelayLoss?: boolean;
  directRuntime?: DirectRuntime;
  beforeSocket?: () => void;
}): Harness {
  const sockets: FakeWs[] = [];
  const client = new DeviceLinkClient({
    getWsUrl: () => 'ws://test/api/device-link/ws',
    logger: opts?.logger,
    getToken: async () => (opts && 'token' in opts ? (opts.token ?? null) : 'jwt-token'),
    getHello: () => ({
      deviceName: 'Test Mac',
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: () => {
      opts?.beforeSocket?.();
      const ws = new FakeWs();
      sockets.push(ws);
      return ws;
    },
    peerFailurePolicy: opts?.peerFailurePolicy,
    reliablePeerTransport: opts?.reliablePeerTransport,
    peerResetReadRetry: opts?.peerResetReadRetry,
    backoffOfflineLinkOpen: opts?.backoffOfflineLinkOpen,
    coalesceControllerOpens: opts?.coalesceControllerOpens,
    invokeMetrics: opts?.invokeMetrics,
    frameAuth: opts?.frameAuth,
    waitUntilOnlineAllowed: opts?.waitUntilOnlineAllowed,
    transportAllowed: opts?.transportAllowed,
    retainDirectPathsOnRelayLoss: opts?.retainDirectPathsOnRelayLoss,
    directRuntime: opts?.directRuntime,
    timing: {
      reconnectBaseMs: 5,
      reconnectMaxMs: 40,
      pingIntervalMs: 10,
      pongMissLimit: 2,
      requestTimeoutMs: 50,
      ...opts?.timing,
    },
  });
  return { client, sockets, current: () => sockets[sockets.length - 1] };
}

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('host transport policy', () => {
  it.each(['new patch', 'retry timer'])('drops stale Agent-Net presence rejected on a %s without replaying it', async (trigger) => {
    vi.useFakeTimers();
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const h = makeHarness({ logger, timing: { pingIntervalMs: 60_000, presenceRetryIntervalMs: 50 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      const timers = vi.getTimerCount();
      const sent = ws.sent.length;
      ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      h.client.sendPresence({ busy: true });
      expect(vi.getTimerCount()).toBe(timers + 1);

      ws.bufferedAmount = 0;
      const rejectStale = () => { throw new Error('AGENT_NET_OWNER_CHANGED'); };
      const send = vi.spyOn(ws, 'send').mockImplementationOnce(rejectStale).mockImplementationOnce(rejectStale);
      if (trigger === 'new patch') h.client.sendPresence({ remoteControlEnabled: false });
      else await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(timers);
      h.client.sendPresence({ remoteDesktopEnabled: false });
      await vi.advanceTimersByTimeAsync(200);
      expect(send).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('AGENT_NET_OWNER_CHANGED'));
      expect(ws.sent).toHaveLength(sent);
      expect(h.client.getStatus()).toBe('online');

      h.client.sendPresence({ remoteControlEnabled: true });
      expect(ws.sent.slice(sent)).toEqual([
        { v: PROTOCOL_VERSION, kind: 'presence-set', payload: { remoteControlEnabled: true } },
      ]);
      send.mockImplementationOnce(rejectStale);
      h.client.sendPresence({ busy: false });
      expect(logger.warn).toHaveBeenCalledTimes(2);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('limits stale owner handling to the exact presence socket rejection', async () => {
    vi.useFakeTimers();
    const transportAllowed = vi.fn(() => true);
    const h = makeHarness({ transportAllowed });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack([SERVER_CAPABILITY_NOTIFY]);
      const send = vi.spyOn(ws, 'send');
      const changed = new Error('AGENT_NET_OWNER_CHANGED');
      transportAllowed.mockImplementationOnce(() => { throw changed; });
      expect(() => h.client.sendPresence({ busy: true })).toThrow(changed);
      expect(send).not.toHaveBeenCalled();
      for (const error of [
        new DeviceLinkError('CHANNEL_NOT_ALLOWED', changed.message),
        new Error('AGENT_NET_OWNER_CHANGED: unrelated'),
        new Error('AGENT_NET_SOCKET_CLOSED'),
      ]) {
        send.mockImplementationOnce(() => { throw error; });
        expect(() => h.client.sendPresence({ busy: false })).toThrow(error);
      }
      send.mockImplementationOnce(() => { throw changed; });
      expect(() => h.client.sendNotify({
        category: 'session-done', title: 'Done', deepLink: 'cindy://session/test', collapseId: 'test',
      })).toThrow(changed);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each(['new patch', 'retry timer'])('discards pending presence when policy denies a %s', async (trigger) => {
    vi.useFakeTimers();
    let allowed = true;
    const transportAllowed = vi.fn(() => allowed);
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const h = makeHarness({ transportAllowed, logger, timing: { pingIntervalMs: 60_000, presenceRetryIntervalMs: 50 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      const sent = ws.sent.length;
      const timers = vi.getTimerCount();
      ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      h.client.sendPresence({ busy: true });
      expect(vi.getTimerCount()).toBe(timers + 1);

      allowed = false;
      ws.bufferedAmount = 0;
      transportAllowed.mockClear();
      logger.warn.mockClear();
      if (trigger === 'new patch') h.client.sendPresence({ remoteControlEnabled: false });
      else await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(timers);
      await vi.advanceTimersByTimeAsync(200);
      expect(transportAllowed).toHaveBeenCalledTimes(1);
      h.client.sendPresence({ remoteDesktopEnabled: false });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(ws.sent).toHaveLength(sent);
      expect(h.client.getStatus()).toBe('online');

      allowed = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(ws.sent).toHaveLength(sent);
      h.client.sendPresence({ remoteControlEnabled: true });
      expect(ws.sent.slice(sent)).toEqual([
        { v: PROTOCOL_VERSION, kind: 'presence-set', payload: { remoteControlEnabled: true } },
      ]);
      allowed = false;
      h.client.sendPresence({ busy: false });
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(ws.sent).toHaveLength(sent + 1);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('handles a last-moment presence denial but propagates unrelated socket errors', async () => {
    vi.useFakeTimers();
    const transportAllowed = vi.fn(() => true);
    const h = makeHarness({ transportAllowed });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      const sent = ws.sent.length;
      transportAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);
      h.client.sendPresence({ busy: true });
      expect(ws.sent).toHaveLength(sent);
      const send = vi.spyOn(ws, 'send');
      for (const error of [new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'unrelated'), new Error('socket failed')]) {
        send.mockImplementationOnce(() => { throw error; });
        expect(() => h.client.sendPresence({ busy: false })).toThrow(error);
      }
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('blocks an already open socket immediately, including late inbound frames', async () => {
    let allowed = true;
    const h = makeHarness({ transportAllowed: () => allowed, timing: { pingIntervalMs: 60_000 } });
    const received = vi.fn();
    h.client.onFrame(received);
    try {
      h.client.start(); await tick(); h.current().ack();
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'peer-a', payload: { channel: 'unit', payload: 1 } });
      expect(received).toHaveBeenCalled();
      received.mockClear();
      const sent = h.current().sent.length;
      allowed = false;
      const request = h.client.invoke('peer-a', { channel: 'sessions:list', args: [] });
      await expect(request).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'peer-a', payload: { channel: 'unit', payload: 2 } });
      await tick();
      expect(h.current().sent).toHaveLength(sent);
      expect(received).not.toHaveBeenCalled();
    } finally { h.client.stop(); }
  });

  it('closes a socket whose upgrade completes after the host disables its transport', async () => {
    let allowed = true;
    const h = makeHarness({ transportAllowed: () => allowed });
    try {
      h.client.start(); await tick();
      allowed = false;
      expect(() => h.current().emit('open')).not.toThrow();
      expect(h.current().closed?.code).toBe(1000);
      expect(h.current().sent).toHaveLength(0);
    } finally { h.client.stop(); }
  });
});

describe('outbound invoke admission', () => {
  it('skips suppressed admission snapshots while retaining counts and resuming after flush', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const { client } = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    const scheduler = client['invokeScheduler'];
    const snapshot = vi.spyOn(scheduler, 'snapshot');
    const transport = vi.spyOn(client as unknown as { transportDiagnostic(dst: string): unknown }, 'transportDiagnostic');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const pending = Array.from({ length: 140 }, () => scheduler.run('peer', false, 90_000, () => blocked).catch(error => error));
    const refused = vi.fn(async () => 1);
    try {
      for (let index = 0; index < 20; index++) {
        await expect(scheduler.run('peer', false, 30_000, refused)).rejects.toMatchObject({ code: 'BACKPRESSURE' });
      }
      expect(snapshot).toHaveBeenCalledTimes(4);
      expect(transport).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(info).toHaveBeenCalledWith(expect.stringContaining('"admission:full":16'));
      await expect(scheduler.run('peer', false, 30_000, refused)).rejects.toMatchObject({ code: 'BACKPRESSURE' });
      expect(snapshot).toHaveBeenCalledTimes(5);
      expect(transport).toHaveBeenCalledTimes(5);
      expect(refused).not.toHaveBeenCalled();
    } finally {
      scheduler.clear(new DeviceLinkError('NOT_CONNECTED', 'stop'));
      release();
      await Promise.all(pending);
      client.stop();
      vi.useRealTimers();
    }
  });

  it('keeps group and shared quota displays behind task traffic on the same physical host', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const pending: Promise<unknown>[] = [];
    const peers = ['dev-b', providerShareHostPeer('share-a', 'dev-b'), providerShareHostPeer('share-b', 'dev-b')];
    const displays: { peer: string; payload: InvokePayload }[] = [
      { peer: peers[0], payload: { channel: 'provider-group:remote', args: [{ action: 'view', providerId: 'openai', display: 'roster' }] } },
      { peer: peers[1], payload: { channel: 'provider-share:insights:v1', args: [{ version: 1, includeUsage: false }] } },
      { peer: peers[2], payload: { channel: 'provider-share:insights:v1', args: [{ version: 1, includeUsage: true }] } },
      { peer: peers[0], payload: { channel: 'provider-group:remote', args: [{ action: 'manage-share', command: { action: 'quota-account', providerId: 'openai' } }] } },
    ];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack(['provider-share-v1']);
      for (let n = 0; n < 12; n++) {
        const display = displays[n % displays.length];
        pending.push(h.client.invoke(display.peer, display.payload, 30_000).catch(e => e));
      }
      const task = h.client.invoke('dev-b', { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'poll', runs: [{ runId: 'run', cursor: 0 }] }] });
      const stop = h.client.invoke(peers[1], { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'call', runId: 'run', method: 'abort' }] });
      pending.push(task.catch(e => e), stop.catch(e => e));
      await vi.advanceTimersByTimeAsync(0);
      const frames = h.current().sent.filter(frame => frame.kind === 'invoke');
      expect(frames.filter(frame => (frame.payload as InvokePayload).channel !== REMOTE_AGENT_CHANNEL)).toHaveLength(4);
      const taskFrames = frames.filter(frame => (frame.payload as InvokePayload).channel === REMOTE_AGENT_CHANNEL);
      expect(taskFrames).toHaveLength(2);
      const answer = (frame: Envelope, result: unknown) => h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: frame.id, src: frame.dst, dst: 'dev-self',
        ...(frame.providerShare ? { providerShare: { ...frame.providerShare, source: { role: 'host' }, target: { role: 'guest', memberId: 'member' } } } : {}),
        payload: { ok: true, result } });
      for (const frame of taskFrames) answer(frame, {});
      await expect(Promise.all([task, stop])).resolves.toEqual([{ ok: true, result: {} }, { ok: true, result: {} }]);
      const answered = new Set(taskFrames.map(frame => frame.id));
      for (let batch = 0; batch < 3; batch++) {
        await vi.advanceTimersByTimeAsync(batch === 0 ? 10_000 : 0);
        const ready = h.current().sent.filter(frame => frame.kind === 'invoke' && !answered.has(frame.id));
        expect(ready).toHaveLength(4);
        for (const frame of ready) { answered.add(frame.id); answer(frame, { display: 'x'.repeat(80_000) }); }
      }
      expect((await Promise.all(pending)).every(result => (result as InvokeResultPayload).ok)).toBe(true);
      expect(h.current().sent.filter(frame => frame.kind === 'invoke')).toHaveLength(14);
    } finally { h.client.stop(); await Promise.allSettled(pending); vi.useRealTimers(); }
  });

  it('keeps catalog preloads from saturating navigation and model changes', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const pending: Promise<unknown>[] = [];
    const metadata = ['maker:provider:list', 'maker:get-capabilities', 'maker:list-available-agents', 'maker:agent:status'];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (let n = 0; n < 12; n++) pending.push(h.client.invoke('dev-b', {
        channel: metadata[n % metadata.length], args: [],
      }).catch(error => error));
      const visible = ['local-db:sessions:list', 'maker:set-model'].map(channel => h.client.invoke('dev-b', { channel, args: [] }));
      pending.push(...visible.map(request => request.catch(error => error)));
      await vi.advanceTimersByTimeAsync(0);
      const frames = h.current().sent.filter(frame => frame.kind === 'invoke');
      expect(frames.filter(frame => metadata.includes((frame.payload as InvokePayload).channel))).toHaveLength(4);
      for (const channel of ['local-db:sessions:list', 'maker:set-model']) {
        const frame = frames.find(frame => (frame.payload as InvokePayload).channel === channel);
        expect(frame).toBeDefined();
        h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: frame!.id, src: 'dev-b', payload: { ok: true, result: [] } });
      }
      await expect(Promise.all(visible)).resolves.toEqual([{ ok: true, result: [] }, { ok: true, result: [] }]);
      expect(h.current().sent.filter(frame => frame.kind === 'invoke')).toHaveLength(6);
    } finally { h.client.stop(); await Promise.allSettled(pending); vi.useRealTimers(); }
  });

  it('dispatches remote-agent Stop ahead of saturated ordinary invokes', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const requests: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (let n = 0; n < 12; n++) requests.push(h.client.invoke('dev-b', {
        channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'poll', runs: [{ runId: `run-${n}`, cursor: 0 }] }],
      }).catch(error => error));
      const queued = h.client.invoke('dev-b', { channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'upload', uploadId: 'bulk', index: 0, data: 'eA==' }] }).catch(error => error);
      requests.push(queued);
      const stop = h.client.invoke('dev-b', { channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'call', runId: 'run-0', callId: 'stop', method: 'abort', payload: { json: [] } }] });
      requests.push(stop.catch(error => error));
      await vi.advanceTimersByTimeAsync(0);
      const frames = h.current().sent.filter(frame => frame.kind === 'invoke');
      expect(frames).toHaveLength(13);
      expect(frames.at(-1)?.payload).toMatchObject({ args: [{ callId: 'stop' }] });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: frames.at(-1)!.id,
        src: 'dev-b', payload: { ok: true, result: {} } });
      await expect(stop).resolves.toMatchObject({ ok: true });
      h.client.stop();
      await Promise.all(requests);
      expect(h.current().sent.filter(frame => frame.kind === 'invoke')).toHaveLength(13);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps remote-agent HTTP reply and upload bursts from starving push and poll on the same physical host', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const pending: Promise<unknown>[] = [];
    const peers = ['dev-b', providerShareHostPeer('share-a', 'dev-b'), providerShareHostPeer('share-b', 'dev-b')];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack(['provider-share-v1']);
      for (let n = 0; n < 4; n++) {
        pending.push(h.client.invoke(peers[n % peers.length], { channel: 'maker:agent:status', args: [] }).catch(e => e));
      }
      pending.push(h.client.invoke('dev-b', { channel: 'file-browser:remote-op', args: [{ op: 'stat' }] }).catch(e => e));
      pending.push(h.client.invoke(peers[1], {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'upload', uploadId: 'up-1', index: 0, data: 'eA==' }],
      }).catch(e => e));
      for (let n = 0; n < 12; n++) {
        pending.push(h.client.invoke(peers[n % peers.length], {
          channel: REMOTE_AGENT_CHANNEL,
          args: [{ op: 'reply', runId: `run-${n}`, requestId: `req-${n}`, payload: { json: { type: 'http', status: 200, headers: [] } } }],
        }).catch(e => e));
      }
      const push = h.client.invoke(peers[1], {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'push', runId: 'codex-run', seq: 1, frames: [{ connId: 'c1', kind: 'message', data: '{}' }] }],
      });
      const poll = h.client.invoke('dev-b', {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'poll', runs: [{ runId: 'codex-run', cursor: 0 }] }],
      });
      pending.push(push.catch(e => e), poll.catch(e => e));
      await vi.advanceTimersByTimeAsync(0);
      const sentInvokes = h.current().sent.filter(frame => frame.kind === 'invoke');
      const bulkSent = sentInvokes.filter(frame => {
        const p = frame.payload as InvokePayload;
        const req = p.args?.[0] as { op?: string } | undefined;
        return p.channel === 'file-browser:remote-op'
          || (p.channel === REMOTE_AGENT_CHANNEL && (req?.op === 'upload' || req?.op === 'reply'));
      });
      expect(bulkSent).toHaveLength(6);
      const pushFrame = sentInvokes.find(frame => ((frame.payload as InvokePayload).args?.[0] as { op?: string } | undefined)?.op === 'push');
      const pollFrame = sentInvokes.find(frame => ((frame.payload as InvokePayload).args?.[0] as { op?: string } | undefined)?.op === 'poll');
      expect(pushFrame).toBeDefined();
      expect(pollFrame).toBeDefined();
      const answer = (frame: Envelope) => h.current().push({
        v: PROTOCOL_VERSION, kind: 'invoke-result', id: frame.id, src: frame.dst, dst: 'dev-self',
        ...(frame.providerShare ? { providerShare: { ...frame.providerShare, source: { role: 'host' }, target: { role: 'guest', memberId: 'member' } } } : {}),
        payload: { ok: true, result: {} },
      });
      answer(pushFrame!);
      answer(pollFrame!);
      await expect(Promise.all([push, poll])).resolves.toEqual([{ ok: true, result: {} }, { ok: true, result: {} }]);
    } finally { h.client.stop(); await Promise.allSettled(pending); vi.useRealTimers(); }
  });

  it('bounds host background remote-agent HTTP replies so background push and poll are admitted immediately', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const pending: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (let n = 0; n < 6; n++) {
        pending.push(h.client.invoke('dev-b', {
          channel: REMOTE_AGENT_CHANNEL,
          args: [{ op: 'reply', runId: `host-run-${n}`, requestId: `host-req-${n}`, payload: { json: { type: 'http', status: 200, headers: [] } } }],
        }, 30_000, { background: true }).catch(e => e));
      }
      const push = h.client.invoke('dev-b', {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'push', runId: 'host-run-0', seq: 1, frames: [{ connId: 'c1', kind: 'message', data: '{}' }] }],
      }, 30_000, { background: true });
      const poll = h.client.invoke('dev-b', {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'poll', runs: [{ runId: 'host-run-0', cursor: 0 }] }],
      }, 30_000, { background: true });
      pending.push(push.catch(e => e), poll.catch(e => e));
      await vi.advanceTimersByTimeAsync(0);
      const sentInvokes = h.current().sent.filter(frame => frame.kind === 'invoke');
      const sentOps = sentInvokes.map(frame => ((frame.payload as InvokePayload).args?.[0] as { op?: string } | undefined)?.op);
      expect(sentOps.filter(op => op === 'reply')).toHaveLength(2);
      const pushFrame = sentInvokes.find(frame => ((frame.payload as InvokePayload).args?.[0] as { op?: string } | undefined)?.op === 'push');
      const pollFrame = sentInvokes.find(frame => ((frame.payload as InvokePayload).args?.[0] as { op?: string } | undefined)?.op === 'poll');
      expect(pushFrame).toBeDefined();
      expect(pollFrame).toBeDefined();
      for (const frame of [pushFrame!, pollFrame!]) {
        h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: frame.id, src: frame.dst, dst: 'dev-self', payload: { ok: true, result: {} } });
      }
      await expect(Promise.all([push, poll])).resolves.toEqual([{ ok: true, result: {} }, { ok: true, result: {} }]);
    } finally { h.client.stop(); await Promise.allSettled(pending); vi.useRealTimers(); }
  });

  it.each([
    ['list', { collectionId: 'teammates' }, 'teammates'],
    ['get', { ref: { collectionId: 'plugins' } }, 'plugins'],
    ['get', { collectionId: 'plugins', ref: { collectionId: 'private@example.com' } }, 'other'],
  ] as const)('projects resource %s to a static collection', (op, input, collection) => {
    const channel = `maker:remote-resources:${op}`;
    expect(diagnosticOperation({ channel, args: [input] })).toBe(`${channel}:${collection}`);
    expect(diagnosticResourceCollection({ channel, args: [input] })).toBe(collection);
  });

  it.each([
    ['get', 'mail-messages', { ref: { collectionId: 'mail-messages' } }],
    ['get', 'plugin-identities', { ref: { collectionId: 'plugin-identities' } }],
    ['list', 'session-import', { collectionId: 'session-import' }],
  ] as const)('projects registered resource %s to collection %s', (op, collection, input) => {
    const channel = `maker:remote-resources:${op}`;
    expect(diagnosticOperation({ channel, args: [input] })).toBe(`${channel}:${collection}`);
    expect(diagnosticResourceCollection({ channel, args: [input] })).toBe(collection);
  });

  it.each([
    ['local-db:sessions:list', [{ collectionId: 'teammates' }], undefined],
    ['maker:remote-resources:list', [], 'other'],
    ['maker:remote-resources:list', [null], 'other'],
    ['maker:remote-resources:invoke', ['PRIVATE_STRING'], 'other'],
  ] as const)('keeps the resource collection of %s static', (channel, args, collection) => {
    expect(diagnosticResourceCollection({ channel, args: [...args] })).toBe(collection);
  });

  it.each(['management:snapshot', 'management:ui-consent', 'PRIVATE_ACTION'])(
    'classifies parsed remote resource actionId %s in slow request diagnostics', async actionId => {
      vi.useFakeTimers();
      const info = vi.fn();
      const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
        timing: { pingIntervalMs: 60_000, requestTimeoutMs: 10_000 } });
      try {
        const input = parseRemoteActionInvokeRequest({
          client: { protocolVersion: 1, primitives: ['action'] }, collectionId: 'plugins',
          actionId, input: { value: 'PRIVATE_INPUT' },
        });
        expect(input).not.toBeNull();
        h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
        const request = h.client.invoke('abcdef12', { channel: 'maker:remote-resources:invoke', args: [input] });
        const sent = h.current().sent.find(frame => frame.kind === 'invoke')!;
        await vi.advanceTimersByTimeAsync(1000);
        h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: sent.id, src: sent.dst,
          payload: { ok: true, result: {} } });
        await expect(request).resolves.toMatchObject({ ok: true });
        const records = info.mock.calls.filter(([s]) => s.startsWith('device-link diagnostic '))
          .map(([s]) => JSON.parse(s.slice('device-link diagnostic '.length)));
        expect(records).toContainEqual(expect.objectContaining({ stage: 'request', channel: 'maker:remote-resources:invoke',
          operation: `maker:remote-resources:invoke:plugins:${actionId === 'PRIVATE_ACTION' ? 'other' : actionId}` }));
        expect(JSON.stringify(info.mock.calls)).not.toContain('PRIVATE_');
      } finally { h.client.stop(); vi.useRealTimers(); }
    },
  );

  it.each([[REMOTE_AGENT_READ_WAIT_MS, false], [REMOTE_AGENT_READ_WAIT_MS + 1_500, true]] as const)(
    'remote-agent poll answered after %ims records slow evidence: %s', async (elapsedMs, slow) => {
      vi.useFakeTimers();
      const info = vi.fn(); const debug = vi.fn();
      const h = makeHarness({ logger: { info, debug, warn: vi.fn(), error: vi.fn() },
        timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000 } });
      try {
        h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
        const request = h.client.invoke('abcdef12', { channel: REMOTE_AGENT_CHANNEL,
          args: [{ op: 'poll', runs: [{ runId: 'run-1', cursor: 0 }] }] });
        const sent = h.current().sent.find(frame => frame.kind === 'invoke')!;
        await vi.advanceTimersByTimeAsync(elapsedMs);
        h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: sent.id, src: sent.dst,
          payload: { ok: true, result: { runs: [] } } });
        await expect(request).resolves.toMatchObject({ ok: true });
        const diagnostics = info.mock.calls.filter(([line]) => String(line).startsWith('device-link diagnostic {"stage":"request"'));
        const slowLines = debug.mock.calls.filter(([line]) => String(line).startsWith('device-link request slow'));
        expect(diagnostics.length > 0).toBe(slow);
        expect(slowLines.length > 0).toBe(slow);
      } finally { h.client.stop(); vi.useRealTimers(); }
    },
  );

  it('ranks competing relay backlog ahead of larger direct-only queues in stall evidence', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (const [index, peer] of ['aaaa0001', 'aaaa0002', 'aaaa0003', 'bbbb0001'].entries()) {
        const linked = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0); await linked;
        if (index < 3) h.client.attachDirectPath(peer, { send() {}, close() {} });
        h.client.sendInvokeResult(peer, `reply-${index}`, { ok: true, result: 'x'.repeat((4 - index) * 1000) });
      }
      const request = h.client.invoke('cccc0001', { channel: 'maker:list-active', args: [] }, 1000);
      const rejected = expect(request).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1000); await rejected;
      const record = info.mock.calls.filter(([s]) => s.startsWith('device-link diagnostic '))
        .map(([s]) => JSON.parse(s.slice('device-link diagnostic '.length)))
        .find(row => row.stage === 'request' && row.outcome === 'timeout');
      expect(record.transport.otherPeers).toHaveLength(3);
      expect(record.transport.otherPeers[0]).toMatchObject({ peer: 'bbbb0001', relayBytes: expect.any(Number) });
      expect(record.transport.otherPeers[0].relayBytes).toBeGreaterThan(1000);
      expect(record.transport.otherPeers.slice(1).every((peer: { relayBytes: number }) => peer.relayBytes === 0)).toBe(true);
      expect(record.transport.omittedPeers).toBe(1);
      for (const peer of ['aaaa0001', 'aaaa0002', 'aaaa0003', 'bbbb0001']) {
        expect(h.client.getReliableSendQueueDepth(peer)).toBe(1);
      }
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('captures the original reliable timeout head before replacing it with a skip', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const linked = establishInboundReliableLink(h, 'peer-stream');
      await vi.advanceTimersByTimeAsync(0); await linked;
      const request = h.client.invoke('dev-b', { channel: 'maker:send', args: ['PRIVATE'.repeat(50_000)] }, 1000);
      const rejected = expect(request).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      const sent = h.current().sent.find(frame => frame.kind === 'invoke')!;
      await vi.advanceTimersByTimeAsync(1000); await rejected;
      const record = info.mock.calls.filter(([s]) => s.startsWith('device-link diagnostic '))
        .map(([s]) => JSON.parse(s.slice('device-link diagnostic '.length)))
        .find(row => row.stage === 'request' && row.outcome === 'timeout');
      expect(record.transport.head[0]).toMatchObject({ request: sent.id!.slice(0, 8), attempts: 1,
        channel: 'invoke:maker:send', sent: true, path: 'relay', ageMs: 1000 });
      expect(record.transport.head[0].bytes).toBeGreaterThan(350_000);
      const retired = h.current().sent.filter(frame => frame.kind === 'invoke').at(-1)!;
      const skip = parseTransportPayload(retired.payload)!;
      expect(retired.id).toBe(sent.id);
      expect(skip.meta.seq).toBe(parseTransportPayload(sent.payload)!.meta.seq);
      expect(isTransportSkipPayload(JSON.parse(skip.data))).toBe(true);
      expect(JSON.stringify(info.mock.calls)).not.toContain('PRIVATE');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('reports admission even when the push completes below the request sampling threshold', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 10_000 },
      logger: { info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const timings = vi.fn(() => { throw new TypeError('diagnostic unavailable'); });
      const requests = Array.from({ length: 12 }, () => h.client.invoke('dev-b', {
        channel: 'maker:remote-resources:invoke', args: [{ actionId: 'test' }],
      }));
      const push = h.client.invoke('dev-b', {
        channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'push', frames: [{ data: 'PRIVATE' }] }],
      }, 10_000, { onRequestTiming: timings });
      const sent = () => h.current().sent.filter(frame => frame.kind === 'invoke');
      const respond = (frame: Envelope) => h.current().push({ v: 1, kind: 'invoke-result',
        id: frame.id, src: 'dev-b', payload: { ok: true, result: 'PRIVATE' } });
      await vi.advanceTimersByTimeAsync(1500);
      expect(sent()).toHaveLength(12);
      sent().forEach(respond);
      await Promise.all(requests);
      await vi.advanceTimersByTimeAsync(580);
      expect(sent()).toHaveLength(13);
      respond(sent()[12]);
      await expect(push).resolves.toEqual({ ok: true, result: 'PRIVATE' });
      expect(timings.mock.calls).toEqual([[{ outcome: 'ok', admissionMs: 1500, elapsedMs: 580,
        firstWriteWaitMs: 0, afterFirstWriteMs: 580, firstWriteToAckMs: null, lastWritePath: null, writes: null }]]);
      expect(info).toHaveBeenCalledWith(expect.stringContaining('"outcome":"timing-observer-failed","reason":"type-error"'));
      expect(JSON.stringify(info.mock.calls)).not.toMatch(/diagnostic unavailable|PRIVATE/);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('separates a reliable push transport acknowledgement from the missing invoke result', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const linked = establishInboundReliableLink(h, 'peer-stream');
      await vi.advanceTimersByTimeAsync(0); await linked;
      const timing = vi.fn();
      const request = h.client.invoke('dev-b', { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'push' }] },
        3000, { onRequestTiming: timing });
      const rejected = expect(request).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      await vi.advanceTimersByTimeAsync(350);
      const sent = h.current().sent.find(frame => frame.kind === 'invoke')!;
      const { streamId, seq } = parseTransportPayload(sent.payload)!.meta;
      h.current().push({ v: 1, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq: seq },
      } });
      await vi.advanceTimersByTimeAsync(2650);
      await rejected;
      expect(timing.mock.calls).toEqual([[{ outcome: 'timeout', admissionMs: 0, elapsedMs: 3000,
        firstWriteWaitMs: 0, afterFirstWriteMs: 3000, firstWriteToAckMs: 350, lastWritePath: 'relay', writes: 1 }]]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('records why and since when a written poll waited on a down link until its deadline', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const h = makeHarness({ logger: { info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 60_000 } });
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const linked = establishInboundReliableLink(h, 'peer-stream');
      await vi.advanceTimersByTimeAsync(0); await linked;
      const poll = h.client.invoke('dev-b', { channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'poll', runs: [{ runId: 'run-1', cursor: 0 }], waitMs: REMOTE_AGENT_READ_WAIT_MS }] }, 30_000);
      const rejected = expect(poll).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      const sent = h.current().sent.find(frame => frame.kind === 'invoke')!;
      const { streamId, seq } = parseTransportPayload(sent.payload)!.meta;
      await vi.advanceTimersByTimeAsync(1_000);
      h.current().push({ v: 1, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq: seq },
      } });
      await vi.advanceTimersByTimeAsync(2_000);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', payload: {
        code: 'DEVICE_OFFLINE', message: 'target device offline', dst: 'dev-b',
      } });
      await vi.advanceTimersByTimeAsync(4_000);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed',
        payload: { deviceId: 'dev-b', online: true, remoteControlEnabled: true } });
      await vi.advanceTimersByTimeAsync(23_000);
      await rejected;
      const record = info.mock.calls.filter(([line]) => line.startsWith('device-link diagnostic '))
        .map(([line]) => JSON.parse(line.slice('device-link diagnostic '.length)))
        .find(row => row.stage === 'request' && row.operation === 'poll' && row.outcome === 'timeout');
      expect(record?.transport).toMatchObject({ peerKind: 'device', sendPhase: 'down', downReason: 'route-failure',
        phaseMs: 27_000, relayInboundMs: 29_000, presenceAgeMs: 23_000, relayOnlineMs: 30_000 });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps the first down reason and its age until the link is ready again, then drops the reason', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({ logger: { info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 60_000, stalledLinkPendingMaxAgeMs: 5_000 } });
    const snapshot = () => (h.client as unknown as { transportDiagnostic(dst: string): Record<string, unknown> })
      .transportDiagnostic('dev-b');
    const open = async (streamId: string) => {
      const linked = establishInboundReliableLink(h, streamId, 1, 'dev-b', [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE]);
      await vi.advanceTimersByTimeAsync(0); await linked;
      return h.current().sent.filter(frame => frame.kind === 'link-accept').at(-1)!;
    };
    const confirm = (accept: Envelope) => {
      const { transportStreamId, transportBaseSeq } = accept.payload as LinkAcceptPayload;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: transportStreamId, ackSeq: (transportBaseSeq ?? 1) - 1, linkRequestId: accept.id },
      } });
    };
    const online = () => h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed',
      payload: { deviceId: 'dev-b', online: true, remoteControlEnabled: true } });
    const offline = () => h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', payload: {
      code: 'DEVICE_OFFLINE', message: 'target device offline', dst: 'dev-b',
    } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      confirm(await open('peer-stream-1'));
      expect(snapshot()).toMatchObject({ sendPhase: 'ready' });
      const request = h.client.invoke('dev-b', { channel: 'maker:send', args: ['s1', 'hi'] }, 600_000);
      const settled = expect(request).rejects.toBeInstanceOf(Error);
      online();
      await vi.advanceTimersByTimeAsync(1_000);
      offline(); online();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(warn.mock.calls.filter(([line]) => String(line).includes('ACK timeout; resetting'))).toHaveLength(1);
      expect.soft(snapshot()).toMatchObject({ sendPhase: 'down', downReason: 'route-failure', phaseMs: 6_000 });

      await open('peer-stream-2');
      await vi.advanceTimersByTimeAsync(1_000);
      expect.soft(snapshot()).toMatchObject({ sendPhase: 'awaiting-confirm', downReason: 'route-failure', phaseMs: 1_000 });
      offline();
      await vi.advanceTimersByTimeAsync(1_000);
      expect.soft(snapshot()).toMatchObject({ sendPhase: 'down', downReason: 'route-failure', phaseMs: 8_000 });

      online();
      confirm(await open('peer-stream-3'));
      expect(snapshot()).toMatchObject({ sendPhase: 'ready' });
      await open('peer-stream-4');
      const reconfirming = snapshot();
      expect(reconfirming).toMatchObject({ sendPhase: 'awaiting-confirm' });
      expect.soft(reconfirming).not.toHaveProperty('downReason');
      h.client.stop();
      await settled;
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('records split request timings and reply bytes at INFO without payloads', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() }, timing: { pingIntervalMs: 60_000, requestTimeoutMs: 10_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const invoke = () => h.client.invoke('abcdef12-0000-0000-0000-000000000000',
        { channel: 'local-db:sessions:list', args: ['PRIVATE_REQUEST'] }, undefined, { diagnosticSource: 'renderer' });
      const reply = (result: unknown) => {
        const sent = h.current().sent.filter(e => e.kind === 'invoke').at(-1)!;
        h.current().push({ v: 1, kind: 'invoke-result', id: sent.id, src: sent.dst, payload: { ok: true, result } });
        return sent.id!.slice(0, 8);
      };
      const slow = invoke(); await vi.advanceTimersByTimeAsync(1500);
      const slowId = reply('PRIVATE_RESPONSE'); await slow;
      const large = invoke(); const largeId = reply('PRIVATE_RESPONSE'.repeat(30_000)); await large;
      const rows = info.mock.calls.filter(([s]) => s.startsWith('device-link diagnostic '))
        .map(([s]) => JSON.parse(s.slice('device-link diagnostic '.length)));
      expect(rows).toContainEqual(expect.objectContaining({ stage: 'request', request: slowId,
        source: 'renderer', admissionMs: 0, firstWriteWaitMs: 0, afterFirstWriteMs: 1500 }));
      expect(rows).toContainEqual(expect.objectContaining({ stage: 'request', request: largeId,
        afterFirstWriteMs: 0, replyBytes: expect.any(Number) }));
      expect(rows.find(r => r.request === largeId)?.replyBytes).toBeGreaterThan(256 * 1024);
      expect(JSON.stringify(info.mock.calls)).not.toContain('PRIVATE_');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('distinguishes a suspended reliable peer from legacy reads and another healthy controller', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await tick(); h.current().ack();
      expect(h.client.needsLinkRecovery('legacy')).toBe(false);
      await establishInboundReliableLink(h, 'stream-a', 1, 'peer-a');
      await establishInboundReliableLink(h, 'stream-b', 1, 'peer-b');
      expect(h.client.needsLinkRecovery('peer-a')).toBe(false);
      h.client.restartConnection('system-resume');
      await tick(); h.current().ack();
      expect(h.client.needsLinkRecovery('peer-a')).toBe(true);
      expect(h.client.needsLinkRecovery('peer-b')).toBe(true);
      expect(h.client.needsLinkRecovery('legacy')).toBe(false);
      await establishInboundReliableLink(h, 'stream-b', 1, 'peer-b');
      expect(h.client.needsLinkRecovery('peer-b')).toBe(false);
      const socket = h.current();
      const response = h.client.invoke('legacy', { channel: 'local-db:sessions:list', args: [] });
      const frame = socket.sent.find(env => env.kind === 'invoke' && env.dst === 'legacy')!;
      socket.push({ v: 1, kind: 'invoke-result', src: 'legacy', id: frame.id, payload: { ok: true, result: [] } });
      await expect(response).resolves.toEqual({ ok: true, result: [] });
      await establishInboundReliableLink(h, 'stream-a', 1, 'peer-a');
      expect(h.client.needsLinkRecovery('peer-a')).toBe(false);
      expect(h.client.needsLinkRecovery('peer-b')).toBe(false);
      expect(h.current()).toBe(socket);
      h.client.closeLink('peer-a', 'user');
      expect(h.client.needsLinkRecovery('peer-a')).toBe(false);
      expect(h.client.needsLinkRecovery('peer-b')).toBe(false);
    } finally { h.client.stop(); }
  });

  it('never treats a previously written operation as an unwritten skip after interruption and expiry', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();
      const opening = establishInboundReliableLink(h, 'stream-a', 1, 'peer-a');
      await vi.advanceTimersByTimeAsync(1);
      await opening;
      const written = vi.fn();
      const result = h.client.invoke('peer-a', { channel: 'maker:send', args: ['synthetic'] }, 1000,
        { onRequestWritten: written }).catch(error => error);
      await vi.advanceTimersByTimeAsync(1);
      expect(written).toHaveBeenCalledTimes(1);
      h.client.restartConnection('system-resume');
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();
      await vi.advanceTimersByTimeAsync(1001);
      await expect(result).resolves.toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      expect(h.client.needsLinkRecovery('peer-a')).toBe(true);
      expect(h.client.getReliableSendQueueDepth('peer-a')).toBe(1);
      expect(h.client.hasOnlyUnwrittenInvokeSkips('peer-a')).toBe(false);
      expect(written).toHaveBeenCalledTimes(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each(['written', 'uncached', 'message', 'closed', 'changed'] as const)(
    'keeps mixed or superseded catalog handoffs off the new session when %s', async mode => {
      vi.useFakeTimers();
      const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
      const pending: Promise<unknown>[] = [];
      try {
        h.client.start();
        await vi.advanceTimersByTimeAsync(1);
        h.current().ack();
        const opening = establishInboundReliableLink(h, 'stream-a', 1, 'peer-a');
        await vi.advanceTimersByTimeAsync(1);
        await opening;
        const list = { channel: 'maker:provider:list', args: [] };
        if (mode === 'written') {
          pending.push(h.client.invoke('peer-a', list, 10_000).catch(error => error));
          await vi.advanceTimersByTimeAsync(1);
          expect(h.current().sent.filter(frame => frame.kind === 'invoke')).toHaveLength(1);
        }
        h.client.restartConnection('system-resume');
        await vi.advanceTimersByTimeAsync(1);
        h.current().ack();
        pending.push(h.client.invoke('peer-a', { channel: 'maker:get-capabilities', args: ['codex'] },
          10_000).catch(error => error));
        if (mode === 'uncached' || mode === 'message') {
          const request = mode === 'uncached' ? list : { channel: 'maker:send', args: ['synthetic'] };
          pending.push(h.client.invoke('peer-a', request, 10_000, { noResultCache: mode === 'uncached' })
            .catch(error => error));
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(h.client.needsLinkRecovery('peer-a')).toBe(true);
        expect(h.client.getReliableSendQueueDepth('peer-a')).toBe(pending.length);
        const move = h.client.prepareCatalogHandoff('peer-a');
        if (mode === 'closed' || mode === 'changed') {
          expect(move).toBeTypeOf('function');
          if (mode === 'closed') h.client.closeLink('peer-a', 'user');
          else h.client.restartConnection('system-resume');
          const resume = vi.fn();
          move!(resume);
          await vi.advanceTimersByTimeAsync(10);
          expect(resume).not.toHaveBeenCalled();
        } else expect(move).toBeUndefined();
      } finally {
        h.client.stop();
        await Promise.allSettled(pending);
        vi.useRealTimers();
      }
    });

  it('uses actual socket pressure to serialize background reads without blocking foreground work', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000 } });
    const calls: Promise<unknown>[] = [];
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      ws.bufferedAmount = 200 * 1024;
      for (let i = 0; i < 4; i++) calls.push(h.client.invoke('host', {
        channel: 'local-db:sessions:list', args: [i],
      }, 30_000, { background: true }).catch(e => e));
      expect(ws.sent.filter(e => e.kind === 'invoke')).toHaveLength(1);
      const foreground = h.client.invoke('host', { channel: 'file-browser:remote-op', args: [{ op: 'stat' }] });
      calls.push(foreground.catch(e => e));
      const current = ws.sent.filter(e => e.kind === 'invoke');
      expect(current).toHaveLength(2);
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'host', id: current[1].id, payload: { ok: true, result: 'file' } });
      await expect(foreground).resolves.toEqual({ ok: true, result: 'file' });
      ws.bufferedAmount = 0;
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'host', id: current[0].id, payload: { ok: true, result: [] } });
      await vi.advanceTimersByTimeAsync(0);
      expect(ws.sent.filter(e => e.kind === 'invoke')).toHaveLength(5);
    } finally {
      h.client.stop();
      await Promise.all(calls);
      vi.useRealTimers();
    }
  });

  it('waits for a 20-second mobile history recovery without widening other requests or replaying it', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 15_000 } });
    const calls: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const channel = 'maker:fork-strip-encrypted';
      const recovered = h.client.invoke('host', { channel, args: ['source'] },
        resolveRemoteInvokeTimeoutMs(channel, ['source'], 'mobile'));
      const settled = vi.fn();
      calls.push(recovered.catch(error => error));
      void recovered.then(settled, settled);
      const ordinary = h.client.invoke('host', { channel: 'maker:list-active', args: [] })
        .catch(error => error);
      calls.push(ordinary);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).not.toHaveBeenCalled();
      expect(await ordinary).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      const other = h.client.invoke('other-host', { channel: 'maker:list-active', args: [] });
      calls.push(other.catch(error => error));
      const otherFrame = h.current().sent.find(frame => frame.kind === 'invoke' && frame.dst === 'other-host')!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'other-host', id: otherFrame.id,
        payload: { ok: true, result: [] } });
      await expect(other).resolves.toMatchObject({ ok: true });

      await vi.advanceTimersByTimeAsync(5_000);
      const recoveryFrames = h.current().sent.filter(frame => frame.kind === 'invoke' &&
        (frame.payload as InvokePayload).channel === channel);
      expect(recoveryFrames).toHaveLength(1);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'host', id: recoveryFrames[0].id,
        payload: { ok: true, result: { id: 'recovered-task' } } });
      await expect(recovered).resolves.toEqual({ ok: true, result: { id: 'recovered-task' } });
      expect(h.sockets).toHaveLength(1);
      expect(h.current().closed).toBeNull();
      expect(h.current().sent.some(frame => frame.kind === 'link-close')).toBe(false);
    } finally {
      h.client.stop(); await Promise.all(calls); vi.useRealTimers();
    }
  });

  it('shares 12/4 across ordinary and shared-task destinations while preserving wire scope', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000 } });
    const calls: Promise<unknown>[] = [];
    const peers = ['desktop', sharedTaskHostPeer('task-a', 'desktop'), sharedTaskHostPeer('task-b', 'desktop')];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);
      for (let i = 0; i < 6; i++) calls.push(h.client.invoke(peers[i % 3], {
        channel: 'git-context:pr-refs:list', args: [i],
      }).catch(e => e));
      for (let i = 0; i < 10; i++) calls.push(h.client.invoke(peers[i % 3], {
        channel: 'maker:input:update-text', args: [i],
      }).catch(e => e));
      const sent = () => h.current().sent.filter(e => e.kind === 'invoke' && e.dst === 'desktop');
      expect(sent()).toHaveLength(12);
      expect(sent().filter(e => (e.payload as { channel: string }).channel === 'git-context:pr-refs:list')).toHaveLength(4);
      expect(sent().slice(0, 3).map(e => e.sharedTask?.sharedTaskId)).toEqual([undefined, 'task-a', 'task-b']);
      calls.push(h.client.invoke(sharedTaskHostPeer('task-c', 'other'), { channel: 'maker:input:update-text', args: [] }).catch(e => e));
      expect(h.current().sent.filter(e => e.kind === 'invoke' && e.dst === 'other')).toHaveLength(1);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'desktop', id: sent()[4].id,
        payload: { ok: true, result: null } });
      await vi.advanceTimersByTimeAsync(1);
      expect(sent()).toHaveLength(13);
      expect(sent().at(-1)).toMatchObject({ dst: 'desktop', sharedTask: { sharedTaskId: 'task-b', target: { role: 'host' } },
        payload: { channel: 'maker:input:update-text', args: [8] } });
    } finally {
      h.client.stop(); await Promise.all(calls); vi.useRealTimers();
    }
  });

  it.each(['maker:input:update-text', ORCA_REMOTE_WORKER_WORKTREE_CHANNEL])(
    'rechecks a queued %s write before dispatch and releases its slot when the caller cancels', async channel => {
    vi.useFakeTimers();
    const metrics = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000 },
      invokeMetrics: { enabled: () => true, record: metrics } });
    const calls: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      for (let i = 0; i < 12; i++) calls.push(h.client.invoke('a', {
        channel: 'maker:input:update-text', args: [i],
      }).catch(e => e));
      let current = true;
      const cancelled = new Error('owner changed while queued');
      const preSend = vi.fn(() => { if (!current) throw cancelled; });
      const request = { action: 'open', sessionId: 'original', teamId: 'team', workerId: 'worker', leadSessionId: 'lead',
        agentKind: 'codex', workingDir: '/project', title: 'Worker', permissionMode: 'auto',
        lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' } };
      const stalePayload = { channel, args: [channel === ORCA_REMOTE_WORKER_WORKTREE_CHANNEL ? request : 'stale'] };
      const stale = h.client.invoke('a', stalePayload, undefined, { preSend }).catch(e => e);
      calls.push(stale);
      calls.push(h.client.invoke('a', { channel: 'maker:input:update-text', args: ['fresh'] }).catch(e => e));
      const sent = () => h.current().sent.filter(e => e.kind === 'invoke');
      expect(sent()).toHaveLength(12);
      expect(preSend).not.toHaveBeenCalled();
      current = false;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'a', id: sent()[0].id,
        payload: { ok: true, result: null } });
      await vi.advanceTimersByTimeAsync(1);
      expect(await stale).toBe(cancelled);
      expect(preSend).toHaveBeenCalledTimes(1);
      expect(sent()).toHaveLength(13);
      expect(sent().at(-1)?.payload).toMatchObject({ channel: 'maker:input:update-text', args: ['fresh'] });
      expect(sent().map(e => e.payload)).not.toContainEqual(stalePayload);
      expect(metrics.mock.calls.filter(([event]) => event.phase === 'sent')).toHaveLength(13);
    } finally {
      h.client.stop(); await Promise.all(calls); vi.useRealTimers();
    }
  });

  it.each(['maker:send', 'device-link:subscribe'])(
    'honors the send guard for immediately admitted %s calls', async (channel) => {
      const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
      try {
        h.client.start(); await tick(); h.current().ack();
        const cancelled = new Error('cancelled');
        await expect(h.client.invoke('a', { channel, args: [] }, undefined, {
          preSend: () => { throw cancelled; },
        })).rejects.toBe(cancelled);
        expect(h.current().sent.filter(e => e.kind === 'invoke')).toHaveLength(0);
      } finally { h.client.stop(); }
    },
  );

  it('sends initial session lists and recovery probes while all background slots are occupied', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000 } });
    const calls: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      for (let i = 0; i < 5; i++) calls.push(h.client.invoke('a', {
        channel: 'git-context:pr-refs:list', args: [`session-${i}`],
      }).catch(e => e));
      const sent = () => h.current().sent.filter(e => e.kind === 'invoke');
      expect(sent()).toHaveLength(4);
      for (const args of [[30, 'active'], [1, 'all', { includePinned: false }]]) calls.push(h.client.invoke('a', {
        channel: 'local-db:sessions:list', args,
      }, 12_000).catch(e => e));
      const lists = sent().filter(e => (e.payload as { channel: string }).channel === 'local-db:sessions:list');
      expect(lists).toHaveLength(2);
      expect(sent()).toHaveLength(6);
      for (const request of lists) h.current().push({
        v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'a', id: request.id,
        payload: { ok: true, result: [] },
      });
      await vi.advanceTimersByTimeAsync(1);
      await expect(Promise.all(calls.slice(5))).resolves.toEqual([
        { ok: true, result: [] }, { ok: true, result: [] },
      ]);
      expect(sent()).toHaveLength(6);
    } finally {
      h.client.stop(); await Promise.all(calls); vi.useRealTimers();
    }
  });

  it('batches PR refreshes, admits interactive work and keeps control traffic and other peers moving', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000 } });
    const calls: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      for (let i = 0; i < 30; i++) calls.push(h.client.invoke('a', {
        channel: 'git-context:pr-refs:list', args: [`session-${i}`],
      }).catch(e => e));
      for (let i = 0; i < 10; i++) calls.push(h.client.invoke('a', {
        channel: 'local-db:task-tags:execute', args: [{ action: 'get', sessionIds: [`session-${i}`] }],
      }).catch(e => e));
      const sent = () => h.current().sent.filter(e => e.kind === 'invoke');
      expect(sent()).toHaveLength(12);
      expect(sent().filter(e => (e.payload as { channel: string }).channel === 'git-context:pr-refs:list')).toHaveLength(4);
      calls.push(h.client.invoke('a', { channel: 'device-link:subscribe', args: [] }).catch(e => e));
      calls.push(h.client.invoke('b', { channel: 'local-db:task-tags:execute', args: [] }).catch(e => e));
      expect(sent()).toHaveLength(14);
      const first = sent()[0];
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'a', id: first.id, payload: { ok: true, result: [] } });
      await vi.advanceTimersByTimeAsync(1);
      expect(sent()).toHaveLength(15);
      expect(sent().at(-1)?.payload).toMatchObject({ channel: 'local-db:task-tags:execute' });
    } finally {
      h.client.stop(); await Promise.all(calls); vi.useRealTimers();
    }
  });
});

describe('self-hosted relay device signatures', () => {
  describe('a handshake waiting for the computer to prove its identity', () => {
    const offer = { controllerName: 'test', protocolVersion: 1, appVersion: '1' };
    async function setup() {
      vi.useFakeTimers();
      let state: 'ready' | 'needed' = 'needed';
      const session = {};
      const h = makeHarness({ coalesceControllerOpens: true, timing: { pingIntervalMs: 600_000, requestTimeoutMs: 30_000 },
        frameAuth: () => ({ sign: () => ({ signature: 'unit' }), verify: () => true, peerChallenge: { session, state: () => state } }) });
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const ws = h.current();
      return {
        client: h.client,
        opens: () => ws.sent.filter(env => env.kind === 'link-open'),
        needProof: () => { state = 'needed'; },
        prove: async () => {
          state = 'ready';
          ws.push({ v: 1, kind: 'push', id: 'auth-response', src: 'host', payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
          await vi.advanceTimersByTimeAsync(0);
        },
        accept: () => ws.push({ v: 1, kind: 'link-accept', id: ws.sent.find(env => env.kind === 'link-open')!.id, src: 'host',
          payload: { appVersion: '1', allowlistHash: 'hash' } }),
      };
    }
    function guard() {
      const gate = { allowed: true, refused: 0, beforeDispatch: () => {
        if (gate.allowed) return;
        gate.refused += 1;
        throw new DeviceLinkError('NOT_CONNECTED', 'refused locally');
      } };
      return gate;
    }

    it.each(['unchanged', 'refused', 'refused only while waiting'] as const)('checks beforeDispatch when the wait ends (%s)', async mode => {
      const h = await setup();
      try {
        const gate = guard();
        const opening = h.client.openLink('host', offer, undefined, gate).catch(error => error);
        expect(h.opens()).toHaveLength(0);
        gate.allowed = mode === 'unchanged';
        await vi.advanceTimersByTimeAsync(3_000);
        if (mode === 'refused only while waiting') gate.allowed = true;
        await h.prove();
        await vi.advanceTimersByTimeAsync(3_000);
        if (mode === 'refused') {
          expect(await opening).toMatchObject({ code: 'NOT_CONNECTED', message: 'refused locally' });
          expect(h.opens()).toHaveLength(0);
          expect(gate.refused).toBe(1);
        } else {
          expect(new Set(h.opens().map(env => env.id)).size).toBe(1);
          h.accept();
          expect(await opening).toMatchObject({ appVersion: '1' });
        }
      } finally { h.client.stop(); vi.useRealTimers(); }
    });

    it('keeps resending and accepting a handshake that was already written', async () => {
      const h = await setup();
      try {
        const gate = guard();
        const opening = h.client.openLink('host', offer, undefined, gate).catch(error => error);
        await h.prove();
        expect(h.opens()).toHaveLength(1);
        gate.allowed = false;
        h.needProof();
        await vi.advanceTimersByTimeAsync(10_000);
        await h.prove();
        expect(h.opens().length).toBeGreaterThan(1);
        expect(new Set(h.opens().map(env => env.id)).size).toBe(1);
        h.accept();
        expect(await opening).toMatchObject({ appVersion: '1' });
        expect(gate.refused).toBe(0);
      } finally { h.client.stop(); vi.useRealTimers(); }
    });

    it.each([true, false])('sends a shared handshake while one of its requests is still wanted (%s)', async wanted => {
      const h = await setup();
      try {
        const [first, second] = [guard(), guard()];
        const results = [first, second].map(gate => h.client.openLink('host', offer, undefined, gate).catch(error => error));
        first.allowed = false;
        second.allowed = wanted;
        await h.prove();
        expect(h.opens()).toHaveLength(wanted ? 1 : 0);
        if (wanted) h.accept();
        expect(await Promise.all(results)).toMatchObject(Array(2).fill(wanted ? { appVersion: '1' } : { code: 'NOT_CONNECTED' }));
      } finally { h.client.stop(); vi.useRealTimers(); }
    });
  });

  it.each(['drain', 'identity', 'stop'] as const)('keeps burst-held authentication results safe on %s', async mode => {
    vi.useFakeTimers();
    let ready = false;
    let session = {};
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 30_000 },
      frameAuth: () => ({ sign: () => ({ signature: 'unit' }), verify: () => true,
        peerChallenge: { session, state: () => ready ? 'ready' : 'needed' } }) });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const ws = h.current();
      const results = () => ws.sent.filter(e => e.id?.startsWith('auth-') && e.kind === 'invoke-result');
      for (let i = 0; i < 180; i++) h.client.sendInvokeResult('legacy', `auth-${i}`, { ok: true, result: i });
      const command = h.client.invoke('legacy', { channel: 'maker:send', args: ['auth-never-execute'] }, 50).catch(error => error);
      const opening = h.client.openLink('legacy', { controllerName: 'test', protocolVersion: 1, appVersion: '1' }, 30_000).catch(error => error);
      void opening;
      expect(results()).toHaveLength(0);
      ready = true;
      ws.push({ v: 1, kind: 'push', id: 'auth-response', src: 'legacy', payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
      expect(results()).toHaveLength(64);
      expect(ws.sent.some(e => e.kind === 'link-open')).toBe(true);
      if (mode === 'identity') session = {};
      if (mode === 'stop') h.client.stop();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(await command).toMatchObject({ inFlight: false });
      expect(ws.sent.some(e => e.kind === 'invoke' && JSON.stringify(e.payload).includes('auth-never-execute'))).toBe(false);
      expect(results()).toHaveLength(mode === 'drain' ? 180 : 64);
      expect(new Set(results().map(e => e.id)).size).toBe(results().length);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(results()).toHaveLength(mode === 'drain' ? 180 : 64);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  function signingPeers(ids: string[]) {
    const owner = createRelaySigningKey(nodeRelayAuthCrypto);
    const keys = new Map(ids.map(id => [id, createRelaySigningKey(nodeRelayAuthCrypto)]));
    const certs = [...keys].map(([deviceId, key]) => issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
      relayId: 'test-relay', deviceId, publicKey: key.publicKey, role: 'member', issuedAt: 1,
    }));
    return Object.assign((deviceId: string) => {
      const auth = new RelayFrameAuthenticator({ crypto: nodeRelayAuthCrypto, relayId: 'test-relay', deviceId,
        seed: keys.get(deviceId)!.seed, ownerPublicKey: owner.publicKey });
      auth.setCertificates(certs);
      return auth;
    }, { certs });
  }

  function frameAuth(auth: RelayFrameAuthenticator) {
    return { sign: (env: Readonly<Envelope>) => auth.sign(env),
      verify: (env: Readonly<Record<string, unknown>>) => auth.verify(env) === 'ok',
      peerChallenge: { session: auth, state: (peer: string) => auth.peerChallenge(peer) } };
  }

  it('authenticates unlinked queries and plugin pushes without opening a control link', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const signer = signingPeers(['host', 'phone']);
    const signerHost = signer('host'), signerPhone = signer('phone');
    const host = makeRelayClient(relay, 'host', undefined, { frameAuth: () => frameAuth(signerHost) });
    const phone = makeRelayClient(relay, 'phone', undefined, { frameAuth: () => frameAuth(signerPhone), remoteControlEnabled: false });
    const received: Envelope[] = [];
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(0); });
    host.onFrame(env => {
      received.push(env);
      if (env.kind === 'invoke') host.sendInvokeResult(env.src!, env.id!, { ok: true, result: ['visible'] });
    });
    phone.onFrame(env => received.push(env));
    try {
      host.start(); phone.start(); await pump();
      host.sendPush('phone', PLUGIN_SYNC_CHANNEL, { version: 1, type: 'snapshot' });
      await pump();
      expect(received.filter(env => env.kind === 'push').map(env => env.payload))
        .toEqual([{ channel: PLUGIN_SYNC_CHANNEL, payload: { version: 1, type: 'snapshot' } }]);
      const query = phone.invoke('host', { channel: 'local-db:sessions:list', args: [] });
      await pump();
      await expect(query).resolves.toEqual({ ok: true, result: ['visible'] });
      const delivered = [...relay.deliveredTo.values()].flat();
      expect(delivered.some(env => env.kind === 'link-open' || env.kind === 'link-accept')).toBe(false);
      expect(delivered.some(env => (env.payload as { channel?: string })?.channel === RELAY_AUTH_CHANNEL)).toBe(true);
      expect(received.some(env => (env.payload as { channel?: string })?.channel === RELAY_AUTH_CHANNEL)).toBe(false);
    } finally { host.stop(); phone.stop(); vi.useRealTimers(); }
  });

  it.each(['expired', 'identity-changed', 'closed'] as const)('never sends a queued write after it is %s while another peer remains usable', async mode => {
    vi.useFakeTimers();
    const signer = signingPeers(['dev-self', 'blocked', 'healthy']);
    let self = signer('dev-self');
    const blocked = signer('blocked'), healthy = signer('healthy');
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 10_000 },
      frameAuth: () => frameAuth(self) });
    const answerChallenge = (peer: RelayFrameAuthenticator) => {
      const request = h.current().sent.filter(env => env.dst === peer.deviceId &&
        (env.payload as { channel?: string })?.channel === RELAY_AUTH_CHANNEL).at(-1)!;
      expect(peer.verify({ ...request, src: 'dev-self' })).toBe('ok');
      const response: Envelope = { v: 1, kind: 'push', id: request.id, src: peer.deviceId, dst: 'dev-self',
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } };
      h.current().push({ ...response, auth: peer.sign(response) } as Envelope);
    };
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const write = h.client.invoke('blocked', { channel: 'maker:create-session', args: [] }, 20).catch(error => error);
      if (mode === 'expired') await vi.advanceTimersByTimeAsync(21);
      else if (mode === 'identity-changed') self = signer('dev-self');
      else h.client.closeLink('blocked', 'user');
      answerChallenge(blocked);
      expect(h.current().sent.some(env => env.kind === 'invoke' && env.dst === 'blocked')).toBe(false);
      if (mode === 'identity-changed') await vi.advanceTimersByTimeAsync(1_000);
      expect(await write).toMatchObject({ code: mode === 'expired' ? 'BACKPRESSURE'
        : mode === 'closed' ? 'LINK_NOT_OPEN' : 'NOT_CONNECTED', inFlight: false });
      const read = h.client.invoke('healthy', { channel: 'local-db:sessions:list', args: [] });
      answerChallenge(healthy);
      const request = h.current().sent.find(env => env.kind === 'invoke' && env.dst === 'healthy')!;
      const result: Envelope = { v: 1, kind: 'invoke-result', id: request.id, src: 'healthy', dst: 'dev-self',
        payload: { ok: true, result: [] } };
      h.current().push({ ...result, auth: healthy.sign(result) } as Envelope);
      await expect(read).resolves.toEqual({ ok: true, result: [] });
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps a fragmented request in the reliable stream until fresh authentication completes', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const signer = signingPeers(['host', 'phone']);
    const hostAuth = signer('host');
    hostAuth.setCertificates([]);
    let phoneAuth = signer('phone');
    const host = makeRelayClient(relay, 'host', undefined, { frameAuth: () => frameAuth(hostAuth) });
    const phone = makeRelayClient(relay, 'phone', undefined, { frameAuth: () => frameAuth(phoneAuth) });
    const executed: unknown[] = [];
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(0); });
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executed.push(env.payload);
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'complete' });
      }
    });
    try {
      host.start(); phone.start(); await pump();
      const opening = phone.openLink('host', { controllerName: 'Phone', protocolVersion: 1, appVersion: '1' });
      await pump();
      expect((relay.deliveredTo.get('host') ?? []).some(env => env.kind === 'link-open')).toBe(false);
      hostAuth.setCertificates(signer.certs);
      await vi.advanceTimersByTimeAsync(1_000);
      await pump(); await opening;
      phoneAuth = signer('phone');
      const payload = { channel: 'maker:send', args: ['x'.repeat(2 * MAX_TRANSPORT_CHUNK_BYTES)] };
      const request = phone.invoke('host', payload);
      expect(executed).toEqual([]);
      await pump();
      await expect(request).resolves.toEqual({ ok: true, result: 'complete' });
      expect(executed).toEqual([payload]);
      const fragments = (relay.deliveredTo.get('host') ?? []).filter(env => env.kind === 'invoke');
      expect(fragments.length).toBeGreaterThan(1);
    } finally { host.stop(); phone.stop(); vi.useRealTimers(); }
  });

  it.each(['connected', 'cold-certificates', 'expired', 'closed', 'identity-changed'] as const)('handles a receiver restart while the original link request is %s', async mode => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const signer = signingPeers(['host', 'phone']);
    let hostAuth = signer('host');
    const makeHost = () => makeRelayClient(relay, 'host', { requestTimeoutMs: 2_000 }, { frameAuth: () => frameAuth(hostAuth) });
    let host = makeHost();
    let phoneAuth = signer('phone');
    const phone = makeRelayClient(relay, 'phone', { requestTimeoutMs: 2_000 }, { frameAuth: () => frameAuth(phoneAuth) });
    const received: Envelope[] = [];
    const accept = (client: DeviceLinkClient) => client.onFrame(env => {
      if (env.kind !== 'link-open') return;
      received.push(env);
      client.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
    });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(0); });
    const opening = () => phone.openLink('host', { controllerName: 'Phone', protocolVersion: 1, appVersion: '1' });
    accept(host);
    try {
      host.start(); phone.start(); await pump();
      const initial = opening(); await pump(); await initial;
      expect(phoneAuth.peerChallenge('host')).toBe('ready');
      host.stop(); hostAuth = signer('host');
      if (mode === 'cold-certificates') hostAuth.setCertificates([]);
      host = makeHost(); accept(host); host.start(); await pump();
      received.length = 0;
      const settled = vi.fn();
      const restored = opening();
      void restored.then(value => settled(value), error => settled(error));
      if (mode === 'identity-changed') phoneAuth = signer('phone');
      if (mode === 'expired') await vi.advanceTimersByTimeAsync(2_001);
      if (mode === 'closed') phone.closeLink('host', 'user');
      await pump();
      if (mode === 'cold-certificates') {
        expect(settled).not.toHaveBeenCalled();
        expect(received).toHaveLength(0);
        hostAuth.setCertificates(signer.certs);
        await vi.advanceTimersByTimeAsync(1_000);
        await pump();
      }
      expect(settled).toHaveBeenCalledOnce();
      if (mode === 'connected' || mode === 'cold-certificates') {
        await expect(restored).resolves.toMatchObject({ appVersion: '1' });
        expect(received).toHaveLength(1);
        const attempts = (relay.deliveredTo.get('host') ?? []).filter(env => env.kind === 'link-open');
        expect(attempts.at(-1)!.id).toBe(attempts.at(-2)!.id);
      } else {
        await expect(restored).rejects.toMatchObject({ code: mode === 'expired' ? 'INVOKE_TIMEOUT'
          : mode === 'closed' ? 'LINK_NOT_OPEN' : 'NOT_CONNECTED' });
        expect(received).toHaveLength(0);
      }
      expect(sockets.mock.calls.filter(([id]) => id === 'phone')).toHaveLength(1);
    } finally { host.stop(); phone.stop(); vi.useRealTimers(); }
  });

  it('bounds unauthenticated probes without retaining or delivering the rejected business frame', async () => {
    vi.useFakeTimers();
    const signer = signingPeers(['dev-self', 'peer']);
    const signerSelf = signer('dev-self'), peer = signer('peer');
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 1_000 }, frameAuth: () => frameAuth(signerSelf) });
    signerSelf.setCertificates([]);
    const received = vi.fn();
    h.client.onFrame(received);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const frame = { v: 1, kind: 'invoke', id: 'rejected', dst: 'dev-self',
        payload: { channel: 'maker:send', args: ['must not execute'] } } as Envelope;
      for (const src of ['', 'x'.repeat(257), ...Array.from({ length: 40 }, (_, i) => `unknown-${i}`)]) {
        h.current().push({ ...frame, src, auth: peer.sign(frame) } as Envelope);
      }
      const probes = h.current().sent.filter(env => env.kind === 'push');
      expect(probes).toHaveLength(32);
      expect(probes.every(env => (env.payload as { channel: string }).channel === RELAY_AUTH_CHANNEL)).toBe(true);
      expect(probes.every(env => env.dst?.startsWith('unknown-'))).toBe(true);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(h.current().sent.filter(env => env.kind === 'push')).toHaveLength(32);
      expect(received).not.toHaveBeenCalled();
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('binds requests to the receiver boot so a restart cannot replay an executed write', () => {
    const owner = createRelaySigningKey(nodeRelayAuthCrypto);
    const keys = { host: createRelaySigningKey(nodeRelayAuthCrypto), peer: createRelaySigningKey(nodeRelayAuthCrypto) };
    const certs = Object.entries(keys).map(([deviceId, key]) => issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
      relayId: 'restart-relay', deviceId, publicKey: key.publicKey, role: 'member', issuedAt: 1,
    }));
    const create = (deviceId: 'host' | 'peer') => {
      const auth = new RelayFrameAuthenticator({
        crypto: nodeRelayAuthCrypto, relayId: 'restart-relay', deviceId, seed: keys[deviceId].seed, ownerPublicKey: owner.publicKey,
      });
      auth.setCertificates(certs);
      return auth;
    };
    const peer = create('peer');
    const host = create('host');
    const challenge = { kind: 'push', id: 'auth-1', src: 'peer', dst: 'host',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'request' } } };
    const signedChallenge = { ...challenge, auth: peer.sign(challenge) };
    expect(host.verify(signedChallenge)).toBe('ok');
    const acceptance = { kind: 'push', id: 'auth-1', src: 'host', dst: 'peer',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } };
    expect(peer.verify({ ...acceptance, auth: host.sign(acceptance) })).toBe('ok');
    const opening = { kind: 'link-open', id: 'open-1', src: 'peer', dst: 'host', payload: {} };
    const signedOpen = { ...opening, auth: peer.sign(opening) };
    expect(host.verify(signedOpen)).toBe('ok');
    const write = { kind: 'invoke', id: 'write-1', src: 'peer', dst: 'host', payload: { channel: 'maker:create-session', args: [] } };
    const executed = { ...write, auth: peer.sign(write) };
    expect(host.verify(executed)).toBe('ok');
    expect(host.verify(executed)).toBe('replayed');

    const restarted = create('host');
    expect(restarted.verify(signedChallenge)).toBe('ok');
    expect(restarted.verify(signedOpen)).toBe('wrong-session');
    expect(restarted.verify(executed)).toBe('wrong-session');
    const receiverBoot = restarted.sign(acceptance).b;
    expect(restarted.verify({ ...executed, auth: { ...executed.auth, r: receiverBoot } })).toBe('bad-signature');
    expect(restarted.verify({ ...challenge, id: 'auth-2', auth: peer.sign({ ...challenge, id: 'auth-2' }) })).toBe('ok');
    const newAcceptance = { ...acceptance, auth: restarted.sign(acceptance) };
    expect(peer.verify(newAcceptance)).toBe('ok');
    expect(restarted.verify({ ...write, id: 'write-2', auth: peer.sign({ ...write, id: 'write-2' }) })).toBe('ok');
  });

  it('signs outbound peer frames and drops forged, tampered or replayed inbound frames', async () => {
    const relayId = '0b7a4a52-8f6a-4d55-9a53-3f1f6f2c9e10';
    const owner = createRelaySigningKey(nodeRelayAuthCrypto);
    const selfKey = createRelaySigningKey(nodeRelayAuthCrypto);
    const peerKey = createRelaySigningKey(nodeRelayAuthCrypto);
    const certs = [
      ['dev-self', selfKey.publicKey],
      ['dev-b', peerKey.publicKey],
    ].map(([deviceId, publicKey]) => issueRelayDeviceCert(nodeRelayAuthCrypto, owner.seed, {
      relayId, deviceId, publicKey, role: 'member', issuedAt: 1,
    }));
    const authenticator = (deviceId: string, seed: string) => {
      const auth = new RelayFrameAuthenticator({ crypto: nodeRelayAuthCrypto, relayId, deviceId, seed, ownerPublicKey: owner.publicKey });
      auth.setCertificates(certs);
      return auth;
    };
    const self = authenticator('dev-self', selfKey.seed);
    const peer = authenticator('dev-b', peerKey.seed);
    const challenge = { kind: 'push', id: 'auth-1', src: 'dev-self', dst: 'dev-b',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'request' } } };
    expect(peer.verify({ ...challenge, auth: self.sign(challenge) })).toBe('ok');
    const response = { ...challenge, src: 'dev-b', dst: 'dev-self',
      payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } };
    expect(self.verify({ ...response, auth: peer.sign(response) })).toBe('ok');
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000 },
      frameAuth: () => ({ sign: (frame) => self.sign(frame), verify: (frame) => self.verify(frame) === 'ok' }),
    });
    h.client.start(); await tick(); h.current().ack();
    const received: unknown[] = [];
    h.client.onFrame((frame) => { if (frame.kind === 'push' && frame.src === 'dev-b') received.push(frame.payload); });

    void h.client.openLink('dev-b', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' }).catch(() => undefined);
    const linkOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    expect(peer.verify({ ...linkOpen, src: 'dev-self' })).toBe('ok');

    const frame = (payload: unknown): Envelope => ({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', dst: 'dev-self', payload });
    const signed = (env: Envelope) => ({ ...env, auth: peer.sign(env) }) as Envelope;
    const genuine = signed(frame({ channel: 'evt', payload: { n: 1 } }));
    const forger = authenticator('dev-b', createRelaySigningKey(nodeRelayAuthCrypto).seed);
    h.current().push(frame({ channel: 'evt', payload: { n: 0 } }));
    h.current().push({ ...frame({ channel: 'evt', payload: { n: 0 } }), auth: forger.sign(frame({})) } as Envelope);
    h.current().push({ ...genuine, payload: { channel: 'evt', payload: { n: 2 } } });
    h.current().push(genuine);
    h.current().push(genuine);
    await tick();
    expect(received).toEqual([{ channel: 'evt', payload: { n: 1 } }]);
    h.client.stop();
  });
});

describe('verified outbound stream notification', () => {
  it('notifies before business delivery and keeps two peers independent across restart', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    h.client.start(); await tick(); h.current().ack();
    const events: string[] = [];
    const off = h.client.onPeerStreamAccepted((peer, stream) => { events.push(peer + ':' + stream); });
    h.client.onFrame((frame) => { if (frame.kind === 'push') events.push('push:' + frame.src); });
    const accept = async (peer: string, stream: string) => {
      const opened = h.client.openLink(peer, { controllerName: 'Test', protocolVersion: 1, appVersion: '1' });
      const request = h.current().sent.filter((e) => e.kind === 'link-open').at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: request.id, src: peer, payload: {
        appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: stream,
      } });
      await opened;
    };
    const push = (peer: string, stream: string, seq: number) => {
      for (const frame of encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'push', src: peer,
        payload: { channel: 'maker:event', payload: {} },
      }, stream, seq)) h.current().push(frame);
    };
    try {
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: 'unrequested', src: 'a',
        payload: { appVersion: '1', allowlistHash: 'hash', transportStreamId: 'unverified' } });
      expect(events).toEqual([]);
      await accept('a', 'old');
      await accept('b', 'steady');
      push('a', 'old', 1); push('b', 'steady', 1); await tick();
      expect(events).toEqual(['a:old', 'b:steady', 'push:a', 'push:b']);
      await accept('a', 'new');
      push('a', 'new', 1); push('b', 'steady', 2); await tick();
      expect(events.slice(4)).toEqual(['a:new', 'push:a', 'push:b']);
      push('a', 'old', 2); await tick();
      expect(events).toHaveLength(7);
      off();
      await accept('a', 'last');
      expect(events).toHaveLength(7);
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); }
  });
});

describe('network change probes', () => {
  it.each([true, false])('only post-hint valid inbound activity avoids the redundant probe (valid=%s)', async (valid) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      await vi.advanceTimersByTimeAsync(1);
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(100);
      socket.push(valid ? { v: PROTOCOL_VERSION, kind: 'pong' } : { v: 999, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(400);
      expect(socket.sent.filter((e) => e.kind === 'ping')).toHaveLength(valid ? 0 : 1);
      if (valid) {
        h.client.notifyNetworkChanged();
        await vi.advanceTimersByTimeAsync(500);
        expect(socket.sent.filter((e) => e.kind === 'ping')).toHaveLength(1);
      }
    } finally { h.client.stop(); vi.useRealTimers(); }
  });
  it.each([true, false])('debounces hints and retains only a responsive socket (responsive=%s)', async (responsive) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = h.current();
      socket.ack();
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(250);
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(249);
      expect(socket.sent.filter((e) => e.kind === 'ping')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.sent.filter((e) => e.kind === 'ping')).toHaveLength(1);
      h.client.notifyNetworkChanged();
      if (responsive) socket.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.sockets).toHaveLength(responsive ? 1 : 2);
      expect(socket.closed !== null).toBe(!responsive);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each([15_000, 25_000])('retains a slow healthy relay within its %s ms latency tolerance', async (handshakeTimeoutMs) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, handshakeTimeoutMs } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(handshakeTimeoutMs - 1_000);
      expect(h.sockets).toHaveLength(1);
      expect(socket.closed).toBeNull();
      socket.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('cancels a pending probe on stop and ignores an old socket after restart', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const old = h.current(); old.ack();
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(500);
      h.client.restartConnection('test');
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(500);
      old.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.sockets).toHaveLength(3);
      h.current().ack();
      h.client.notifyNetworkChanged();
      h.client.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.sockets).toHaveLength(3);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each([false, true])('bounds repeated hints after a successful probe (post-hint traffic=%s)', async (traffic) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      h.client.notifyNetworkChanged(); await vi.advanceTimersByTimeAsync(500);
      socket.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      for (let i = 0; i < 29; i++) {
        await vi.advanceTimersByTimeAsync(100);
        h.client.notifyNetworkChanged();
      }
      expect(socket.sent.filter(e => e.kind === 'ping')).toHaveLength(1);
      if (traffic) {
        await vi.advanceTimersByTimeAsync(1);
        socket.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      }
      await vi.advanceTimersByTimeAsync(traffic ? 99 : 100);
      expect(socket.sent.filter(e => e.kind === 'ping')).toHaveLength(traffic ? 1 : 2);
      if (!traffic) {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(h.sockets).toHaveLength(2);
      } else expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('expedites a queued probe on foreground or explicit route change without waiting for cooldown', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      h.client.notifyNetworkChanged(); await vi.advanceTimersByTimeAsync(500);
      socket.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(1);
      h.client.notifyNetworkChanged();
      h.client.notifyNetworkChanged({ urgent: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.sent.filter(e => e.kind === 'ping')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(14_000);
      h.client.notifyNetworkChanged({ urgent: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.sockets).toHaveLength(2);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('does not let continuous hints starve the initial probe', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      for (let i = 0; i < 5; i++) {
        h.client.notifyNetworkChanged();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(socket.sent.filter(e => e.kind === 'ping')).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps a second peer and its in-flight request alive while the first peer stops ACKing', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 60_000, requestTimeoutMs: 30_000, transportRetryIntervalMs: 60_000,
    } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      for (const peer of ['dev-b', 'dev-c']) {
        const linked = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0); await linked;
      }
      h.client.sendPush('dev-b', 'maker:event', { waitingForAck: true });
      const pending = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] });
      const request = socket.sent.filter(e => e.kind === 'invoke' && e.dst === 'dev-c').at(-1)!;
      h.client.notifyNetworkChanged({ urgent: true });
      await vi.advanceTimersByTimeAsync(14_000);
      encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: request.id,
        payload: { ok: true, result: ['healthy'] },
      }, 'stream-dev-c', 1).forEach(frame => socket.push(frame));
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toMatchObject({ result: ['healthy'] });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.sockets).toHaveLength(1);
      expect(socket.closed).toBeNull();
      expect(socket.sent.filter(e => e.kind === 'link-close')).toHaveLength(0);
      h.client.sendPush('dev-c', 'maker:event', { stillLinked: true });
      expect(socket.sent.at(-1)).toMatchObject({ kind: 'push', dst: 'dev-c' });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('clears a deferred hint and its cooldown when the connection is stopped', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const old = h.current(); old.ack();
      h.client.notifyNetworkChanged(); await vi.advanceTimersByTimeAsync(500);
      old.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      h.client.notifyNetworkChanged();
      h.client.stop();
      h.client.connectNow('appstate-active'); await vi.advanceTimersByTimeAsync(0);
      const socket = h.current(); socket.ack();
      h.client.notifyNetworkChanged(); await vi.advanceTimersByTimeAsync(500);
      expect(socket.sent.filter(e => e.kind === 'ping')).toHaveLength(1);
      socket.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(socket.sent.filter(e => e.kind === 'ping')).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });
});

let inboundLinkId = 0;

async function establishInboundReliableLink(
  h: Harness,
  streamId: string,
  transportBaseSeq = 1,
  src = 'dev-b',
  capabilities: string[] = [
    DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
    DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
  ],
): Promise<void> {
  const id = `inbound-link-${++inboundLinkId}`;
  const off = h.client.onFrame((env) => {
    if (env.kind !== 'link-open' || env.id !== id || !env.src) return;
    h.client.sendLinkAccept(env.src, env.id, {
      appVersion: '1',
      allowlistHash: 'hash',
    });
  });
  h.current().push({
    v: PROTOCOL_VERSION,
    kind: 'link-open',
    id,
    src,
    payload: {
      controllerName: 'Remote',
      protocolVersion: 1,
      appVersion: '1',
      capabilities,
      transportStreamId: streamId,
      transportBaseSeq,
    },
  });
  await tick();
  off();
}

class RelayWs extends FakeWs {
  constructor(
    private readonly relay: MemoryRelay,
    readonly ownerId: string,
  ) {
    super();
  }

  override send(data: string): void {
    super.send(data);
    this.relay.route(this.ownerId, this, JSON.parse(data) as Envelope);
  }
}

class MemoryRelay {
  providerShareDirectSignalEnabled: boolean;
  rejectGuestProviderShareDirectSignals = false;
  readonly rejectedDirectSignals: Envelope[] = [];
  constructor(private readonly providerShareEnabled = false) {
    this.providerShareDirectSignalEnabled = providerShareEnabled;
  }
  readonly deliveredTo = new Map<string, Envelope[]>();
  private readonly members = new Map<string, { ws: RelayWs | null }>();
  private readonly dropNextPredicates: Array<(senderId: string, env: Envelope) => boolean> = [];
  private readonly queue: Array<
    | { kind: 'direct'; ws: RelayWs; env: Envelope }
    | { kind: 'routed'; dstId: string; env: Envelope }
  > = [];

  makeWebSocket(deviceId: string): RelayWs {
    const member = this.members.get(deviceId) ?? { ws: null };
    this.members.set(deviceId, member);
    const ws = new RelayWs(this, deviceId);
    member.ws = ws;
    setTimeout(() => {
      if (this.members.get(deviceId)?.ws === ws) ws.emit('open');
    }, 0);
    return ws;
  }

  disconnect(deviceId: string, code = 1006): void {
    const member = this.members.get(deviceId);
    if (!member?.ws) return;
    const ws = member.ws;
    member.ws = null;
    ws.emit('close', code, code === 1012 ? 'service restart' : 'network lost');
  }

  dropNext(predicate: (senderId: string, env: Envelope) => boolean): void {
    this.dropNextPredicates.push(predicate);
  }

  route(senderId: string, ws: RelayWs, env: Envelope): void {
    if (env.kind === 'hello') {
      this.queue.push({
        kind: 'direct',
        ws,
        env: {
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: senderId, userId: 'u1',
            ...(this.providerShareEnabled ? { capabilities: ['provider-share-v1',
              ...(this.providerShareDirectSignalEnabled ? [PROVIDER_SHARE_DIRECT_SIGNAL_CAPABILITY] : [])] } : {}) },
        },
      });
      return;
    }
    if (env.kind === 'ping') {
      this.queue.push({ kind: 'direct', ws, env: { v: PROTOCOL_VERSION, kind: 'pong' } });
      return;
    }
    if (!env.dst) return;
    if (this.rejectGuestProviderShareDirectSignals && senderId === 'viewer'
      && env.providerShare !== undefined && env.kind === 'push'
      && (env.payload as { channel?: string } | undefined)?.channel === DIRECT_LINK_SIGNAL) {
      this.rejectedDirectSignals.push(env);
      this.queue.push({ kind: 'direct', ws, env: {
        v: PROTOCOL_VERSION, kind: 'relay-error', id: env.id,
        providerShare: env.providerShare,
        payload: { code: 'DEVICE_OFFLINE', message: 'providerShare peer unavailable', dst: env.dst },
      } });
      return;
    }
    const dropIndex = this.dropNextPredicates.findIndex((predicate) => predicate(senderId, env));
    if (dropIndex >= 0) {
      this.dropNextPredicates.splice(dropIndex, 1);
      return;
    }
    if (!this.members.get(env.dst)?.ws) return;
    const share = env.providerShare;
    this.queue.push({ kind: 'routed', dstId: env.dst, env: {
      ...env, src: senderId,
      ...(share ? { providerShare: { ...share, source: share.target.role === 'host'
        ? { role: 'guest', memberId: 'member' } : { role: 'host' } } } : {}),
    } });
  }

  async settle(yieldControl: () => Promise<void> = () => tick()): Promise<void> {
    let idle = 0;
    while (idle < 3) {
      const entry = this.queue.shift();
      if (!entry) {
        idle += 1;
        await yieldControl();
        continue;
      }
      idle = 0;
      if (entry.kind === 'direct') {
        if (this.members.get(entry.ws.ownerId)?.ws === entry.ws) entry.ws.push(entry.env);
      } else {
        const member = this.members.get(entry.dstId);
        if (member?.ws) {
          let log = this.deliveredTo.get(entry.dstId);
          if (!log) {
            log = [];
            this.deliveredTo.set(entry.dstId, log);
          }
          log.push(entry.env);
          member.ws.push(entry.env);
        }
      }
      await yieldControl();
    }
  }

  async settleUntil(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.settle();
      if (condition()) return;
      if (Date.now() > deadline) throw new Error('MemoryRelay.settleUntil timed out');
      await tick(5);
    }
  }
}

function makeRelayClient(
  relay: MemoryRelay,
  deviceId: string,
  timing?: ConstructorParameters<typeof DeviceLinkClient>[0]['timing'],
  extra?: Pick<ConstructorParameters<typeof DeviceLinkClient>[0], 'coalesceControllerOpens' | 'transferCodec' | 'invokeMetrics' | 'directRuntime' | 'frameAuth' | 'logger'>
    & { remoteControlEnabled?: boolean; retainDirectPathsOnRelayLoss?: boolean; isPeerBusy?: (peer: string) => boolean },
): DeviceLinkClient {
  return new DeviceLinkClient({
    ...extra,
    getWsUrl: () => 'ws://test/api/device-link/ws',
    getToken: async () => 'jwt-token',
    getHello: () => ({
      deviceName: deviceId,
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: extra?.remoteControlEnabled ?? true,
      busy: false,
    }),
    createWebSocket: () => relay.makeWebSocket(deviceId),
    timing: {
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      pingIntervalMs: 60_000,
      pongMissLimit: 4,
      requestTimeoutMs: 2_000,
      transportRetryIntervalMs: 60_000,
      ...timing,
    },
  });
}

describe('DeviceLinkClient', () => {
  it.each(['direct', 'relay', 'changed', 'legacy', 'acked', 'large', 'push-only', 'late-tick', 'disabled'] as const)(
    'isolates the direct ACK fallback to a stalled head with a waiting small call (%s)', async mode => {
      vi.useFakeTimers();
      let allowed = true;
      const h = makeHarness({ reliablePeerTransport: () => mode !== 'legacy', transportAllowed: () => allowed,
        timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 2000, transportMaxRetryAttempts: 6 } });
      try {
        h.client.start();
        await vi.advanceTimersByTimeAsync(0);
        const socket = h.current();
        socket.ack();
        let route = mode === 'relay' ? 'relay' : 'direct';
        const probe = vi.fn();
        Object.assign(socket, { pathTo: () => route, directStalled: probe });
        const linked = establishInboundReliableLink(h, 'stalled-path');
        await vi.advanceTimersByTimeAsync(0);
        await linked;
        if (mode === 'late-tick') {
          const clock = h.client as unknown as { monotonicNow(): number };
          let jump = 0;
          vi.spyOn(clock, 'monotonicNow').mockImplementation(() => performance.now() + jump);
          setTimeout(() => { jump = 30_000; }, 3000);
        }
        if (mode === 'push-only') h.client.sendPush('dev-b', 'maker:event', { status: 'ok' });
        else {
          h.client.sendInvokeResult('dev-b', 'first', { ok: true, result: mode === 'large' ? 'x'.repeat(65536) : 'ok' });
          h.client.sendInvokeResult('dev-b', 'second', { ok: true, result: 'ok' });
        }
        await vi.advanceTimersByTimeAsync(2500);
        expect(probe).not.toHaveBeenCalled();
        if (mode === 'changed') route = 'relay';
        if (mode === 'disabled') allowed = false;
        if (mode === 'acked') {
          const first = socket.sent.map(env => parseTransportPayload(env.payload)).find(parsed => parsed?.meta.seq === 1)!;
          socket.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
            channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: first.meta.streamId, ackSeq: 1 },
          } });
        }
        await vi.advanceTimersByTimeAsync(1500);
        expect(probe.mock.calls).toEqual(mode === 'direct' ? [['dev-b']] : []);
        if (mode === 'direct') {
          await vi.advanceTimersByTimeAsync(12_000);
          expect(probe).toHaveBeenCalledOnce();
          expect(new Set(socket.sent.filter(env => env.kind === 'invoke-result').map(env => env.id)))
            .toEqual(new Set(['first', 'second']));
        }
        expect(socket.closed).toBeNull();
        expect(h.sockets).toHaveLength(1);
      } finally { h.client.stop(); vi.useRealTimers(); }
    },
  );

  it.each([{ writeCost: 0, underlay: false }, { writeCost: 1, underlay: false }, { writeCost: 0, underlay: true }])(
    'bounds a healthy relay burst (writeCost=$writeCost, reliableUnderlay=$underlay)', async ({ writeCost, underlay }) => {
    vi.useFakeTimers();
    const h = makeHarness({ reliablePeerTransport: () => underlay,
      timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const peers = Array.from({ length: 9 }, (_, i) => `burst-${i}`);
      for (const peer of peers) {
        const linked = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0); await linked;
      }
      const ws = h.current(); ws.sent.length = 0;
      let physicalCost = 0;
      const send = ws.send.bind(ws);
      ws.send = text => { send(text); physicalCost += writeCost; };
      const readClock = (h.client as unknown as { monotonicNow(): number }).monotonicNow.bind(h.client);
      vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => readClock() + 24 + physicalCost);
      for (let i = 0; i < 16; i++) for (const peer of peers) {
        if (i % 2) h.client.sendInvokeResult(peer, `${peer}-${i}`, { ok: true, result: i });
        else h.client.sendPush(peer, 'burst-event', i);
      }
      expect(ws.sent.length).toBeLessThanOrEqual(underlay ? 144 : 64);
      if (underlay) expect(ws.sent).toHaveLength(144);
      if (writeCost === 0 && !underlay) {
        for (let i = ws.sent.length; i < 64; i++) h.client.sendPush('legacy', 'burst-event', i);
        expect(ws.sent).toHaveLength(64);
        await vi.advanceTimersByTimeAsync(2);
        expect(() => h.client.sendPush('legacy', 'burst-event', 1)).toThrow(/burst budget/);
      }
      ws.push(encodeReliableFrames({ v: 1, kind: 'push', src: peers[0], payload: { channel: 'unit', payload: 1 } }, `stream-${peers[0]}`, 1)[0]);
      await vi.advanceTimersByTimeAsync(0);
      expect(ws.sent.some(e => parseTransportAck(e))).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      const data = ws.sent.filter(e => parseTransportPayload(e.payload));
      expect(data).toHaveLength(144);
      for (const peer of peers) expect(data.filter(e => e.dst === peer)).toHaveLength(16);
      expect(new Set(data.map(e => `${e.dst}:${parseTransportPayload(e.payload)!.meta.seq}`)).size).toBe(144);
      expect(ws.closed).toBeNull();
      h.client.stop();
      const writes = ws.sent.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(ws.sent).toHaveLength(writes);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps a burst-held atomic result on the short drain after a small result', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const linked = establishInboundReliableLink(h, 'stream-dev-b');
      await vi.advanceTimersByTimeAsync(0); await linked;
      const ws = h.current(); ws.sent.length = 0;
      for (let i = 0; i < 64; i++) h.client.sendPush('legacy', 'burst-event', i);
      h.client.sendInvokeResult('dev-b', 'small-first', { ok: true, result: 'small' });
      h.client.sendInvokeResult('dev-b', 'atomic-next', { ok: true, result: 'x'.repeat(1024 * 1024) });
      expect(ws.sent.some(e => e.dst === 'dev-b')).toBe(false);
      await vi.advanceTimersByTimeAsync(25);
      expect(ws.sent.filter(e => e.id === 'small-first')).toHaveLength(1);
      expect(ws.sent.some(e => e.id === 'atomic-next')).toBe(false);
      await vi.advanceTimersByTimeAsync(25);
      const frames = ws.sent.filter(e => e.id === 'atomic-next');
      expect(frames.length).toBeGreaterThan(8);
      expect(frames).toHaveLength(parseTransportPayload(frames[0].payload)!.meta.segment!.total);
      await vi.advanceTimersByTimeAsync(100);
      expect(ws.sent.filter(e => e.id === 'atomic-next')).toHaveLength(frames.length);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('shares short bursts with atomic heads without throttling a direct peer', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (const peer of ['large', 'small', 'direct']) {
        const opening = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0); await opening;
      }
      const ws = h.current(); ws.sent.length = 0;
      const text = 'x'.repeat(4 * 1024 * 1024 - 1024);
      for (let i = 0; i < 3; i++) h.client.sendInvokeResult('large', `large-${i}`, { ok: true, result: text });
      expect(ws.sent.length).toBeLessThanOrEqual(64);
      const direct = vi.fn();
      h.client.attachDirectPath('direct', { send: direct, close() {} });
      h.client.sendPush('direct', 'burst-event', 'direct now');
      expect(direct).toHaveBeenCalledTimes(1);
      h.client.sendInvokeResult('small', 'small-result', { ok: true, result: 'small' });
      await vi.advanceTimersByTimeAsync(150);
      expect(ws.sent.some(e => e.id === 'small-result')).toBe(true);
      const groups = ['large-0', 'large-1', 'large-2'].map(id => ws.sent.filter(e => e.id === id));
      for (const frames of groups) {
        expect(frames).toHaveLength(parseTransportPayload(frames[0].payload)!.meta.segment!.total);
        expect(frames.map(e => parseTransportPayload(e.payload)!.meta.segment!.index))
          .toEqual(Array.from({ length: frames.length }, (_, i) => i));
      }
      expect(ws.closed).toBeNull();
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('retires burst-held writes and refunds a failed physical write', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (const peer of ['a', 'b', 'c', 'd', 'cancelled']) {
        const opening = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0); await opening;
      }
      const ws = h.current(); ws.sent.length = 0;
      const send = ws.send.bind(ws);
      ws.send = () => { throw new Error('write failed'); };
      expect(() => h.client.sendPush('a', 'burst-event', 'failed')).toThrow('write failed');
      ws.send = send;
      for (let i = 0; i < 16; i++) for (const peer of ['a', 'b', 'c', 'd']) h.client.sendPush(peer, 'burst-event', i);
      expect(ws.sent).toHaveLength(64);
      const request = h.client.invoke('cancelled', { channel: 'maker:send', args: ['never execute'] }, 12_000).catch(error => error);
      expect(ws.sent.some(e => e.kind === 'invoke')).toBe(false);
      h.client.closeLink('cancelled', 'user');
      expect(await request).toMatchObject({ inFlight: false });
      await vi.advanceTimersByTimeAsync(100);
      expect(ws.sent.some(e => e.kind === 'invoke' && JSON.stringify(e.payload).includes('never execute'))).toBe(false);
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('delivers an atomic head when small peers always consume returning credit first', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 60_000 } });
    let now = 0;
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      for (const peer of ['small-a', 'small-b', 'large']) {
        const opening = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0); await opening;
      }
      const ws = h.current(); ws.sent.length = 0;
      const writes: Array<{ at: number; env: Envelope }> = [];
      const send = ws.send.bind(ws);
      ws.send = text => {
        send(text);
        const env = JSON.parse(text) as Envelope;
        writes.push({ at: now, env });
        const meta = env.dst?.startsWith('small-') ? parseTransportPayload(env.payload)?.meta : undefined;
        if (meta) void Promise.resolve().then(() => ws.push({ v: 1, kind: 'push', src: env.dst, payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq },
        } }));
      };
      for (let i = 0; i < 64; i++) h.client.sendPush('legacy', 'burst-event', i);
      h.client.sendInvokeResult('large', 'atomic', { ok: true, result: '中'.repeat(Math.floor((4 * 1024 * 1024 - 32) / 3)) });
      for (const peer of ['small-a', 'small-b']) for (let i = 0; i < 21; i++) h.client.sendPush(peer, 'burst-event', i);
      for (let window = 0; window < 5; window++) {
        now += 25;
        for (const peer of ['small-a', 'small-b']) for (let i = 0; i < 21; i++) h.client.sendPush(peer, 'burst-event', i);
        await vi.advanceTimersByTimeAsync(25);
      }
      expect(ws.sent.filter(e => e.id === 'atomic')).toHaveLength(33);
      for (const peer of ['small-a', 'small-b']) expect(writes.filter(w => w.env.dst === peer).length).toBeGreaterThan(21);
      for (const write of writes) expect(writes.filter(w => w.at >= write.at && w.at < write.at + 25).length).toBeLessThanOrEqual(64);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('delivers a new result through a stalled full window without evicting old replies or resetting another peer', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'desktop', { transportRetryIntervalMs: 2_000 });
    const a = makeRelayClient(relay, 'viewer-a');
    const b = makeRelayClient(relay, 'viewer-b');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const route = relay.route.bind(relay);
    let blockOldReplies = true;
    const routing = vi.spyOn(relay, 'route').mockImplementation((sender, ws, env) => {
      if (blockOldReplies && sender === 'desktop' && env.dst === 'viewer-a'
        && parseTransportPayload(env.payload)) return;
      route(sender, ws, env);
    });
    const requests: Envelope[] = [];
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') requests.push(env);
    });
    try {
      for (const client of [host, a, b]) client.start();
      await pump();
      for (const client of [a, b]) {
        const opening = client.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
      }
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
        host.sendInvokeResult('viewer-a', `old-${i}`, { ok: true, result: i });
      }
      await vi.advanceTimersByTimeAsync(2_001);
      await pump();
      const hostSocket = sockets.mock.results.find(entry => entry.value.ownerId === 'desktop')!.value;
      expect(hostSocket.sent.filter((env: Envelope) => env.id === 'old-0')).toHaveLength(2);
      const pending = [a, b].map(client => client.invoke('desktop', { channel: 'maker:send', args: [] }));
      for (const request of pending) void request.catch(() => {});
      await pump();
      for (const request of requests) {
        host.sendInvokeResult(request.src!, request.id!, { ok: true, result: request.src });
      }
      await pump();
      await expect(pending[0]).resolves.toEqual({ ok: true, result: 'viewer-a' });
      await expect(pending[1]).resolves.toEqual({ ok: true, result: 'viewer-b' });
      expect(hostSocket.sent.find((env: Envelope) => env.id === requests[0].id)?.payload)
        .toEqual({ ok: true, result: 'viewer-a' });
      expect(() => host.sendPush('viewer-a', 'non-discardable-event', {})).toThrow(/buffer is full/);

      blockOldReplies = false;
      await vi.advanceTimersByTimeAsync(4_001);
      await pump();
      const delivered = relay.deliveredTo.get('viewer-a') ?? [];
      expect(new Set(delivered.filter(env => env.id?.startsWith('old-')).map(env => env.id)).size)
        .toBe(MAX_TRANSPORT_PENDING_MESSAGES);
      host.sendInvokeResult('viewer-a', 'after-drain', { ok: true, result: null });
      const after = hostSocket.sent.find((env: Envelope) => env.id === 'after-drain')!;
      expect(parseTransportPayload(after.payload)?.meta).toMatchObject({ seq: 65, baseSeq: 65 });
      expect(requests).toHaveLength(2);
      expect(sockets).toHaveBeenCalledTimes(3);
      expect(hostSocket.closed).toBeNull();
      expect(b.isLinkReady('desktop')).toBe(true);
    } finally {
      for (const client of [host, a, b]) client.stop();
      routing.mockRestore(); sockets.mockRestore(); vi.useRealTimers();
    }
  });

  it.each([1, 8])('keeps fresh full windows backpressured with retry limit %i', async transportMaxRetryAttempts => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 2_000, transportMaxRetryAttempts } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      const opening = establishInboundReliableLink(h, 'fresh-full');
      await vi.advanceTimersByTimeAsync(1); await opening;
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) h.client.sendInvokeResult('dev-b', `old-${i}`, { ok: true, result: null });
      expect(() => h.client.sendInvokeResult('dev-b', 'new-result', { ok: true, result: null }))
        .toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
      expect(h.current().sent.some(env => env.id === 'new-result')).toBe(false);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('preserves size, socket and transport-policy errors on a stalled full window', async () => {
    vi.useFakeTimers();
    let allowed = true;
    let challengeReady = true;
    const signingSession = {};
    const h = makeHarness({ transportAllowed: () => allowed,
      frameAuth: () => ({ sign: () => ({ signature: 'unit' }), verify: () => true,
        peerChallenge: { session: signingSession, state: () => challengeReady ? 'ready' : 'needed' } }),
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 2_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      const opening = establishInboundReliableLink(h, 'stalled-errors');
      await vi.advanceTimersByTimeAsync(1); await opening;
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) h.client.sendInvokeResult('dev-b', `old-${i}`, { ok: true, result: null });
      await vi.advanceTimersByTimeAsync(2_001);
      const ws = h.current();
      const before = ws.sent.length;
      for (const [mb, code] of [[3, 'BACKPRESSURE'], [5, 'PAYLOAD_TOO_LARGE']] as const) {
        expect(() => h.client.sendInvokeResult('dev-b', 'large', { ok: true, result: 'x'.repeat(mb * 1024 * 1024) }))
          .toThrow(expect.objectContaining({ code }));
      }
      for (const bytes of [MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES, 512 * 1024]) {
        ws.bufferedAmount = bytes;
        expect(() => h.client.sendInvokeResult('dev-b', 'blocked', { ok: true, result: null }))
          .toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
      }
      ws.bufferedAmount = 0;
      allowed = false;
      expect(() => h.client.sendInvokeResult('dev-b', 'blocked', { ok: true, result: null }))
        .toThrow(expect.objectContaining({ code: 'CHANNEL_NOT_ALLOWED' }));
      allowed = true;
      const sending = vi.spyOn(ws, 'send').mockImplementationOnce(() => { throw new Error('write failed'); });
      expect(() => h.client.sendInvokeResult('dev-b', 'blocked', { ok: true, result: null })).toThrow('write failed');
      sending.mockRestore();
      expect(ws.sent).toHaveLength(before);
      h.client.sendInvokeResult('dev-b', 'after-drain', { ok: true, result: null });
      expect(ws.sent.at(-1)).toMatchObject({ id: 'after-drain', payload: { ok: true, result: null } });
      challengeReady = false;
      expect(() => h.client.sendInvokeResult('dev-b', 'needs-auth', { ok: true, result: null }))
        .toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
      const challenge = ws.sent.at(-1)!;
      expect(challenge.payload).toMatchObject({ channel: RELAY_AUTH_CHANNEL });
      challengeReady = true;
      ws.push({ v: 1, kind: 'push', src: 'dev-b', id: challenge.id,
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } } });
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.sent.some(env => env.id === 'needs-auth')).toBe(false);
      h.client.sendInvokeResult('dev-b', 'needs-auth', { ok: true, result: null });
      expect(ws.sent.at(-1)).toMatchObject({ id: 'needs-auth', auth: { signature: 'unit' } });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('charges stalled-window replies to the shared relay congestion budget and refunds failed writes', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 2_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(5_001); h.current().ack();
      for (const peer of ['stalled', 'healthy']) {
        const opening = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(1); await opening;
      }
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) h.client.sendInvokeResult('stalled', `old-${i}`, { ok: true, result: null });
      h.client.sendInvokeResult('healthy', 'healthy-old', { ok: true, result: null });
      await vi.advanceTimersByTimeAsync(2_001);
      const ws = h.current();
      expect(ws.sent.filter(env => env.id === 'old-0').length).toBeGreaterThanOrEqual(2);
      await vi.advanceTimersByTimeAsync(1_001);
      const before = ws.sent.length;
      const sending = vi.spyOn(ws, 'send').mockImplementationOnce(() => { throw new Error('write failed'); });
      expect(() => h.client.sendInvokeResult('stalled', 'retry-result', { ok: true, result: null })).toThrow('write failed');
      sending.mockRestore();
      for (let i = 0; i < 4; i++) h.client.sendInvokeResult('stalled', `escape-${i}`, { ok: true, result: null });
      expect(() => h.client.sendInvokeResult('stalled', 'over-budget', { ok: true, result: null }))
        .toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
      h.client.sendInvokeResult('healthy', 'healthy-new', { ok: true, result: null });
      expect(ws.sent.slice(before).filter(env => env.id?.startsWith('escape-'))).toHaveLength(4);
      expect(ws.sent.slice(before).some(env => env.id === 'healthy-new')).toBe(true);
      expect(ws.closed).toBeNull();
      expect(h.client.isLinkReady('healthy')).toBe(true);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('retains a result completed after the controller disconnects while another controller stays usable', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'desktop');
    const a = makeRelayClient(relay, 'viewer-a');
    const b = makeRelayClient(relay, 'viewer-b');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const received: Envelope[] = [];
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') received.push(env);
    });
    try {
      for (const client of [host, a, b]) client.start();
      await pump();
      for (const client of [a, b]) {
        const opening = client.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
      }
      let result: unknown;
      const history = a.invoke('desktop', { channel: 'local-db:messages:view', args: ['session'] });
      void history.then(value => { result = value; }, () => {});
      const healthy = b.invoke('desktop', { channel: 'local-db:sessions:get', args: ['session'] });
      void healthy.catch(() => {});
      await pump();
      const request = received.find(env => env.src === 'viewer-a')!;
      const other = received.find(env => env.src === 'viewer-b')!;
      relay.disconnect('viewer-a');
      const hostSocket = sockets.mock.results.find(entry => entry.value.ownerId === 'desktop')!.value;
      hostSocket.push({ v: PROTOCOL_VERSION, kind: 'relay-error', payload: {
        code: 'DEVICE_OFFLINE', message: 'target device offline', dst: 'viewer-a',
      } });
      host.sendInvokeResult('viewer-a', request.id!, { ok: true, result: 'history page' });
      host.sendInvokeResult('viewer-b', other.id!, { ok: true, result: 'healthy' });
      await pump();
      await expect(healthy).resolves.toEqual({ ok: true, result: 'healthy' });
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(25);
      await pump();
      expect(a.getStatus()).toBe('online');
      const reopening = a.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
      await pump(); await reopening;
      expect(result).toEqual({ ok: true, result: 'history page' });
      expect(received.filter(env => env.src === 'viewer-a')).toHaveLength(1);
      expect(host.getStatus()).toBe('online');
      expect(hostSocket.closed).toBeNull();
      expect(b.isLinkReady('desktop')).toBe(true);
      expect(sockets.mock.results.filter(entry => entry.value.ownerId === 'viewer-b')).toHaveLength(1);
    } finally {
      for (const client of [host, a, b]) client.stop();
      vi.useRealTimers();
    }
  });

  it('keeps a second controller link and in-flight invoke alive while shared host ICE config times out', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'desktop');
    const a = makeRelayClient(relay, 'viewer-a');
    const b = makeRelayClient(relay, 'viewer-b');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let finishConfig!: (value: unknown) => void;
    const config = new Promise<unknown>((resolve) => { finishConfig = resolve; });
    const fetchConfig = vi.fn(() => config);
    const received: Envelope[] = [];
    const off = host.onFrame((env) => {
      if (!env.src || !env.id) return;
      if (env.kind === 'link-open') {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      } else if (env.kind === 'invoke') {
        received.push(env);
        if (env.src === 'viewer-a') {
          const { src, id } = env;
          void resolveDesktopIceServers(fetchConfig).then((iceServers) => {
            host.sendInvokeResult(src, id, { ok: true, result: iceServers });
          });
        }
      }
    });
    try {
      for (const client of [host, a, b]) client.start();
      await vi.advanceTimersByTimeAsync(1);
      await pump();
      for (const client of [a, b]) {
        const opening = client.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
        await pump();
        await opening;
      }
      const healthy = b.invoke('desktop', { channel: 'maker:test-inflight', args: [] }, 10_000);
      let healthySettled = false;
      void healthy.then(() => { healthySettled = true; });
      await pump();
      const stalled = a.invoke('desktop', { channel: 'maker:remote-desktop:video', args: [] }, 10_000);
      await pump();
      expect(fetchConfig).toHaveBeenCalledTimes(1);
      expect(healthySettled).toBe(false);
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS);
      await pump();
      await expect(stalled).resolves.toEqual({
        ok: true, result: REMOTE_DESKTOP_ICE_SERVERS.map((server) => ({ urls: [server.urls] })),
      });
      expect(healthySettled).toBe(false);
      const request = received.find((env) => env.src === 'viewer-b')!;
      host.sendInvokeResult(request.src!, request.id!, { ok: true, result: 'preserved' });
      await pump();
      await expect(healthy).resolves.toEqual({ ok: true, result: 'preserved' });
      const beforeLate = relay.deliveredTo.get('viewer-a')!.length;
      finishConfig({ iceServers: [], expiresAt: null });
      await pump();
      expect(relay.deliveredTo.get('viewer-a')).toHaveLength(beforeLate);
      expect(received.filter((env) => env.src === 'viewer-b')).toHaveLength(1);
      expect(host.isLinkReady('viewer-b')).toBe(true);
      expect(b.isLinkReady('desktop')).toBe(true);
      expect(host.getStatus()).toBe('online');
      expect(sockets).toHaveBeenCalledTimes(3);
      for (const socket of sockets.mock.results) {
        expect(socket.value.closed).toBeNull();
        expect(socket.value.terminated).toBe(false);
      }
    } finally {
      off();
      for (const client of [host, a, b]) client.stop();
      sockets.mockRestore();
      vi.useRealTimers();
    }
  });

  it('gives hello/ack a full window after a slow but successful socket upgrade', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { handshakeTimeoutMs: 15, pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = h.current();
      await vi.advanceTimersByTimeAsync(12);
      socket.emit('open');
      await vi.advanceTimersByTimeAsync(12);
      expect(socket.terminated).toBe(false);
      socket.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
        serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1',
      } });
      await vi.advanceTimersByTimeAsync(20);
      expect(h.client.getStatus()).toBe('online');
      expect(h.sockets).toHaveLength(1);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('backs off large response copies for a slow controller without blocking a healthy controller', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = h.current();
      socket.ack();
      for (const peer of ['ctrl-slow', 'ctrl-healthy']) {
        const opening = establishInboundReliableLink(h, `${peer}-stream`, 1, peer);
        await vi.advanceTimersByTimeAsync(0);
        await opening;
      }
      const acknowledge = (peer: string, id: string) => {
        const frame = socket.sent.find(e => e.kind === 'invoke-result' && e.id === id)!;
        const meta = parseTransportPayload(frame.payload)!.meta;
        socket.push({ v: PROTOCOL_VERSION, kind: 'push', src: peer, payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: meta.streamId, ackSeq: meta.seq },
        } });
      };
      h.client.sendInvokeResult('ctrl-slow', 'large', { ok: true, result: 'x'.repeat(240_000) });
      const copies = () => socket.sent.filter(e => e.kind === 'invoke-result' && e.id === 'large');
      const firstBytes = copies().reduce((sum, e) => sum + JSON.stringify(e).length, 0);
      expect(copies()).toHaveLength(2);
      expect(socket.bufferedAmount).toBe(0);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(copies()).toHaveLength(2);
      h.client.sendInvokeResult('ctrl-healthy', 'healthy', { ok: true, result: 'ok' });
      acknowledge('ctrl-healthy', 'healthy');
      expect(h.client.getReliableSendQueueDepth('ctrl-healthy')).toBe(0);
      expect(h.client.isLinkReady('ctrl-healthy')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      acknowledge('ctrl-slow', 'large');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(copies()).toHaveLength(2);
      expect(copies().reduce((sum, e) => sum + JSON.stringify(e).length, 0)).toBe(firstBytes);
      expect(h.client.getReliableSendQueueDepth('ctrl-slow')).toBe(0);
      expect(h.client.isLinkReady('ctrl-slow')).toBe(true);
      expect(h.sockets).toHaveLength(1);
      expect(socket.terminated).toBe(false);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('start → open 后第一帧是 hello,hello-ack 后 online', async () => {
    const h = makeHarness();
    const statuses: string[] = [];
    h.client.onStatusChange((s) => statuses.push(s));
    h.client.start();
    await tick();

    const ws = h.current();
    ws.emit('open');
    expect(ws.sent[0]).toMatchObject({ kind: 'hello', v: PROTOCOL_VERSION });
    expect(ws.sent[0].payload).toMatchObject({ deviceName: 'Test Mac' });

    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'hello-ack',
      payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'd', userId: 'u' },
    });
    expect(h.client.getStatus()).toBe('online');
    expect(statuses).toEqual(['connecting', 'online']);
    h.client.stop();
  });

  it('correlates request timeout logs without recording request arguments', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 }, logger: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const request = h.client.invoke('dev-b', { channel: 'maker:list-active', args: ['PRIVATE_ARGUMENT'] }, 1_000);
      const assertion = expect(request).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      const sent = h.current().sent.find((env) => env.kind === 'invoke')!;
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`request=${sent.id?.slice(0, 8)}`));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE_ARGUMENT');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each([
    [{ op: 'caps' }, 'caps'],
    [{ op: 'open' }, 'open'],
    [{ op: 'call', method: 'send' }, 'call:send'],
    [{ op: 'call', method: 'PRIVATE_METHOD' }, 'call:other'],
    [{ op: 'PRIVATE_OPERATION' }, 'other-remote-agent'],
  ] as const)('identifies remote-agent %j without retaining input in timeout evidence', async (command, operation) => {
    vi.useFakeTimers();
    const info = vi.fn(), warn = vi.fn();
    const h = makeHarness({ logger: { info, warn, debug: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack(['provider-share-v1']);
      const peer = command.op === 'caps' ? providerShareHostPeer('PRIVATE_SHARE', 'abcdef1234567890') : 'abcdef12';
      const pending = h.client.invoke(peer, { channel: 'maker:remote-agent:v1',
        args: [{ ...command, payload: { json: 'PRIVATE_BODY' }, token: 'PRIVATE_TOKEN' }] }, 1000);
      const rejected = expect(pending).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      const sent = h.current().sent.find(frame => frame.kind === 'invoke')!;
      await vi.advanceTimersByTimeAsync(1000); await rejected;
      const records = info.mock.calls.filter(([line]) => line.startsWith('device-link diagnostic '))
        .map(([line]) => JSON.parse(line.slice('device-link diagnostic '.length)));
      expect(records).toContainEqual(expect.objectContaining({ stage: 'request',
        request: sent.id?.slice(0, 8), channel: 'maker:remote-agent:v1', operation,
        firstWriteWaitMs: 0, outcome: 'timeout' }));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`operation=${operation}`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dst=abcdef12'));
      expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain('PRIVATE_');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('invoke:同 id invoke-result 配对 resolve', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();

    const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] });
    const sentInvoke = h.current().sent.find((e) => e.kind === 'invoke')!;
    expect(sentInvoke.dst).toBe('dev-b');
    expect(sentInvoke.id).toBeTruthy();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: sentInvoke.id,
      src: 'dev-b',
      payload: { ok: true, result: ['s1'] },
    });
    await expect(p).resolves.toMatchObject({ ok: true, result: ['s1'] });
    h.client.stop();
  });
  it("negotiates a tag catalog and returns the original session array to callers", async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    const p = h.client.invoke("dev-b", {
      channel: 'local-db:sessions:list',
      args: [200, "active", { includePinned: true }],
    });
    const sent = h.current().sent.find((e) => e.kind === 'invoke')!;
    expect(sent.payload).toMatchObject({
      args: [200, "active", { includePinned: true, tagCatalog: 1 }],
    });
    const tag = { id: "work", name: "Work" };
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: "invoke-result",
      id: sent.id,
      src: "dev-b",
      payload: {
        ok: true,
        result: {
          format: "session-tag-catalog-v1",
          sessions: [{ id: "s1", tagIds: [0] }],
          tags: [tag],
        },
      },
    });
    await expect(p).resolves.toEqual({
      ok: true,
      result: [{ id: "s1", tags: [tag] }],
    });
    h.client.stop();
  });

  it('双方协商可靠传输后，大 invoke-result 分片并在累计 ACK 后停止重发', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 10_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();

      const open = h.client.openLink('dev-b', {
        controllerName: 'Test',
        protocolVersion: 1,
        appVersion: '1',
      });
      const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
      expect((sentOpen.payload as { capabilities: string[] }).capabilities).toContain(
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
      );
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: sentOpen.id,
        src: 'dev-b',
        payload: {
          appVersion: '1',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        },
      });
      await open;

      const before = h.current().sent.length;
      h.client.sendInvokeResult('dev-b', 'req-large', {
        ok: true,
        result: { text: '弱'.repeat(100_000) },
      });
      const chunks = h.current().sent.slice(before).filter((env) => env.kind === 'invoke-result');
      expect(chunks.length).toBeGreaterThan(1);
      const parsed = chunks.map((env) => parseTransportPayload(env.payload)!);
      expect(parsed.map((part) => part.meta.segment!.index)).toEqual(
        Array.from({ length: chunks.length }, (_, i) => i),
      );
      const { streamId, seq } = parsed[0].meta;
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId, ackSeq: seq },
        },
      });
      const afterAck = h.current().sent.length;
      await vi.advanceTimersByTimeAsync(2_100);
      expect(h.current().sent).toHaveLength(afterAck);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  }, 5_000);

  it('累计 ACK 推进后不立即重发，定时重放时刷新 wrapper baseSeq', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 10_000,
        transportRetryIntervalMs: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', {
      controllerName: 'Test',
      protocolVersion: 1,
      appVersion: '1',
    });
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    h.client.sendPush('dev-b', 'maker:event', { text: 'first' });
    h.client.sendPush('dev-b', 'maker:event', { text: 'second' });
    const initial = h.current().sent
      .filter((env) => env.kind === 'push')
      .map((env) => parseTransportPayload(env.payload))
      .filter((parsed) => parsed !== null);
    const first = initial.find((parsed) => parsed.meta.seq === 1)!;
    expect(initial.find((parsed) => parsed.meta.seq === 2)?.meta.baseSeq).toBeUndefined();

    const beforeAck = h.current().sent.length;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: first.meta.streamId, ackSeq: 1 },
      },
    });
    expect(h.current().sent).toHaveLength(beforeAck);
    await vi.waitFor(() => expect(h.current().sent.length).toBeGreaterThan(beforeAck));
    const replay = h.current().sent.slice(beforeAck)
      .map((env) => parseTransportPayload(env.payload))
      .find((parsed) => parsed?.meta.seq === 2);
    expect(replay?.meta.baseSeq).toBe(2);

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: first.meta.streamId, ackSeq: 2 },
      },
    });
    h.client.stop();
  });

  it('buffers a resumed 64-message window including a fragmented result without waiting for its retry', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 1_000 } });
    try {
      h.client.start();
      await tick();
      h.current().ack();
      const streamId = 'resumed-host-stream';
      const base = 7_176;
      await establishInboundReliableLink(h, streamId, base);
      await establishInboundReliableLink(h, 'healthy-stream', 1, 'dev-c');
      const received: number[] = [];
      h.client.onFrame((env) => {
        if (env.kind === 'push' && env.src === 'dev-b') {
          received.push((env.payload as { payload: { seq: number } }).payload.seq);
        }
      });
      const result = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] });
      const request = h.current().sent.filter((env) => env.kind === 'invoke' && env.dst === 'dev-b').at(-1)!;
      const response = { ok: true, result: 'x'.repeat(188_000) };
      const resultSeq = base + 33;
      const frames = (seq: number) => encodeReliableFrames(seq === resultSeq ? {
        v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: request.id, payload: response,
      } : {
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: 'maker:event', payload: { seq } },
      }, streamId, seq, base);
      const deliver = (seq: number) => frames(seq).forEach((frame) => h.current().push(frame));
      for (let seq = base; seq < base + 8; seq++) deliver(seq);
      await tick();
      for (let seq = base + 16; seq < base + MAX_TRANSPORT_PENDING_MESSAGES; seq++) deliver(seq);
      await tick();
      expect(received).toHaveLength(8);

      const healthy = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] });
      const healthyRequest = h.current().sent.filter((env) => env.kind === 'invoke' && env.dst === 'dev-c').at(-1)!;
      encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: healthyRequest.id,
        payload: { ok: true, result: ['healthy'] },
      }, 'healthy-stream', 1).forEach((frame) => h.current().push(frame));
      await expect(healthy).resolves.toMatchObject({ result: ['healthy'] });

      for (let seq = base + 8; seq < base + 16; seq++) deliver(seq);
      await expect(result).resolves.toEqual(response);
      await tick();
      expect(received).toEqual(Array.from({ length: MAX_TRANSPORT_PENDING_MESSAGES }, (_, i) => base + i)
        .filter((seq) => seq !== resultSeq));
      expect(h.current().sent.map(parseTransportAck).filter((ack) => ack?.streamId === streamId).at(-1))
        .toMatchObject({ ackSeq: base + MAX_TRANSPORT_PENDING_MESSAGES - 1 });
      expect(h.sockets).toHaveLength(1);
      expect(h.current().closed).toBeNull();
    } finally { h.client.stop(); }
  });

  it('keeps the unfinished-assembly limit while admitting complete messages into the sequence window', async () => {
    const warn = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 }, logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() } });
    try {
      h.client.start();
      await tick();
      h.current().ack();
      const streamId = 'bounded-assemblies';
      await establishInboundReliableLink(h, streamId);
      const received: number[] = [];
      h.client.onFrame((env) => {
        if (env.kind === 'push') received.push((env.payload as { payload: { seq: number } }).payload.seq);
      });
      const make = (seq: number, text = '') => encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: 'maker:event', payload: { seq, text } },
      }, streamId, seq);
      const unfinished = Array.from({ length: MAX_TRANSPORT_REASSEMBLIES + 1 }, (_, i) => make(i + 2, 'x'.repeat(140_000)));
      for (const parts of unfinished.slice(0, MAX_TRANSPORT_REASSEMBLIES)) h.current().push(parts[0]);
      const overflow = unfinished.at(-1)!;
      overflow.forEach((part) => h.current().push(part));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=receive_capacity_exceeded'));
      const tail = MAX_TRANSPORT_REASSEMBLIES + 3;
      make(tail).forEach((part) => h.current().push(part));
      make(1).forEach((part) => h.current().push(part));
      await tick();
      for (const parts of unfinished.slice(0, MAX_TRANSPORT_REASSEMBLIES)) {
        parts.slice(1).forEach((part) => h.current().push(part));
        await tick();
      }
      expect(received).toEqual(Array.from({ length: MAX_TRANSPORT_REASSEMBLIES + 1 }, (_, i) => i + 1));
      overflow.forEach((part) => h.current().push(part));
      await tick();
      expect(received).toEqual(Array.from({ length: tail }, (_, i) => i + 1));
    } finally { h.client.stop(); }
  });

  it('接收缓存被未来 seq 占满时，队头 skip 仍可进入并解除永久堵塞', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const streamId = 'full-receive-stream';
    await establishInboundReliableLink(h, streamId);
    const received: number[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      received.push((env.payload as { payload: { seq: number } }).payload.seq);
    });
    const firstFrames = encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: 'maker:event',
        payload: { seq: 1, text: '弱'.repeat(100_000) },
      },
    }, streamId, 1);
    expect(firstFrames.length).toBeGreaterThan(1);
    h.current().push(firstFrames[0]);

    for (let seq = 2; seq <= MAX_TRANSPORT_PENDING_MESSAGES; seq++) {
      h.current().push(encodeReliableFrames({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: { channel: 'maker:event', payload: { seq } },
      }, streamId, seq)[0]);
    }
    expect(received).toEqual([]);

    h.current().push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: makeTransportSkipPayload(),
    }, streamId, 1)[0]);
    await tick();

    expect(received).toEqual(Array.from({ length: MAX_TRANSPORT_PENDING_MESSAGES - 1 }, (_, index) => index + 2));
    expect(h.current().sent.filter((env) => (
      env.kind === 'push'
      && (env.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL
    )).at(-1)).toMatchObject({
      payload: { payload: { ackSeq: MAX_TRANSPORT_PENDING_MESSAGES } },
    });
    h.client.stop();
  });

  it('bounds receive bytes across complete messages and assemblies while reserving progress for the head', async () => {
    const warn = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 }, logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() } });
    try {
      h.client.start();
      await tick();
      h.current().ack();
      const streamId = 'bounded-receive-bytes';
      await establishInboundReliableLink(h, streamId);
      const received: number[] = [];
      h.client.onFrame((env) => {
        if (env.kind === 'push') received.push((env.payload as { payload: { seq: number } }).payload.seq);
      });
      const text = 'x'.repeat(Math.floor(MAX_TRANSPORT_REASSEMBLY_BYTES / 5));
      const deliver = (seq: number) => encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: 'maker:event', payload: { seq, text } },
      }, streamId, seq).forEach((frame) => h.current().push(frame));
      for (let seq = 2; seq <= 6; seq++) deliver(seq);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=receive_capacity_exceeded'));
      expect(received).toEqual([]);
      deliver(1);
      await tick();
      expect(received).toEqual([1, 2, 3, 4]);
      deliver(5);
      deliver(6);
      await tick();
      expect(received).toEqual([1, 2, 3, 4, 5, 6]);
      expect(h.current().sent.map(parseTransportAck).filter((ack) => ack?.streamId === streamId).at(-1))
        .toMatchObject({ ackSeq: 6 });
    } finally { h.client.stop(); }
  });

  it('distinguishes receive capacity from declared size and recovers the missing head in order', async () => {
    const warn = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 }, logger: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } });
    h.client.start();
    await tick(); h.current().ack();
    try {
      const streamId = 'capacity-stream';
      await establishInboundReliableLink(h, streamId);
      const received: number[] = [];
      h.client.onFrame((env) => {
        if (env.kind === 'push') received.push((env.payload as { payload: { seq: number } }).payload.seq);
      });
      const frames = (seq: number, large = false) => encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', id: `request-${seq}`,
        payload: { channel: 'maker:event', payload: { seq, text: large ? 'PRIVATE'.repeat(30_000) : '' } },
      }, streamId, seq);
      for (let seq = 2; seq <= 17; seq++) h.current().push(frames(seq, true)[0]);
      h.current().push(frames(18, true)[0]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=receive_capacity_exceeded'));
      const line = warn.mock.calls.at(-1)?.[0];
      expect(line).toContain('src=dev-b stream=capacity seq=18 request=request-');
      expect(line).toContain('next=1');
      expect(line).not.toContain('PRIVATE');
      expect(() => h.current().push({ ...frames(18, true)[0], id: 123 } as unknown as Envelope)).not.toThrow();
      expect(warn.mock.calls.at(-1)?.[0]).toContain('request=none');
      expect(received).toEqual([]);
      for (const frame of frames(1, true)) h.current().push(frame);
      await tick();
      for (let seq = 2; seq <= 17; seq++) {
        for (const frame of frames(seq, true)) h.current().push(frame);
      }
      for (const frame of frames(18, true)) h.current().push(frame);
      await tick();
      expect(received).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    } finally { h.client.stop(); }
  });

  it.each(['chunk_too_large', 'declared_size_exceeded'])('reports the actual malformed fragment reason: %s', async (reason) => {
    const warn = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 }, logger: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } });
    h.client.start(); await tick(); h.current().ack();
    try {
      const streamId = 'invalid-fragments';
      await establishInboundReliableLink(h, streamId);
      const received = vi.fn(); h.client.onFrame(received);
      const frame = (index: number, bytes: number): Envelope => ({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', id: 'fragment-id',
        payload: { __cindyDeviceLinkTransport: { version: 1, streamId, seq: 1,
          segment: { index, total: 2, totalBytes: MAX_TRANSPORT_CHUNK_BYTES + 1 } }, data: 'x'.repeat(bytes) },
      });
      if (reason === 'declared_size_exceeded') {
        h.current().push(frame(0, MAX_TRANSPORT_CHUNK_BYTES));
        h.current().push(frame(1, 2));
      } else h.current().push(frame(0, MAX_TRANSPORT_CHUNK_BYTES + 1));
      await tick();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`reason=${reason}`));
      expect(received).not.toHaveBeenCalled();
    } finally { h.client.stop(); }
  });

  it('乱序分片只在缺口补齐后按 seq 交付，重复帧不重复触发 host', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const streamId = 'remote-stream';
    await establishInboundReliableLink(h, streamId);
    const frames: Envelope[] = [];
    h.client.onFrame((env) => {
      frames.push(env);
    });
    const make = (seq: number, text: string) => ({
      v: PROTOCOL_VERSION,
      kind: 'push' as const,
      src: 'dev-b',
      payload: {
        __cindyDeviceLinkTransport: { version: 1, streamId, seq },
        data: JSON.stringify({ channel: 'maker:event', payload: { text } }),
      },
    });
    h.current().push(make(2, 'second'));
    await tick();
    expect(frames).toEqual([]);
    h.current().push(make(1, 'first'));
    await tick();
    expect(frames.map((env) => (env.payload as { payload: { text: string } }).payload.text)).toEqual([
      'first',
      'second',
    ]);
    h.current().push(make(1, 'first'));
    await tick();
    expect(frames).toHaveLength(2);
    h.client.stop();
  });

  it('handler 失败时不推进 ACK，也不交付后续 seq；重发成功后按序恢复', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const streamId = 'handler-retry-stream';
    await establishInboundReliableLink(h, streamId);
    const seen: string[] = [];
    let failOnce = true;
    h.client.onFrame(async (env) => {
      if (env.kind !== 'push') return;
      const text = (env.payload as { payload: { text: string } }).payload.text;
      seen.push(text);
      if (failOnce) {
        failOnce = false;
        throw new Error('temporary handler failure');
      }
    });
    const make = (seq: number, text: string) => ({
      v: PROTOCOL_VERSION,
      kind: 'push' as const,
      src: 'dev-b',
      payload: {
        __cindyDeviceLinkTransport: { version: 1, streamId, seq },
        data: JSON.stringify({ channel: 'maker:event', payload: { text } }),
      },
    });

    h.current().push(make(1, 'first'));
    await tick();
    expect(seen).toEqual(['first']);
    expect(h.current().sent.filter((e) => e.payload && (e.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL).at(-1)).toMatchObject({
      payload: { payload: { ackSeq: 0 } },
    });

    h.current().push(make(2, 'second'));
    await tick();
    expect(seen).toEqual(['first', 'first', 'second']);
    expect(h.current().sent.filter((e) => e.payload && (e.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL).at(-1)).toMatchObject({
      payload: { payload: { ackSeq: 2 } },
    });
    h.client.stop();
  });

  it.each([{ prefix: 2, bytes: 0 }, { prefix: 1, bytes: 300_000 }])(
    'ACKs a completed prefix ($prefix messages, $bytes bytes) before a slow tail, without affecting another peer',
    async ({ prefix, bytes }) => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    let releaseTail: (() => void) | undefined;
    try {
    h.client.start();
    await tick();
    h.current().ack();

    const streamId = 'batched-ack-stream';
    await establishInboundReliableLink(h, streamId);
    await establishInboundReliableLink(h, 'healthy-ack-stream', 1, 'dev-c');
    const seen: number[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push' || env.src !== 'dev-b') return;
      const seq = (env.payload as { payload: { seq: number } }).payload.seq;
      seen.push(seq);
      if (seq === prefix + 1) {
        return new Promise<void>((resolve) => { releaseTail = resolve; });
      }
    });
    const deliver = (seq: number) => encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push' as const,
      src: 'dev-b',
      payload: { channel: 'maker:event', payload: { seq, text: 'x'.repeat(seq === 1 ? bytes : 0) } },
    }, streamId, seq).forEach(frame => h.current().push(frame));

    for (let seq = 1; seq <= prefix + 1; seq++) deliver(seq);
    await tick();

    expect(releaseTail).toBeTypeOf('function');
    expect(h.current().sent.map(parseTransportAck).filter((ack) => ack?.streamId === streamId).at(-1))
      .toMatchObject({ ackSeq: prefix });
    deliver(1);
    encodeReliableFrames({
      v: PROTOCOL_VERSION, kind: 'push', src: 'dev-c',
      payload: { channel: 'maker:event', payload: {} },
    }, 'healthy-ack-stream', 1).forEach(frame => h.current().push(frame));
    await tick();
    expect(h.current().sent.map(parseTransportAck).filter(ack => ack?.streamId === 'healthy-ack-stream').at(-1))
      .toMatchObject({ ackSeq: 1 });

    releaseTail!();
    await tick();
    expect(h.current().sent.map(parseTransportAck).filter((ack) => ack?.streamId === streamId).at(-1))
      .toMatchObject({ ackSeq: prefix + 1 });
    expect(seen).toEqual(Array.from({ length: prefix + 1 }, (_, i) => i + 1));
    expect(h.sockets).toHaveLength(1);
    expect(h.current().closed).toBeNull();
    } finally { releaseTail?.(); h.client.stop(); }
  });

  it.each(['failure', 'closed', 'ack-write-failure'])('keeps ACK batch boundaries safe during %s', async (mode) => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start(); await tick(); h.current().ack();
      const streamId = 'ack-boundary';
      await establishInboundReliableLink(h, streamId);
      h.client.onFrame(env => {
        if (env.kind !== 'push') return;
        const seq = (env.payload as { payload: { seq: number } }).payload.seq;
        if (seq !== 2) return;
        if (mode === 'failure') throw new Error('handler did not finish');
        if (mode === 'closed') h.client.closeLink('dev-b', 'user');
      });
      const send = h.current().send.bind(h.current());
      let failed = false;
      h.current().send = (data) => {
        if (mode === 'ack-write-failure' && !failed && parseTransportAck(JSON.parse(data))) {
          failed = true;
          throw new Error('socket write failed once');
        }
        send(data);
      };
      for (let seq = 1; seq <= 2; seq++) {
        encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
          payload: { channel: 'maker:event', payload: { seq } },
        }, streamId, seq).forEach(frame => h.current().push(frame));
      }
      await tick();
      const acks = h.current().sent.map(parseTransportAck).filter(ack => ack?.streamId === streamId);
      if (mode === 'closed') expect(acks).toEqual([]);
      else expect(acks.at(-1)).toMatchObject({ ackSeq: mode === 'failure' ? 1 : 2 });
    } finally { h.client.stop(); }
  });

  it('separates fragment assembly from ordered delivery wait without logging payloads', async () => {
    const debug = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 },
      logger: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    let now = 100;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    try {
      h.client.start(); await tick(); h.current().ack();
      await establishInboundReliableLink(h, 'timing-stream');
      const received = vi.fn();
      h.client.onFrame(received);
      const tail = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: 'timing-request',
        payload: { ok: true, result: 'PRIVATE-PAYLOAD'.repeat(12_000) },
      }, 'timing-stream', 2);
      expect(tail.length).toBeGreaterThan(1);
      h.current().push(tail[0]);
      now += 300;
      tail.slice(1).forEach(frame => h.current().push(frame));
      await tick();
      expect(received).not.toHaveBeenCalled();
      now += 400;
      encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'dev-b', id: 'head',
        payload: { channel: 'local-db:sessions:list', args: [] },
      }, 'timing-stream', 1).forEach(frame => h.current().push(frame));
      await tick();
      expect(received).toHaveBeenCalledTimes(2);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('assemblyMs=300 orderedWaitMs=400'));
      expect(debug.mock.calls.flat().join(' ')).not.toContain('PRIVATE-PAYLOAD');
    } finally { h.client.stop(); clock.mockRestore(); }
  });

  it('records first socket write separately from the response wait for legacy peers', async () => {
    const debug = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 },
      logger: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    let now = 100;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    const wall = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.client.start(); await tick(); h.current().ack();
      const result = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] });
      const request = h.current().sent.at(-1)!;
      now += 1500;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: request.id,
        payload: { ok: true, result: [] } });
      await result;
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('firstWriteWaitMs=0 afterFirstWriteMs=1500'));
    } finally { h.client.stop(); clock.mockRestore(); wall.mockRestore(); }
  });

  it.each([
    [1, 60_000, 0], [8, 60_000, 0],
    [1, 0, 60_000], [8, 0, 60_000],
    [1, 60_000, -60_000], [8, 60_000, -60_000],
  ])('expires a suspended request before replay with retry limit %i (monotonic %i ms, wall %i ms) without resetting another peer', async (transportMaxRetryAttempts, monotonicAdvance, wallAdvance) => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 30_000, transportMaxRetryAttempts } });
    let now = 100;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    let wallNow = Date.now();
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => wallNow);
    try {
      h.client.start(); await tick(); h.current().ack();
      await establishInboundReliableLink(h, 'suspended-stream');
      await establishInboundReliableLink(h, 'healthy-stream', 1, 'dev-c');
      const result = h.client.invoke('dev-b', { channel: 'device-link:unsubscribe', args: ['sessions'] });
      const outcome = result.catch((error: DeviceLinkError) => error.code);
      const request = h.current().sent.filter(e => e.kind === 'invoke' && e.dst === 'dev-b').at(-1)!;
      const healthy = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] }, 120_000)
        .catch((error: unknown) => error);
      const healthyRequest = h.current().sent.filter(e => e.kind === 'invoke' && e.dst === 'dev-c').at(-1)!;
      const reset = vi.fn();
      h.client.onPeerTransportReset(reset);
      const before = h.current().sent.length;
      now += monotonicAdvance;
      wallNow += wallAdvance;
      await establishInboundReliableLink(h, 'resumed-stream');
      const replay = h.current().sent.slice(before).filter(e => e.id === request.id);
      expect(replay.length).toBeGreaterThan(0);
      expect(replay.every(e => isTransportSkipPayload(JSON.parse(parseTransportPayload(e.payload)!.data)))).toBe(true);
      expect(await outcome).toBe('INVOKE_TIMEOUT');
      encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: healthyRequest.id,
        payload: { ok: true, result: ['healthy'] },
      }, 'healthy-stream', 1).forEach(frame => h.current().push(frame));
      await expect(healthy).resolves.toMatchObject({ result: ['healthy'] });
      expect(reset).not.toHaveBeenCalled();
      expect(h.sockets).toHaveLength(1);
      expect(h.current().closed).toBeNull();
    } finally { h.client.stop(); clock.mockRestore(); wallClock.mockRestore(); }
  });

  it('bounds recovery stage logs, measures with monotonic time and records a fresh outbound handshake', async () => {
    const debug = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 },
      logger: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    let now = 100;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    try {
      h.client.start(); await tick(); h.current().ack();
      const open = h.client.openLink('dev-b', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' });
      const sent = h.current().sent.find(env => env.kind === 'link-open')!;
      now += 25;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', src: 'dev-b', id: sent.id,
        payload: { appVersion: '1', allowlistHash: 'h', transportStreamId: 'trace-stream',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT] } });
      await open;
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('stage=link-accept-received elapsedMs=25.0'));
      for (let seq = 1; seq <= 32; seq++) {
        encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
          payload: { channel: 'maker:event', payload: { text: 'PRIVATE-PAYLOAD' } },
        }, 'trace-stream', seq).forEach(frame => h.current().push(frame));
      }
      await tick();
      expect(debug.mock.calls.filter(([line]) => String(line).includes('stage=ack-sent'))).toHaveLength(8);
      expect(debug.mock.calls.flat().join(' ')).not.toContain('PRIVATE-PAYLOAD');
      const count = debug.mock.calls.length;
      now += 30_001;
      h.client.sendInvokeResult('dev-b', 'after-trace-expiry', { ok: true, result: 'done' });
      expect(debug.mock.calls).toHaveLength(count);
    } finally { h.client.stop(); clock.mockRestore(); }
  });

  it('慢可靠业务 handler 不阻塞 pong，避免把本地处理拥塞误判成断网', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 8,
        pongMissLimit: 1,
      },
    });
    h.client.start();
    await tick();
    const ws = h.current();
    const originalSend = ws.send.bind(ws);
    ws.send = (data: string) => {
      originalSend(data);
      const env = JSON.parse(data) as Envelope;
      if (env.kind === 'ping') ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
    };
    ws.ack();
    await establishInboundReliableLink(h, 'slow-stream');

    let release: (() => void) | undefined;
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        __cindyDeviceLinkTransport: { version: 1, streamId: 'slow-stream', seq: 1 },
        data: JSON.stringify({ channel: 'maker:event', payload: { text: 'slow' } }),
      },
    });
    await tick();
    expect(release).toBeTypeOf('function');

    await tick(40);

    expect(ws.terminated).toBe(false);
    expect(h.client.getStatus()).toBe('online');
    release?.();
    await tick();
    h.client.stop();
  });

  it('可靠 invoke 超时后用同一 seq 发送 skip，避免后续消息永久卡在缺口', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000, requestTimeoutMs: 20 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' }, 100);
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    const invoke = h.client.invoke('dev-b', { channel: 'maker:slow', args: [] }, 20);
    await expect(invoke).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    const reliableFrames = h.current().sent.filter((e) => e.kind === 'invoke');
    expect(reliableFrames.length).toBeGreaterThanOrEqual(2);
    const first = parseTransportPayload(reliableFrames[0].payload)!;
    const skip = parseTransportPayload(reliableFrames.at(-1)!.payload)!;
    expect(skip.meta.seq).toBe(first.meta.seq);
    expect(JSON.parse(skip.data)).toMatchObject({ __cindyDeviceLinkTransportSkip: true });
    h.client.stop();
  });

  it('可靠消息重试耗尽后主动重连，并在新 link 上重放同一 seq（用不可丢弃的 invoke-result 验证；队头 push 重连时作为可丢弃前缀被放弃）', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const firstOpen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const firstOpenFrame = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: firstOpenFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await firstOpen;

    const firstSocket = h.current();
    h.client.sendInvokeResult('dev-b', 'replay-me', { ok: true, result: [] });
    const firstReliable = firstSocket.sent.find((env) => (
      env.kind === 'invoke-result' && parseTransportPayload(env.payload)
    ))!;
    const firstMeta = parseTransportPayload(firstReliable.payload)!.meta;

    await vi.waitFor(() => expect(firstSocket.terminated).toBe(true));
    await vi.waitFor(() => expect(h.sockets.length).toBe(2));
    h.current().ack();

    const secondOpen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const secondOpenFrame = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: secondOpenFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await secondOpen;

    const replays = h.current().sent.filter((env) => (
      env.kind === 'invoke-result' && parseTransportPayload(env.payload)
    ));
    expect(replays).toHaveLength(1);
    const replay = replays[0];
    expect(parseTransportPayload(replay.payload)?.meta).toMatchObject({
      streamId: firstMeta.streamId,
      seq: firstMeta.seq,
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: firstMeta.streamId, ackSeq: firstMeta.seq },
      },
    });
    h.client.stop();
  });

  describe.each([false, true])('confirmed peer redial, restarted=%s', restarted => it.each([
    'idle', 'page', 'list', 'writing', 'mixed', 'subscription', 'status', 'queued', 'custom',
    'missing stream', 'result during recovery', 'ack during recovery',
    'direct', 'newer link', 'closed', 'denied', 'stale', 'inbound', 'close after', 'deny after', 'write after',
  ] as const)('isolates a confirmed peer redial from other links and pending writes (%s)', async mode => {
    let permitted = true;
    const h = makeHarness({ reliablePeerTransport: () => true, transportAllowed: () => permitted,
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 60_000 } });
    const reset = vi.fn();
    h.client.onPeerTransportReset(reset);
    h.client.start();
    try {
      await tick();
      const socket = h.current();
      socket.ack();
      const openPeer = async (stream = 'remote-stream') => {
        const opening = h.client.openLink('dev-b', { controllerName: 'Mobile', protocolVersion: 1, appVersion: '1' });
        const frame = socket.sent.filter(env => env.kind === 'link-open').at(-1)!;
        socket.push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: frame.id, src: 'dev-b', payload: {
          appVersion: 'desktop', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: mode === 'missing stream' && (!restarted || stream === 'restarted-stream') ? undefined : stream,
          transportBaseSeq: 1,
        } });
        await opening;
      };
      if (mode === 'inbound') await establishInboundReliableLink(h, 'remote-stream');
      else await openPeer();
      const read = mode === 'list' ? 'local-db:sessions:list' : mode === 'subscription' ? 'device-link:subscribe'
        : mode === 'status' ? 'local-db:sessions:get' : mode === 'page' || mode === 'mixed' ? 'local-db:messages:view' : undefined;
      if (read) {
        void h.client.invoke('dev-b', { channel: read, args: ['current', { limit: 50 }] }).catch(() => {});
        await tick();
        expect(h.client.hasPendingRequestsTo('dev-b')).toBe(true);
      }
      const channel = mode === 'custom' ? 'custom:mutate' : 'maker:send-message';
      let release: (() => void) | undefined;
      const barrier = mode === 'queued' ? new Promise<void>(resolve => { release = resolve; }) : undefined;
      const write = () => h.client.invoke('dev-b', { channel, args: ['current', 'hi'] }, undefined,
        barrier ? { preSendAsync: () => barrier } : undefined).catch((err: unknown) => err);
      let result: ReturnType<typeof write> | undefined;
      if (mode === 'writing' || mode === 'mixed' || mode === 'custom' || mode === 'queued'
        || mode === 'missing stream' || mode === 'result during recovery' || mode === 'ack during recovery') {
        result = write();
        await tick();
        if (mode !== 'queued') expect(h.client.hasPendingRequestsTo('dev-b')).toBe(true);
      }
      if (mode === 'closed') h.client.closeLink('dev-b', 'user');
      if (mode === 'denied') permitted = false;
      if (mode === 'stale') h.client.stop();
      expect(socket.prepareRedial?.('dev-other')).toBeUndefined();
      const recover = socket.prepareRedial?.('dev-b');
      if (mode.endsWith('after') || mode === 'direct' || mode === 'newer link') expect(recover).toBeTypeOf('function');
      if (mode === 'close after') h.client.closeLink('dev-b', 'user');
      if (mode === 'deny after') permitted = false;
      if (mode === 'direct') {
        h.client.attachDirectPath('dev-b', { send: () => {}, close: () => {} });
        expect(h.client.getPeerPath('dev-b')).toBe('direct');
      }
      if (mode === 'newer link') await openPeer();
      if (mode === 'write after') {
        result = write();
        await tick();
      }
      const sent = socket.sent.length;
      const invokes = (from: number) => socket.sent.slice(from).filter(e => e.kind === 'invoke' && e.dst === 'dev-b')
        .map(e => {
          const p = parseTransportPayload(e.payload)!;
          return { id: e.id, stream: p.meta.streamId, seq: p.meta.seq, body: JSON.parse(p.data) };
        });
      const written = invokes(0).find(e => e.body.channel === channel);
      if (result) expect(!!written).toBe(mode !== 'queued');
      recover?.();
      const allowed = mode === 'idle' || !!read || !!result;
      expect(reset).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) expect(reset).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-b', reason: 'peer-redial' }));
      expect(socket.sent.length).toBe(sent);
      if (allowed) {
        expect(h.client.needsLinkRecovery('dev-b')).toBe(true);
        let settled = false;
        void result?.then(() => { settled = true; });
        (h.client as unknown as { retryPending(dst: string, opts: { ignoreInterval: boolean }): void })
          .retryPending('dev-b', { ignoreInterval: true });
        await tick();
        if (written) expect(invokes(sent).some(e => e.seq === written.seq)).toBe(false);
        expect(settled).toBe(false);
        const answer = (stream: string) => encodeReliableFrames({
          v: PROTOCOL_VERSION, kind: 'invoke-result', id: written!.id, src: 'dev-b', payload: { ok: true, result: 'accepted' },
        }, stream, 1).forEach(frame => socket.push(frame));
        if (mode === 'result during recovery') {
          answer('remote-stream');
          await expect(result).resolves.toMatchObject({ ok: true, result: 'accepted' });
        }
        if (mode === 'ack during recovery') {
          socket.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
            channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: written!.stream, ackSeq: written!.seq },
          } });
          expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
        }
        const nextStream = restarted ? 'restarted-stream' : 'remote-stream';
        await openPeer(nextStream);
        const unknown = restarted || mode === 'missing stream';
        if (written && unknown && mode !== 'result during recovery' && mode !== 'ack during recovery') {
          expect(invokes(sent).some(e => e.body.channel === channel)).toBe(false);
          await expect(result).resolves.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
        }
        release?.();
        await tick();
        const resumed = invokes(sent);
        if (mode === 'result during recovery' || mode === 'ack during recovery') {
          expect(resumed.some(e => e.body.channel === channel)).toBe(false);
          if (mode === 'ack during recovery') {
            expect(settled).toBe(false);
            answer(nextStream);
          }
          await expect(result).resolves.toMatchObject({ ok: true, result: 'accepted' });
        } else if (written && !unknown) {
          expect(settled).toBe(false);
          expect(resumed.filter(e => e.seq === written.seq)).toEqual([written]);
          answer(nextStream);
          await expect(result).resolves.toMatchObject({ ok: true, result: 'accepted' });
        } else if (written) {
          const replacements = resumed.filter(e => e.seq === written.seq);
          if (read) {
            expect(replacements).toHaveLength(1);
            expect(isTransportSkipPayload(replacements[0]!.body)).toBe(true);
          } else {
            expect(replacements).toHaveLength(0);
            expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
          }
          expect(invokes(0).filter(e => e.body.channel === channel)).toHaveLength(1);
        }
        if (read) expect(resumed.some(e => e.body.channel === read)).toBe(true);
        if (mode === 'queued') expect(invokes(0).filter(e => e.body.channel === channel)).toHaveLength(1);
        expect(h.client.needsLinkRecovery('dev-b')).toBe(false);
      }
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); }
  }));

  it.each(['isolate-peer', 'isolate-outbound'] as const)('%s:出站 peer ACK 超时只复位该 peer,旧 Desktop 可用既有 link-open 恢复且邻居零感知', async (peerFailurePolicy) => {
    const h = makeHarness({
      peerFailurePolicy,
      timing: {
        pingIntervalMs: 60_000,
        requestTimeoutMs: 60_000,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    const resets: Array<{
      deviceId: string;
      reason: 'ack-timeout' | 'peer-redial';
      connectionEpoch: number;
      linkGeneration: number;
      seq: number;
    }> = [];
    h.client.onPeerTransportReset((change) => resets.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    const establishOutbound = async (deviceId: string, remoteStreamId: string): Promise<void> => {
      const opening = h.client.openLink(deviceId, {
        controllerName: 'Mobile',
        protocolVersion: 1,
        appVersion: '1',
      }, 1_000);
      const openFrame = h.current().sent
        .filter((env) => env.kind === 'link-open' && env.dst === deviceId)
        .at(-1)!;
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: openFrame.id,
        src: deviceId,
        payload: {
          appVersion: 'old-desktop',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: remoteStreamId,
          transportBaseSeq: 1,
        },
      });
      await opening;
    };

    await establishOutbound('peer-broken', 'old-desktop-broken-stream');
    await establishOutbound('peer-healthy', 'old-desktop-healthy-stream');
    const socket = h.current();
    const socketCount = h.sockets.length;

    const brokenRequest = h.client.invoke(
      'peer-broken',
      { channel: 'local-db:sessions:list', args: [10] },
      60_000,
    );
    void brokenRequest.catch(() => {});
    const brokenFrame = socket.sent
      .filter((env) => env.kind === 'invoke' && env.dst === 'peer-broken')
      .at(-1)!;
    const brokenMeta = parseTransportPayload(brokenFrame.payload)!.meta;

    const healthyRequest = h.client.invoke(
      'peer-healthy',
      { channel: 'local-db:sessions:list', args: [10] },
      60_000,
    );
    const healthyFrame = socket.sent
      .filter((env) => env.kind === 'invoke' && env.dst === 'peer-healthy')
      .at(-1)!;
    const healthyMeta = parseTransportPayload(healthyFrame.payload)!.meta;
    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'peer-healthy',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: {
          streamId: healthyMeta.streamId,
          ackSeq: healthyMeta.seq,
        },
      },
    });
    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: healthyFrame.id,
      src: 'peer-healthy',
      payload: { ok: true, result: ['healthy'] },
    });
    await expect(healthyRequest).resolves.toMatchObject({ ok: true, result: ['healthy'] });

    await vi.waitFor(() => expect(resets).toHaveLength(1));
    expect(resets[0]).toMatchObject({
      deviceId: 'peer-broken',
      reason: 'ack-timeout',
      connectionEpoch: h.client.getConnectionEpoch(),
      linkGeneration: expect.any(Number),
      seq: brokenMeta.seq,
    });
    expect(h.client.isLinkReady('peer-broken')).toBe(false);
    expect(h.client.isLinkReady('peer-healthy')).toBe(true);
    expect(socket.terminated).toBe(false);
    expect(socket.closed).toBeNull();
    expect(h.sockets).toHaveLength(socketCount);
    expect(socket.sent.some((env) => (
      env.kind === 'link-close'
      && env.dst === 'peer-broken'
    ))).toBe(false);

    const sentBeforeReopen = socket.sent.length;
    await establishOutbound('peer-broken', 'old-desktop-broken-stream');
    expect(h.client.isLinkReady('peer-broken')).toBe(true);
    expect(h.client.isLinkReady('peer-healthy')).toBe(true);
    expect(h.sockets).toHaveLength(socketCount);

    const replay = socket.sent.slice(sentBeforeReopen).find((env) => (
      env.kind === 'invoke'
      && env.dst === 'peer-broken'
      && parseTransportPayload(env.payload)?.meta.seq === brokenMeta.seq
    ));
    expect(replay).toBeDefined();
    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'peer-broken',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: {
          streamId: brokenMeta.streamId,
          ackSeq: brokenMeta.seq,
        },
      },
    });
    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: brokenFrame.id,
      src: 'peer-broken',
      payload: { ok: true, result: ['recovered'] },
    });
    await expect(brokenRequest).resolves.toMatchObject({ ok: true, result: ['recovered'] });
    h.client.stop();
  });

  it('recovers 80 outbound peers without interrupting healthy inbound controllers', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ peerFailurePolicy: 'isolate-outbound', timing: {
      pingIntervalMs: 600_000, requestTimeoutMs: 60_000,
      transportRetryIntervalMs: 5, transportMaxRetryAttempts: 2,
    } });
    const resets: string[] = [];
    h.client.onPeerTransportReset(({ deviceId }) => resets.push(deviceId));
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const socket = h.current();
      for (const controller of ['controller-a', 'controller-b']) {
        const linked = establishInboundReliableLink(h, `${controller}-stream`, 1, controller);
        await vi.advanceTimersByTimeAsync(0); await linked;
      }
      const open = async (deviceId: string) => {
        const linked = h.client.openLink(deviceId, { controllerName: 'Desktop', protocolVersion: 1, appVersion: '1' });
        const frame = socket.sent.at(-1)!;
        socket.push({ v: 1, kind: 'link-accept', src: deviceId, id: frame.id, payload: {
          appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: `${deviceId}-stream`,
        } });
        await linked;
      };
      const ids = Array.from({ length: 80 }, (_, i) => `executor-${i}`);
      for (const id of ids) await open(id);
      const send = socket.send.bind(socket);
      socket.send = text => {
        send(text);
        const env = JSON.parse(text) as Envelope;
        const meta = env.dst === 'controller-a' ? parseTransportPayload(env.payload)?.meta : undefined;
        if (meta) void Promise.resolve().then(() => socket.push({ v: 1, kind: 'push', src: 'controller-a', payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq },
        } }));
      };
      const requests = ids.map(id => h.client.invoke(id, { channel: 'maker:remote-agent:v1', args: [] }, 60_000));
      for (const request of requests) void request.catch(() => {});
      const healthy = h.client.invoke('controller-a', { channel: 'local-db:sessions:list', args: [] }, 60_000);
      void healthy.catch(() => {});
      await vi.advanceTimersByTimeAsync(100);
      const frames = ids.map(id => socket.sent.find(e => e.kind === 'invoke' && e.dst === id)!);
      const healthyFrame = socket.sent.find(e => e.kind === 'invoke' && e.dst === 'controller-a')!;
      expect(new Set(resets)).toEqual(new Set(ids));
      expect(resets).toHaveLength(80);
      expect(socket.terminated).toBe(false);
      expect(socket.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
      expect(h.client.isLinkReady('controller-a')).toBe(true);
      expect(h.client.isLinkReady('controller-b')).toBe(true);
      for (const [index, id] of ids.entries()) {
        const before = socket.sent.length;
        await open(id);
        const original = frames[index];
        const meta = parseTransportPayload(original.payload)!.meta;
        await vi.waitFor(() => expect(socket.sent.slice(before).some(e => e.id === original.id
          && parseTransportPayload(e.payload)?.meta.seq === meta.seq)).toBe(true), { interval: 1 });
        socket.push({ v: 1, kind: 'push', src: id, payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: meta.streamId, ackSeq: meta.seq } } });
        socket.push({ v: 1, kind: 'invoke-result', src: id, id: original.id, payload: { ok: true, result: id } });
      }
      await expect(Promise.all(requests)).resolves.toEqual(ids.map(id => ({ ok: true, result: id })));
      socket.push({ v: 1, kind: 'invoke-result', src: 'controller-a', id: healthyFrame.id, payload: { ok: true, result: 'healthy' } });
      await expect(healthy).resolves.toEqual({ ok: true, result: 'healthy' });
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('Agent-Net 下层可靠：仍在送数据的对端继续等确认，安静的对端只复位自己，不拆共享连接', async () => {
    const h = makeHarness({
      reliablePeerTransport: () => true,
      timing: {
        pingIntervalMs: 60_000,
        requestTimeoutMs: 60_000,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    const resets: string[] = [];
    h.client.onPeerTransportReset((change) => resets.push(change.deviceId));
    h.client.start();
    await tick();
    h.current().ack();

    const establishOutbound = async (deviceId: string, remoteStreamId: string): Promise<void> => {
      const opening = h.client.openLink(deviceId, { controllerName: 'Desktop', protocolVersion: 1, appVersion: '1' }, 1_000);
      const openFrame = h.current().sent.filter((env) => env.kind === 'link-open' && env.dst === deviceId).at(-1)!;
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: openFrame.id,
        src: deviceId,
        payload: {
          appVersion: 'desktop',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: remoteStreamId,
          transportBaseSeq: 1,
        },
      });
      await opening;
    };
    await establishOutbound('peer-busy', 'busy-stream');
    await establishOutbound('peer-silent', 'silent-stream');
    const socket = h.current();
    const socketCount = h.sockets.length;

    const busyRequest = h.client.invoke('peer-busy', { channel: 'local-db:sessions:list', args: [10] }, 60_000);
    void busyRequest.catch(() => {});
    const silentRequest = h.client.invoke('peer-silent', { channel: 'local-db:sessions:list', args: [10] }, 60_000);
    void silentRequest.catch(() => {});
    const busyFrame = socket.sent.filter((env) => env.kind === 'invoke' && env.dst === 'peer-busy').at(-1)!;
    const busyMeta = parseTransportPayload(busyFrame.payload)!.meta;

    const keepDelivering = setInterval(() => socket.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'peer-busy',
      payload: { channel: 'maker:event', payload: { sessionId: 'unit' } },
    }), 2);
    try {
      await vi.waitFor(() => expect(resets).toEqual(['peer-silent']));
      await tick(40);
    } finally {
      clearInterval(keepDelivering);
    }
    expect(resets).toEqual(['peer-silent']);
    expect(socket.terminated).toBe(false);
    expect(socket.closed).toBeNull();
    expect(h.sockets).toHaveLength(socketCount);
    expect(h.client.isLinkReady('peer-busy')).toBe(true);
    expect(h.client.isLinkReady('peer-silent')).toBe(false);

    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'peer-busy',
      payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: busyMeta.streamId, ackSeq: busyMeta.seq } },
    });
    socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: busyFrame.id, src: 'peer-busy', payload: { ok: true, result: ['late'] } });
    await expect(busyRequest).resolves.toMatchObject({ ok: true, result: ['late'] });
    h.client.stop();
  });

  it('Agent-Net 下层可靠：等入站链路确认时对端仍在送数据就再等，安静后复位这个对端', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const h = makeHarness({
      reliablePeerTransport: () => true,
      timing: { pingIntervalMs: 600_000, requestTimeoutMs: 600_000, transportRetryIntervalMs: 200, transportMaxRetryAttempts: 2,
        handshakeTimeoutMs: 1_000 },
    });
    try {
      const resets: string[] = [];
      h.client.onPeerTransportReset((change) => resets.push(change.deviceId));
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const capabilities = [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE];
      const openInbound = (id: string, streamId: string) => {
        const off = h.client.onFrame((env) => {
          if (env.kind === 'link-open' && env.id === id) h.client.sendLinkAccept('dev-b', id, { appVersion: '1', allowlistHash: 'hash' });
        });
        h.current().push({ v: PROTOCOL_VERSION, kind: 'link-open', id, src: 'dev-b', payload: {
          controllerName: 'Remote', protocolVersion: 1, appVersion: '1', capabilities, transportStreamId: streamId, transportBaseSeq: 1 } });
        off();
        return h.current().sent.filter((env) => env.kind === 'link-accept' && env.id === id).at(-1)!.payload as LinkAcceptPayload;
      };
      const accepted = openInbound('first-open', 'first-stream');
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: accepted.transportStreamId!, ackSeq: (accepted.transportBaseSeq ?? 1) - 1, linkRequestId: 'first-open' } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.client.isLinkReady('dev-b')).toBe(true);
      h.client.sendInvokeResult('dev-b', 'unacked-result', { ok: true, result: 'pending' });
      openInbound('second-open', 'second-stream');
      for (let second = 0; second < 30; second += 1) {
        h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: { channel: 'maker:event', payload: { second } } });
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(resets).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(resets).toEqual(['dev-b']);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each([16, 300 * 1024])('≥2 控制端共享同一被控端:停止 ACK 的 %i 字节响应只复位该 peer,邻居零感知', async (bytes) => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        requestTimeoutMs: 60_000,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    const inboundInvokes: Envelope[] = [];
    const resetDevices: string[] = [];
    h.client.onPeerTransportReset(({ deviceId }) => resetDevices.push(deviceId));
    h.client.onFrame((env) => {
      if (env.kind === 'invoke' && env.src === 'ctrl-healthy') inboundInvokes.push(env);
    });
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'silent-controller-stream', 1, 'ctrl-silent');
    await establishInboundReliableLink(h, 'healthy-controller-stream', 1, 'ctrl-healthy');
    const socket = h.current();
    const socketCount = h.sockets.length;

    h.client.sendInvokeResult('ctrl-silent', 'silent-req', { ok: true, result: 's'.repeat(bytes) });
    h.client.sendInvokeResult('ctrl-healthy', 'healthy-inflight', { ok: true, result: ['healthy'] });
    const healthyFrame = socket.sent
      .filter((env) => env.kind === 'invoke-result' && env.dst === 'ctrl-healthy')
      .at(-1)!;
    const healthyMeta = parseTransportPayload(healthyFrame.payload)!.meta;
    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'ctrl-healthy',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: {
          streamId: healthyMeta.streamId,
          ackSeq: healthyMeta.seq,
        },
      },
    });

    socket.push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'healthy-followup',
      src: 'ctrl-healthy',
      payload: { channel: 'local-db:sessions:list', args: [10] },
    }, 'healthy-controller-stream', 1)[0]);
    await tick();
    expect(inboundInvokes).toHaveLength(1);

    await vi.waitFor(() => {
      expect(socket.sent.some((env) => (
        env.kind === 'link-close'
        && env.dst === 'ctrl-silent'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ))).toBe(true);
    });
    expect(h.client.isLinkReady('ctrl-silent')).toBe(false);
    expect(resetDevices).toEqual(['ctrl-silent']);
    expect(h.client.isLinkReady('ctrl-healthy')).toBe(true);
    expect(socket.terminated).toBe(false);
    expect(socket.closed).toBeNull();
    expect(h.sockets).toHaveLength(socketCount);

    h.client.sendInvokeResult('ctrl-healthy', 'healthy-followup', { ok: true, result: ['followup'] });
    const followupFrame = socket.sent
      .filter((env) => env.kind === 'invoke-result' && env.id === 'healthy-followup')
      .at(-1)!;
    const followupMeta = parseTransportPayload(followupFrame.payload)!.meta;
    socket.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'ctrl-healthy',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: {
          streamId: followupMeta.streamId,
          ackSeq: followupMeta.seq,
        },
      },
    });
    expect(h.client.isLinkReady('ctrl-healthy')).toBe(true);
    expect(h.client.getReliableSendQueueDepth('ctrl-healthy')).toBe(0);
    h.client.stop();
  });

  it('redacts unknown channels from reliable timeout diagnostics', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 5, transportMaxRetryAttempts: 2 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const opened = establishInboundReliableLink(h, 'unknown-channel-stream');
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      h.client.sendPush('dev-b', 'private-user-content\nforged-log', { secret: 'private-body' });
      await vi.advanceTimersByTimeAsync(50);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('kind=push channel=unknown'));
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-user-content|forged-log|private-body/);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('入站 link 的可靠重试耗尽只重置该 peer link:relay 连接不拆,发 transport-timeout link-close,重开后 live 帧按原 seq 重放', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const initialOpen = establishInboundReliableLink(h, 'inbound-timeout-stream');
      await vi.advanceTimersByTimeAsync(0);
      await initialOpen;

      const firstSocket = h.current();
      h.client.sendPush('dev-b', 'maker:event', { drop: 'me' });
      h.client.sendInvokeResult('dev-b', 'keep-me', { ok: true, result: [] });
      const firstReliable = firstSocket.sent.find((env) => (
        env.kind === 'invoke-result' && parseTransportPayload(env.payload)
      ))!;
      const firstMeta = parseTransportPayload(firstReliable.payload)!.meta;

      await vi.advanceTimersByTimeAsync(50);
      expect(firstSocket.sent.some((env) => (
        env.kind === 'link-close'
        && env.dst === 'dev-b'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ))).toBe(true);
      expect(firstSocket.terminated).toBe(false);
      expect(firstSocket.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(
        /ACK timeout; resetting peer link .*dst=dev-b seq=1 kind=push channel=maker:event request=\S+ attempts=2 sent=true ageMs=\d+ pending=2\/\d+ ack=0 next=3 send=ready receive=true stream=.{8} remoteStream=inbound-/,
      ));

      const sentBefore = firstSocket.sent.length;
      const reopened = establishInboundReliableLink(h, 'inbound-timeout-stream');
      await vi.advanceTimersByTimeAsync(0);
      await reopened;
      const justReplayed = firstSocket.sent.slice(sentBefore).filter((env) => (
        env.kind === 'invoke-result' && parseTransportPayload(env.payload)
      ));
      if (justReplayed.length > 0) {
        const meta = parseTransportPayload(justReplayed[0].payload)!.meta;
        h.current().push({
          v: PROTOCOL_VERSION,
          kind: 'push',
          src: 'dev-b',
          payload: {
            channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
            payload: { streamId: meta.streamId, ackSeq: meta.seq },
          },
        });
      }
      const replayed = firstSocket.sent.slice(sentBefore);
      const replays = replayed.filter((env) => (
        env.kind === 'invoke-result' && parseTransportPayload(env.payload)
      ));
      expect(replays).toHaveLength(1);
      expect(parseTransportPayload(replays[0].payload)?.meta).toMatchObject({
        streamId: firstMeta.streamId,
        seq: firstMeta.seq,
      });
      expect(replayed.filter((env) => (
        env.kind === 'push'
        && parseTransportPayload(env.payload)
      ))).toHaveLength(0);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('多个对端同时沉默且期间没有任何对端入站:判定 relay 连接卡死并重连,而不是逐个复位 peer', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 3,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const openB = establishInboundReliableLink(h, 'stall-stream-b', 1, 'dev-b');
      const openC = establishInboundReliableLink(h, 'stall-stream-c', 1, 'dev-c');
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([openB, openC]);

      const firstSocket = h.current();
      h.client.sendInvokeResult('dev-b', 'stuck-b', { ok: true, result: [] });
      h.client.sendInvokeResult('dev-c', 'stuck-c', { ok: true, result: [] });

      await vi.advanceTimersByTimeAsync(100);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/relay connection looks stalled, forcing reconnect/));
      expect(firstSocket.terminated || firstSocket.closed !== null).toBe(true);
      expect(h.sockets.length).toBeGreaterThan(1);
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/resetting peer link/));
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('多 peer:一个对端沉默而另一对端仍有入站时只复位沉默 peer,relay 连接与健康 peer 零感知', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 3,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const openB = establishInboundReliableLink(h, 'quiet-stream-b', 1, 'dev-b');
      const openC = establishInboundReliableLink(h, 'healthy-stream-c', 1, 'dev-c');
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([openB, openC]);

      const socket = h.current();
      const ackLatestToC = () => {
        const latest = socket.sent.filter((env) => (
          env.kind === 'invoke-result' && env.dst === 'dev-c' && parseTransportPayload(env.payload)
        )).at(-1)!;
        const meta = parseTransportPayload(latest.payload)!.meta;
        socket.push({
          v: PROTOCOL_VERSION,
          kind: 'push',
          src: 'dev-c',
          payload: {
            channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
            payload: { streamId: meta.streamId, ackSeq: meta.seq },
          },
        });
      };
      h.client.sendInvokeResult('dev-b', 'sleeping-b', { ok: true, result: [] });
      h.client.sendInvokeResult('dev-c', 'answered-c', { ok: true, result: [] });
      await vi.advanceTimersByTimeAsync(1);
      ackLatestToC();
      await vi.advanceTimersByTimeAsync(1);
      h.client.sendInvokeResult('dev-c', 'answered-again-c', { ok: true, result: [] });
      await vi.advanceTimersByTimeAsync(1);
      ackLatestToC();

      await vi.advanceTimersByTimeAsync(100);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/resetting peer link .*dst=dev-b/));
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/relay connection looks stalled/));
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/dst=dev-c/));
      expect(socket.terminated).toBe(false);
      expect(socket.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
      const sentBefore = socket.sent.length;
      h.client.sendInvokeResult('dev-c', 'after-reset-c', { ok: true, result: [] });
      expect(socket.sent.slice(sentBefore).some((env) => (
        env.kind === 'invoke-result' && env.dst === 'dev-c' && parseTransportPayload(env.payload)
      ))).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('多 peer:两个对端同时沉默但第三个已就绪 peer 空闲时,不得连带断开它', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 3,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const opens = [
        establishInboundReliableLink(h, 'asleep-stream-b', 1, 'dev-b'),
        establishInboundReliableLink(h, 'asleep-stream-c', 1, 'dev-c'),
        establishInboundReliableLink(h, 'idle-stream-d', 1, 'dev-d'),
      ];
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(opens);

      const socket = h.current();
      h.client.sendInvokeResult('dev-b', 'asleep-b', { ok: true, result: [] });
      h.client.sendInvokeResult('dev-c', 'asleep-c', { ok: true, result: [] });

      await vi.advanceTimersByTimeAsync(100);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/resetting peer link .*dst=dev-b/));
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/resetting peer link .*dst=dev-c/));
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/relay connection looks stalled/));
      expect(socket.terminated).toBe(false);
      expect(socket.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
      const sentBefore = socket.sent.length;
      h.client.sendInvokeResult('dev-d', 'still-ready-d', { ok: true, result: [] });
      expect(socket.sent.slice(sentBefore).some((env) => (
        env.kind === 'invoke-result' && env.dst === 'dev-d' && parseTransportPayload(env.payload)
      ))).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('多 peer:两个可靠对端同时沉默但还有活动的旧版控制端时,不得连带断开它', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 3,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const opens = [
        establishInboundReliableLink(h, 'asleep-stream-b', 1, 'dev-b'),
        establishInboundReliableLink(h, 'asleep-stream-c', 1, 'dev-c'),
        establishInboundReliableLink(h, 'legacy-stream-e', 1, 'dev-e', []),
      ];
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(opens);

      const socket = h.current();
      h.client.sendInvokeResult('dev-b', 'asleep-b', { ok: true, result: [] });
      h.client.sendInvokeResult('dev-c', 'asleep-c', { ok: true, result: [] });

      await vi.advanceTimersByTimeAsync(100);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/resetting peer link .*dst=dev-b/));
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/resetting peer link .*dst=dev-c/));
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/relay connection looks stalled/));
      expect(socket.terminated).toBe(false);
      expect(socket.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
      const sentBefore = socket.sent.length;
      h.client.sendInvokeResult('dev-e', 'legacy-e', { ok: true, result: [] });
      expect(socket.sent.slice(sentBefore).some((env) => (
        env.kind === 'invoke-result' && env.dst === 'dev-e'
      ))).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('互控:出站 link-accept 不覆盖入站标记,重试耗尽仍走 peer 级重置不拆共享 relay', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
        requestTimeoutMs: 5_000,
      },
    });
    const onReset = vi.fn();
    h.client.onPeerTransportReset(onReset);
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'mutual-stream');

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.filter((e) => e.kind === 'link-open').at(-1)!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'mutual-host-stream',
      },
    });
    await open;

    const socket = h.current();
    h.client.sendInvokeResult('dev-b', 'mutual-replay', { ok: true, result: [] });
    await vi.waitFor(() => {
      expect(socket.sent.some((env) => (
        env.kind === 'link-close'
        && env.dst === 'dev-b'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ))).toBe(true);
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'dev-b', reason: 'ack-timeout',
    }));
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    expect(socket.terminated).toBe(false);
    expect(h.sockets).toHaveLength(1);
    h.client.stop();
  });

  it('已排期的通知重试在本地永久 closeLink 后被撤销,不补发迟到的 transport-timeout', async () => {
    vi.useFakeTimers();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 20,
        transportMaxRetryAttempts: 2,
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();
      const linked = establishInboundReliableLink(h, 'late-notify-local-close');
      await vi.advanceTimersByTimeAsync(1);
      await linked;

      const socket = h.current();
      h.client.sendInvokeResult('dev-b', 'late-1', { ok: true, result: [] });

      const originalSend = socket.send.bind(socket);
      let blockedCloses = 0;
      socket.send = (data: string) => {
        const env = JSON.parse(data) as Envelope;
        if (env.kind === 'link-close') {
          blockedCloses += 1;
          throw new Error('simulated backpressure');
        }
        originalSend(data);
      };
      await vi.waitFor(() => expect(blockedCloses).toBeGreaterThanOrEqual(1));

      socket.send = originalSend;
      h.client.closeLink('dev-b', 'user');
      const sentBefore = socket.sent.length;

      await vi.advanceTimersByTimeAsync(100);
      const lateTimeouts = socket.sent.slice(sentBefore).filter((env) => (
        env.kind === 'link-close'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ));
      expect(lateTimeouts).toHaveLength(0);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('收到对端永久 link-close 后,迟到的通知重试回调复验状态后终止,不补发 transport-timeout', async () => {
    vi.useFakeTimers();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 20,
        transportMaxRetryAttempts: 3,
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();
      const linked = establishInboundReliableLink(h, 'late-notify-peer-close');
      await vi.advanceTimersByTimeAsync(1);
      await linked;

      const socket = h.current();
      h.client.sendInvokeResult('dev-b', 'late-2', { ok: true, result: [] });

      const originalSend = socket.send.bind(socket);
      let blockedCloses = 0;
      socket.send = (data: string) => {
        const env = JSON.parse(data) as Envelope;
        if (env.kind === 'link-close') {
          blockedCloses += 1;
          throw new Error('simulated backpressure');
        }
        originalSend(data);
      };
      await vi.waitFor(() => expect(blockedCloses).toBeGreaterThanOrEqual(1));

      socket.send = originalSend;
      socket.push({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'dev-b',
        payload: { reason: 'user' },
      });
      await vi.advanceTimersByTimeAsync(1);
      const sentBefore = socket.sent.length;

      await vi.advanceTimersByTimeAsync(150);
      const lateTimeouts = socket.sent.slice(sentBefore).filter((env) => (
        env.kind === 'link-close'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ));
      expect(lateTimeouts).toHaveLength(0);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('入站方向被永久关闭后,出站重试耗尽不得再发 transport-timeout(不诱使对端重开用户已关闭的方向)', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
        requestTimeoutMs: 5_000,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'perm-close-stream');

    const firstSocket = h.current();
    firstSocket.push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'user' },
    });
    await tick();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = firstSocket.sent.filter((e) => e.kind === 'link-open').at(-1)!;
    firstSocket.push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'perm-close-host-stream',
      },
    });
    await open;
    h.client.sendInvokeResult('dev-b', 'after-perm-close', { ok: true, result: [] });

    await vi.waitFor(() => expect(firstSocket.terminated).toBe(true));
    expect(firstSocket.sent.some((env) => (
      env.kind === 'link-close'
      && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
    ))).toBe(false);
    h.client.stop();
  });

  it.each(['legacy', 'isolate-outbound'] as const)('%s:旧控制端(未声明 transport-timeout-close-v1)重试耗尽回退整连接重连,不发新 reason', async (peerFailurePolicy) => {
    const h = makeHarness({
      peerFailurePolicy,
      timing: {
        pingIntervalMs: 1_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(
      h,
      'legacy-stream',
      1,
      'dev-b',
      [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
    );

    const firstSocket = h.current();
    h.client.sendInvokeResult('dev-b', 'legacy-replay', { ok: true, result: [] });

    await vi.waitFor(() => expect(firstSocket.terminated).toBe(true));
    await vi.waitFor(() => expect(h.sockets.length).toBe(2));
    expect(firstSocket.sent.some((env) => env.kind === 'link-close')).toBe(false);
    h.client.stop();
  });

  it.each(['confirmed', 'no-ack', 'revoked'] as const)('handles a crossed timeout while awaiting link confirmation (%s)', async outcome => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000 } });
    const peer = 'dev-b';
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      const resets = vi.fn();
      const reads = vi.fn();
      h.client.onPeerTransportReset(resets);
      h.client.onFrame(env => {
        if (env.kind === 'link-open' && env.id) {
          h.client.sendLinkAccept(peer, env.id, { appVersion: '1', allowlistHash: 'test' });
        }
        if (env.kind === 'invoke') reads(env.id);
      });
      ws.push({ v: PROTOCOL_VERSION, kind: 'link-open', src: peer, id: 'new-open', payload: {
        controllerName: 'peer', protocolVersion: 1, appVersion: '1', transportStreamId: 'peer-stream',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
      } });
      await vi.advanceTimersByTimeAsync(1);
      const accept = ws.sent.find(env => env.kind === 'link-accept')!.payload as LinkAcceptPayload;
      const confirm = (linkRequestId: string) => ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: peer,
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: accept.transportStreamId, ackSeq: 0, linkRequestId } } });
      ws.push({ v: PROTOCOL_VERSION, kind: 'link-close', src: peer, payload: { reason: 'transport-timeout' } });
      const [read] = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'history', src: peer,
        payload: { channel: 'local-db:history:query', args: [] } }, 'peer-stream', 1);
      confirm('old-open');
      ws.push(read!);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.client.isLinkReady(peer)).toBe(false);
      expect(reads).not.toHaveBeenCalled();
      if (outcome === 'no-ack') {
        await vi.advanceTimersByTimeAsync(30_001);
        expect(resets).toHaveBeenCalledTimes(1);
      } else if (outcome === 'revoked') {
        ws.push({ v: PROTOCOL_VERSION, kind: 'link-close', src: peer, payload: { reason: 'revoked' } });
      }
      confirm('new-open');
      ws.push(read!);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.client.isLinkReady(peer)).toBe(outcome === 'confirmed');
      expect(reads.mock.calls).toEqual(outcome === 'confirmed' ? [['history']] : []);
      expect(h.sockets).toHaveLength(1);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('transport-timeout 通知首发失败后按退避重发;对端重开后仍同 seq 续传', async () => {
    vi.useFakeTimers();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const initialOpen = establishInboundReliableLink(h, 'notify-retry-stream');
      await vi.advanceTimersByTimeAsync(0);
      await initialOpen;

      const firstSocket = h.current();
      h.client.sendInvokeResult('dev-b', 'keep-me-2', { ok: true, result: [] });
      const firstReliable = firstSocket.sent.find((env) => (
        env.kind === 'invoke-result' && parseTransportPayload(env.payload)
      ))!;
      const firstMeta = parseTransportPayload(firstReliable.payload)!.meta;

      const originalSend = firstSocket.send.bind(firstSocket);
      let failedOnce = false;
      firstSocket.send = (data: string) => {
        const env = JSON.parse(data) as Envelope;
        if (env.kind === 'link-close' && !failedOnce) {
          failedOnce = true;
          throw new Error('simulated send backpressure');
        }
        originalSend(data);
      };

      await vi.advanceTimersByTimeAsync(100);
      expect(failedOnce).toBe(true);
      expect(firstSocket.sent.some((env) => (
        env.kind === 'link-close'
        && env.dst === 'dev-b'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ))).toBe(true);
      expect(firstSocket.terminated).toBe(false);
      expect(h.sockets).toHaveLength(1);

      const sentBefore = firstSocket.sent.length;
      const reopen = establishInboundReliableLink(h, 'notify-retry-stream');
      await vi.advanceTimersByTimeAsync(0);
      await reopen;
      const replays = firstSocket.sent.slice(sentBefore).filter((env) => (
        env.kind === 'invoke-result' && parseTransportPayload(env.payload)
      ));
      expect(replays).toHaveLength(1);
      expect(parseTransportPayload(replays[0].payload)?.meta).toMatchObject({
        streamId: firstMeta.streamId,
        seq: firstMeta.seq,
      });
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('入站方向 closeLink 不拆共享可靠层:在途出站请求不被拒、后续发送不报 LINK_NOT_OPEN、回包照常送达', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000, transportRetryIntervalMs: 60_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'iso-mutual-stream');
    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'iso-mutual-host-stream',
      },
    });
    await open;

    const invokeResult = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] });
    let settled = false;
    void invokeResult.finally(() => { settled = true; });
    const invokeFrame = h.current().sent.find((env) => (
      env.kind === 'invoke' && parseTransportPayload(env.payload)
    ))!;

    h.client.closeLink('dev-b', 'revoked', 'inbound');
    await tick();
    expect(settled).toBe(false);
    expect(() => h.client.sendPush('dev-b', 'maker:event', { still: 'alive' })).not.toThrow();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: invokeFrame.id,
      src: 'dev-b',
      payload: { ok: true, result: [] },
    });
    await expect(invokeResult).resolves.toMatchObject({ ok: true });
    h.client.stop();
  });

  it('delivers denial and restoration to a real peer that discarded its reliable stream on revoke', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'host');
    const controller = makeRelayClient(relay, 'controller');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(0); });
    let allowed = true;
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') host.sendInvokeResult(env.src!, env.id!, allowed
        ? { ok: true, result: (env.payload as InvokePayload).channel === 'local-db:sessions:list' ? ['restored'] : null }
        : { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } });
    });
    try {
      host.start();
      controller.start();
      await pump();
      const open = controller.openLink('host', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' });
      await pump();
      await open;
      expect(controller.isLinkReady('host')).toBe(true);
      const subscribe = async () => {
        const reply = controller.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] });
        await pump();
        return reply;
      };
      await expect(subscribe()).resolves.toMatchObject({ ok: true });
      expect(relay.deliveredTo.get('controller')!.some(env => env.kind === 'invoke-result' && parseTransportPayload(env.payload))).toBe(true);
      allowed = false;
      host.closeLink('controller', 'revoked', 'inbound');
      await pump();
      expect(controller.isLinkReady('host')).toBe(false);
      const depth = host.getReliableSendQueueDepth('controller');
      await expect(subscribe()).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
      allowed = true;
      await expect(subscribe()).resolves.toMatchObject({ ok: true });
      expect(host.getReliableSendQueueDepth('controller')).toBe(depth);
      expect(relay.deliveredTo.get('host')!.filter(env => env.kind === 'link-open')).toHaveLength(1);
      await Promise.all([controller.openLink('host', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' }), pump()]);
      const read = controller.invoke('host', { channel: 'local-db:sessions:list', args: [] });
      await pump();
      await expect(read).resolves.toEqual({ ok: true, result: ['restored'] });
      await vi.advanceTimersByTimeAsync(200);
      await pump();
      expect(host.getReliableSendQueueDepth('controller')).toBe(0);
    } finally {
      host.stop();
      controller.stop();
      vi.useRealTimers();
    }
  });

  it('keeps mutual control recoverable from the authorized side after revocation', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'host');
    const controller = makeRelayClient(relay, 'controller');
    const payload = { controllerName: 'Test', protocolVersion: 1, appVersion: '1' };
    for (const client of [host, controller]) {
      client.onFrame(env => {
        if (env.kind === 'link-open') client.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke') client.sendInvokeResult(env.src!, env.id!, { ok: true, result: ['reverse'] });
      });
    }
    try {
      host.start();
      controller.start();
      await relay.settle();
      await Promise.all([controller.openLink('host', payload), relay.settle()]);
      await Promise.all([host.openLink('controller', payload), relay.settle()]);
      host.closeLink('controller', 'revoked', 'inbound');
      await relay.settle();
      await Promise.all([host.openLink('controller', payload), relay.settle()]);
      const result = host.invoke('controller', { channel: 'local-db:sessions:list', args: [] });
      await relay.settle();
      await expect(result).resolves.toEqual({ ok: true, result: ['reverse'] });
      expect(relay.deliveredTo.get('host')!.filter(env => env.kind === 'link-open')).toHaveLength(1);
    } finally {
      host.stop();
      controller.stop();
    }
  });

  it('accepts only a matching unlinked sessions reply from an older peer still using reliable frames', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 } });
    h.client.start();
    try {
      await tick();
      h.current().ack();
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'host', payload: { reason: 'revoked' } });
      const reply = (src: string, id: string, payload: unknown) => {
        h.current().push(encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', id, src, payload }, 'old-stream', 1)[0]!);
      };
      for (const result of [
        { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } },
        { ok: true, result: { ok: true } },
        { ok: false, error: { code: 'NOT_CONNECTED', message: '[NOT_CONNECTED] no current Device Link subscription route' } },
      ]) {
        const pending = h.client.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })
          .catch(error => ({ error }));
        const id = h.current().sent.filter(env => env.kind === 'invoke').at(-1)!.id!;
        reply('other', id, { ok: true, result: { ok: true } });
        reply('host', 'unrelated', { ok: true, result: { ok: true } });
        reply('host', id, makeTransportSkipPayload());
        reply('host', id, { ok: true, result: [] });
        reply('host', id, { ok: false, error: { code: 'ACCESS_REVOKED' } });
        expect(h.client.hasPendingRequestsTo('host')).toBe(true);
        reply('host', id, { ok: false, error: { code: 'NOT_CONNECTED', message: 'offline' } });
        expect(h.client.hasPendingRequestsTo('host')).toBe(true);
        reply('host', id, result);
        expect(h.client.hasPendingRequestsTo('host')).toBe(false);
        await expect(pending).resolves.toEqual(result);
      }
      const read = h.client.invoke('host', { channel: 'local-db:sessions:list', args: [] }).catch(error => ({ error }));
      const id = h.current().sent.filter(env => env.kind === 'invoke').at(-1)!.id!;
      reply('host', id, { ok: true, result: { ok: true } });
      expect(h.client.hasPendingRequestsTo('host')).toBe(true);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id, src: 'host', payload: { ok: true, result: [] } });
      await expect(read).resolves.toMatchObject({ ok: true, result: [] });
      expect(h.client.isLinkReady('host')).toBe(false);
      expect(h.current().sent.some(env => parseTransportAck(env))).toBe(false);
    } finally {
      h.client.stop();
    }
  });

  it.each(['inbound', 'mutual', 'down'])('answers unlinked subscriptions without growing the reliable queue after revocation (%s)', async mode => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 } });
    h.client.start();
    try {
      await tick();
      h.current().ack();
      await establishInboundReliableLink(h, 'revoked-stream');
      if (mode === 'mutual') {
        const open = h.client.openLink('dev-b', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' });
        const frame = h.current().sent.find(env => env.kind === 'link-open')!;
        h.current().push({
          v: PROTOCOL_VERSION, kind: 'link-accept', id: frame.id, src: 'dev-b',
          payload: { appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'revoked-stream' },
        });
        await open;
      }
      h.client.closeLink('dev-b', 'revoked', 'inbound');
      if (mode === 'down') {
        h.current().push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'dev-b', payload: { reason: 'transport-timeout' } });
        expect(h.client.isLinkReady('dev-b')).toBe(false);
      }
      const reverse = mode === 'mutual'
        ? h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] }).catch(error => ({ error }))
        : null;
      const reverseFrame = h.current().sent.find(env => env.kind === 'invoke');
      const denied = { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } } as const;
      const subscribe = (id: string) => h.current().push({
        v: PROTOCOL_VERSION, kind: 'invoke', id, src: 'dev-b',
        payload: { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] },
      });
      h.client.onFrame(env => {
        if (env.kind !== 'invoke') return;
        h.client.sendInvokeResult('dev-b', env.id!, env.id === 'restored' ? { ok: true, result: null } : denied,
          { isAuthorized: () => env.id !== 'dropped' });
      });
      const before = h.client.getReliableSendQueueDepth('dev-b');
      const start = performance.now();
      const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow');
      try {
        for (let i = 0; i <= MAX_TRANSPORT_PENDING_MESSAGES; i++) {
          if (i % 32 === 0) await tick();
          clock.mockReturnValue(start + (i + 1) * 25);
          subscribe('denied-' + i);
        }
        subscribe('dropped');
        subscribe('restored');
      } finally {
        clock.mockRestore();
      }
      await tick();
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(before);
      const replies = h.current().sent.filter(env => env.kind === 'invoke-result');
      expect(replies.filter(env => (env.payload as InvokeResultPayload).ok === false)).toHaveLength(MAX_TRANSPORT_PENDING_MESSAGES + 1);
      expect(replies.some(env => env.id === 'dropped')).toBe(false);
      expect(replies.at(-1)).toMatchObject({ id: 'restored', payload: { ok: true } });
      if (reverse) {
        expect(before).toBe(1);
        h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: reverseFrame!.id, src: 'dev-b', payload: { ok: true, result: [] } });
        await expect(reverse).resolves.toMatchObject({ ok: true });
      }
    } finally {
      h.client.stop();
    }
  });

  it('入站方向撤权(closeLink inbound)不封死仍存续的主动控制:transport-timeout 照常交 app 层触发重建', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'revoke-mutual-stream');
    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'revoke-mutual-host-stream',
      },
    });
    await open;

    h.client.closeLink('dev-b', 'revoked', 'inbound');

    const seenFrames: Envelope[] = [];
    const off = h.client.onFrame((env) => {
      seenFrames.push(env);
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();
    expect(seenFrames.filter((env) => env.kind === 'link-close')).toHaveLength(1);
    off();
    h.client.stop();
  });

  it('入站撤权取消待确认超时,同时保留此前已就绪的出站控制方向', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 5,
        transportMaxRetryAttempts: 2,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const outboundOpen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const outboundFrame = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: outboundFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'outbound-remote-stream',
      },
    });
    await outboundOpen;

    const inboundId = 'inbound-confirmation-revoke';
    const off = h.client.onFrame((env) => {
      if (env.kind !== 'link-open' || env.id !== inboundId || !env.src) return;
      h.client.sendLinkAccept(env.src, env.id, {
        appVersion: '1',
        allowlistHash: 'hash',
      });
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: inboundId,
      src: 'dev-b',
      payload: {
        controllerName: 'Remote',
        protocolVersion: 1,
        appVersion: '1',
        capabilities: [
          DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
          DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
          DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
        ],
        transportStreamId: 'inbound-remote-stream',
        transportBaseSeq: 1,
      },
    });
    await tick();
    off();

    const replacementId = 'inbound-confirmation-revoke-replacement';
    const offReplacement = h.client.onFrame((env) => {
      if (env.kind !== 'link-open' || env.id !== replacementId || !env.src) return;
      h.client.sendLinkAccept(env.src, env.id, {
        appVersion: '1',
        allowlistHash: 'hash',
      });
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: replacementId,
      src: 'dev-b',
      payload: {
        controllerName: 'Remote',
        protocolVersion: 1,
        appVersion: '1',
        capabilities: [
          DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
          DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
          DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
        ],
        transportStreamId: 'inbound-remote-stream',
        transportBaseSeq: 1,
      },
    });
    await tick();
    offReplacement();

    const socket = h.current();
    h.client.closeLink('dev-b', 'revoked', 'inbound');
    await tick(30);

    expect(socket.terminated).toBe(false);
    expect(socket.sent.filter((env) => (
      env.kind === 'link-close'
      && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
    ))).toHaveLength(0);
    const internals = h.client as unknown as {
      peerTransport: Map<string, { sendPhase: string }>;
    };
    expect(internals.peerTransport.get('dev-b')?.sendPhase).toBe('ready');

    const depthBefore = h.client.getReliableSendQueueDepth('dev-b');
    expect(() => h.client.sendPush('dev-b', 'maker:event', { still: 'alive' })).not.toThrow();
    expect(h.client.getReliableSendQueueDepth('dev-b')).toBeGreaterThan(depthBefore);
    h.client.stop();
  }, 10_000);

  it('本地 closeLink 后迟到的 transport-timeout 被拦截:不交 app 层、不触发重建、不改变已关闭状态', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'closed-host-stream',
      },
    });
    await open;
    h.client.closeLink('dev-b', 'user');

    const seenFrames: Envelope[] = [];
    const off = h.client.onFrame((env) => {
      seenFrames.push(env);
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();

    expect(seenFrames.filter((env) => env.kind === 'link-close')).toHaveLength(0);
    expect(() => h.client.sendInvokeResult('dev-b', 'x', { ok: true, result: [] })).toThrow(
      expect.objectContaining({ code: 'LINK_NOT_OPEN' }),
    );
    off();
    h.client.stop();
  });

  it('控制端收到 transport-timeout link-close:瞬时重置而非永久关闭——在途请求不被拒,重开后同 seq 续传并可正常完成', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        requestTimeoutMs: 5_000,
        transportRetryIntervalMs: 60_000,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'host-stream',
      },
    });
    await open;

    const invokeResult = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] });
    let settled = false;
    void invokeResult.finally(() => { settled = true; });
    const invokeFrame = h.current().sent.find((env) => (
      env.kind === 'invoke' && parseTransportPayload(env.payload)
    ))!;
    const invokeMeta = parseTransportPayload(invokeFrame.payload)!.meta;

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();
    expect(settled).toBe(false);
    expect(() => h.client.sendPush('dev-b', 'maker:event', { queued: true })).not.toThrow();

    const sentBefore = h.current().sent.length;
    const reopen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const reopenFrame = h.current().sent.slice(sentBefore).find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: reopenFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'host-stream',
      },
    });
    await reopen;
    const replayedInvokes = h.current().sent.slice(sentBefore).filter((env) => (
      env.kind === 'invoke' && parseTransportPayload(env.payload)
    ));
    expect(replayedInvokes.length).toBeGreaterThanOrEqual(1);
    expect(parseTransportPayload(replayedInvokes[0].payload)?.meta).toMatchObject({
      streamId: invokeMeta.streamId,
      seq: invokeMeta.seq,
    });

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: invokeFrame.id,
      src: 'dev-b',
      payload: { ok: true, result: [] },
    });
    await expect(invokeResult).resolves.toMatchObject({ ok: true });
    h.client.stop();
  });

  it.each([
    { channel: 'local-db:sessions:list', args: [] },
    { channel: 'worktree:restore-status', args: ['session-1'] },
  ])('peer reset 后 $channel 立即返回 PEER_RESET，交给 host 做一次重开重试', async (request) => {
    const logs: unknown[][] = [];
    const h = makeHarness({
      peerResetReadRetry: true,
      logger: {
        debug: (...args) => logs.push(args),
        info: (...args) => logs.push(args),
        warn: (...args) => logs.push(args),
        error: (...args) => logs.push(args),
      },
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'read-reset-stream',
      },
    });
    await open;

    const invoke = h.client.invoke('dev-b', request);
    const sent = h.current().sent.find((env) => env.kind === 'invoke')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });

    await expect(invoke).rejects.toMatchObject({ code: 'PEER_RESET', inFlight: true });
    expect(h.current().sent.filter((env) => env.kind === 'invoke')).toHaveLength(1);
    expect(logs.flat().some((value) => (
      typeof value === 'string' && value.includes('peer-reset fast-fail read request')
    ))).toBe(true);
    expect(sent.id).toBeTruthy();
    h.client.stop();
  });

  it('对端显式关闭 link 时终止可靠 pending，不留到未来重放', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    const invoke = h.client.invoke('dev-b', { channel: 'maker:slow', args: [] }, 1_000);
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'user' },
    });

    await expect(invoke).rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });

    const listing = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] });
    const sentListing = h.current().sent.at(-1)!;
    expect(sentListing).toMatchObject({
      kind: 'invoke',
      dst: 'dev-b',
      payload: { channel: 'local-db:sessions:list', args: [null, null, { tagCatalog: 1 }] },
    });
    expect(parseTransportPayload(sentListing.payload)).toBeNull();
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: sentListing.id,
      src: 'dev-b',
      payload: { ok: true, result: ['session-after-peer-close'] },
    });
    await expect(listing).resolves.toMatchObject({
      ok: true,
      result: ['session-after-peer-close'],
    });
    h.client.stop();
  });

  it('relay 离线时本地显式 close 仍终止可靠 pending，不在重开后复活', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        reconnectBaseMs: 20,
        reconnectMaxMs: 20,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const sentOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    const invoke = h.client.invoke('dev-b', { channel: 'maker:slow', args: [] }, 1_000);
    const sentInvoke = h.current().sent.find((env) => env.kind === 'invoke')!;
    const originalSeq = parseTransportPayload(sentInvoke.payload)!.meta.seq;
    h.current().emit('close', 1006, 'network lost');
    h.client.closeLink('dev-b', 'user');

    await expect(invoke).rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.current().ack();
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'stale' })).toThrow(
      expect.objectContaining({ code: 'LINK_NOT_OPEN' }),
    );
    const reopen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const reopenFrame = h.current().sent.find((env) => env.kind === 'link-open')!;
    expect((reopenFrame.payload as { transportBaseSeq?: number }).transportBaseSeq).toBe(
      originalSeq + 1,
    );
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: reopenFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream-after-close',
      },
    });
    await reopen;
    expect(h.current().sent.some((env) => env.kind === 'invoke')).toBe(false);
    h.client.stop();
  });

  it('显式 close 后 listing invoke 回退 legacy，不要求重新打开 streaming link', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const sentOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;
    expect(h.client.isLinkReady('dev-b')).toBe(true);
    h.client.closeLink('dev-b', 'user');
    expect(h.client.isLinkReady('dev-b')).toBe(false);

    const sentBeforeBlockedInvoke = h.current().sent.length;
    const blockedInvoke = await h.client.invoke(
      'dev-b',
      { channel: 'maker:send', args: [] },
    ).catch((err: unknown) => err);
    expect(blockedInvoke).toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect((blockedInvoke as DeviceLinkError).inFlight).not.toBe(true);
    expect(h.current().sent).toHaveLength(sentBeforeBlockedInvoke);

    const listing = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] });
    const sentListing = h.current().sent.at(-1)!;
    expect(sentListing).toMatchObject({
      kind: 'invoke',
      dst: 'dev-b',
      payload: { channel: 'local-db:sessions:list', args: [null, null, { tagCatalog: 1 }] },
    });
    expect(parseTransportPayload(sentListing.payload)).toBeNull();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: sentListing.id,
      src: 'dev-b',
      payload: { ok: true, result: ['session-1'] },
    });
    await expect(listing).resolves.toMatchObject({ ok: true, result: ['session-1'] });
    h.client.stop();
  });

  it.each(['device-link:voice:dictionary:snapshot', PLUGIN_SYNC_CHANNEL, 'device-link:remote-control-consent'])('显式 close 后 %s push 仍走 unlinked legacy,不报 LINK_NOT_OPEN', async (channel) => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const sentOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;
    h.client.closeLink('dev-b', 'user');

    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'blocked' })).toThrow(
      expect.objectContaining({ code: 'LINK_NOT_OPEN' }),
    );
    const sentBefore = h.current().sent.length;
    expect(() => h.client.sendPush(
      'dev-b',
      channel,
      { ok: true, entries: [] },
    )).not.toThrow();
    const sent = h.current().sent.at(-1)!;
    expect(h.current().sent.length).toBeGreaterThan(sentBefore);
    expect(sent).toMatchObject({
      kind: 'push',
      dst: 'dev-b',
      payload: { channel },
    });
    expect(parseTransportPayload(sent.payload)).toBeNull();
    h.client.stop();
  });

  it('显式 close 后只放行已接收的 legacy listing invoke-result 回程', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'controller-stream');
    h.client.closeLink('dev-b', 'toggle-off');

    h.client.onFrame((env) => {
      if (
        env.kind !== 'invoke'
        || env.id !== 'listing-after-close'
        || env.src !== 'dev-b'
      ) return;
      h.client.sendInvokeResult(env.src, env.id, {
        ok: true,
        result: ['session-after-close'],
      });
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'listing-after-close',
      src: 'dev-b',
      payload: { channel: 'local-db:sessions:list', args: [] },
    });
    await tick();

    const response = h.current().sent.find((env) => (
      env.kind === 'invoke-result' && env.id === 'listing-after-close'
    ));
    expect(response).toMatchObject({
      kind: 'invoke-result',
      dst: 'dev-b',
      payload: { ok: true, result: ['session-after-close'] },
    });
    expect(parseTransportPayload(response?.payload)).toBeNull();
    expect(() => h.client.sendInvokeResult('dev-b', 'unknown-request', {
      ok: true,
      result: null,
    })).toThrow(expect.objectContaining({ code: 'LINK_NOT_OPEN' }));
    expect(() => h.client.sendInvokeResult('dev-b', 'listing-after-close', {
      ok: true,
      result: null,
    })).toThrow(expect.objectContaining({ code: 'LINK_NOT_OPEN' }));
    h.client.stop();
  });

  it('对端进程重启后按握手给出的 transportBaseSeq 接续，不等待已确认旧 seq', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    h.client.onFrame((env) => {
      if (env.kind !== 'link-open' || !env.src || !env.id) return;
      h.client.sendLinkAccept(env.src, env.id, {
        appVersion: '1',
        allowlistHash: 'hash',
      });
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'remote-restart-open',
      src: 'dev-b',
      payload: {
        controllerName: 'Remote',
        protocolVersion: 1,
        appVersion: '1',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'long-lived-stream',
        transportBaseSeq: 101,
      },
    });
    await tick();
    expect(h.current().sent).toContainEqual(expect.objectContaining({
      kind: 'link-accept',
      id: 'remote-restart-open',
      dst: 'dev-b',
    }));

    const received: string[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      received.push((env.payload as { payload: { text: string } }).payload.text);
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        __cindyDeviceLinkTransport: {
          version: 1,
          streamId: 'long-lived-stream',
          seq: 101,
        },
        data: JSON.stringify({
          channel: 'maker:event',
          payload: { text: 'after restart' },
        }),
      },
    });
    await tick();

    expect(received).toEqual(['after restart']);
    expect(h.current().sent.filter((env) => (
      env.kind === 'push'
      && (env.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL
    )).at(-1)).toMatchObject({
      payload: { payload: { ackSeq: 101 } },
    });
    h.client.stop();
  });

  it('先收到旧帧后，wrapper baseSeq 仍可推进重启后的接收基线', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'long-lived-stream');
    const received: string[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      received.push((env.payload as { payload: { text: string } }).payload.text);
    });
    const make = (seq: number, text: string, baseSeq?: number): Envelope => ({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        __cindyDeviceLinkTransport: {
          version: 1,
          streamId: 'long-lived-stream',
          seq,
          ...(baseSeq ? { baseSeq } : {}),
        },
        data: JSON.stringify({
          channel: 'maker:event',
          payload: { text },
        }),
      },
    });

    h.current().push(make(100, 'stale'));
    await tick();
    expect(received).toEqual([]);

    h.current().push(make(101, 'resumed', 101));
    await tick();
    expect(received).toEqual(['resumed']);
    expect(h.current().sent.filter((env) => (
      env.kind === 'push'
      && (env.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL
    )).at(-1)).toMatchObject({
      payload: { payload: { ackSeq: 101 } },
    });
    h.client.stop();
  });

  it('新 link 接受的 baseSeq 可跨过已失败但尚未交付的队头', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const streamId = 'failed-head-stream';
    await establishInboundReliableLink(h, streamId);
    let failedHeadAttempts = 0;
    const received: number[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      const seq = (env.payload as { payload: { seq: number } }).payload.seq;
      if (seq === 1) {
        failedHeadAttempts++;
        throw new Error('host rejected stale head');
      }
      received.push(seq);
    });

    h.current().push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: { channel: 'maker:event', payload: { seq: 1 } },
    }, streamId, 1)[0]);
    await tick();
    expect(failedHeadAttempts).toBe(1);

    await establishInboundReliableLink(h, streamId, 2);
    h.current().push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: { channel: 'maker:event', payload: { seq: 2 } },
    }, streamId, 2, 2)[0]);
    await tick();

    expect(failedHeadAttempts).toBe(1);
    expect(received).toEqual([2]);
    expect(h.current().sent.filter((env) => (
      env.kind === 'push'
      && (env.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL
    )).at(-1)).toMatchObject({
      payload: { payload: { ackSeq: 2 } },
    });
    h.client.stop();
  });

  it('迟到且已失配的 link-accept 不会重新打开显式关闭的可靠链路', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', {
      controllerName: 'Test',
      protocolVersion: 1,
      appVersion: '1',
    });
    const sentOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    const acceptedPayload = {
      appVersion: '1',
      allowlistHash: 'hash',
      capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      transportStreamId: 'remote-stream',
    };
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: acceptedPayload,
    });
    await open;
    h.current().bufferedAmount = 9 * 1024 * 1024;
    expect(() => h.client.closeLink('dev-b', 'user')).not.toThrow();
    h.current().bufferedAmount = 0;

    const received: string[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      received.push((env.payload as { payload: { text: string } }).payload.text);
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: acceptedPayload,
    });
    h.current().push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: { channel: 'maker:event', payload: { text: 'must stay closed' } },
    }, 'remote-stream', 1)[0]);
    await tick();

    expect(received).toEqual([]);
    h.client.stop();
  });

  it('显式关闭会取消仍在等待的 link-open，匹配的迟到 accept 也不能复活链路', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', {
      controllerName: 'Test',
      protocolVersion: 1,
      appVersion: '1',
    });
    const sentOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.client.closeLink('dev-b', 'user');
    await expect(open).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });

    const received: string[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      received.push((env.payload as { payload: { text: string } }).payload.text);
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    h.current().push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: { channel: 'maker:event', payload: { text: 'must stay closed' } },
    }, 'remote-stream', 1)[0]);
    await tick();

    expect(received).toEqual([]);
    h.client.stop();
  });

  it('对端在 link-open 等待期撤权会立即拒绝请求，不再挂到超时', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', {
      controllerName: 'Test',
      protocolVersion: 1,
      appVersion: '1',
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'revoked' },
    });

    await expect(open).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    h.client.stop();
  });

  it('显式 link-close 会丢弃旧 stream 尚未开始的排队帧', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'closing-stream');

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const received: number[] = [];
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      const seq = (env.payload as { payload: { seq: number } }).payload.seq;
      received.push(seq);
      if (seq === 1) return firstGate;
    });
    for (const seq of [1, 2]) {
      h.current().push(encodeReliableFrames({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: { channel: 'maker:event', payload: { seq } },
      }, 'closing-stream', seq)[0]);
    }
    await vi.waitFor(() => expect(received).toEqual([1]));
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'user' },
    });
    releaseFirst();
    await tick();

    expect(received).toEqual([1]);
    h.client.stop();
  });

  it('旧协议慢 handler 的串行队列有界，过载帧直接丢弃', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000 },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    let received = 0;
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      received++;
      if (received === 1) return firstGate;
    });
    for (let i = 0; i < 140; i++) {
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'legacy-peer',
        payload: { channel: 'maker:event', payload: { i } },
      });
    }
    await tick();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('under backpressure'));
    releaseFirst();
    await vi.waitFor(() => expect(received).toBe(128));
    h.client.stop();
  });

  it('旧连接永久挂起的 legacy handler 不会堵住重连后的新队列', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    let calls = 0;
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      calls++;
      if (calls === 1) return new Promise<never>(() => {});
    });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'legacy-peer',
      payload: { channel: 'maker:event', payload: { seq: 1 } },
    });
    await vi.waitFor(() => expect(calls).toBe(1));

    h.current().emit('close', 1006, 'network lost');
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.current().ack();
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'legacy-peer',
      payload: { channel: 'maker:event', payload: { seq: 2 } },
    });
    await vi.waitFor(() => expect(calls).toBe(2));
    h.client.stop();
  });

  it('初次发送遇到 WebSocket 背压不占用 seq，恢复后下一条仍从 seq=1 开始', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    const open = h.client.openLink('dev-b', { controllerName: 'Test', protocolVersion: 1, appVersion: '1' }, 100);
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    h.current().bufferedAmount = 9 * 1024 * 1024;
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'blocked' })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    h.current().bufferedAmount = 0;
    h.client.sendPush('dev-b', 'maker:event', { text: 'sent' });
    const sent = h.current().sent.filter((e) => e.kind === 'push' && e.dst === 'dev-b');
    expect(parseTransportPayload(sent.at(-1)!.payload)?.meta.seq).toBe(1);
    h.client.stop();
  });

  it('缓冲被未 ACK 的 push 占满时，invoke-result 丢弃整个可丢弃前缀，成为最早的 live seq', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'starved-stream');

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }

    expect(() =>
      h.client.sendInvokeResult('dev-b', 'probe-result', { ok: true, result: [] }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('to make room for invoke-result'),
    );
    const resultFrame = h.current().sent.find(
      (env) => env.kind === 'invoke-result' && env.id === 'probe-result',
    )!;
    const meta = parseTransportPayload(resultFrame.payload)!.meta;
    expect(meta.seq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);
    expect(meta.baseSeq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);
    h.client.stop();
  });

  it('建链即丢弃可丢弃前缀：离线期间堆积的 push 不分新旧都不重放，link-accept 的 baseSeq 直接跳过它们', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'stale-stream');

    h.client.sendPush('dev-b', 'maker:event', { text: 'stale-1' });
    h.client.sendPush('dev-b', 'maker:event', { text: 'stale-2' });
    h.client.sendPush('dev-b', 'maker:event', { text: 'stale-3' });

    h.current().emit('close', 1006, 'network lost');
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.current().ack();
    await tick();

    const before = h.current().sent.length;
    await establishInboundReliableLink(h, 'stale-stream-reopen');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('dropped 3 discardable pending frame(s)'),
    );
    const accept = h.current().sent.slice(before).find((env) => env.kind === 'link-accept')!;
    expect((accept.payload as { transportBaseSeq?: number }).transportBaseSeq).toBe(4);
    const replayedPushes = h.current().sent.slice(before).filter((env) =>
      env.kind === 'push' && env.dst === 'dev-b' && parseTransportPayload(env.payload) !== null,
    );
    expect(replayedPushes).toHaveLength(0);

    h.client.sendInvokeResult('dev-b', 'probe-result', { ok: true, result: [] });
    const resultFrame = h.current().sent.find(
      (env) => env.kind === 'invoke-result' && env.id === 'probe-result',
    )!;
    expect(parseTransportPayload(resultFrame.payload)!.meta.seq).toBe(4);
    h.client.stop();
  });

  it('缓冲被未 ACK 的 push 占满时，新 push latest-wins 驱逐最旧帧入队，不再 BACKPRESSURE', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'latest-wins-stream');

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }

    expect(() =>
      h.client.sendPush('dev-b', 'maker:event', { text: 'newest-1' }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('latest-wins push admission'),
    );
    const pushFrames = () => h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    let meta = parseTransportPayload(pushFrames().at(-1)!.payload)!.meta;
    expect(meta.seq).toBe(17);
    expect(meta.baseSeq).toBe(2);

    expect(() =>
      h.client.sendPush('dev-b', 'maker:event', { text: 'newest-2' }),
    ).not.toThrow();
    meta = parseTransportPayload(pushFrames().at(-1)!.payload)!.meta;
    expect(meta.seq).toBe(18);
    expect(meta.baseSeq).toBe(3);
    h.client.stop();
  });

  it('可靠 push 被 latest-wins 驱逐后释放路由账本额度', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'route-ledger-eviction-stream');

    expect(() => {
      for (let index = 0; index < 1_025; index += 1) {
        h.client.sendPush('dev-b', 'maker:event', { index });
      }
    }).not.toThrow();
    expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(MAX_TRANSPORT_PENDING_MESSAGES);
    h.client.stop();
  });

  it('push 拥塞腾位不跨 live 帧：队头是 live invoke 时新 push 维持 BACKPRESSURE', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, requestTimeoutMs: 5_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', {
      controllerName: 'Test',
      protocolVersion: 1,
      appVersion: '1',
    });
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 5_000);
    p.catch(() => {});
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 1; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }

    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'overflow' })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('latest-wins push admission'),
    );
    h.client.stop();
  });

  it('流控 push(插件同步)满员入队不驱逐镜像帧,维持 BACKPRESSURE 交发送方流控', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'flow-controlled-in-stream');

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }
    expect(() =>
      h.client.sendPush('dev-b', PLUGIN_SYNC_CHANNEL, { version: 1, type: 'chunk' }),
    ).toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('latest-wins push admission'),
    );
    h.client.stop();
  });

  it('已入队的流控 push 是腾位边界:镜像洪峰驱逐到它即止,分片不被静默丢弃', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'flow-controlled-boundary-stream');

    h.client.sendPush('dev-b', 'maker:event', { i: 0 });
    h.client.sendPush('dev-b', 'maker:event', { i: 1 });
    h.client.sendPush('dev-b', PLUGIN_SYNC_CHANNEL, { version: 1, type: 'chunk', index: 0 });
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 3; i++) {
      h.client.sendPush('dev-b', 'maker:event', { fill: i });
    }

    const pushFrames = () => h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'newest-1' })).not.toThrow();
    expect(parseTransportPayload(pushFrames().at(-1)!.payload)!.meta.baseSeq).toBe(2);
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'newest-2' })).not.toThrow();
    expect(parseTransportPayload(pushFrames().at(-1)!.payload)!.meta.baseSeq).toBe(3);
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'blocked' })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    h.client.stop();
  });

  it('白名单外的事件流 push(messages:created)不参与 latest-wins:不驱逐别人,也不被驱逐', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'event-stream-guard-stream');

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }
    expect(() =>
      h.client.sendPush('dev-b', 'local-db:messages:created', { messageId: 'm1' }),
    ).toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('latest-wins push admission'),
    );
    h.client.stop();
  });

  it('已入队的事件流 push 是腾位边界:镜像洪峰驱逐到 messages:created 即止', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'event-stream-boundary-stream');

    h.client.sendPush('dev-b', 'maker:event', { i: 0 });
    h.client.sendPush('dev-b', 'local-db:messages:created', { messageId: 'm1' });
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 2; i++) {
      h.client.sendPush('dev-b', 'maker:event', { fill: i });
    }

    const pushFrames = () => h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'newest-1' })).not.toThrow();
    expect(parseTransportPayload(pushFrames().at(-1)!.payload)!.meta.baseSeq).toBe(2);
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'blocked' })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    h.client.stop();
  });

  it('键控终态快照(sessions:activity)不参与 latest-wins:收尾快照不被 maker:event 洪峰驱逐', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'activity-final-stream');

    h.client.sendPush('dev-b', 'maker:event', { i: 0 });
    h.client.sendPush('dev-b', SESSION_ACTIVITY_CHANNEL, { sessionId: 'a', status: 'completed' });
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 2; i++) {
      h.client.sendPush('dev-b', 'maker:event', { fill: i });
    }

    const pushFrames = () => h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'newest-1' })).not.toThrow();
    expect(parseTransportPayload(pushFrames().at(-1)!.payload)!.meta.baseSeq).toBe(2);
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'blocked' })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    expect(() =>
      h.client.sendPush('dev-b', SESSION_ACTIVITY_CHANNEL, { sessionId: 'b', status: 'running' }),
    ).toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
    h.client.stop();
  });

  it('WebSocket 缓冲满时 push 在驱逐前拒绝:不为无法入队的帧清空镜像历史', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'ws-precheck-stream');

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }
    h.current().bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'rejected' })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('latest-wins push admission'),
    );

    h.current().bufferedAmount = 0;
    expect(() => h.client.sendPush('dev-b', 'maker:event', { text: 'admitted' })).not.toThrow();
    const pushFrames = h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    expect(parseTransportPayload(pushFrames.at(-1)!.payload)!.meta.baseSeq).toBe(2);
    h.client.stop();
  });

  it('live invoke 入队压力只做 TTL 兜底清扫(单调时钟计量):过期 push 出队,新鲜 push 不被 invoke 驱逐', async () => {
    const proto = DeviceLinkClient.prototype as unknown as { monotonicNow(): number };
    let nowMs = 10_000;
    const clock = vi.spyOn(proto, 'monotonicNow').mockImplementation(() => nowMs);
    try {
      const warn = vi.fn();
      const h = makeHarness({
        timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000, requestTimeoutMs: 5_000 },
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      });
      h.client.start();
      await tick();
      h.current().ack();
      await establishInboundReliableLink(h, 'ttl-invoke-stream');

      h.client.sendPush('dev-b', 'maker:event', { text: 'old-1' });
      h.client.sendPush('dev-b', 'maker:event', { text: 'old-2' });
      nowMs += TRANSPORT_PENDING_PUSH_MAX_AGE_MS + 1;
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 2; i++) {
        h.client.sendPush('dev-b', 'maker:event', { i });
      }

      const p1 = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 5_000);
      p1.catch(() => {});
      await tick();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('dropped 2 discardable pending frame(s)'),
      );

      h.client.sendPush('dev-b', 'maker:event', { text: 'refill' });
      let backpressured: unknown;
      const p2 = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 5_000);
      await p2.catch((err: unknown) => { backpressured = err; });
      expect(backpressured).toEqual(expect.objectContaining({ code: 'BACKPRESSURE' }));
      h.client.stop();
    } finally {
      clock.mockRestore();
    }
  });

  it('队头 skip 占位不再挡住腾位：invoke 超时成 skip 后，invoke-result 跨过 skip 与 push 入队，重连后第一个重放', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'skip-head-stream');

    const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 20);
    await expect(p).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 1; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }

    expect(() =>
      h.client.sendInvokeResult('dev-b', 'probe-result', { ok: true, result: [] }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('to make room for invoke-result'),
    );
    const resultFrame = h.current().sent.find(
      (env) => env.kind === 'invoke-result' && env.id === 'probe-result',
    )!;
    const meta = parseTransportPayload(resultFrame.payload)!.meta;
    expect(meta.seq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);
    expect(meta.baseSeq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);

    h.current().emit('close', 1006, 'network lost');
    await vi.waitFor(() => expect(h.sockets.length).toBeGreaterThanOrEqual(2));
    h.current().ack();
    await tick();
    const before = h.current().sent.length;
    await establishInboundReliableLink(h, 'skip-head-stream-reopen');

    const accept = h.current().sent.slice(before).find((env) => env.kind === 'link-accept')!;
    expect((accept.payload as { transportBaseSeq?: number }).transportBaseSeq)
      .toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);
    const replayed = h.current().sent.slice(before).filter(
      (env) => parseTransportPayload(env.payload) !== null,
    );
    expect(replayed).toHaveLength(1);
    expect(replayed[0].kind).toBe('invoke-result');
    expect(parseTransportPayload(replayed[0].payload)!.meta.baseSeq)
      .toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);
    h.client.stop();
  });

  it('腾位只跨过可丢弃帧：队头是 live invoke 时不驱逐，invoke-result 保持原背压语义', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, requestTimeoutMs: 5_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink('dev-b', {
      controllerName: 'Test',
      protocolVersion: 1,
      appVersion: '1',
    });
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 5_000);
    p.catch(() => {});
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 1; i++) {
      h.client.sendInvokeResult('dev-b', `existing-${i}`, { ok: true, result: i });
    }

    expect(() => h.client.sendInvokeResult('dev-b', 'r1', { ok: true, result: [] })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('to make room for invoke-result'),
    );
    h.client.stop();
  });

  it('双端有序中继：64 条 fresh push 灌满后重连，探测 invoke 的 result 先于任何重放 push 实际交付并在超时前 resolve', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'dev-a');
    const controller = makeRelayClient(relay, 'dev-b');
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        host.sendInvokeResult(env.src, env.id, { ok: true, result: ['alive'] });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(
      () => host.getStatus() === 'online' && controller.getStatus() === 'online',
    );

    const open = controller.openLink('dev-a', {
      controllerName: 'Ctrl',
      protocolVersion: 1,
      appVersion: '1',
    });
    await relay.settle();
    await open;

    relay.disconnect('dev-b');
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      host.sendPush('dev-b', 'maker:event', { i });
    }

    await relay.settleUntil(() => controller.getStatus() === 'online');
    const reopen = controller.openLink('dev-a', {
      controllerName: 'Ctrl',
      protocolVersion: 1,
      appVersion: '1',
    });
    await relay.settle();
    await reopen;
    const probe = controller.invoke(
      'dev-a',
      { channel: 'maker:list-active', args: [] },
      2_000,
    );
    await relay.settle();

    await expect(probe).resolves.toMatchObject({ ok: true });

    const transportFrames = (relay.deliveredTo.get('dev-b') ?? []).filter(
      (env) => parseTransportPayload(env.payload) !== null,
    );
    expect(transportFrames.length).toBeGreaterThan(0);
    expect(transportFrames[0].kind).toBe('invoke-result');
    expect(transportFrames.some((env) => env.kind === 'push')).toBe(false);

    host.stop();
    controller.stop();
  });

  it('被驱逐 seq 的迟到 ACK 幂等无害：不误删存活的 result、不抛错、不错推状态', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'stale-ack-stream');

    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }
    h.client.sendInvokeResult('dev-b', 'probe-result', { ok: true, result: [] });
    const resultFrame = h.current().sent.find(
      (env) => env.kind === 'invoke-result' && env.id === 'probe-result',
    )!;
    const streamId = parseTransportPayload(resultFrame.payload)!.meta.streamId;

    const sendAck = (ackSeq: number) => h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId, ackSeq },
      },
    });
    sendAck(3);
    sendAck(999);
    await tick();

    h.client.sendPush('dev-b', 'maker:event', { text: 'after-stale-ack' });
    const pushFrames = h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    const afterStale = parseTransportPayload(pushFrames[pushFrames.length - 1].payload)!.meta;
    expect(afterStale.seq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 2);
    expect(afterStale.baseSeq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);

    sendAck(MAX_TRANSPORT_PENDING_MESSAGES + 1);
    await tick();
    h.client.sendPush('dev-b', 'maker:event', { text: 'after-real-ack' });
    const pushFrames2 = h.current().sent.filter(
      (env) => env.kind === 'push' && parseTransportPayload(env.payload) !== null,
    );
    const afterReal = parseTransportPayload(pushFrames2[pushFrames2.length - 1].payload)!.meta;
    expect(afterReal.seq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 3);
    expect(afterReal.baseSeq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 2);
    h.client.stop();
  });

  it('单 FIFO 固有极限：live invoke 卡在中段时，result 跨过前置与未写尾推，全不可丢弃满窗仍背压且不死锁', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'mid-live-stream');

    h.client.sendPush('dev-b', 'maker:event', { text: 'head-discardable' });
    const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 5_000);
    p.catch(() => {});
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 2; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }

    expect(() =>
      h.client.sendInvokeResult('dev-b', 'queued-result', { ok: true, result: [] }),
    ).not.toThrow();
    const queuedResultFrame = h.current().sent.find(
      (env) => env.kind === 'invoke-result' && env.id === 'queued-result',
    )!;
    expect(queuedResultFrame).toBeDefined();
    expect(parseTransportPayload(queuedResultFrame.payload)!.meta.seq).toBe(MAX_TRANSPORT_REASSEMBLIES + 1);
    expect(parseTransportPayload(queuedResultFrame.payload)!.meta.baseSeq).toBe(2);

    for (let i = h.client.getReliableSendQueueDepth('dev-b'); i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendInvokeResult('dev-b', `fill-${i}`, { ok: true, result: i });
    }
    expect(() => h.client.sendInvokeResult('dev-b', 'r2', { ok: true, result: [] })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );
    for (let i = 0; i < 64 && h.client.getReliableSendQueueDepth('dev-b') > 0; i++) {
      const last = h.current().sent.filter(e => parseTransportPayload(e.payload)).at(-1)!;
      const meta = parseTransportPayload(last.payload)!.meta;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: meta.streamId, ackSeq: meta.seq },
      } });
      if (h.client.getReliableSendQueueDepth('dev-b') > 0) await tick();
    }
    expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
    h.client.stop();
  });

  it('驱逐只作用于目标 peer：另一控制端的 pending 不受影响', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 10_000, transportRetryIntervalMs: 60_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'iso-b');
    await establishInboundReliableLink(h, 'iso-c', 1, 'dev-c');

    h.client.sendPush('dev-c', 'maker:event', { keep: true });
    for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
      h.client.sendPush('dev-b', 'maker:event', { i });
    }
    h.client.sendInvokeResult('dev-b', 'probe-result', { ok: true, result: [] });
    const resultMeta = parseTransportPayload(
      h.current().sent.find((env) => env.kind === 'invoke-result' && env.id === 'probe-result')!.payload,
    )!.meta;
    expect(resultMeta.baseSeq).toBe(MAX_TRANSPORT_PENDING_MESSAGES + 1);

    h.client.sendPush('dev-c', 'maker:event', { second: true });
    const devCFrames = h.current().sent.filter(
      (env) => env.kind === 'push' && env.dst === 'dev-c' && parseTransportPayload(env.payload) !== null,
    );
    const devCMeta = parseTransportPayload(devCFrames[devCFrames.length - 1].payload)!.meta;
    expect(devCMeta.seq).toBe(2);
    expect(devCMeta.baseSeq ?? 1).toBe(1);
    h.client.stop();
  });

  it('invoke request id 在没有 global crypto 的运行时仍可生成', async () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    try {
      const h = makeHarness();
      h.client.start();
      await tick();
      h.current().ack();

      const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] });
      const sentInvoke = h.current().sent.find((e) => e.kind === 'invoke')!;
      expect(sentInvoke.id).toMatch(/^[0-9a-f-]{36}$/);

      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: sentInvoke.id,
        src: 'dev-b',
        payload: { ok: true, result: [] },
      });
      await expect(p).resolves.toMatchObject({ ok: true, result: [] });
      h.client.stop();
    } finally {
      vi.stubGlobal('crypto', originalCrypto);
    }
  });

  it('配对要 id + kind 双命中:id 撞但 kind 不符的帧不 resolve 等待中的请求(留它超时,帧交 host)', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();

    const frames: Envelope[] = [];
    h.client.onFrame((env) => frames.push(env));

    const p = h.client.openLink('dev-b', { controllerName: 'X' }, 30);
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: sentOpen.id,
      src: 'dev-b',
      payload: { ok: true, result: 1 },
    });

    await expect(p).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    expect(frames.some((f) => f.kind === 'invoke-result' && f.id === sentOpen.id)).toBe(true);
    h.client.stop();
  });

  it('invoke 超时 → INVOKE_TIMEOUT', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();

    const p = h.client.invoke('dev-b', { channel: 'x', args: [] }, 20);
    await expect(p).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    h.client.stop();
  });

  it('同 id relay-error → 带 code reject', async () => {
    const h = makeHarness();
    const routeChanges: unknown[] = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    const p = h.client.invoke('dev-b', { channel: 'x', args: [] });
    const sent = h.current().sent.find((e) => e.kind === 'invoke')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: sent.id,
      payload: { code: 'REMOTE_DISABLED', message: 'off' },
    });
    await expect(p).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    expect(routeChanges).toHaveLength(0);
    h.client.stop();
  });

  it('pending DEVICE_OFFLINE 在 reject 前发出 peer route offline 事件', async () => {
    const h = makeHarness();
    const routeChanges: unknown[] = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    const invoke = h.client.invoke('dev-b', { channel: 'x', args: [] });
    const sent = h.current().sent.find((e) => e.kind === 'invoke')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: sent.id,
      payload: { code: 'DEVICE_OFFLINE', message: 'offline' },
    });

    expect(routeChanges).toHaveLength(1);
    expect(routeChanges[0]).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      connectionEpoch: expect.any(Number),
      linkGeneration: expect.any(Number),
    });
    await expect(invoke).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    h.client.stop();
  });

  it('DEVICE_OFFLINE 之后本地回绝同一对端的调用，按窗口放行探测，presence 上线立即恢复', async () => {
    const h = makeHarness();
    let now = 1_000_000;
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    h.client.start();
    await tick();
    h.current().ack();
    const invokesTo = (dst: string) => h.current().sent.filter((e) => e.kind === 'invoke' && e.dst === dst).length;

    const first = h.client.invoke('dev-b', { channel: 'x', args: [] });
    const sent = h.current().sent.find((e) => e.kind === 'invoke')!;
    h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: sent.id, payload: { code: 'DEVICE_OFFLINE', message: 'offline' } });
    await expect(first).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });

    await expect(h.client.invoke('dev-b', { channel: 'y', args: [] })).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(invokesTo('dev-b')).toBe(1);
    void h.client.invoke('dev-c', { channel: 'x', args: [] }).catch(() => {});
    await tick();
    expect(invokesTo('dev-c')).toBe(1);

    now += 15_000;
    const probe = h.client.invoke('dev-b', { channel: 'probe', args: [] });
    await expect(h.client.invoke('dev-b', { channel: 'z', args: [] })).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    await tick();
    expect(invokesTo('dev-b')).toBe(2);
    const probeFrame = h.current().sent.filter((e) => e.kind === 'invoke' && e.dst === 'dev-b').at(-1)!;
    h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: probeFrame.id, payload: { code: 'DEVICE_OFFLINE', message: 'offline' } });
    await expect(probe).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    now += 15_000;
    await expect(h.client.invoke('dev-b', { channel: 'y', args: [] })).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(invokesTo('dev-b')).toBe(2);

    h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'dev-b', online: true, remoteControlEnabled: true } });
    void h.client.invoke('dev-b', { channel: 'after-online', args: [] }).catch(() => {});
    await tick();
    expect(invokesTo('dev-b')).toBe(3);
    h.client.stop();
  });

  it.each(['presence', 'relay-error'])('rejects queued invokes before a slot opens on peer offline via %s', async source => {
    const h = makeHarness();
    h.client.start();
    try {
      await tick();
      const socket = h.current();
      socket.ack();
      const errors: unknown[] = [];
      const calls = Array.from({ length: 16 }, (_, index) =>
        h.client.invoke('dev-b', { channel: 'x', args: [index] }).catch(error => errors.push(error)));
      const sent = () => socket.sent.filter(e => e.kind === 'invoke' && e.dst === 'dev-b');
      const written = sent();
      expect(written.length).toBeGreaterThan(0);
      expect(written.length).toBeLessThan(calls.length);
      if (source === 'presence') {
        socket.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'dev-b', online: false } });
      } else {
        socket.push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: written[0]!.id, payload: { code: 'DEVICE_OFFLINE', message: 'offline' } });
      }
      await tick();
      expect(sent()).toEqual(written);
      expect(errors.filter(error => error instanceof DeviceLinkError && error.code === 'DEVICE_OFFLINE' && !error.inFlight))
        .toHaveLength(calls.length - written.length);
      for (const frame of written.slice(source === 'presence' ? 0 : 1)) {
        socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: frame.id, src: 'dev-b', payload: { ok: true, result: 'receipt' } });
      }
      await expect(calls[written.length - 1]).resolves.toMatchObject({ result: 'receipt' });
      await Promise.all(calls);
    } finally { h.client.stop(); }
  });

  it('rechecks peer availability after asynchronous invoke admission', async () => {
    const h = makeHarness();
    h.client.start();
    try {
      await tick();
      const socket = h.current();
      socket.ack();
      const rejected = vi.fn();
      const preSendAsync = vi.fn(async () => {});
      void h.client.invoke('dev-b', { channel: 'x', args: [] }, undefined, { preSendAsync }).catch(rejected);
      expect(preSendAsync).toHaveBeenCalledOnce();
      socket.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'dev-b', online: false } });
      await tick();
      expect(socket.sent.some(e => e.kind === 'invoke')).toBe(false);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: 'DEVICE_OFFLINE', inFlight: false }));
    } finally { h.client.stop(); }
  });

  it('无 pending 的 DEVICE_OFFLINE 也发出单次 peer route offline 事件', async () => {
    const h = makeHarness();
    const routeChanges: unknown[] = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    h.client.sendPush('dev-b', 'maker:event', { stale: true });
    const error = {
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      payload: { code: 'DEVICE_OFFLINE', message: 'offline', dst: 'dev-b' },
    } as const;
    h.current().push(error);
    h.current().push(error);

    expect(routeChanges).toHaveLength(1);
    expect(routeChanges[0]).toMatchObject({ deviceId: 'dev-b', state: 'offline' });
    h.client.stop();
  });

  it('已移出发送额度的当前代 best-effort 帧仍能用带 id 错误收口 peer', async () => {
    const h = makeHarness();
    const routeChanges: unknown[] = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    h.client.sendPush('dev-b', 'maker:event', { current: true });
    const sent = h.current().sent.find((env) => env.kind === 'push' && env.dst === 'dev-b')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: sent.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'current best-effort route failed',
        dst: 'dev-b',
      },
    });

    expect(routeChanges).toHaveLength(1);
    expect(routeChanges[0]).toMatchObject({ deviceId: 'dev-b', state: 'offline' });
    h.client.stop();
  });

  it('同一 WebSocket 内旧可靠帧的迟到 DEVICE_OFFLINE 保留原 link 代次', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'controller-stream-old');
    const oldGeneration = h.client.getPeerLinkGeneration('dev-b');
    h.client.sendInvokeResult('dev-b', 'route-generation-replay', {
      ok: true,
      result: 'stale',
    });
    const oldFrame = h.current().sent.filter((env) => (
      env.kind === 'invoke-result'
      && env.id === 'route-generation-replay'
      && parseTransportPayload(env.payload) !== null
    )).at(-1)!;
    expect(oldFrame.id).toBeTruthy();

    await establishInboundReliableLink(h, 'controller-stream-new');
    const currentGeneration = h.client.getPeerLinkGeneration('dev-b');
    expect(currentGeneration).toBeGreaterThan(oldGeneration);
    expect(h.client.isLinkReady('dev-b')).toBe(true);

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: oldFrame.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'delayed old route error',
        dst: 'dev-b',
      },
    });

    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      linkGeneration: oldGeneration,
    });
    expect(h.client.isLinkReady('dev-b')).toBe(true);
    const beforeInvoke = h.current().sent.length;
    const nextInvoke = h.client.invoke('dev-b', { channel: 'maker:get-capabilities', args: [] }).catch(e => e);
    expect(h.current().sent.slice(beforeInvoke).some(env => env.kind === 'invoke')).toBe(true);

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: oldFrame.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'current replay route error',
        dst: 'dev-b',
      },
    });

    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      linkGeneration: currentGeneration,
    });
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    h.client.stop();
    await nextInvoke;
  });

  it('路由账本按 peer 限流且不淘汰仍未决的旧代归属', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    const internals = h.client as unknown as {
      markPeerRouteOnline(deviceId: string): number;
      rememberOutboundRouteGeneration(
        id: string,
        deviceId: string,
        linkGeneration: number,
      ): void;
    };
    const oldGeneration = internals.markPeerRouteOnline('dev-a');
    const oldestRouteId = 'route-cap-0';
    for (let index = 0; index < 1_024; index += 1) {
      internals.rememberOutboundRouteGeneration(`route-cap-${index}`, 'dev-a', oldGeneration);
    }

    expect(() => {
      internals.rememberOutboundRouteGeneration('route-cap-overflow', 'dev-a', oldGeneration);
    }).toThrow(expect.objectContaining({ code: 'BACKPRESSURE' }));
    expect(() => {
      internals.rememberOutboundRouteGeneration('route-cap-independent', 'dev-b', 1);
    }).not.toThrow();

    const currentGeneration = internals.markPeerRouteOnline('dev-a');
    expect(currentGeneration).toBeGreaterThan(oldGeneration);
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: oldestRouteId,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'delayed oldest route error after per-peer capacity is reached',
        dst: 'dev-a',
      },
    });

    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-a',
      state: 'offline',
      linkGeneration: oldGeneration,
    });
    h.client.stop();
  });

  it('健康可靠链路在 ACK 后释放路由历史，不会把 1024 个成功 ID 变成永久配额', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    let now = 0;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'route-history-release');

    for (let index = 0; index < 1_025; index += 1) {
      now++;
      if (index % 50 === 0) await tick();
      const requestId = `route-history-success-${index}`;
      h.client.sendInvokeResult('dev-b', requestId, { ok: true, result: index });
      const frame = h.current().sent.filter((env) => (
        env.kind === 'invoke-result'
        && env.id === requestId
        && parseTransportPayload(env.payload) !== null
      )).at(-1)!;
      const meta = parseTransportPayload(frame.payload)!.meta;
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: meta.streamId, ackSeq: meta.seq },
        },
      });
    }

    expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
    expect(() => {
      h.client.sendInvokeResult('dev-b', 'route-history-after-cap', {
        ok: true,
        result: 'still-sending',
      });
    }).not.toThrow();
    h.client.stop();
    clock.mockRestore();
  });

  it('健康 best-effort 链路持续发送超过 1024 个唯一 ID 也不会永久停发', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    let now = 0;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    h.client.start();
    await tick();
    h.current().ack();

    for (let index = 0; index < 1_025; index += 1) {
      now++;
      if (index % 50 === 0) await tick();
      h.client.sendPush('dev-b', 'maker:event', { index });
    }
    expect(h.current().sent.filter((env) => env.kind === 'push' && env.dst === 'dev-b'))
      .toHaveLength(1_025);
    h.client.stop();
    clock.mockRestore();
  });

  it('新代重放已 ACK 后迟到的旧代 DEVICE_OFFLINE 仍不拆当前 link', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'controller-stream-before-ack');
    const oldGeneration = h.client.getPeerLinkGeneration('dev-b');
    h.client.sendInvokeResult('dev-b', 'acked-replay-with-late-error', {
      ok: true,
      result: 'pending',
    });
    const oldFrame = h.current().sent.filter((env) => (
      env.kind === 'invoke-result'
      && env.id === 'acked-replay-with-late-error'
      && parseTransportPayload(env.payload) !== null
    )).at(-1)!;

    await establishInboundReliableLink(h, 'controller-stream-after-ack');
    const currentGeneration = h.client.getPeerLinkGeneration('dev-b');
    expect(currentGeneration).toBeGreaterThan(oldGeneration);
    const replayedFrame = h.current().sent.filter((env) => (
      env.kind === 'invoke-result'
      && env.id === oldFrame.id
      && parseTransportPayload(env.payload) !== null
    )).at(-1)!;
    const replayedMeta = parseTransportPayload(replayedFrame.payload)!.meta;

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: {
          streamId: replayedMeta.streamId,
          ackSeq: replayedMeta.seq,
        },
      },
    });
    expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: oldFrame.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'delayed old route error after current ACK',
        dst: 'dev-b',
      },
    });

    expect(routeChanges).toHaveLength(0);
    expect(h.client.isLinkReady('dev-b')).toBe(true);
    h.client.stop();
  });

  it.each(['DEVICE_OFFLINE', 'REMOTE_DISABLED'] as const)(
    '旧代 %s 不终止新代正在重放的可靠 invoke',
    async (code) => {
      const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 1_000 } });
      h.client.start();
      await tick();
      h.current().ack();

      await establishInboundReliableLink(h, 'invoke-route-generation-old');
      const oldGeneration = h.client.getPeerLinkGeneration('dev-b');
      const invoke = h.client.invoke('dev-b', { channel: 'maker:write-once', args: ['value'] });
      let settled = false;
      void invoke.finally(() => { settled = true; });
      const oldFrame = h.current().sent.filter((env) => (
        env.kind === 'invoke'
        && parseTransportPayload(env.payload) !== null
      )).at(-1)!;

      await establishInboundReliableLink(h, 'invoke-route-generation-new');
      const currentGeneration = h.client.getPeerLinkGeneration('dev-b');
      expect(currentGeneration).toBeGreaterThan(oldGeneration);
      expect(h.current().sent.filter((env) => (
        env.kind === 'invoke'
        && env.id === oldFrame.id
        && parseTransportPayload(env.payload) !== null
      )).length).toBeGreaterThanOrEqual(2);

      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'relay-error',
        id: oldFrame.id,
        payload: {
          code,
          message: 'delayed old invoke route error',
          dst: 'dev-b',
        },
      });
      await tick();

      expect(settled).toBe(false);
      expect(h.client.isLinkReady('dev-b')).toBe(true);
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(1);

      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: oldFrame.id,
        src: 'dev-b',
        payload: { ok: true, result: 'applied-once' },
      });
      await expect(invoke).resolves.toMatchObject({ ok: true, result: 'applied-once' });
      h.client.stop();
    },
  );

  it('入站 link confirmation 屏障清掉旧代成功尝试，当前重放错误按当前代收口', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        requestTimeoutMs: 1_000,
        transportRetryIntervalMs: 60_000,
      },
    });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    const establishConfirmedInboundLink = async (streamId: string): Promise<void> => {
      const sentBefore = h.current().sent.length;
      await establishInboundReliableLink(h, streamId, 1, 'dev-b', [
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
      ]);
      const accept = h.current().sent.slice(sentBefore).find(
        (env) => env.kind === 'link-accept',
      );
      expect(accept?.id).toBeTruthy();
      const accepted = accept!.payload as LinkAcceptPayload;
      expect(accepted.transportStreamId).toBeTruthy();
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: {
            streamId: accepted.transportStreamId!,
            ackSeq: (accepted.transportBaseSeq ?? 1) - 1,
            linkRequestId: accept!.id,
          },
        },
      });
      await tick();
      expect(h.client.isLinkReady('dev-b')).toBe(true);
    };

    await establishConfirmedInboundLink('confirmed-inbound-old');
    const oldGeneration = h.client.getPeerLinkGeneration('dev-b');
    h.client.sendInvokeResult('dev-b', 'confirmed-inbound-replay', {
      ok: true,
      result: 'pending',
    });
    const originalFrame = h.current().sent.filter((env) => (
      env.kind === 'invoke-result'
      && env.id === 'confirmed-inbound-replay'
      && parseTransportPayload(env.payload) !== null
    )).at(-1)!;

    const sentBeforeReopen = h.current().sent.length;
    await establishConfirmedInboundLink('confirmed-inbound-new');
    const currentGeneration = h.client.getPeerLinkGeneration('dev-b');
    expect(currentGeneration).toBeGreaterThan(oldGeneration);
    const replayedFrame = h.current().sent.slice(sentBeforeReopen).find((env) => (
      env.kind === 'invoke-result'
      && env.id === originalFrame.id
      && parseTransportPayload(env.payload) !== null
    ));
    expect(replayedFrame).toBeTruthy();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: originalFrame.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'current replay route error after confirmed inbound reopen',
        dst: 'dev-b',
      },
    });

    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      linkGeneration: currentGeneration,
    });
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    h.client.stop();
  });

  it('出站 link-accept 屏障清掉旧代成功尝试，当前重放的 DEVICE_OFFLINE 按当前代收口', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        requestTimeoutMs: 1_000,
        transportRetryIntervalMs: 60_000,
      },
    });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const openFrame = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'outbound-route-old',
      },
    });
    await open;

    const oldGeneration = h.client.getPeerLinkGeneration('dev-b');
    const invoke = h.client.invoke('dev-b', { channel: 'maker:current-route-error', args: [] });
    const originalFrame = h.current().sent.filter((env) => (
      env.kind === 'invoke'
      && parseTransportPayload(env.payload) !== null
    )).at(-1)!;

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();

    const sentBeforeReopen = h.current().sent.length;
    const reopen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const reopenFrame = h.current().sent.slice(sentBeforeReopen).find(
      (env) => env.kind === 'link-open',
    )!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: reopenFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'outbound-route-old',
      },
    });
    await reopen;

    const currentGeneration = h.client.getPeerLinkGeneration('dev-b');
    expect(currentGeneration).toBeGreaterThan(oldGeneration);
    const replayedFrame = h.current().sent.slice(sentBeforeReopen).find((env) => (
      env.kind === 'invoke'
      && env.id === originalFrame.id
      && parseTransportPayload(env.payload) !== null
    ));
    expect(replayedFrame).toBeTruthy();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: originalFrame.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'current replay route error',
        dst: 'dev-b',
      },
    });

    await expect(invoke).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      linkGeneration: currentGeneration,
    });
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    h.client.stop();
  });

  it('link down 时排队的可靠帧按首次物理发送代次处理 DEVICE_OFFLINE', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'controller-stream-before-queue');
    const queuedGeneration = h.client.getPeerLinkGeneration('dev-b');
    const internals = h.client as unknown as {
      peerTransport: Map<string, { sendPhase: string; receiveReady: boolean }>;
    };
    internals.peerTransport.get('dev-b')!.sendPhase = 'down';
    internals.peerTransport.get('dev-b')!.receiveReady = false;

    const sentBeforeQueue = h.current().sent.length;
    const queuedInvoke = h.client.invoke(
      'dev-b',
      { channel: 'maker:queued-before-reopen', args: [] },
      1_000,
    );
    expect(h.current().sent.slice(sentBeforeQueue).some((env) => env.kind === 'invoke')).toBe(false);

    await establishInboundReliableLink(h, 'controller-stream-after-queue');
    const sentGeneration = h.client.getPeerLinkGeneration('dev-b');
    expect(sentGeneration).toBeGreaterThan(queuedGeneration);
    const replayedFrame = h.current().sent.slice(sentBeforeQueue).find((env) => (
      env.kind === 'invoke'
      && parseTransportPayload(env.payload) !== null
    ));
    expect(replayedFrame).toBeTruthy();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: replayedFrame!.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'first physical send failed',
        dst: 'dev-b',
      },
    });

    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      linkGeneration: sentGeneration,
    });
    await expect(queuedInvoke).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    h.client.stop();
  });

  it('WebSocket 重连后重放帧的 DEVICE_OFFLINE 不消费旧连接发送代次', async () => {
    const h = makeHarness({
      timing: {
        reconnectBaseMs: 5,
        reconnectMaxMs: 5,
        pingIntervalMs: 60_000,
      },
    });
    const routeChanges: Array<{
      deviceId: string;
      state: 'offline';
      connectionEpoch: number;
      linkGeneration: number;
    }> = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();

    await establishInboundReliableLink(h, 'controller-stream-before-reconnect');
    const oldGeneration = h.client.getPeerLinkGeneration('dev-b');
    h.client.sendInvokeResult('dev-b', 'replayed-after-websocket-reconnect', {
      ok: true,
      result: 'pending',
    });
    expect(h.current().sent.some((env) => (
      env.kind === 'invoke-result'
      && env.id === 'replayed-after-websocket-reconnect'
      && parseTransportPayload(env.payload) !== null
    ))).toBe(true);

    const oldSocketCount = h.sockets.length;
    h.current().emit('close', 1006);
    await vi.waitFor(() => expect(h.sockets).toHaveLength(oldSocketCount + 1));
    const reconnectedSocket = h.current();
    reconnectedSocket.ack();
    await tick();

    await establishInboundReliableLink(h, 'controller-stream-after-reconnect');
    const currentGeneration = h.client.getPeerLinkGeneration('dev-b');
    expect(currentGeneration).toBeGreaterThan(oldGeneration);
    const replayedFrame = reconnectedSocket.sent.find((env) => (
      env.kind === 'invoke-result'
      && env.id === 'replayed-after-websocket-reconnect'
      && parseTransportPayload(env.payload) !== null
    ));
    expect(replayedFrame).toBeTruthy();

    reconnectedSocket.push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: replayedFrame!.id,
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'replay target offline',
        dst: 'dev-b',
      },
    });

    expect(routeChanges.at(-1)).toMatchObject({
      deviceId: 'dev-b',
      state: 'offline',
      linkGeneration: currentGeneration,
    });
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    h.client.stop();
  });

  it('backs off mobile handshakes for just the offline peer until fresh online evidence', async () => {
    const h = makeHarness({ backoffOfflineLinkOpen: true });
    h.client.start();
    await tick();
    h.current().ack();
    const open = (dst: string) => h.client.openLink(dst, {});
    const first = open('dev-b');
    const frame = h.current().sent.at(-1)!;
    h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: frame.id,
      payload: { code: 'DEVICE_OFFLINE', dst: 'dev-b', message: 'offline' } });
    await expect(first).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    await expect(open('dev-b')).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    const other = open('dev-c').catch(() => undefined);
    h.client.noteRemoteControlEnabled('dev-b');
    const recovered = open('dev-b').catch(() => undefined);
    expect(h.current().sent.filter(e => e.kind === 'link-open').map(e => e.dst))
      .toEqual(['dev-b', 'dev-c', 'dev-b']);
    h.client.stop();
    await Promise.all([other, recovered]);
  });

  it('可靠 link 收到 DEVICE_OFFLINE 后清空 pending，下次握手用 baseSeq 跨过', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 1_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const sentOpen = h.current().sent.find((e) => e.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    const invoke = h.client.invoke('dev-b', { channel: 'maker:send', args: ['hello'] });
    const sentInvoke = h.current().sent.find((e) => e.kind === 'invoke')!;
    const original = parseTransportPayload(sentInvoke.payload)!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: sentInvoke.id,
      payload: { code: 'DEVICE_OFFLINE', message: 'offline' },
    });

    await expect(invoke).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    const skip = h.current().sent
      .filter((env) => env.kind === 'invoke')
      .map((env) => parseTransportPayload(env.payload))
      .find((part) => (
        part?.meta.seq === original.meta.seq
        && JSON.parse(part.data).__cindyDeviceLinkTransportSkip === true
      ));
    expect(skip).toBeUndefined();

    const reopen = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const reopenFrame = h.current().sent.filter((env) => env.kind === 'link-open').at(-1)!;
    expect((reopenFrame.payload as { transportBaseSeq?: number }).transportBaseSeq).toBe(
      original.meta.seq + 1,
    );
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: reopenFrame.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream-after-offline',
      },
    });
    await reopen;
    h.client.stop();
  });

  it('fire-and-forget 可靠帧收到 DEVICE_OFFLINE 后不再耗尽重试并强制重连', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        transportRetryIntervalMs: 10,
        transportMaxRetryAttempts: 1,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    const open = h.client.openLink(
      'dev-b',
      { controllerName: 'Test', protocolVersion: 1, appVersion: '1' },
      100,
    );
    const sentOpen = h.current().sent.find((env) => env.kind === 'link-open')!;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOpen.id,
      src: 'dev-b',
      payload: {
        appVersion: '1',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'remote-stream',
      },
    });
    await open;

    h.client.sendPush('dev-b', 'maker:event', { text: 'offline target' });
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'target device offline',
        dst: 'dev-b',
      },
    });
    await tick(30);

    expect(h.current().terminated).toBe(false);
    expect(h.client.getStatus()).toBe('online');
    expect(h.client.isLinkReady('dev-b')).toBe(false);
    h.client.stop();
  });

  it('invoke-result 回程遇到 DEVICE_OFFLINE 会保留，并在控制端重开 link 后重放', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        transportRetryIntervalMs: 10,
        transportMaxRetryAttempts: 1,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'controller-stream');

    h.client.sendInvokeResult('dev-b', 'result-after-offline', {
      ok: true,
      result: ['completed'],
    });
    const original = h.current().sent.find((env) => (
      env.kind === 'invoke-result' && env.id === 'result-after-offline'
    ))!;
    const originalMeta = parseTransportPayload(original.payload)!.meta;
    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: 'result-after-offline',
      payload: {
        code: 'DEVICE_OFFLINE',
        message: 'target device offline',
        dst: 'dev-b',
      },
    });
    await tick(30);
    expect(h.current().terminated).toBe(false);

    const beforeReopen = h.current().sent.length;
    await establishInboundReliableLink(h, 'controller-stream-after-reconnect');
    const replay = h.current().sent.slice(beforeReopen).find((env) => (
      env.kind === 'invoke-result' && env.id === 'result-after-offline'
    ))!;
    expect(parseTransportPayload(replay.payload)?.meta).toMatchObject({
      streamId: originalMeta.streamId,
      seq: originalMeta.seq,
    });
    h.client.stop();
  });

  it('未连接时 invoke 直接 NOT_CONNECTED，且不给写出回执', async () => {
    const h = makeHarness();
    const receipt = vi.fn();
    await expect(h.client.invoke('dev-b', { channel: 'x', args: [] }, undefined, { onRequestWritten: receipt })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
    expect(receipt).not.toHaveBeenCalled();
  });

  it('帧大小按 UTF-8 字节判定:CJK 帧码元数未超但字节数超 → PAYLOAD_TOO_LARGE', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();

    const cjk = '好'.repeat(800_000);
    await expect(
      h.client.invoke('dev-b', { channel: 'maker:send', args: [cjk] }),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    h.client.stop();
  });

  it('hello-ack 协议版本不一致:不进 online,关连接(4400)由退避重连兜底', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    const ws = h.current();
    ws.emit('open');
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'hello-ack',
      payload: { serverProtocolVersion: PROTOCOL_VERSION + 1, deviceId: 'd', userId: 'u' },
    });
    expect(h.client.getStatus()).not.toBe('online');
    expect(ws.closed?.code).toBe(4400);
    h.client.stop();
  });

  it('断线后指数退避重连,重连成功进入 online', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    expect(h.sockets.length).toBe(1);

    h.current().emit('close', 1006);
    expect(h.client.getStatus()).toBe('connecting');
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));

    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('relay 以 1012 service restart 关闭时自动重连', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.9999);
    const h = makeHarness();
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();

      h.current().emit('close', 1012, 'service restart');
      expect(h.client.getStatus()).toBe('connecting');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.sockets).toHaveLength(2);
      h.current().ack();
      expect(h.client.getStatus()).toBe('online');
    } finally {
      h.client.stop();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('短暂上线后被 relay 顶掉时不立刻清零退避,避免重复连接风暴', async () => {
    const h = makeHarness({
      timing: {
        reconnectBaseMs: 20,
        reconnectMaxMs: 200,
        reconnectStableResetMs: 500,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    h.current().emit('close', 4409, 'replaced by newer connection');
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.current().ack();

    h.current().emit('close', 4409, 'replaced by newer connection');
    await tick(25);
    expect(h.sockets.length).toBe(2);
    await vi.waitFor(() => expect(h.sockets).toHaveLength(3));
    h.client.stop();
  });

  it('被同一设备身份的另一条连接顶替：宿主确认冲突前照旧立即重连，确认后逐次拉长等待', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.9999);
    const h = makeHarness({
      timing: {
        reconnectBaseMs: 1_000,
        reconnectMaxMs: 30_000,
        reconnectStableResetMs: 10_000,
        pingIntervalMs: 60_000,
        duplicateIdentityCooldownBaseMs: 5_000,
        duplicateIdentityCooldownMaxMs: 60_000,
        duplicateIdentityStreakResetMs: 5 * 60_000,
      },
    });
    const replaced: Array<{ closeCode: number; onlineForMs: number | null }> = [];
    h.client.onReplaced(({ closeCode, onlineForMs }) => replaced.push({ closeCode, onlineForMs }));
    const kickedAfterOnline = async (code: number, reason: string) => {
      h.current().ack();
      await vi.advanceTimersByTimeAsync(15_000);
      h.current().emit('close', code, reason);
    };
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);

      await kickedAfterOnline(4409, 'replaced by new connection');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.sockets).toHaveLength(2);

      h.client.setDuplicateIdentityCooldown(true);
      await kickedAfterOnline(1012, 'connection no longer current');
      await vi.advanceTimersByTimeAsync(4_000);
      h.client.connectNow('network-change');
      expect(h.sockets).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(h.sockets).toHaveLength(3);

      await kickedAfterOnline(4409, 'replaced by new connection');
      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.sockets).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(h.sockets).toHaveLength(4);

      h.current().ack();
      h.current().emit('close', 1012, 'service restart');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.sockets).toHaveLength(5);

      h.client.setDuplicateIdentityCooldown(false);
      await kickedAfterOnline(4409, 'replaced by new connection');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.sockets).toHaveLength(6);

      expect(replaced.map((event) => event.closeCode)).toEqual([4409, 1012, 4409, 4409]);
      expect(replaced[0]?.onlineForMs).toBe(15_000);
    } finally {
      h.client.stop();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('断线时在途请求全部 NOT_CONNECTED', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();

    const p = h.client.invoke('dev-b', { channel: 'x', args: [] });
    h.current().emit('close', 1006);
    await expect(p).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    h.client.stop();
  });

  it('心跳:连续无 pong 超限 → terminate + 重连', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    h.client.start();
    await tick();
    const first = h.current();
    first.ack();

    for (let i = 0; i < 40 && !first.terminated; i++) await tick(10);
    expect(first.terminated).toBe(true);
    expect(h.client.getStatus()).toBe('connecting');
    h.client.stop();
  });

  it.each([30_000, undefined])('checks overdue pongs independently of other traffic (timeout=%s)', async pongTimeoutMs => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 15_000, pongTimeoutMs },
      logger: { debug() {}, info() {}, warn, error() {} },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const first = h.current();
      first.ack();
      const activity = setInterval(() => {
        first.push({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'dev-b', online: true, deviceName: 'Test' } });
      }, 5_000);
      try {
        await vi.advanceTimersByTimeAsync(44_999);
        expect(first.terminated).toBe(false);
        expect(first.sent.filter(frame => frame.kind === 'ping')).toHaveLength(2);
        const pending = pongTimeoutMs === undefined ? null
          : expect(h.client.invoke('dev-b', { channel: 'maker:send', args: ['fixture'] }))
            .rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        if (pongTimeoutMs === undefined) {
          await vi.advanceTimersByTimeAsync(60_000);
          expect(first.terminated).toBe(false);
          expect(h.sockets).toHaveLength(1);
        } else {
          expect(first.terminated).toBe(true);
          expect(h.sockets).toHaveLength(1);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat slow'));
          await vi.advanceTimersByTimeAsync(5);
          expect(h.sockets).toHaveLength(2);
          h.current().ack();
          expect(h.current().sent.filter(frame => frame.kind === 'invoke')).toHaveLength(0);
          first.push({ v: PROTOCOL_VERSION, kind: 'pong' });
          first.emit('close', 1006);
          expect(h.client.getStatus()).toBe('online');
          expect(h.client.getRelayRttMs()).toBeNull();
        }
      } finally { clearInterval(activity); }
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps the socket when each overlapping pong arrives within its deadline', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(44_999);
      for (let i = 0; i < 4; i++) {
        ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
        expect(h.client.getRelayRttMs()).toBe(29_999);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(ws.terminated).toBe(false);
      }
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('lengthens the slow-pong online floor and resets after ten healthy minutes', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 } });
    const expectSlowReconnect = async (onlineMs: number) => {
      const ws = h.current();
      ws.ack();
      const activity = setInterval(() => ws.push({
        v: PROTOCOL_VERSION, kind: 'presence-changed',
        payload: { deviceId: 'dev-b', online: true, deviceName: 'Test' },
      }), 5_000);
      try {
        await vi.advanceTimersByTimeAsync(onlineMs - 1);
        expect(ws.terminated).toBe(false);
        expect(h.client.getStatus()).toBe('online');
        await vi.advanceTimersByTimeAsync(1);
        expect(ws.terminated).toBe(true);
        await vi.advanceTimersByTimeAsync(5);
        expect(h.current()).not.toBe(ws);
      } finally { clearInterval(activity); }
    };
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      for (const onlineMs of [45_000, 45_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
        await expectSlowReconnect(onlineMs);
      }
      const healthy = h.current();
      const write = healthy.send.bind(healthy);
      healthy.send = data => {
        write(data);
        if (healthy.sent.at(-1)?.kind === 'ping') healthy.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      };
      healthy.ack();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(healthy.terminated).toBe(false);
      healthy.send = write;
      const activity = setInterval(() => healthy.push({
        v: PROTOCOL_VERSION, kind: 'presence-changed',
        payload: { deviceId: 'dev-b', online: true, deviceName: 'Test' },
      }), 5_000);
      try {
        await vi.advanceTimersByTimeAsync(45_000);
        expect(healthy.terminated).toBe(true);
        await vi.advanceTimersByTimeAsync(5);
      } finally { clearInterval(activity); }
      await expectSlowReconnect(45_000);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('starts fresh pong deadlines after system sleep', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const asleep = h.current();
      asleep.ack();
      await vi.advanceTimersByTimeAsync(40_000);
      h.client.suspendConnectionsForSystemSleep();
      expect(asleep.closed).toEqual({ code: 1001, reason: 'system-suspend' });
      vi.setSystemTime(Date.now() + 3600_000);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(h.sockets).toHaveLength(1);

      h.client.restartConnections('system-resume');
      await vi.advanceTimersByTimeAsync(0);
      const awake = h.current();
      awake.ack();
      await vi.advanceTimersByTimeAsync(15_000);
      asleep.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(h.client.getRelayRttMs()).toBeNull();
      expect(awake.terminated).toBe(false);
      awake.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(29_999);
      await vi.advanceTimersByTimeAsync(1);
      expect(awake.terminated).toBe(false);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('widens mobile heartbeat and default request timeout under high RTT or active multi-segment streaming, keeps blackholes bounded, and tightens on fast links', async () => {
    vi.useFakeTimers();
    const mobileTiming = {
      pingIntervalMs: 10_000,
      pongMissLimit: 1,
      weakNetPongMissLimit: 4,
      requestTimeoutMs: 15_000,
      weakNetRequestTimeoutMs: 30_000,
      transportRetryIntervalMs: 60_000,
    };
    const fast = makeHarness({ timing: mobileTiming });
    const weak = makeHarness({ timing: mobileTiming });
    try {
      fast.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const fastWs = fast.current();
      fastWs.ack();
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(30);
      fastWs.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(fast.client.getRelayRttMs()).toBe(30);
      const fastReq = fast.client.invoke('dev-b', { channel: 'maker:fast-check', args: [] });
      const fastReqRejected = expect(fastReq).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(15_000);
      await fastReqRejected;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fastWs.terminated).toBe(true);

      weak.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const weakWs = weak.current();
      weakWs.ack();
      const linked = establishInboundReliableLink(weak, 'flight-stream', 1, 'dev-b');
      await vi.advanceTimersByTimeAsync(1);
      await linked;
      await vi.advanceTimersByTimeAsync(9_999);
      await vi.advanceTimersByTimeAsync(1_100);
      weakWs.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(weak.client.getRelayRttMs()).toBe(1_100);

      const slowInvoke = weak.client.invoke('dev-b', { channel: 'maker:flight-read', args: [] });
      const slowFrame = weakWs.sent.filter((e) => e.kind === 'invoke' && e.dst === 'dev-b').at(-1)!;
      const slowMeta = parseTransportPayload(slowFrame.payload)!.meta;
      weakWs.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: slowMeta.streamId, ackSeq: slowMeta.seq },
        },
      });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(weakWs.terminated).toBe(false);
      const bigReply = encodeReliableFrames({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: slowFrame.id,
        src: 'dev-b',
        dst: 'dev-self',
        payload: { ok: true, result: 'x'.repeat(200 * 1024) },
      }, 'flight-stream', 1);
      expect(bigReply.length).toBeGreaterThan(1);
      weakWs.push(bigReply[0]!);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(weakWs.terminated).toBe(false);
      for (const part of bigReply.slice(1)) weakWs.push(part);
      await expect(slowInvoke).resolves.toMatchObject({ ok: true });

      const streamingPush = encodeReliableFrames({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        dst: 'dev-self',
        payload: { channel: 'maker:event', payload: { body: 'y'.repeat(400 * 1024) } },
      }, 'flight-stream', 2);
      expect(streamingPush.length).toBeGreaterThanOrEqual(3);
      for (const part of streamingPush) {
        weakWs.push(part);
        await vi.advanceTimersByTimeAsync(18_000);
        expect(weakWs.terminated).toBe(false);
      }

      await vi.advanceTimersByTimeAsync(31_999);
      expect(weakWs.terminated).toBe(false);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(weakWs.terminated).toBe(true);
      expect(weak.client.getStatus()).toBe('connecting');

      await vi.advanceTimersByTimeAsync(100);
      const recoveredWs = weak.current();
      expect(recoveredWs).not.toBe(weakWs);
      recoveredWs.ack();
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(30);
      recoveredWs.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(weak.client.getRelayRttMs()).toBe(30);
      const tightenedReq = weak.client.invoke('dev-c', { channel: 'maker:fast-again', args: [] });
      const tightenedRejected = expect(tightenedReq).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(15_000);
      await tightenedRejected;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(recoveredWs.terminated).toBe(true);
    } finally {
      fast.client.stop();
      weak.client.stop();
      vi.useRealTimers();
    }
  });

  it('adaptively widens pongTimeoutMs under observed high RTT while keeping slow-pong detection bounded', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(1_100);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(1_100);

      const activity = setInterval(() => {
        ws.push({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'dev-b', online: true, deviceName: 'Test' } });
      }, 5_000);
      try {
        await vi.advanceTimersByTimeAsync(58_900);
        expect(ws.terminated).toBe(false);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(ws.terminated).toBe(true);
      } finally { clearInterval(activity); }
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('keeps the granted pong deadline after relay reassembly completes (pong arrives: %s)', async (answers) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 13_000, pongTimeoutMs: 30_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      const linked = establishInboundReliableLink(h, 'pong-stream');
      await vi.advanceTimersByTimeAsync(1);
      await linked;
      await vi.advanceTimersByTimeAsync(13_749);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(750);
      const fragments = encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', dst: 'dev-self',
        payload: { channel: 'maker:event', payload: 'x'.repeat(200 * 1024) },
      }, 'pong-stream', 1);
      expect(fragments.length).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(47_250);
      ws.push(fragments[0]!);
      await vi.advanceTimersByTimeAsync(15_000);
      for (const fragment of fragments.slice(1)) ws.push(fragment);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(ws.terminated).toBe(false);
      if (answers) ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.terminated).toBe(!answers);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('scopes weak-net timing to the measured relay and the destination with recent fragment progress', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 10_000, pongMissLimit: 1, weakNetPongMissLimit: 4,
      requestTimeoutMs: 15_000, weakNetRequestTimeoutMs: 30_000,
    } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      const linked = Promise.all([
        establishInboundReliableLink(h, 'slow-peer', 1, 'dev-slow'),
        establishInboundReliableLink(h, 'stalled-stream'),
      ]);
      await vi.advanceTimersByTimeAsync(1);
      await linked;
      h.client['peerTransport'].get('dev-slow')!.rtt.srttMs = 1_100;
      expect(h.client['effectivePongMissLimit']()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_029);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(30);

      const fragments = encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', dst: 'dev-self',
        payload: { channel: 'maker:event', payload: 'x'.repeat(200 * 1024) },
      }, 'stalled-stream', 1);
      expect(fragments.length).toBeGreaterThan(1);
      ws.push(fragments[0]!);
      expect(h.client['effectivePongMissLimit']()).toBe(2);
      expect(h.client['effectiveRequestTimeoutMs']('dev-b')).toBe(30_000);
      expect(h.client['effectiveRequestTimeoutMs']('dev-slow')).toBe(30_000);
      expect(h.client['effectiveRequestTimeoutMs']('dev-other')).toBe(15_000);
      await vi.advanceTimersByTimeAsync(19_000);
      ws.push(fragments[0]!);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.client['effectivePongMissLimit']()).toBe(1);
      expect(h.client['effectiveRequestTimeoutMs']('dev-b')).toBe(15_000);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ws.terminated).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each([1, 9, 11, 19])('last valid frame at %sms receives the full heartbeat idle budget', async (offset) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 10, pongMissLimit: 1 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(offset);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(19);
      expect(ws.terminated).toBe(false);
      expect(h.client.getStatus()).toBe('online');
      await vi.advanceTimersByTimeAsync(11);
      expect(ws.terminated).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('pong 持续回应则不判僵死', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    h.client.start();
    await tick();
    const ws = h.current();
    ws.ack();

    const ponger = setInterval(() => {
      if (ws.sent.some((e) => e.kind === 'ping')) {
        ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      }
    }, 4);
    await tick(50);
    clearInterval(ponger);
    expect(ws.terminated).toBe(false);
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('心跳往返只在真实 pong 后出样本,重复 pong 不出第二个,断线清零', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 3 } });
      const internals = h.client as unknown as { monotonicNow(): number };
      const realNow = internals.monotonicNow.bind(h.client);
      let offset = 0;
      internals.monotonicNow = () => realNow() + offset;
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      expect(h.client.getRelayRttMs()).toBeNull();
      await vi.advanceTimersByTimeAsync(8);
      expect(ws.sent.some((e) => e.kind === 'ping')).toBe(true);
      offset = 37;
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(37);
      offset = 90;
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(37);
      ws.emit('close', 1006, 'network lost');
      expect(h.client.getRelayRttMs()).toBeNull();
      h.client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('relay heartbeat pairs late pongs across timer and network probes even if logging throws', async () => {
    vi.useFakeTimers();
    const info = vi.fn((line: string) => {
      if (line.includes('"stage":"heartbeat"')) throw new Error('log sink unavailable');
    });
    const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs: 20_000, requestTimeoutMs: 5_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const ws = h.current(); ws.ack();
      await vi.advanceTimersByTimeAsync(40_500);
      h.client.notifyNetworkChanged({ urgent: true });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(ws.sent.filter(e => e.kind === 'ping')).toHaveLength(3);
      for (const rtt of [23_000, 3_000, 2_500]) {
        ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
        expect(h.client.getRelayRttMs()).toBe(rtt);
      }
      expect(info.mock.calls.filter(([line]) => line.includes('"stage":"heartbeat"'))).toHaveLength(4);
      const request = h.client.invoke('abcdef12', { channel: 'maker:session:messages:view', args: [] });
      const sent = ws.sent.find(e => e.kind === 'invoke')!;
      await vi.advanceTimersByTimeAsync(1_000);
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: sent.id, src: sent.dst, payload: { ok: true, result: 1 } });
      await expect(request).resolves.toMatchObject({ ok: true, result: 1 });
      const record = info.mock.calls.find(([line]) => line.includes('"stage":"request"'))![0];
      expect(JSON.parse(record.slice('device-link diagnostic '.length)).transport.relayRttMs).toBe(2_500);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  function makeHeartbeatHarness(pingIntervalMs: number) {
    const info = vi.fn<(line: string) => void>();
    const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      timing: { pingIntervalMs } });
    const records = (stage: string) => info.mock.calls.filter(([line]) => line.startsWith('device-link diagnostic '))
      .map(([line]) => JSON.parse(line.slice('device-link diagnostic '.length))).filter(row => row.stage === stage);
    return { ...h, records };
  }

  it('relay heartbeat counts overflow without mispairing pongs and summarizes populated windows', async () => {
    vi.useFakeTimers();
    const h = makeHeartbeatHarness(900_000);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const ws = h.current(); ws.ack();
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(1_000);
        h.client.notifyNetworkChanged({ urgent: true }); await vi.advanceTimersByTimeAsync(0);
        ws.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'dev-b', online: true } });
      }
      expect(ws.sent.filter(e => e.kind === 'ping')).toHaveLength(10);
      for (const rtt of [null, null, 7_000, 6_000, 5_000, 4_000, 3_000, 2_000, 1_000, 0]) {
        ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
        expect(h.client.getRelayRttMs()).toBe(rtt);
      }
      const overdue = h.records('heartbeat').filter(row => row.outcome === 'overdue');
      const slow = h.records('heartbeat').filter(row => row.outcome === 'slow');
      expect(overdue).toHaveLength(4);
      expect(overdue[0]).toMatchObject({ oldestTrackedAgeMs: 1_000, pending: 1 });
      expect(slow).toHaveLength(4);
      expect(slow[0]).toMatchObject({ rttMs: 7_000, pending: 7 });
      await vi.advanceTimersByTimeAsync(289_999);
      expect(h.records('suppressed')).toMatchObject([{ counts: { 'heartbeat:slow': 1, 'heartbeat:overdue': 5 } }]);
      expect(h.records('heartbeat-summary')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.records('heartbeat-summary')).toMatchObject([{ samples: 8, medianMs: 3_500, maxMs: 7_000, overdue: 9, dropped: 2 }]);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(h.records('heartbeat-summary')).toHaveLength(1);
      h.client.notifyNetworkChanged({ urgent: true }); await vi.advanceTimersByTimeAsync(0);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      h.client.stop();
      expect(h.records('heartbeat-summary')).toHaveLength(2);
      expect(h.records('heartbeat-summary')[1]).toMatchObject({ samples: 1, medianMs: 0, maxMs: 0, overdue: 0, dropped: 0 });
      h.client.stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(h.records('heartbeat-summary')).toHaveLength(2);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each(['close', 'restart'] as const)('relay heartbeat isolates late pongs after %s', async action => {
    vi.useFakeTimers();
    const h = makeHeartbeatHarness(20_000);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const old = h.current(); old.ack();
      await vi.advanceTimersByTimeAsync(20_123);
      old.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(20_001);
      old.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      await vi.advanceTimersByTimeAsync(20_000);
      if (action === 'restart') h.client.restartConnection('test');
      else old.close(1006);
      expect(h.records('heartbeat-summary')).toMatchObject([{ samples: 2, medianMs: 124, maxMs: 124, overdue: 0, dropped: 0 }]);
      await vi.advanceTimersByTimeAsync(10);
      const ws = h.current(); ws.ack();
      expect(h.client.getRelayRttMs()).toBeNull();
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBeNull();
      await vi.advanceTimersByTimeAsync(20_321);
      old.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBeNull();
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(321);
      h.client.stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(h.records('heartbeat-summary')).toMatchObject([{ samples: 2 }, { samples: 1, medianMs: 321 }]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each(['periodic', 'stop'])('relay heartbeat reports overdue with no pongs on %s flush', async flush => {
    vi.useFakeTimers();
    const h = makeHeartbeatHarness(120_000);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      await vi.advanceTimersByTimeAsync(240_000);
      expect(h.records('heartbeat-summary')).toHaveLength(0);
      if (flush === 'periodic') await vi.advanceTimersByTimeAsync(60_000);
      else h.client.stop();
      expect(h.records('heartbeat-summary')).toMatchObject([{ samples: 0, medianMs: null, maxMs: null, overdue: 1, dropped: 0 }]);
      h.client.stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(h.records('heartbeat-summary')).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('relay heartbeat pairs a pong delivered synchronously inside send', async () => {
    vi.useFakeTimers();
    const h = makeHeartbeatHarness(20_000);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const ws = h.current(); ws.ack();
      const write = ws.send.bind(ws);
      ws.send = (data: string) => {
        write(data);
        if ((JSON.parse(data) as Envelope).kind === 'ping') ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      };
      await vi.advanceTimersByTimeAsync(60_000);
      h.client.notifyNetworkChanged({ urgent: true }); await vi.advanceTimersByTimeAsync(0);
      expect(ws.sent.filter(e => e.kind === 'ping')).toHaveLength(4);
      expect(h.client.getRelayRttMs()).toBe(0);
      expect(h.records('heartbeat')).toHaveLength(0);
      h.client.stop();
      expect(h.records('heartbeat-summary')).toMatchObject([{ samples: 4, medianMs: 0, maxMs: 0, overdue: 0, dropped: 0 }]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('relay heartbeat withdraws a ping that was never written', async () => {
    vi.useFakeTimers();
    const h = makeHeartbeatHarness(20_000);
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0);
      const ws = h.current(); ws.ack();
      const write = ws.send.bind(ws);
      let failNextPing = true;
      ws.send = (data: string) => {
        if (failNextPing && (JSON.parse(data) as Envelope).kind === 'ping') {
          failNextPing = false;
          throw new Error('socket write failed');
        }
        write(data);
      };
      await vi.advanceTimersByTimeAsync(40_000);
      expect(ws.sent.filter(e => e.kind === 'ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(1_000);
      expect(h.records('heartbeat')).toHaveLength(0);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('records heartbeat timer-drift and wall-clock drift diagnostics while keeping wire ping envelopes unchanged', async () => {
    vi.useFakeTimers();
    const h = makeHeartbeatHarness(15_000);
    let mono = 1_000;
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => mono);
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();

      mono += 18_500;
      await vi.advanceTimersByTimeAsync(15_000);
      const pings = ws.sent.filter((e) => e.kind === 'ping');
      expect(pings).toEqual([{ v: PROTOCOL_VERSION, kind: 'ping' }]);
      mono += 2;
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      expect(h.client.getRelayRttMs()).toBe(2);

      const driftRecords = h.records('heartbeat').filter((row) => row.outcome === 'timer-drift');
      expect(driftRecords).toHaveLength(1);
      expect(driftRecords[0]).toMatchObject({
        outcome: 'timer-drift',
        driftMs: 3_500,
        intervalMs: 15_000,
      });

      h.client.stop();
      expect(h.records('heartbeat-summary')).toMatchObject([{
        samples: 1,
        medianMs: 2,
        maxMs: 2,
        driftCount: 1,
        maxDriftMs: 3_500,
      }]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('非 pong 的有效入站流量也能阻止心跳误判共享连接', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();

      const activity = setInterval(() => {
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'presence-changed',
          payload: { deviceId: 'dev-b', online: true, deviceName: 'Test' },
        });
      }, 4);
      await vi.advanceTimersByTimeAsync(50);
      clearInterval(activity);
      expect(ws.terminated).toBe(false);
      expect(h.client.getStatus()).toBe('online');
      h.client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('多 peer 心跳:一个 peer 静默时健康 peer 的 link 与在途请求零感知', async () => {
    vi.useFakeTimers();
    const h = makeHarness({
      timing: {
        pingIntervalMs: 8,
        pongMissLimit: 1,
        requestTimeoutMs: 200,
        transportRetryIntervalMs: 60_000,
      },
    });
    let healthyPending: Promise<unknown> | null = null;
    let activity: ReturnType<typeof setInterval> | null = null;
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      const silentLink = establishInboundReliableLink(
        h,
        'heartbeat-silent-stream',
        1,
        'peer-silent',
      );
      await vi.advanceTimersByTimeAsync(1);
      await silentLink;
      const healthyLink = establishInboundReliableLink(
        h,
        'heartbeat-healthy-stream',
        1,
        'peer-healthy',
      );
      await vi.advanceTimersByTimeAsync(1);
      await healthyLink;
      expect(h.client.isLinkReady('peer-silent')).toBe(true);
      expect(h.client.isLinkReady('peer-healthy')).toBe(true);

      healthyPending = h.client.invoke('peer-healthy', {
        channel: 'local-db:sessions:list',
        args: [10],
      }, 200);
      const healthyInvoke = ws.sent
        .filter((env) => env.kind === 'invoke' && env.dst === 'peer-healthy')
        .at(-1)!;
      const socketsBefore = h.sockets.length;

      activity = setInterval(() => {
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'presence-changed',
          payload: { deviceId: 'peer-healthy', online: true, deviceName: 'Healthy' },
        });
      }, 4);
      await vi.advanceTimersByTimeAsync(50);
      clearInterval(activity);
      activity = null;

      expect(ws.terminated).toBe(false);
      expect(h.sockets).toHaveLength(socketsBefore);
      expect(h.client.isLinkReady('peer-silent')).toBe(true);
      expect(h.client.isLinkReady('peer-healthy')).toBe(true);

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: healthyInvoke.id,
        src: 'peer-healthy',
        payload: { ok: true, result: ['healthy-ok'] },
      });
      await expect(healthyPending).resolves.toMatchObject({
        ok: true,
        result: ['healthy-ok'],
      });
    } finally {
      if (activity) clearInterval(activity);
      h.client.stop();
      await healthyPending?.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it('可解析但协议无效的入站帧不会刷新 heartbeat 活性', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    h.client.start();
    await tick();
    const ws = h.current();
    ws.ack();

    const invalidFrames = [
      { v: PROTOCOL_VERSION + 1, kind: 'pong' },
      { v: PROTOCOL_VERSION, kind: 'future-kind' },
      {
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: { online: true },
      },
    ] as unknown as Envelope[];
    let index = 0;
    const activity = setInterval(() => {
      ws.push(invalidFrames[index % invalidFrames.length]);
      index += 1;
    }, 4);
    for (let i = 0; i < 40 && !ws.terminated; i++) await tick(10);
    clearInterval(activity);

    expect(ws.terminated).toBe(true);
    expect(h.client.getStatus()).toBe('connecting');
    h.client.stop();
  });

  it('畸形 invoke 继续分发但不会喂活 heartbeat', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    const frames: Envelope[] = [];
    h.client.onFrame((env) => frames.push(env));
    h.client.start();
    await tick();
    const ws = h.current();
    ws.ack();

    const malformed = {
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'malformed-heartbeat-invoke',
      src: 'dev-b',
      payload: { args: [] },
    } as unknown as Envelope;
    const activity = setInterval(() => ws.push(malformed), 4);
    for (let i = 0; i < 40 && !ws.terminated; i++) await tick(10);
    clearInterval(activity);

    expect(frames.length).toBeGreaterThan(0);
    expect(ws.terminated).toBe(true);
    expect(h.client.getStatus()).toBe('connecting');
    h.client.stop();
  });

  it('缺少 src 或 id 的 legacy invoke 不会喂活 heartbeat', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();

      const malformed = {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        payload: { channel: 'maker:valid-looking', args: [] },
      } as unknown as Envelope;
      const activity = setInterval(() => ws.push(malformed), 4);
      await vi.advanceTimersByTimeAsync(50);
      clearInterval(activity);

      expect(ws.terminated).toBe(true);
      expect(h.client.getStatus()).toBe('connecting');
      h.client.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('可靠 invoke 分片在重组前也算入站活性', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 50, pongMissLimit: 2 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();
      const linked = establishInboundReliableLink(h, 'heartbeat-fragment-stream');
      await vi.advanceTimersByTimeAsync(1);
      await linked;

      const frames = encodeReliableFrames({
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'fragmented-heartbeat-invoke',
        src: 'dev-b',
        dst: 'dev-self',
        payload: { channel: 'maker:large', args: ['x'.repeat(150_000)] },
      }, 'heartbeat-fragment-stream', 1);
      expect(frames.length).toBeGreaterThan(1);

      const activity = setInterval(() => {
        for (const frame of frames) h.current().push(frame);
      }, 10);
      await vi.advanceTimersByTimeAsync(180);
      clearInterval(activity);

      expect(h.current().terminated).toBe(false);
      expect(h.client.getStatus()).toBe('online');
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('缺少 src 或 id 的可靠 invoke 不会喂活 heartbeat', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'heartbeat-missing-id-stream');
    const ws = h.current();

    const malformed = encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      payload: { channel: 'maker:valid-looking', args: [] },
    }, 'heartbeat-missing-id-stream', 1)[0]!;
    const activity = setInterval(() => ws.push(malformed), 4);
    for (let i = 0; i < 40 && !ws.terminated; i++) await tick(10);
    clearInterval(activity);

    expect(ws.terminated).toBe(true);
    expect(h.client.getStatus()).toBe('connecting');
    h.client.stop();
  });

  it('heartbeat idle 使用单调时钟，不受系统时间回拨影响', async () => {
    const proto = DeviceLinkClient.prototype as unknown as { monotonicNow(): number };
    let monotonicMs = 100;
    const monotonic = vi.spyOn(proto, 'monotonicNow').mockImplementation(() => monotonicMs);
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
      h.client.start();
      await tick();
      const ws = h.current();
      ws.ack();
      wallClock.mockReturnValue(-1_000_000);

      for (let i = 0; i < 40 && !ws.terminated; i++) {
        monotonicMs += 10;
        await tick(10);
      }

      expect(ws.terminated).toBe(true);
      expect(h.client.getStatus()).toBe('connecting');
      h.client.stop();
    } finally {
      wallClock.mockRestore();
      monotonic.mockRestore();
    }
  });

  it('getToken 返回 null:不建连,按退避重试', async () => {
    const h = makeHarness({ token: null });
    h.client.start();
    await tick(20);
    expect(h.sockets.length).toBe(0);
    expect(h.client.getStatus()).toBe('connecting');
    h.client.stop();
    expect(h.client.getStatus()).toBe('stopped');
  });

  it('presence-changed 分发给订阅者', async () => {
    const h = makeHarness();
    const seen: unknown[] = [];
    h.client.onPresenceChanged((s) => seen.push(s));
    h.client.start();
    await tick();
    h.current().ack();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'presence-changed',
      payload: { deviceId: 'dev-b', online: true, deviceName: 'B', platform: 'win32', appVersion: '1', lastSeenAt: 1, remoteControlEnabled: true, busy: false },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ deviceId: 'dev-b', online: true });
    h.client.stop();
  });

  it('入站隧道帧(invoke/push/link-close)走 onFrame', async () => {
    const h = makeHarness();
    const frames: Envelope[] = [];
    h.client.onFrame((e) => frames.push(e));
    h.client.start();
    await tick();
    h.current().ack();

    h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'r1', src: 'dev-a', payload: { channel: 'maker:send', args: [] } });
    h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: { channel: 'maker:event', payload: {} } });
    h.current().push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'dev-a', payload: { reason: 'user' } });
    expect(frames.map((f) => f.kind)).toEqual(['invoke', 'push', 'link-close']);
    h.client.stop();
  });

  it('畸形 invoke 仍交给业务层生成结构化拒绝', async () => {
    const h = makeHarness();
    const frames: Envelope[] = [];
    h.client.onFrame((e) => frames.push(e));
    h.client.start();
    await tick();
    h.current().ack();

    h.current().push({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'malformed-invoke',
      src: 'dev-a',
      payload: { channel: 'maker:send' },
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      kind: 'invoke',
      id: 'malformed-invoke',
      payload: { channel: 'maker:send' },
    });
    h.client.stop();
  });

  it('畸形 link-close 仍交给业务层收口但不会喂活 heartbeat', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    const frames: Envelope[] = [];
    let activity: ReturnType<typeof setInterval> | null = null;
    try {
      h.client.onFrame((env) => frames.push(env));
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();

      const malformed = {
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'dev-a',
        payload: {},
      } as unknown as Envelope;
      activity = setInterval(() => ws.push(malformed), 4);
      await vi.advanceTimersByTimeAsync(50);
      if (activity) clearInterval(activity);
      activity = null;

      expect(frames.length).toBeGreaterThan(0);
      expect(ws.terminated).toBe(true);
      expect(h.client.getStatus()).toBe('connecting');
    } finally {
      if (activity) clearInterval(activity);
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('epoch 守卫:过期 socket 的迟到 close/message 回调被忽略,不触发额外重连', async () => {
    const h = makeHarness();
    const routeChanges: unknown[] = [];
    h.client.onPeerRouteStateChanged((change) => routeChanges.push(change));
    h.client.start();
    await tick();
    h.current().ack();
    const stale = h.current();

    stale.emit('close', 1006);
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    const fresh = h.current();

    stale.emit('close', 1006);
    stale.emit('message', { toString: () => 'garbage-from-stale' });
    stale.emit('message', {
      toString: () => JSON.stringify({
        v: PROTOCOL_VERSION,
        kind: 'relay-error',
        payload: { code: 'DEVICE_OFFLINE', message: 'stale', dst: 'dev-b' },
      }),
    });
    await tick(25);
    expect(h.sockets.length).toBe(2);
    expect(routeChanges).toHaveLength(0);

    fresh.ack();
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('离线时 sendPresence / sendPush 静默忽略(不发帧、不抛、不排队)', async () => {
    const h = makeHarness();
    expect(() => h.client.sendPresence({ busy: true })).not.toThrow();
    expect(() => h.client.sendPush('dev-b', 'maker:event', {})).not.toThrow();

    h.client.start();
    await tick();
    h.client.sendPush('dev-b', 'maker:event', { stale: true });
    expect(h.current().sent.some((e) => e.kind === 'push')).toBe(false);

    h.current().ack();
    expect(h.current().sent.some((e) => e.kind === 'push')).toBe(false);
    h.client.sendPush('dev-b', 'maker:event', { x: 1 });
    expect(h.current().sent.some((e) => e.kind === 'push' && e.dst === 'dev-b')).toBe(true);
    h.client.stop();
  });

  it('presence 背压时合并最新状态并有界重试，不向 host 抛异常', async () => {
    const h = makeHarness({ timing: { presenceRetryIntervalMs: 5 } });
    h.client.start();
    await tick();
    h.current().ack();
    h.current().bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;

    expect(() => h.client.sendPresence({ busy: true })).not.toThrow();
    expect(() => h.client.sendPresence({ remoteControlEnabled: false })).not.toThrow();
    expect(h.current().sent.some((env) => env.kind === 'presence-set')).toBe(false);

    h.current().bufferedAmount = 0;
    for (
      let attempt = 0;
      attempt < 40 && !h.current().sent.some((env) => env.kind === 'presence-set');
      attempt += 1
    ) {
      await tick(10);
    }
    expect(h.current().sent.filter((env) => env.kind === 'presence-set')).toEqual([
      expect.objectContaining({
        payload: {
          busy: true,
          remoteControlEnabled: false,
        },
      }),
    ]);
    h.client.stop();
  });

  it('connectNow:绕开挂起的退避计时器立即重连', async () => {
    const h = makeHarness({ timing: { reconnectBaseMs: 10_000, reconnectMaxMs: 30_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    expect(h.sockets.length).toBe(1);

    h.current().emit('close', 1006);
    expect(h.client.getStatus()).toBe('connecting');
    await tick(20);
    expect(h.sockets.length).toBe(1);

    h.client.connectNow();
    await tick();
    expect(h.sockets.length).toBe(2);
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('connectNow keepInFlightAttempt:回前台闪烁不丢弃仍在握手窗口内的连接', async () => {
    const h = makeHarness({ timing: { handshakeTimeoutMs: 12_000 } });
    h.client.start();
    await tick();
    expect(h.sockets.length).toBe(1);
    expect(h.client.getStatus()).toBe('connecting');

    h.client.connectNow('appstate-active', { keepInFlightAttempt: true });
    await tick();
    expect(h.sockets.length).toBe(1);
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');

    h.current().emit('close', 1006);
    h.client.connectNow('network-change');
    await tick();
    const before = h.sockets.length;
    h.client.connectNow('network-change');
    await tick();
    expect(h.sockets.length).toBe(before + 1);
    h.client.stop();
  });

  it('connectNow keepInFlightAttempt:慢升级后 hello/ack 新窗口内回前台仍保留连接', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { handshakeTimeoutMs: 15, getTokenTimeoutMs: 1, pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = h.current();
      await vi.advanceTimersByTimeAsync(12);
      socket.emit('open');
      await vi.advanceTimersByTimeAsync(10);
      h.client.connectNow('appstate-active', { keepInFlightAttempt: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sockets).toHaveLength(1);
      expect(socket.terminated).toBe(false);
      socket.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
        serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1',
      } });
      expect(h.client.getStatus()).toBe('online');
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('connectNow keepInFlightAttempt:挂起后超过握手窗口的旧尝试与退避等待照常立即重连', async () => {
    const h = makeHarness({ timing: { handshakeTimeoutMs: 12_000, reconnectBaseMs: 10_000, reconnectMaxMs: 30_000 } });
    const realNow = Date.now;
    try {
      h.client.start();
      await tick();
      expect(h.sockets.length).toBe(1);
      const resumedAt = realNow() + 60_000;
      Date.now = () => resumedAt;
      h.client.connectNow('appstate-active', { keepInFlightAttempt: true });
      await tick();
      expect(h.sockets.length).toBe(2);
      Date.now = realNow;

      h.current().ack();
      h.current().emit('close', 1006);
      await tick(20);
      const parked = h.sockets.length;
      h.client.connectNow('appstate-active', { keepInFlightAttempt: true });
      await tick();
      expect(h.sockets.length).toBe(parked + 1);
    } finally {
      Date.now = realNow;
      h.client.stop();
    }
  });

  it('connectNow:online 时为空操作,不打断健康连接', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    expect(h.sockets.length).toBe(1);

    h.client.connectNow();
    await tick();
    expect(h.sockets.length).toBe(1);
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('restartConnection 丢弃半开 socket 并复位所有 peer 的旧 link 状态', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
    await establishInboundReliableLink(h, 'force-stream-a', 1, 'ctrl-force-a');
    await establishInboundReliableLink(h, 'force-stream-b', 1, 'ctrl-force-b');
    expect(h.client.isLinkReady('ctrl-force-a')).toBe(true);
    expect(h.client.isLinkReady('ctrl-force-b')).toBe(true);

    h.client.restartConnection('system-resume');
    expect(h.client.isLinkReady('ctrl-force-a')).toBe(false);
    expect(h.client.isLinkReady('ctrl-force-b')).toBe(false);
    await tick();
    expect(h.sockets.length).toBe(2);
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');

    h.client.sendInvokeResult('ctrl-force-a', 'req-force-a', { ok: true, result: 'a' });
    h.client.sendInvokeResult('ctrl-force-b', 'req-force-b', { ok: true, result: 'b' });
    const resent = h.current().sent.filter((env) => env.kind === 'invoke-result');
    expect(resent).toHaveLength(2);
    expect(resent.map((env) => env.id)).toEqual(['req-force-a', 'req-force-b']);
    expect(resent.map((env) => env.payload)).toEqual([
      { ok: true, result: 'a' },
      { ok: true, result: 'b' },
    ]);
    h.client.stop();
  });

  it('connectNow:stopped 后也能拉起连接(等价 start)', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    h.client.stop();
    expect(h.client.getStatus()).toBe('stopped');

    h.client.connectNow();
    await tick();
    expect(h.sockets.length).toBe(2);
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('waitUntilOnline:online 时立即 resolve', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    await expect(h.client.waitUntilOnline(50)).resolves.toBeUndefined();
    h.client.stop();
  });

  it.each([4429, 1012, 1013, 1006])(
    'waitUntilOnline:80 callers share backoff and recover after close %i', async (code) => {
      vi.useFakeTimers();
      const random = vi.spyOn(Math, 'random').mockReturnValue(0);
      const h = makeHarness({ timing: {
        reconnectBaseMs: 1_000, reconnectMaxMs: 8_000,
        congestionBackoffBaseMs: 1_000, congestionBackoffMaxMs: 8_000,
      } });
      const waits: Promise<string>[] = [];
      const wait = () => waits.push(h.client.waitUntilOnline(10_000).then(
        () => 'online', (error: DeviceLinkError) => error.code,
      ));
      try {
        h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
        h.current().emit('close', code);
        for (let wave = 0; wave < 5; wave++) {
          for (let caller = 0; caller < 16; caller++) wait();
          await vi.advanceTimersByTimeAsync(0);
          if (h.sockets.length > 1) h.current().emit('close', code);
          await vi.advanceTimersByTimeAsync(50);
        }
        expect(h.sockets).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(449);
        expect(h.sockets).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.sockets).toHaveLength(2);
        const attempt = h.current();
        wait();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.current()).toBe(attempt);
        expect(attempt.closed).toBeNull();

        attempt.emit('close', code);
        wait();
        await vi.advanceTimersByTimeAsync(1_399);
        expect(h.sockets).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.sockets).toHaveLength(3);
        h.current().ack();
        expect(await Promise.all(waits)).toEqual(Array(82).fill('online'));
      } finally { h.client.stop(); random.mockRestore(); vi.useRealTimers(); }
    },
  );

  it('waitUntilOnline:超时仍未上线 → NOT_CONNECTED(让上层感知并重试)', async () => {
    const h = makeHarness({ token: null });
    h.client.start();
    await tick(20);
    expect(h.client.getStatus()).toBe('connecting');
    await expect(h.client.waitUntilOnline(30)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    h.client.stop();
  });

  it('waitUntilOnline:stopped 时立即 NOT_CONNECTED(不自动拉起连接)', async () => {
    const h = makeHarness();
    await expect(h.client.waitUntilOnline(50)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(h.sockets.length).toBe(0);
  });

  it('waitUntilOnline:waitUntilOnlineAllowed 返回 false 且未上线时立即 NOT_CONNECTED，且已上线与退避重连循环不受抑制', async () => {
    vi.useFakeTimers();
    let allowed = false;
    let blockSocket = true;
    const warn = vi.fn();
    const debug = vi.fn();
    const h = makeHarness({
      waitUntilOnlineAllowed: () => allowed,
      logger: { debug, info: vi.fn(), warn, error: vi.fn() },
      beforeSocket: () => {
        if (blockSocket) throw Object.assign(new Error('LOCAL_PARKED'), { retryAt: Date.now() + 60_000, quietBackoff: true });
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      await expect(h.client.waitUntilOnline(5_000)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(h.sockets.length).toBe(0);
      expect(warn).not.toHaveBeenCalled();

      allowed = true;
      blockSocket = false;
      await vi.advanceTimersByTimeAsync(65_000);
      expect(h.sockets.length).toBe(1);
      h.current().ack();
      expect(h.client.getStatus()).toBe('online');

      allowed = false;
      await expect(h.client.waitUntilOnline(50)).resolves.toBeUndefined();
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('transportAllowed 初始为 false 且仅在 createWebSocket 内置为 true 时仍可达 socket 工厂并上线', async () => {
    let encrypted = false;
    const h = makeHarness({
      transportAllowed: () => encrypted,
      beforeSocket: () => { encrypted = true; },
    });
    h.client.start();
    const waiting = h.client.waitUntilOnline(1_000);
    await tick();
    expect(h.sockets.length).toBe(1);
    h.current().ack();
    await expect(waiting).resolves.toBeUndefined();
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('默认行为(桌面)不受影响:不调用 connectNow/waitUntilOnline 时,断线仍按退避不提前重连', async () => {
    const h = makeHarness({ timing: { reconnectBaseMs: 50, reconnectMaxMs: 200 } });
    h.client.start();
    await tick();
    h.current().ack();

    h.current().emit('close', 1006);
    await tick(20);
    expect(h.sockets.length).toBe(1);
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('getToken 挂起超过 getTokenTimeoutMs → 走退避重连,不永久卡在 connecting', async () => {
    const sockets: FakeWs[] = [];
    let calls = 0;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://test/api/device-link/ws',
      getToken: () => {
        calls++;
        return calls === 1 ? new Promise<string | null>(() => {}) : Promise.resolve('jwt-token');
      },
      getHello: () => ({
        deviceName: 'Test Mac',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        return ws;
      },
      timing: { getTokenTimeoutMs: 10, reconnectBaseMs: 5, reconnectMaxMs: 40 },
    });
    client.start();
    await tick(5);
    expect(sockets.length).toBe(0);
    for (let i = 0; i < 40 && sockets.length < 1; i++) await tick(10);
    expect(sockets.length).toBe(1);
    sockets[0].ack();
    expect(client.getStatus()).toBe('online');
    client.stop();
  });

  it('异步 WsFactory:resolve 时世代已变 → 关掉孤儿 socket 且不挂到 client 上', async () => {
    const sockets: FakeWs[] = [];
    let release!: (ws: WsLike) => void;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://test/api/device-link/ws',
      getToken: async () => 'jwt-token',
      getHello: () => ({
        deviceName: 'Test Mac',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () =>
        new Promise<WsLike>((resolve) => {
          release = resolve;
        }),
      timing: { reconnectBaseMs: 5, reconnectMaxMs: 40 },
    });
    client.start();
    await tick();
    client.stop();
    const orphan = new FakeWs();
    sockets.push(orphan);
    release(orphan);
    await tick();
    expect(orphan.closed).not.toBeNull();
    expect(client.getStatus()).toBe('stopped');
  });

  it('异步 WsFactory:过期的 reject 被忽略,不改状态也不排重连', async () => {
    const statuses: string[] = [];
    let rejectFirst!: (err: Error) => void;
    let factoryCalls = 0;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://test/api/device-link/ws',
      getToken: async () => 'jwt-token',
      getHello: () => ({
        deviceName: 'Test Mac',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        factoryCalls += 1;
        if (factoryCalls === 1) {
          return new Promise<WsLike>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return new FakeWs();
      },
      timing: { reconnectBaseMs: 5, reconnectMaxMs: 40 },
    });
    client.onStatusChange((s) => statuses.push(s));
    client.start();
    await tick();
    client.stop();
    statuses.length = 0;
    rejectFirst(new Error('proxy agent unavailable'));
    await tick(20);
    expect(statuses).toEqual([]);
    expect(factoryCalls).toBe(1);
  });

  it('握手超时(open 后 hello-ack 一直不来)→ 强制断开走退避重连', async () => {
    const h = makeHarness({ timing: { handshakeTimeoutMs: 15, reconnectBaseMs: 5, reconnectMaxMs: 40 } });
    h.client.start();
    await tick();
    const first = h.current();
    first.emit('open');
    for (let i = 0; i < 40 && h.sockets.length < 2; i++) await tick(10);
    expect(h.sockets.length).toBeGreaterThanOrEqual(2);
    expect(first.terminated || first.closed !== null).toBe(true);
    for (let i = 0; i < 20 && h.client.getStatus() !== 'online'; i++) {
      h.current().ack();
      await tick();
    }
    expect(h.client.getStatus()).toBe('online');
    h.client.stop();
  });

  it('握手超时也覆盖 open 从未到来的场景(TCP 升级挂死)', async () => {
    const h = makeHarness({ timing: { handshakeTimeoutMs: 15, reconnectBaseMs: 5, reconnectMaxMs: 40 } });
    h.client.start();
    await tick();
    expect(h.sockets.length).toBe(1);
    for (let i = 0; i < 40 && h.sockets.length < 2; i++) await tick(10);
    expect(h.sockets.length).toBeGreaterThanOrEqual(2);
    h.client.stop();
  });

  it('连续 2 次握手超时后窗口翻倍(2×),hello-ack 上线后复位', async () => {
    const warns: string[] = [];
    const h = makeHarness({
      logger: {
        debug: () => {},
        info: () => {},
        warn: (...args: unknown[]) => warns.push(args.map(String).join(' ')),
        error: () => {},
      },
      timing: { handshakeTimeoutMs: 15, reconnectBaseMs: 5, reconnectMaxMs: 10 },
    });
    const handshakeWarns = () => warns.filter((w) => w.includes('handshake not completed'));
    h.client.start();
    for (let i = 0; i < 200 && handshakeWarns().length < 3; i++) await tick(5);
    const seen = handshakeWarns();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen[0]).toContain('within 15ms');
    expect(seen[1]).toContain('within 15ms');
    expect(seen[2]).toContain('within 30ms');
    for (let i = 0; i < 20 && h.client.getStatus() !== 'online'; i++) {
      h.current().ack();
      await tick();
    }
    expect(h.client.getStatus()).toBe('online');
    const before = handshakeWarns().length;
    h.current().emit('close', 1006);
    for (let i = 0; i < 200 && handshakeWarns().length <= before; i++) await tick(5);
    expect(handshakeWarns()[before]).toContain('within 15ms');
    h.client.stop();
  });

  it('心跳僵死时无 terminate 实现(RN WebSocket)→ fallback close 回收 socket', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 8, pongMissLimit: 1 } });
    h.client.start();
    await tick();
    const first = h.current();
    (first as { terminate?: () => void }).terminate = undefined;
    first.ack();
    for (let i = 0; i < 100 && first.closed === null; i++) await tick(10);
    expect(first.closed).not.toBeNull();
    expect(h.client.getStatus()).toBe('connecting');
    h.client.stop();
  });

  it('restartConnection:online(可能半开假活)也强制重建并复位 link 状态;stopped 不拉起', async () => {
    const h = makeHarness({ timing: { reconnectBaseMs: 5, reconnectMaxMs: 10 } });
    h.client.start();
    await tick();
    h.current().ack();
    await tick();
    expect(h.client.getStatus()).toBe('online');
    await establishInboundReliableLink(h, 'resume-stream', 1, 'ctrl-resume');

    const before = h.sockets.length;
    h.client.restartConnection('system-resume');
    await tick();
    expect(h.sockets.length).toBe(before + 1);
    h.current().ack();
    await tick();
    expect(h.client.getStatus()).toBe('online');
    h.client.sendInvokeResult('ctrl-resume', 'req-after-resume', { ok: true, result: 1 });
    const resent = h.current().sent.filter((e) => e.kind === 'invoke-result');
    expect(resent).toHaveLength(1);
    expect(resent[0]!.payload).toMatchObject({ ok: true, result: 1 });

    h.client.stop();
    const count = h.sockets.length;
    h.client.restartConnection('after-stop');
    await tick(20);
    expect(h.sockets.length).toBe(count);
    expect(h.client.getStatus()).toBe('stopped');
  });

  it('suspendConnectionsForSystemSleep 正常关闭 relay、保持期内不重连，唤醒或清醒满保持期后重连', async () => {
    vi.useFakeTimers();
    const onSystemSuspendHoldExpired = vi.fn();
    const h = makeHarness({ timing: { reconnectBaseMs: 5, reconnectMaxMs: 10, pingIntervalMs: 600_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      expect(h.client.getStatus()).toBe('online');
      const asleep = h.current();
      h.client.suspendConnectionsForSystemSleep('system-suspend', onSystemSuspendHoldExpired);
      expect(asleep.closed).toEqual({ code: 1001, reason: 'system-suspend' });
      expect(h.client.getStatus()).toBe('connecting');
      const count = h.sockets.length;
      await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS - 1);
      expect(h.sockets.length).toBe(count);

      h.client.restartConnections('system-resume');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sockets.length).toBe(count + 1);
      expect(onSystemSuspendHoldExpired).not.toHaveBeenCalled();
      h.current().ack();
      expect(h.client.getStatus()).toBe('online');

      h.client.suspendConnectionsForSystemSleep('system-suspend', onSystemSuspendHoldExpired);
      const held = h.sockets.length;
      await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS);
      expect(h.sockets.length).toBe(held + 1);
      expect(onSystemSuspendHoldExpired).toHaveBeenCalledOnce();
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  describe('休眠期间的短暂唤醒', () => {
    let clockOffset = 0;
    const sleepFor = (ms: number) => { clockOffset += ms; };
    const suspended = async (requiresSustainedWake?: () => Promise<boolean>) => {
      vi.useFakeTimers();
      clockOffset = 0;
      const now = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => now() + clockOffset);
      const h = makeHarness({ timing: { reconnectBaseMs: 5, reconnectMaxMs: 10, pingIntervalMs: 24 * 60 * 60_000 } });
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      h.client.suspendConnectionsForSystemSleep('system-suspend', undefined, requiresSustainedWake);
      return { ...h, held: h.sockets.length };
    };
    const cleanup = (h: { client: DeviceLinkClient }) => {
      h.client.stop();
      expect(vi.getTimerCount()).toBe(0);
      vi.restoreAllMocks();
      vi.useRealTimers();
    };

    it.each([
      ['没有提供判断', undefined],
      ['网络唤醒开着', async () => false],
      ['读取失败', async () => { throw new Error('unavailable'); }],
      ['读取函数同步抛错', () => { throw new Error('unavailable'); }],
    ])('%s时与固定等待的上线时间相同', async (_name, requiresSustainedWake) => {
      const awake = await suspended(requiresSustainedWake);
      try {
        await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS - 1);
        expect(awake.sockets.length).toBe(awake.held);
        await vi.advanceTimersByTimeAsync(1);
        expect(awake.sockets.length).toBe(awake.held + 1);
      } finally { cleanup(awake); }
      const slept = await suspended(requiresSustainedWake);
      try {
        await vi.advanceTimersByTimeAsync(55_000);
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(slept.sockets.length).toBe(slept.held + 1);
      } finally { cleanup(slept); }
    });

    it('网络唤醒关着时短暂唤醒不上线，连续清醒满保持期才上线', async () => {
      const read = vi.fn(async () => true);
      const h = await suspended(read);
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        for (let i = 0; i < 6; i++) {
          sleepFor(16 * 60_000);
          await vi.advanceTimersByTimeAsync(45_000);
          expect(read).toHaveBeenCalledTimes(i + 1);
        }
        expect(h.sockets.length).toBe(h.held);
        await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS - 45_000 + 5_000);
        expect(h.sockets.length).toBe(h.held + 1);
        h.current().ack();
        sleepFor(16 * 60_000);
        vi.setSystemTime(Date.now() + 60 * 60_000);
        await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS);
        expect(h.client.getStatus()).toBe('online');
        expect(h.sockets.length).toBe(h.held + 1);
      } finally { cleanup(h); }
    });

    it('一直没有睡着时不受网络唤醒设置影响，修改系统时间不算睡过', async () => {
      const read = vi.fn(async () => true);
      const h = await suspended(read);
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        vi.setSystemTime(Date.now() + 60 * 60_000);
        await vi.advanceTimersByTimeAsync(10_000);
        vi.setSystemTime(Date.now() - 2 * 60 * 60_000);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(h.sockets.length).toBe(h.held + 1);
        expect(read).not.toHaveBeenCalled();
      } finally { cleanup(h); }
    });

    it('等待中接上电源后，下一次醒来重新读取并立即上线', async () => {
      const read = vi.fn(async () => true);
      const h = await suspended(read);
      try {
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(h.sockets.length).toBe(h.held);
        read.mockResolvedValue(false);
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(read).toHaveBeenCalledTimes(2);
        expect(h.sockets.length).toBe(h.held + 1);
      } finally { cleanup(h); }
    });

    it.each([8_000, 16 * 60_000])('读取期间又睡着 %i 毫秒时丢弃旧结果并重新读取', async (sleptMs) => {
      const answers: Array<(required: boolean) => void> = [];
      const h = await suspended(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
      try {
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(answers).toHaveLength(1);
        sleepFor(sleptMs);
        answers[0]!(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.sockets.length).toBe(h.held);
        expect(answers).toHaveLength(2);
        answers[1]!(true);
        await vi.advanceTimersByTimeAsync(45_000);
        expect(h.sockets.length).toBe(h.held);
      } finally { cleanup(h); }
    });

    it.each([1_000, 52_000, 58_000])('已连续清醒 %i 毫秒后再睡 8 秒会重新计时', async (awakeMs) => {
      const h = await suspended(async () => true);
      try {
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(5_000 + awakeMs);
        sleepFor(8_000);
        await vi.advanceTimersByTimeAsync(SYSTEM_SUSPEND_RECONNECT_HOLD_MS - 1);
        expect(h.sockets.length).toBe(h.held);
        await vi.advanceTimersByTimeAsync(5_001);
        expect(h.sockets.length).toBe(h.held + 1);
      } finally { cleanup(h); }
    });

    it.each(['resume', 'stop', 'suspend'] as const)('读取期间收到 %s 时，晚到的结果不生效', async (event) => {
      let answer: (required: boolean) => void = () => {};
      const read = vi.fn(() => new Promise<boolean>(resolve => { answer = resolve; }));
      const h = await suspended(read);
      try {
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(read).toHaveBeenCalledOnce();
        if (event === 'resume') h.client.restartConnections('system-resume');
        else if (event === 'stop') h.client.stop();
        else h.client.suspendConnectionsForSystemSleep('system-suspend', undefined, read);
        await vi.advanceTimersByTimeAsync(0);
        const expected = h.held + (event === 'resume' ? 1 : 0);
        expect(h.sockets.length).toBe(expected);
        if (event === 'resume') h.current().ack();
        answer(false);
        await vi.advanceTimersByTimeAsync(45_000);
        expect(h.sockets.length).toBe(expected);
      } finally { cleanup(h); }
    });

    it('用户回到电脑前时，只有正在等待才立即重连', async () => {
      const h = await suspended(async () => true);
      try {
        sleepFor(16 * 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(h.sockets.length).toBe(h.held);
        h.client.endSystemSleepHold();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.sockets.length).toBe(h.held + 1);
        h.client.endSystemSleepHold();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.sockets.length).toBe(h.held + 1);
      } finally { cleanup(h); }
    });
  });

  it('stop 后不再重连', async () => {
    const h = makeHarness();
    h.client.start();
    await tick();
    h.current().ack();
    h.client.stop();
    const count = h.sockets.length;
    await tick(30);
    expect(h.sockets.length).toBe(count);
    expect(h.client.getStatus()).toBe('stopped');
  });

  describe('connection issue(连接问题旁路通道)', () => {
    it('4409 被顶号 → issue=replaced;重连成功 online 后清除(null)', async () => {
      const h = makeHarness();
      const issues: unknown[] = [];
      h.client.onConnectionIssue((i) => issues.push(i));
      h.client.start();
      await tick();
      h.current().ack();

      h.current().emit('close', 4409, 'replaced by new connection');
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'replaced', closeCode: 4409 });
      expect(issues).toHaveLength(1);

      await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
      h.current().ack();
      expect(h.client.getConnectionIssue()).toBeNull();
      expect(issues).toHaveLength(2);
      expect(issues[1]).toBeNull();
      h.client.stop();
    });

    it('升级失败 401:close 无码可辨,靠 socket error message 分类为 auth-failed', async () => {
      const h = makeHarness();
      h.client.start();
      await tick();
      const ws = h.current();
      ws.emit('error', new Error("Unexpected server response: 401"));
      ws.emit('close', 1006);
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'auth-failed' });
      h.client.stop();
    });

    it('4429 连接数超限 → too-many-connections;4400 版本 reason → version-mismatch', async () => {
      const h = makeHarness();
      h.client.start();
      await tick();
      h.current().emit('close', 4429, 'too many connections');
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'too-many-connections' });

      await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
      h.current().emit('close', 4400, 'protocol version mismatch');
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'version-mismatch' });
      h.client.stop();
    });

    it('连接级 relay-error VERSION_MISMATCH(无 pending id)→ 记 version-mismatch issue,不依赖 close reason', async () => {
      const h = makeHarness();
      h.client.start();
      await tick();
      const ws = h.current();
      ws.emit('open');
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'relay-error',
        payload: { code: 'VERSION_MISMATCH', message: 'protocol version mismatch: client v1, server v2' },
      });
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'version-mismatch' });
      ws.emit('close', 4400, '');
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'version-mismatch' });
      h.client.stop();
    });

    it('hello-ack 客户端侧版本校验失败 → 直接记 version-mismatch issue', async () => {
      const h = makeHarness();
      h.client.start();
      await tick();
      const ws = h.current();
      ws.emit('open');
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        payload: { serverProtocolVersion: PROTOCOL_VERSION + 1, deviceId: 'd', userId: 'u' },
      });
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'version-mismatch' });
      h.client.stop();
    });

    it('普通断线(1006 无 error)不产生 issue;也不清除已有 issue', async () => {
      const h = makeHarness();
      h.client.start();
      await tick();
      h.current().ack();
      h.current().emit('close', 1006);
      expect(h.client.getConnectionIssue()).toBeNull();

      await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
      const ws2 = h.current();
      ws2.emit('error', new Error("Expected HTTP 101 response but was '401 Unauthorized'"));
      ws2.emit('close', 1006);
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'auth-failed' });
      await vi.waitFor(() => expect(h.sockets).toHaveLength(3));
      h.current().emit('close', 1006);
      expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'auth-failed' });
      h.client.stop();
    });

    it('同类 issue 重复发生只通知一次;stop 清除 issue', async () => {
      const h = makeHarness();
      const issues: unknown[] = [];
      h.client.onConnectionIssue((i) => issues.push(i));
      h.client.start();
      await tick();
      const ws = h.current();
      ws.emit('error', new Error('Unexpected server response: 401'));
      ws.emit('close', 1006);
      await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
      const ws2 = h.current();
      ws2.emit('error', new Error('Unexpected server response: 401'));
      ws2.emit('close', 1006);
      expect(issues).toHaveLength(1);

      h.client.stop();
      expect(h.client.getConnectionIssue()).toBeNull();
      expect(issues).toHaveLength(2);
      expect(issues[1]).toBeNull();
    });

    describe('unstable(反复连上又掉)', () => {
      const flappy = () =>
        makeHarness({ timing: { reconnectStableResetMs: 60, pingIntervalMs: 10_000 } });

      async function flap(h: Harness, first = false): Promise<void> {
        if (first) h.client.start();
        await tick(first ? 0 : 45);
        h.current().ack();
        h.current().emit('close', 1006);
      }

      it('前两次短命不打扰用户,第三次连续才判 unstable', async () => {
        const h = flappy();
        await flap(h, true);
        expect(h.client.getConnectionIssue()).toBeNull();
        await flap(h);
        expect(h.client.getConnectionIssue()).toBeNull();
        await flap(h);
        expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'unstable' });
        h.client.stop();
      });

      it('hello-ack 不会立即清除 unstable,稳定在线满一个周期后才清除', async () => {
        const h = flappy();
        await flap(h, true);
        await flap(h);
        await flap(h);
        expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'unstable' });
        await tick(45);
        h.current().ack();
        expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'unstable' });
        await tick(80);
        expect(h.client.getConnectionIssue()).toBeNull();
        h.current().emit('close', 1006);
        expect(h.client.getConnectionIssue()).toBeNull();
        h.client.stop();
      });

      it('具体的 4409 replaced 优先于 unstable,主动 stop 不计入', async () => {
        const h = flappy();
        h.client.start();
        await tick();
        for (let i = 0; i < 3; i++) {
          if (i > 0) await tick(45);
          h.current().ack();
          h.current().emit('close', 4409, 'replaced by new connection');
        }
        expect(h.client.getConnectionIssue()).toMatchObject({ kind: 'replaced', closeCode: 4409 });
        h.client.stop();

        const stopped = flappy();
        for (let i = 0; i < 3; i++) {
          stopped.client.start();
          await tick();
          stopped.current().ack();
          stopped.client.stop();
        }
        expect(stopped.client.getConnectionIssue()).toBeNull();
      });
    });
  });

  describe('客户端主动重建(connect 重入丢弃在用 socket)', () => {
    const silent = () => {};

    it('握手途中 connectNow:丢弃在用 socket、带 reason 打 INFO 排障锚点', async () => {
      const info = vi.fn();
      const h = makeHarness({ logger: { debug: silent, info, warn: silent, error: silent } });
      h.client.start();
      await tick();
      const first = h.current();
      first.emit('open');
      h.client.connectNow('appstate-active');
      await tick();

      expect(h.sockets.length).toBe(2);
      expect(first.closed).toMatchObject({ code: 1000 });
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining('discarding live socket for reconnect (reason=appstate-active, pending=0'),
      );
      h.current().ack();
      expect(h.client.getStatus()).toBe('online');
      h.client.stop();
    });

    it('重建丢弃 socket 时立即 fail in-flight 请求(不等 requestTimeoutMs)', async () => {
      const h = makeHarness({ timing: { requestTimeoutMs: 60_000 } });
      h.client.start();
      await tick();
      h.current().ack();
      const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] });

      void (h.client as unknown as { connect(reason: string): Promise<void> }).connect('forced-test');
      await expect(p).rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });
      h.client.stop();
    });

    it('重复 hello-ack(已在线)只打判别日志:不重连、不影响 in-flight 请求', async () => {
      const info = vi.fn();
      const h = makeHarness({ logger: { debug: silent, info, warn: silent, error: silent } });
      h.client.start();
      await tick();
      const ws = h.current();
      ws.ack();
      const p = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] });
      const sentInvoke = ws.sent.find((e) => e.kind === 'invoke')!;

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'dev-self', userId: 'u1' },
      });
      expect(h.client.getStatus()).toBe('online');
      expect(h.sockets.length).toBe(1);
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining('duplicate hello-ack while already online'),
      );

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: sentInvoke.id,
        src: 'dev-b',
        payload: { ok: true, result: [] },
      });
      await expect(p).resolves.toMatchObject({ ok: true });
      h.client.stop();
    });
  });

  describe('可靠传输死锁自愈(2026-08-03 线上实锤:被控端回程队列冻结)', () => {
    async function makeLinkDownPeer(h: Harness, src = 'ctrl-1'): Promise<void> {
      await tick();
      h.current().ack();
      await tick();
      await establishInboundReliableLink(h, `stream-${src}`, 1, src);
      const socketCount = h.sockets.length;
      h.current().emit('close', 1006);
      await vi.waitFor(() => expect(h.sockets).toHaveLength(socketCount + 1));
      h.current().ack();
      await tick();
      expect(h.client.getStatus()).toBe('online');
    }

    it('B:link 未就绪且 relay 在线时,invoke-result 降级 legacy 裸帧直发', async () => {
      const h = makeHarness({ timing: { reconnectBaseMs: 5, reconnectMaxMs: 10 } });
      h.client.start();
      await makeLinkDownPeer(h);

      h.client.sendInvokeResult('ctrl-1', 'req-legacy', { ok: true, result: 42 });
      const sent = h.current().sent.filter((e) => e.kind === 'invoke-result');
      expect(sent).toHaveLength(1);
      expect(sent[0]!.id).toBe('req-legacy');
      expect(sent[0]!.payload).toMatchObject({ ok: true, result: 42 });
      h.client.stop();
    });

    it('keeps the direct result escape path usable when retained live replies fill the bounded queue', async () => {
      const h = makeHarness({ timing: {
        reconnectBaseMs: 5, reconnectMaxMs: 10,
        pingIntervalMs: 60_000, stalledLinkPendingMaxAgeMs: 60_000,
      } });
      h.client.start();
      let now = 100;
      let clock: ReturnType<typeof vi.spyOn> | undefined;
      try {
        await makeLinkDownPeer(h);
        clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
        for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
          h.client.sendInvokeResult('ctrl-1', `retained-${i}`, { ok: true, result: i });
        }
        expect(() => h.client.sendInvokeResult('ctrl-1', 'overflow-result', { ok: true, result: 42 })).toThrow(/burst budget/);
        now += 25;
        await tick();
        expect(() => h.client.sendInvokeResult('ctrl-1', 'overflow-result', { ok: true, result: 42 })).not.toThrow();
        const direct = h.current().sent.find(env => env.id === 'overflow-result');
        expect(direct?.payload).toEqual({ ok: true, result: 42 });
        expect(() => h.client.sendPush('ctrl-1', 'non-discardable-event', {})).toThrow(/buffer is full/);
      } finally {
        h.client.stop();
        clock?.mockRestore();
      }
    });

    it('names the channels filling a reliable queue and the other peers sharing the socket', async () => {
      const warn = vi.fn();
      const h = makeHarness({
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        timing: { reconnectBaseMs: 5, reconnectMaxMs: 10, pingIntervalMs: 60_000, stalledLinkPendingMaxAgeMs: 60_000 },
      });
      h.client.start();
      try {
        await tick();
        h.current().ack();
        await tick();
        await establishInboundReliableLink(h, 'stream-ctrl-1', 1, 'ctrl-1');
        await establishInboundReliableLink(h, 'stream-ctrl-2', 1, 'ctrl-2');
        const socketCount = h.sockets.length;
        h.current().emit('close', 1006);
        await vi.waitFor(() => expect(h.sockets).toHaveLength(socketCount + 1));
        h.current().ack();
        await tick();
        const reply = (src: string, id: string, channel: string, result: unknown) => {
          h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke', src, id, payload: { channel, args: [] } });
          h.client.sendInvokeResult(src, id, { ok: true, result });
        };
        for (let i = 0; i < 3; i++) reply('ctrl-2', `other-${i}`, 'local-db:sessions:list', []);
        const backlog = () => warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('send backlog'));
        for (let i = 0; i < BACKLOG_WARN_MESSAGES - 1; i++) {
          if (i < 8) reply('ctrl-1', `snapshot-${i}`, 'maker:remote-resources:invoke', 'x'.repeat(8 * 1024));
          else reply('ctrl-1', `view-${i}`, 'local-db:messages:view', []);
        }
        expect(backlog()).toEqual([]);
        reply('ctrl-1', 'unknown-reply', 'not-a-registered-channel', []);
        const [high] = backlog();
        expect(high).toMatch(/send backlog high dst=ctrl-1 pending=48\//);
        expect(high).toMatch(/top=\[result:maker:remote-resources:invoke=8\/\d+KiB,result:local-db:messages:view=39\/\d+KiB/);
        expect(high).toContain('result:unknown=1/');
        expect(high).not.toContain('not-a-registered-channel');
        expect(high).toMatch(/otherPeers=1\/\d+KiB \[ctrl-2=3\/\d+KiB\]/);
        reply('ctrl-1', 'x'.repeat(4096), 'local-db:messages:view', []);
        const remembered = [...h.client['inboundInvokeChannels']].flat().join('');
        expect(remembered).not.toContain('not-a-registered-channel');
        expect(remembered).not.toContain('x'.repeat(4096));
        for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - BACKLOG_WARN_MESSAGES - 1; i++) {
          reply('ctrl-1', `fill-${i}`, 'local-db:messages:view', []);
        }
        expect(backlog()).toHaveLength(1);
        expect(() => h.client.sendPush('ctrl-1', 'non-discardable-event', {})).toThrow(/buffer is full/);
        expect(() => h.client.sendPush('ctrl-1', 'non-discardable-event', {})).toThrow(/buffer is full/);
        expect(backlog()).toHaveLength(2);
        expect(backlog()[1]).toMatch(/send backlog full dst=ctrl-1 pending=64\//);
      } finally {
        h.client.stop();
      }
    });

    it('names scoped peers by device and keeps direct-path frames out of the shared relay totals', () => {
      const focus = providerShareGuestPeer('share-a', 'member-a', 'deviceaa-1');
      const peers = new Map([
        [focus, { pendingBytes: 3072, pending: new Map([
          [1, { bytes: 2048, diagChannel: 'result:unknown', path: 'direct' }],
          [2, { bytes: 1024, diagChannel: 'result:unknown' }],
        ]) }],
        [providerShareGuestPeer('share-a', 'member-b', 'devicebb-2'), { pendingBytes: 2048, pending: new Map([[1, { bytes: 2048 }]]) }],
        [sharedTaskGuestPeer('task-x', 'member-c', 'devicecc-3'), { pendingBytes: 1024, pending: new Map([[1, { bytes: 1024, path: 'relay' }]]) }],
        ['direct-only-peer', { pendingBytes: 4096, pending: new Map([[1, { bytes: 4096, path: 'direct' }]]) }],
      ]);
      const line = summarizeBacklog(focus, peers, 'high');
      expect(line).toMatch(/dst=share:deviceaa pending=2\/3KiB direct=1\/2KiB top=\[result:unknown=2\/3KiB\]/);
      expect(line).toMatch(/otherPeers=2\/3KiB \[share:devicebb=1\/2KiB,task:devicecc=1\/1KiB\] otherDirect=1\/4KiB$/);
      expect(line).not.toMatch(/share-a|task-x|member|direct-o/);
    });

    it('keeps computers that share an id prefix apart in log lines; plain production ids are unchanged', () => {
      const macA = `dev-dev-${'a1'.repeat(28)}`, macB = `dev-dev-${'b2'.repeat(28)}`;
      const cloud = `cloud-device-${'c3'.repeat(12)}`, production = 'd4'.repeat(32);
      const peers = new Map([macA, macB, cloud, production].map((id) => [id, { pendingBytes: 1024, pending: new Map([[1, { bytes: 1024 }]]) }]));
      const line = summarizeBacklog(macA, peers, 'high');
      expect(line).toMatch(/dst=dev-dev-a1a1a1a1 /);
      expect(line).toMatch(/\[(?=.*dev-dev-b2b2b2b2=)(?=.*cloud-device-c3c3c3c3=)(?=.*d4d4d4d4=).*\]/);
      expect([macA, macB, cloud, production].map(diagnosticRef))
        .toEqual(['dev-dev-a1a1a1a1', 'dev-dev-b2b2b2b2', 'cloud-device-c3c3c3c3', 'd4d4d4d4']);
    });

    it.each([
      { megabytes: 3, code: 'BACKPRESSURE' },
      { megabytes: 5, code: 'PAYLOAD_TOO_LARGE' },
    ])('reports $code for a $megabytes MB result when the unlinked reliable queue is full', async ({ megabytes, code }) => {
      const h = makeHarness({ timing: {
        reconnectBaseMs: 5, reconnectMaxMs: 10,
        pingIntervalMs: 60_000, stalledLinkPendingMaxAgeMs: 60_000,
      } });
      h.client.start();
      try {
        await makeLinkDownPeer(h);
        for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
          h.client.sendInvokeResult('ctrl-1', `retained-${i}`, { ok: true, result: i });
        }
        expect(() => h.client.sendInvokeResult('ctrl-1', 'large-result', {
          ok: true, result: 'x'.repeat(megabytes * 1024 * 1024),
        })).toThrow(expect.objectContaining({ code }));
        expect(h.current().sent.some(env => env.id === 'large-result')).toBe(false);
      } finally {
        h.client.stop();
      }
    });

    it('A:link 断开状态下陈旧的 push 前缀腾出空间,不再 BACKPRESSURE', async () => {
      const proto = DeviceLinkClient.prototype as unknown as { monotonicNow(): number };
      let nowMs = 1_000_000;
      const clock = vi.spyOn(proto, 'monotonicNow').mockImplementation(() => nowMs);
      try {
        const h = makeHarness({
          timing: { reconnectBaseMs: 5, reconnectMaxMs: 10, stalledLinkPendingMaxAgeMs: 50 },
        });
        h.client.start();
        await makeLinkDownPeer(h);

        for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
          h.client.sendPush('ctrl-1', 'maker:event', { i });
        }
        expect(() => h.client.sendPush('ctrl-1', 'maker:event', { overflow: true })).not.toThrow();
        nowMs += 51;
        expect(() => h.client.sendPush('ctrl-1', 'maker:event', { after: true })).not.toThrow();
        h.client.stop();
      } finally {
        clock.mockRestore();
      }
    });

    it.each(['down', 'awaiting-confirm'] as const)('keeps live replies past 60s in %s and replays them in order', async phase => {
      const warn = vi.fn();
      const h = makeHarness({
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        timing: { pingIntervalMs: 600_000, requestTimeoutMs: 600_000, transportRetryIntervalMs: 600_000 },
      });
      let nowMs = 1_000_000;
      const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow')
        .mockImplementation(() => nowMs);
      h.client.start();
      try {
        await tick();
        const ws = h.current();
        ws.ack();
        const abilities = [
          DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
          DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
          DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
        ];
        const reopen = async () => {
          await establishInboundReliableLink(h, 'a-stream', 1, 'peer-a', abilities);
          return ws.sent.filter(frame => frame.kind === 'link-accept' && frame.dst === 'peer-a').at(-1)!;
        };
        const ack = (accept: Envelope, ackSeq = ((accept.payload as LinkAcceptPayload).transportBaseSeq ?? 1) - 1) => {
          ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'peer-a',
            payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
              payload: { streamId: (accept.payload as LinkAcceptPayload).transportStreamId, ackSeq, linkRequestId: accept.id } } });
        };
        const receive = (seq: number, id: string, channel: string, deadlineMs?: number) => {
          const [frame] = encodeReliableFrames({
            v: PROTOCOL_VERSION, kind: 'invoke', id, dst: 'dev-self', payload: { channel, args: [] },
          }, 'a-stream', seq, 1, deadlineMs);
          ws.push({ ...frame!, src: 'peer-a' });
        };
        ack(await reopen());
        await establishInboundReliableLink(h, 'b-stream', 1, 'peer-b');
        const neighborGeneration = h.client.getPeerLinkGeneration('peer-b');
        const neighbor = h.client.invoke('peer-b', { channel: 'local-db:sessions:list', args: [1] });
        const neighborRequest = ws.sent.find(frame => frame.kind === 'invoke' && frame.dst === 'peer-b')!;

        receive(1, 'expired-read', 'local-db:messages:view', 10_000);
        receive(2, 'live-read', 'local-db:sessions:list', 90_000);
        await tick();
        h.client.sendInvokeResult('peer-a', 'expired-read', { ok: true, result: 'private-fixture-result' });
        h.client.sendInvokeResult('peer-a', 'live-read', { ok: true, result: ['live'] });
        const expired = ws.sent.find(frame => frame.id === 'expired-read')!;
        const live = ws.sent.find(frame => frame.id === 'live-read')!;
        expect(parseTransportPayload(expired.payload)?.meta.seq).toBe(1);
        expect(parseTransportPayload(live.payload)?.meta.seq).toBe(2);
        ws.push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: expired.id,
          payload: { code: 'DEVICE_OFFLINE', message: 'fixture peer offline', dst: 'peer-a' } });
        expect(h.client.isLinkReady('peer-a')).toBe(false);
        const offlineStart = ws.sent.length;
        nowMs += 60_001;
        ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'peer-b', id: neighborRequest.id,
          payload: { ok: true, result: ['neighbor-ok'] } });
        await expect(neighbor).resolves.toEqual({ ok: true, result: ['neighbor-ok'] });

        if (phase === 'down') {
          h.client.sendPush('peer-a', 'private-fixture-channel', { text: 'private-fixture-payload' });
        }
        expect(ws.sent.slice(offlineStart).filter(frame => frame.dst === 'peer-a')).toEqual([]);
        const accept = await reopen();
        receive(3, 'subscribe', 'device-link:subscribe');
        await tick();
        h.client.sendInvokeResult('peer-a', 'subscribe', { ok: true, result: { topics: ['sessions'] } });
        const bare = ws.sent.find(frame => frame.id === 'subscribe');
        expect(bare?.payload).toEqual({ ok: true, result: { topics: ['sessions'] } });
        const replayStart = ws.sent.length;
        ack(accept);
        const replayed = ws.sent.slice(replayStart).filter(frame => frame.dst === 'peer-a' && frame.kind === 'invoke-result');
        expect(replayed.map(frame => [frame.id, parseTransportPayload(frame.payload)?.meta.baseSeq]))
          .toEqual([['live-read', 2], ['subscribe', 2]]);
        expect((accept.payload as LinkAcceptPayload).transportBaseSeq).toBe(2);
        const last = parseTransportPayload(replayed.at(-1)?.payload)!;
        ack(accept, last.meta.seq);
        expect(h.client.getReliableSendQueueDepth('peer-a')).toBe(0);
        expect(h.client.getPeerLinkGeneration('peer-b')).toBe(neighborGeneration);
        expect(h.client.isLinkReady('peer-b')).toBe(true);
        expect(h.sockets).toEqual([ws]);
        const warnings = warn.mock.calls.map(([line]) => String(line)).join('\n');
        if (phase === 'down') {
          expect(warnings).toContain('trigger=push:unknown sendPhase=down');
          expect(warnings).toContain('result:local-db:messages:view=1');
          expect(warnings).toContain('result:local-db:sessions:list=1');
        }
        expect(warnings).not.toContain('private-fixture');
      } finally {
        h.client.stop();
        clock.mockRestore();
      }
    });

    it('abandons an all-stale down queue with no live replies', async () => {
      const warn = vi.fn();
      const h = makeHarness({
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        timing: { pingIntervalMs: 600_000, requestTimeoutMs: 600_000, transportRetryIntervalMs: 600_000 },
      });
      let nowMs = 1_000_000;
      const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow')
        .mockImplementation(() => nowMs);
      h.client.start();
      try {
        await tick();
        const ws = h.current();
        ws.ack();
        await establishInboundReliableLink(h, 'peer-stream', 1, 'peer-a');
        const invoke = h.client.invoke('peer-a', { channel: 'local-db:sessions:list', args: [] });
        const rejected = expect(invoke).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
        h.client.sendPush('peer-a', 'maker:event', { event: 'fixture' });
        const push = ws.sent.find(frame => frame.kind === 'push' && frame.dst === 'peer-a')!;
        ws.push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: push.id,
          payload: { code: 'DEVICE_OFFLINE', message: 'fixture peer offline', dst: 'peer-a' } });
        nowMs += 60_001;
        h.client.sendPush('peer-a', 'maker:event', { event: 'new' });
        await rejected;
        expect(h.client.getReliableSendQueueDepth('peer-a')).toBe(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(
          'trigger=push:maker:event sendPhase=down queue=[invoke:local-db:sessions:list=1,push:maker:event=1]',
        ));
      } finally {
        h.client.stop();
        clock.mockRestore();
      }
    });

    it('C:link 未就绪收到可靠帧 → 通知 host(同 peer 节流,上线后重置无关)', async () => {
      const proto = DeviceLinkClient.prototype as unknown as { monotonicNow(): number };
      let nowMs = 2_000_000;
      const clock = vi.spyOn(proto, 'monotonicNow').mockImplementation(() => nowMs);
      try {
        const h = makeHarness({ timing: { reconnectBaseMs: 5, reconnectMaxMs: 10 } });
        const notified: string[] = [];
        h.client.onReliableFrameBeforeLink((deviceId) => notified.push(deviceId));
        h.client.start();
        await makeLinkDownPeer(h, 'dev-b');

        const frame = encodeReliableFrames(
          {
            v: PROTOCOL_VERSION,
            kind: 'push',
            src: 'dev-b',
            dst: 'dev-self',
            payload: { channel: 'sessions', payload: {} },
          },
          'stream-dev-b',
          1,
          1,
        )[0]!;
        h.current().push({ ...frame, src: 'dev-b' });
        await tick();
        expect(notified).toEqual(['dev-b']);
        h.current().push({ ...frame, src: 'dev-b' });
        await tick();
        expect(notified).toEqual(['dev-b']);
        nowMs += 30_001;
        h.current().push({ ...frame, src: 'dev-b' });
        await tick();
        expect(notified).toEqual(['dev-b', 'dev-b']);
        h.client.stop();
      } finally {
        clock.mockRestore();
      }
    });

    it('C3:恢复动作(openLink)按 peer 隔离 —— 邻居的真实在途可靠请求照常完成、link 不被复位', async () => {
      const h = makeHarness({
        timing: { pingIntervalMs: 60_000, requestTimeoutMs: 60_000, transportRetryIntervalMs: 60_000 },
      });
      h.client.start();
      await tick();
      h.current().ack();
      await tick();
      await establishInboundReliableLink(h, 'stream-neighbor', 1, 'peer-neighbor');
      await establishInboundReliableLink(h, 'stream-broken', 1, 'peer-broken');
      expect(h.client.isLinkReady('peer-neighbor')).toBe(true);
      expect(h.client.isLinkReady('peer-broken')).toBe(true);

      const neighborPending = h.client.invoke('peer-neighbor', {
        channel: 'local-db:sessions:list',
        args: [10],
      });
      const neighborInvoke = h.current().sent
        .filter((env) => env.kind === 'invoke' && env.dst === 'peer-neighbor')
        .at(-1)!;
      expect(neighborInvoke).toBeDefined();

      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'peer-broken',
        payload: { reason: 'transport-timeout' },
      });
      await tick();
      expect(h.client.isLinkReady('peer-broken')).toBe(false);
      expect(h.client.isLinkReady('peer-neighbor')).toBe(true);

      const socketsBefore = h.sockets.length;
      const reopened = h.client.openLink('peer-broken', {
        controllerName: 'Test Mac',
        protocolVersion: 1,
        appVersion: '1.0.0',
      });
      const openFrame = h.current().sent
        .filter((env) => env.kind === 'link-open' && env.dst === 'peer-broken')
        .at(-1)!;
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: openFrame.id,
        src: 'peer-broken',
        payload: {
          appVersion: '1.0.0',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: 'stream-broken-2',
          transportBaseSeq: 1,
        },
      });
      await expect(reopened).resolves.toMatchObject({ allowlistHash: 'hash' });
      expect(h.client.isLinkReady('peer-broken')).toBe(true);

      expect(h.client.isLinkReady('peer-neighbor')).toBe(true);
      expect(h.sockets.length).toBe(socketsBefore);
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: neighborInvoke.id,
        src: 'peer-neighbor',
        payload: { ok: true, result: ['neighbor-ok'] },
      });
      await expect(neighborPending).resolves.toMatchObject({
        ok: true,
        result: ['neighbor-ok'],
      });
      h.client.stop();
    });

    it('C4:方向证据访问器 —— 只认业务 invoke,显式关闭出站后一票否决', async () => {
      const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 60_000 } });
      h.client.start();
      await tick();
      h.current().ack();
      await tick();
      await establishInboundReliableLink(h, 'stream-intent', 1, 'peer-intent');

      expect(h.client.hasPendingRequestsTo('peer-intent')).toBe(false);
      expect(h.client.isOutboundExplicitlyClosed('peer-intent')).toBe(false);

      const pending = h.client.invoke('peer-intent', {
        channel: 'local-db:sessions:list',
        args: [1],
      });
      expect(h.client.hasPendingRequestsTo('peer-intent')).toBe(true);

      const linkPending = h.client.openLink('peer-other', {
        controllerName: 'Test Mac',
        protocolVersion: 1,
        appVersion: '1.0.0',
      });
      expect(h.client.hasPendingRequestsTo('peer-other')).toBe(false);

      h.client.closeLink('peer-intent', 'user');
      expect(h.client.isOutboundExplicitlyClosed('peer-intent')).toBe(true);

      const reopen = h.client.openLink('peer-intent', {
        controllerName: 'Test Mac',
        protocolVersion: 1,
        appVersion: '1.0.0',
      });
      expect(h.client.isOutboundExplicitlyClosed('peer-intent')).toBe(false);

      h.client.stop();
      await Promise.allSettled([pending, linkPending, reopen]);
    });

    it('C1: stale frame without outbound intent does not consume the throttle window', async () => {
      const proto = DeviceLinkClient.prototype as unknown as { monotonicNow(): number };
      const nowMs = 3_000_000;
      const clock = vi.spyOn(proto, 'monotonicNow').mockImplementation(() => nowMs);
      try {
        const h = makeHarness({
          timing: { reconnectBaseMs: 5, reconnectMaxMs: 10, requestTimeoutMs: 60_000, pingIntervalMs: 60_000 },
        });
        const handled: string[] = [];
        h.client.onReliableFrameBeforeLink((deviceId) => {
          if (!h.client.hasPendingRequestsTo(deviceId)) return false;
          handled.push(deviceId);
          return true;
        });
        h.client.start();
        await makeLinkDownPeer(h, 'dev-stale');

        const staleFrame = encodeReliableFrames(
          {
            v: PROTOCOL_VERSION,
            kind: 'push',
            src: 'dev-stale',
            dst: 'dev-self',
            payload: { channel: 'sessions', payload: {} },
          },
          'stream-dev-stale',
          1,
          1,
        )[0]!;
        h.current().push({ ...staleFrame, src: 'dev-stale' });
        await tick();
        expect(handled).toEqual([]);

        const pending = h.client.invoke('dev-stale', {
          channel: 'local-db:sessions:list',
          args: [],
        });
        h.current().push({ ...staleFrame, src: 'dev-stale' });
        await tick();
        expect(handled).toEqual(['dev-stale']);

        h.client.stop();
        await expect(pending).rejects.toBeDefined();
      } finally {
        clock.mockRestore();
      }
    });

    it('C2:link 恢复即清节流 —— 恢复后 30s 内再次丢 link 时新帧立刻再通知一次', async () => {
      const proto = DeviceLinkClient.prototype as unknown as { monotonicNow(): number };
      let nowMs = 4_000_000;
      const clock = vi.spyOn(proto, 'monotonicNow').mockImplementation(() => nowMs);
      try {
        const h = makeHarness({
          timing: {
            reconnectBaseMs: 5,
            reconnectMaxMs: 10,
            pingIntervalMs: 60_000,
            requestTimeoutMs: 60_000,
          },
        });
        const notified: string[] = [];
        h.client.onReliableFrameBeforeLink((deviceId) => notified.push(deviceId));
        h.client.start();
        await makeLinkDownPeer(h, 'dev-r');

        const staleFrame = encodeReliableFrames(
          {
            v: PROTOCOL_VERSION,
            kind: 'push',
            src: 'dev-r',
            dst: 'dev-self',
            payload: { channel: 'sessions', payload: {} },
          },
          'stream-dev-r',
          1,
          1,
        )[0]!;

        h.current().push({ ...staleFrame, src: 'dev-r' });
        await tick();
        expect(notified).toEqual(['dev-r']);

        await establishInboundReliableLink(h, 'stream-dev-r2', 1, 'dev-r');
        expect(h.client.isLinkReady('dev-r')).toBe(true);

        nowMs += 1_000;
        const socketCount = h.sockets.length;
        h.current().emit('close', 1006);
        await vi.waitFor(() => expect(h.sockets).toHaveLength(socketCount + 1));
        h.current().ack();
        await tick();
        const staleFrame2 = encodeReliableFrames(
          {
            v: PROTOCOL_VERSION,
            kind: 'push',
            src: 'dev-r',
            dst: 'dev-self',
            payload: { channel: 'sessions', payload: {} },
          },
          'stream-dev-r2',
          2,
          2,
        )[0]!;
        h.current().push({ ...staleFrame2, src: 'dev-r' });
        await tick();
        expect(notified).toEqual(['dev-r', 'dev-r']);
        h.client.stop();
      } finally {
        clock.mockRestore();
      }
    });
  });
});

describe('remote recovery regression', () => {
  it.each([[0, 'preSend'], [1, 'preSend'], [0, 'beforeDispatch'], [1, 'beforeDispatch']] as const)(
    'keeps identical queued listings independent when consumer %i cancels via %s', async (cancelIndex, guard) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const pending: Promise<unknown>[] = [];
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const sent = () => h.current().sent.filter(e => e.kind === 'invoke');
      const reply = (e: Envelope) => h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result',
        id: e.id, src: e.dst, payload: { ok: true, result: 'ok' } });
      for (let i = 0; i < 12; i++) pending.push(h.client.invoke('a', {
        channel: 'local-db:sessions:list', args: [{ request: i }],
      }).catch(error => error));
      expect(sent()).toHaveLength(12);
      const cancelled = [false, false];
      const reads = cancelled.map((_, i) => h.client.invoke('a', {
        channel: 'local-db:sessions:list', args: [],
      }, undefined, { [guard]: () => {
        if (cancelled[i]) throw new Error('cancelled consumer');
      } }).catch(error => error));
      pending.push(...reads);
      expect(sent()).toHaveLength(12);
      cancelled[cancelIndex] = true;
      sent().forEach(reply);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent()).toHaveLength(13);
      cancelled[1 - cancelIndex] = true;
      reply(sent().at(-1)!);
      expect(await reads[cancelIndex]).toMatchObject({ message: 'cancelled consumer' });
      expect(await reads[1 - cancelIndex]).toEqual({ ok: true, result: 'ok' });
      await Promise.all(pending);
    } finally { h.client.stop(); await Promise.allSettled(pending); vi.useRealTimers(); }
  });

  it('admits a background read once traffic has answered the latest network hint', async () => {
    vi.useFakeTimers();
    const h = makeHarness({});
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); const ws = h.current(); ws.ack();
      h.client.notifyNetworkChanged();
      await vi.advanceTimersByTimeAsync(1);
      ws.push({ v: PROTOCOL_VERSION, kind: 'pong' });
      const read = h.client.invoke('a', { channel: 'git-context:pr-status', args: [] });
      const sent = ws.sent.at(-1)!;
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: sent.id, src: 'a', payload: { ok: true, result: 1 } });
      await expect(read).resolves.toEqual({ ok: true, result: 1 });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('probes the shared relay once, pauses background work, and keeps healthy peers connected', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 1000, pongMissLimit: 100 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      await vi.advanceTimersByTimeAsync(1001);
      expect(h.client.confirmRelayForPeerTimeout()).toBe(false);
      expect(h.client.confirmRelayForPeerTimeout()).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      await expect(h.client.invoke('a', { channel: 'git-context:pr-status', args: [] }))
        .rejects.toMatchObject({ code: 'BACKPRESSURE' });
      const healthy = h.client.invoke('b', { channel: 'maker:send', args: [] });
      const sent = h.current().sent.at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: sent.id, src: 'b', payload: { ok: true, result: 'ok' } });
      expect(await healthy).toEqual({ ok: true, result: 'ok' });
      expect(h.client.confirmRelayForPeerTimeout()).toBe(true);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });
});

describe('computeReconnectDelayMs(relay 拥塞冷却下限)', () => {
  const timing = {
    reconnectBaseMs: 1_000,
    reconnectMaxMs: 30_000,
    congestionBackoffBaseMs: 5_000,
    congestionBackoffMaxMs: 30_000,
  };

  it('无拥塞信号:维持原指数退避曲线与 0.7x–1.0x 向下抖动', () => {
    expect(computeReconnectDelayMs({ ...timing, attempt: 0, congestionCloseStreak: 0, random: 0 }))
      .toBe(700);
    expect(computeReconnectDelayMs({ ...timing, attempt: 0, congestionCloseStreak: 0, random: 0.9999 }))
      .toBe(1000);
    expect(computeReconnectDelayMs({ ...timing, attempt: 10, congestionCloseStreak: 0, random: 0 }))
      .toBe(21_000);
  });

  it('拥塞冷却:与普通退避取 max,按连击加深,封顶 congestionBackoffMaxMs', () => {
    expect(computeReconnectDelayMs({ ...timing, attempt: 0, congestionCloseStreak: 1, random: 0 }))
      .toBe(3_500);
    expect(computeReconnectDelayMs({ ...timing, attempt: 0, congestionCloseStreak: 2, random: 0 }))
      .toBe(7_000);
    expect(computeReconnectDelayMs({ ...timing, attempt: 0, congestionCloseStreak: 4, random: 0 }))
      .toBe(21_000);
    expect(computeReconnectDelayMs({ ...timing, attempt: 6, congestionCloseStreak: 1, random: 0 }))
      .toBe(21_000);
  });

  it('入参钳制:非法 attempt/streak/random 不产生 NaN 或负延迟', () => {
    expect(computeReconnectDelayMs({ ...timing, attempt: -3, congestionCloseStreak: -1, random: 0 }))
      .toBe(700);
    expect(computeReconnectDelayMs({ ...timing, attempt: Number.NaN, congestionCloseStreak: 0, random: 2 }))
      .toBe(1_000);
    expect(computeReconnectDelayMs({ ...timing, attempt: 0.9, congestionCloseStreak: 1.9, random: Number.NaN }))
      .toBe(3_500);
  });
});

describe('DeviceLinkClient relay restart recovery', () => {
  it('spreads a service restart reconnect and paces the shared socket while allowing link setup', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const info = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000 },
      logger: { info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const off = h.client.onStatusChange(status => {
        if (status === 'connecting') h.client.connectNow('network-change');
      });
      h.current().emit('close', 1012, 'service restart');
      off();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(h.sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.sockets).toHaveLength(2);
      h.current().ack();

      const firstLink = establishInboundReliableLink(h, 'stream-after-restart');
      await vi.advanceTimersByTimeAsync(0);
      await firstLink;
      const socket = h.current();
      socket.sent.length = 0;
      for (let i = 0; i < 10; i++) h.client.sendPush('dev-b', 'maker:event', { part: i });
      expect(socket.sent).toHaveLength(8);
      await vi.advanceTimersByTimeAsync(250);
      expect(socket.sent).toHaveLength(10);
      const secondLink = establishInboundReliableLink(h, 'second-stream-after-restart', 1, 'dev-c');
      await vi.advanceTimersByTimeAsync(0);
      await secondLink;
      expect(socket.sent).toContainEqual(expect.objectContaining({ kind: 'link-accept', dst: 'dev-c' }));
      h.client.sendInvokeResult('dev-c', 'second-controller', { ok: true, result: 'ready' });
      expect(socket.sent).toContainEqual(expect.objectContaining({ kind: 'invoke-result', dst: 'dev-c', id: 'second-controller' }));
      expect(h.client.getStatus()).toBe('online');

      socket.bufferedAmount = 700 * 1024;
      const queued = h.client.invoke('dev-c', { channel: 'maker:send', args: ['PRIVATE_REQUEST'] }, 100);
      const expired = expect(queued).rejects.toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
      await vi.advanceTimersByTimeAsync(100);
      await expired;
      socket.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(2_000);
      h.client.stop();
      const traffic = info.mock.calls.map(([line]) => line)
        .find(line => line.startsWith('device-link diagnostic ') && line.includes('"stage":"relay-traffic"'));
      expect(traffic).not.toContain('PRIVATE_REQUEST');
      const stats = JSON.parse(traffic.slice('device-link diagnostic '.length)).channels;
      expect(stats['invoke:maker:send'].beforeWriteTimeouts).toBe(1);
      expect(stats['push:maker:event'].firstFrames).toBe(10);
      expect(stats['push:maker:event'].replayFrames).toBeGreaterThan(0);
    } finally {
      h.client.stop();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps ordinary backoff when 1012 means route recovery', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const h = makeHarness();
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      h.current().emit('close', 1012, 'route ownership lost, reconnect');
      await vi.advanceTimersByTimeAsync(850);
      expect(h.sockets).toHaveLength(2);
    } finally {
      h.client.stop();
      random.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('DeviceLinkClient relay 拥塞断连(close 1013)', () => {
  it.each([false, true])('keeps pacing after 15 minutes with a recent burst (drained=%s)', async drained => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    const h = makeHarness({ timing: {
      pingIntervalMs: 3_600_000, requestTimeoutMs: 5_000,
      congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50); h.current().ack();
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
      const opened = establishInboundReliableLink(h, 'stream-a', 1, 'a');
      await vi.advanceTimersByTimeAsync(0); await opened;
      const other = establishInboundReliableLink(h, 'stream-b', 1, 'b');
      await vi.advanceTimersByTimeAsync(0); await other;
      const socket = h.current();
      const reliable = () => socket.sent.filter(env => parseTransportPayload(env.payload));
      const ackAll = (peer = 'a') => {
        const last = reliable().filter(env => env.dst === peer).at(-1);
        if (!last) return;
        const { streamId, seq } = parseTransportPayload(last.payload)!.meta;
        socket.push({ v: 1, kind: 'push', src: peer, payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq: seq },
        } });
      };
      socket.sent.length = 0;
      for (let i = 0; i < 24; i++) h.client.sendInvokeResult('a', `burst-${i}`, { ok: true, result: i });
      expect(reliable()).toHaveLength(8);
      if (drained) {
        for (let i = 0; i < 3; i++) { ackAll(); await vi.advanceTimersByTimeAsync(250); }
        ackAll();
        expect(h.client.getReliableSendQueueDepth('a')).toBe(0);
        await vi.advanceTimersByTimeAsync(250);
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      const before = reliable().length;
      for (let i = 0; i < 24; i++) h.client.sendInvokeResult('b', `after-${i}`, { ok: true, result: i });
      expect(reliable().length - before).toBeLessThanOrEqual(8);
      if (!drained) {
        const foreground = h.client.invoke('b', { channel: 'local-db:sessions:list', args: [] });
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 8; i++) { ackAll('b'); await vi.advanceTimersByTimeAsync(250); }
        const command = socket.sent.find(env => env.kind === 'invoke' && env.dst === 'b')!;
        expect(command).toBeDefined();
        socket.push({ v: 1, kind: 'invoke-result', src: 'b', id: command.id, payload: { ok: true, result: [] } });
        await expect(foreground).resolves.toMatchObject({ ok: true, result: [] });
        expect(h.client.getReliableSendQueueDepth('a')).toBeGreaterThan(0);
      }
      for (let i = 0; i < 16; i++) { ackAll(); ackAll('b'); await vi.advanceTimersByTimeAsync(250); }
      ackAll(); ackAll('b');
      expect(h.client.getReliableSendQueueDepth('a') + h.client.getReliableSendQueueDepth('b')).toBe(0);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      const quietBefore = reliable().length;
      for (let i = 0; i < 24; i++) h.client.sendInvokeResult('b', `quiet-${i}`, { ok: true, result: i });
      expect(reliable().length - quietBefore).toBe(16);
      expect(h.client.getStatus()).toBe('online');
      expect(socket.closed).toBeNull();
    } finally { h.client.stop(); clock.mockRestore(); vi.useRealTimers(); }
  });

  it('keeps the congestion budget while the socket is still above its low watermark', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 3_600_000, congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50); h.current().ack();
      const socket = h.current();
      socket.bufferedAmount = 256 * 1024;
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      const opened = establishInboundReliableLink(h, 'stream-a', 1, 'a');
      await vi.advanceTimersByTimeAsync(0); await opened;
      socket.sent.length = 0;
      for (let i = 0; i < 24; i++) h.client.sendInvokeResult('a', `buffered-${i}`, { ok: true, result: i });
      expect(socket.sent.filter(env => parseTransportPayload(env.payload))).toHaveLength(8);
      expect(h.client.getStatus()).toBe('online');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('restores normal throughput while a disconnected peer retains its result for later recovery', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 3_600_000, congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50); h.current().ack();
      const a = establishInboundReliableLink(h, 'stream-a', 1, 'a');
      await vi.advanceTimersByTimeAsync(0); await a;
      const socket = h.current();
      h.client.sendInvokeResult('a', 'retained-result', { ok: true, result: 'keep' });
      socket.push({ v: 1, kind: 'link-close', src: 'a', payload: { reason: 'transport-timeout' } });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      const b = establishInboundReliableLink(h, 'stream-b', 1, 'b');
      await vi.advanceTimersByTimeAsync(0); await b;
      socket.sent.length = 0;
      for (let i = 0; i < 24; i++) h.client.sendInvokeResult('b', `normal-${i}`, { ok: true, result: i });
      expect(socket.sent.filter(env => env.dst === 'b' && parseTransportPayload(env.payload))).toHaveLength(16);
      const resumed = establishInboundReliableLink(h, 'stream-a', 1, 'a');
      await vi.advanceTimersByTimeAsync(0); await resumed;
      expect(socket.sent.filter(env => env.dst === 'a' && env.id === 'retained-result')).toHaveLength(1);
      expect(h.client.getStatus()).toBe('online');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('excludes idle and inbound-closed peers while admitting a new active target', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 600_000, congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50);
      h.current().ack();
      for (let i = 0; i < 12; i++) {
        const peer = `peer-${i}`;
        const opened = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
        if (i < 6) h.client.closeLink(peer, 'user', 'inbound');
      }
      const socket = h.current();
      socket.sent.length = 0;
      for (let i = 0; i < 8; i++) h.client.sendPush('peer-11', 'maker:event', { part: i });
      expect(socket.sent).toHaveLength(8);
      const last = parseTransportPayload(socket.sent.at(-1)!.payload)!.meta;
      socket.push({ v: 1, kind: 'push', src: 'peer-11', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: last.streamId, ackSeq: last.seq },
      } });
      await vi.advanceTimersByTimeAsync(250);
      expect(h.client.getReliableSendQueueDepth('peer-11')).toBe(0);
      const before = socket.sent.length;
      h.client.sendInvokeResult('peer-10', 'large-active', { ok: true, result: 'x'.repeat(12 * 128 * 1024) });
      expect(socket.sent.length - before).toBeGreaterThan(8);
      expect(socket.sent.slice(before).every((env) => env.dst === 'peer-10')).toBe(true);
      expect(h.client.getStatus()).toBe('online');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('queues paced sends despite a full socket and refunds failed retry capacity checks', async () => {
    vi.useFakeTimers();
    const debug = vi.fn();
    const h = makeHarness({ logger: { debug, warn: vi.fn(), info: vi.fn(), error: vi.fn() }, timing: {
      pingIntervalMs: 600_000, congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50);
      h.current().ack();
      for (const peer of ['a', 'b']) {
        const opened = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
      }
      const socket = h.current();
      h.client.sendPush('b', 'maker:event', { pending: true });
      socket.sent.length = 0;
      for (let i = 0; i < 4; i++) h.client.sendPush('a', 'maker:event', { part: i });
      expect(socket.sent).toHaveLength(4);
      const last = parseTransportPayload(socket.sent.at(-1)!.payload)!.meta;
      socket.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      expect(() => h.client.sendPush('a', 'maker:event', { part: 'queued' })).not.toThrow();
      expect(() => h.client.sendInvokeResult('a', 'queued-result', { ok: true, result: 'ok' })).not.toThrow();
      expect(h.client.getReliableSendQueueDepth('a')).toBe(6);
      expect(() => h.client.sendInvokeResult('b', 'full', { ok: true, result: 'ok' })).toThrow();
      expect(h.client.getReliableSendQueueDepth('b')).toBe(1);
      debug.mockClear();
      socket.push({ v: 1, kind: 'push', src: 'a', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: last.streamId, ackSeq: last.seq },
      } });
      await vi.advanceTimersByTimeAsync(0);
      expect(debug.mock.calls.some(([message]) => String(message).includes('retry failed'))).toBe(false);
      await vi.advanceTimersByTimeAsync(250);
      expect(debug.mock.calls.some(([message]) => String(message).includes('retry failed'))).toBe(true);
      socket.bufferedAmount = 0;
      const before = socket.sent.length;
      for (let i = 0; i < 4; i++) h.client.sendPush('a', 'maker:event', { afterCapacity: i });
      expect(socket.sent.length - before).toBe(4);
      await vi.advanceTimersByTimeAsync(250);
      expect(socket.sent.some((env) => env.id === 'queued-result')).toBe(true);
      expect(h.client.getStatus()).toBe('online');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each([0, 2])('refunds a failed fragmented send after %s physical frames so another peer can reply', async (written) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 600_000, congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50);
      h.current().ack();
      for (const peer of ['a', 'b']) {
        const opened = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
      }
      const socket = h.current();
      socket.sent.length = 0;
      const send = socket.send.bind(socket);
      let sent = 0;
      socket.send = (data) => {
        const env = JSON.parse(data) as Envelope;
        if (env.dst === 'a' && parseTransportPayload(env.payload)) {
          if (sent === written) throw new Error('socket raced');
          sent++;
        }
        send(data);
      };
      const attempt = () => h.client.sendInvokeResult('a', 'large', { ok: true, result: 'x'.repeat(12 * 128 * 1024) });
      if (written === 0) expect(attempt).toThrow('socket raced');
      else expect(attempt).not.toThrow();
      expect(sent).toBe(written);
      socket.send = send;
      h.client.sendInvokeResult('b', 'healthy', { ok: true, result: 'ok' });
      expect(socket.sent.some((env) => env.dst === 'b' && env.kind === 'invoke-result')).toBe(true);
      expect(h.client.getStatus()).toBe('online');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('paces a slow socket before any 1013 while another peer and control ACKs keep progressing', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      for (const peer of ['a', 'b']) {
        const opened = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
      }
      const socket = h.current();
      socket.sent.length = 0;
      const send = socket.send.bind(socket);
      let peak = 0;
      socket.send = (data) => {
        socket.bufferedAmount += Buffer.byteLength(data);
        peak = Math.max(peak, socket.bufferedAmount);
        send(data);
      };
      for (let i = 0; i < 12; i++) h.client.sendInvokeResult('a', `catalog-${i}`, { ok: true, result: 'x'.repeat(295_000) });
      const firstBurst = socket.sent.length;
      h.client.sendInvokeResult('b', 'healthy-result', { ok: true, result: 'ok' });
      socket.push(encodeReliableFrames({ v: 1, kind: 'push', src: 'a', payload: { channel: 'maker:event', payload: {} } }, 'stream-a', 1)[0]);
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.sent.some((env) => (env.payload as { channel?: string })?.channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL)).toBe(true);
      expect(firstBurst).toBeLessThan(12);
      for (let window = 0; window < 24; window++) {
        socket.bufferedAmount = Math.max(0, socket.bufferedAmount - 128 * 1024);
        await vi.advanceTimersByTimeAsync(250);
        if (window === 3) expect(socket.sent.some((env) => env.id === 'healthy-result')).toBe(true);
      }
      const ids = new Set(socket.sent.filter((env) => env.dst === 'a' && env.kind === 'invoke-result').map((env) => env.id));
      expect(ids.size).toBe(12);
      expect(peak).toBeLessThan(1024 * 1024);
      expect(h.client.getStatus()).toBe('online');
      expect(socket.closed).toBeNull();
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('admits atomic maximum-size replies and resumes small traffic in the next short burst', async () => {
    vi.useFakeTimers();
    const debug = vi.fn();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000 },
      logger: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    let now = 100;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      const opened = establishInboundReliableLink(h, 'stream-a', 1, 'a');
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      const socket = h.current();
      socket.sent.length = 0;
      socket.bufferedAmount = 600 * 1024;
      h.client.sendInvokeResult('a', 'max-reply', { ok: true, result: 'x'.repeat(4 * 1024 * 1024 - 1024) });
      expect(socket.sent).toHaveLength(0);
      socket.bufferedAmount = 0;
      now += 300;
      await vi.advanceTimersByTimeAsync(250);
      const large = socket.sent.filter((env) => env.id === 'max-reply');
      expect(large.length).toBeGreaterThan(1);
      const last = parseTransportPayload(large.at(-1)!.payload)!;
      expect(large.length).toBe(last.meta.segment!.total);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('lastBlockedBy=socket socketBufferedBytes=0'));
      socket.push({ v: 1, kind: 'push', src: 'a', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: last.meta.streamId, ackSeq: last.meta.seq },
      } });
      const beforeLarge = socket.sent.length;
      h.client.sendInvokeResult('a', 'fast-large', { ok: true, result: 'x'.repeat(4 * 1024 * 1024 - 1024) });
      expect(socket.sent.length - beforeLarge).toBe(large.length);
      const before = socket.sent.length;
      for (let i = 0; i < 10; i++) h.client.sendInvokeResult('a', `fast-${i}`, { ok: true, result: 'ok' });
      expect(socket.sent.length - before).toBe(0);
      now += 25;
      await vi.advanceTimersByTimeAsync(50);
      expect(socket.sent.length - before).toBe(10);
      expect(socket.closed).toBeNull();
    } finally { h.client.stop(); clock.mockRestore(); vi.useRealTimers(); }
  });

  it('paces all reliable sends after 1013 without starving another peer or control ACKs', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: {
      pingIntervalMs: 600_000, congestionBackoffBaseMs: 1, congestionBackoffMaxMs: 1,
    } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      h.current().ack();
      h.current().emit('close', 1013, 'inbound backpressure');
      await vi.advanceTimersByTimeAsync(50);
      h.current().ack();
      for (const peer of ['a', 'b']) {
        const opened = establishInboundReliableLink(h, `stream-${peer}`, 1, peer);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
        expect(h.client.canSendPush(peer)).toBe(true);
      }
      const socket = h.current();
      socket.sent.length = 0;
      for (let i = 0; i < 24; i++) h.client.sendPush('a', 'local-db:sessions:patched', { sessionId: String(i), patch: { title: 'new' } });
      h.client.sendInvokeResult('b', 'healthy-result', { ok: true, result: 'ok' });
      const reliable = () => socket.sent.filter((env) => parseTransportPayload(env.payload));
      expect(reliable().length).toBeLessThanOrEqual(8);
      await vi.advanceTimersByTimeAsync(250);
      expect(reliable().some((env) => env.dst === 'b' && env.kind === 'invoke-result')).toBe(true);
      socket.push(encodeReliableFrames({ v: 1, kind: 'push', src: 'a', payload: { channel: 'maker:event', payload: {} } }, 'stream-a', 1)[0]);
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.sent.some((env) => (env.payload as { channel?: string })?.channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL)).toBe(true);
      for (let window = 0; window < 8; window++) {
        for (const peer of ['a', 'b']) {
          const last = reliable().filter((env) => env.dst === peer).at(-1);
          if (!last) continue;
          const { streamId, seq } = parseTransportPayload(last.payload)!.meta;
          socket.push({ v: 1, kind: 'push', src: peer, payload: {
            channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq: seq },
          } });
        }
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(new Set(reliable().filter((env) => env.dst === 'a').map((env) => parseTransportPayload(env.payload)!.meta.seq)).size).toBe(24);
      expect(h.client.getStatus()).toBe('online');
      expect(socket.closed).toBeNull();
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('allows legacy listing pushes but pauses a known reliable peer after reset', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    try {
      expect(h.client.canSendPush('listing-only')).toBe(true);
      await establishInboundReliableLink(h, 'remote-stream');
      expect(h.client.canSendPush('dev-b')).toBe(true);
      h.current().push({ v: 1, kind: 'link-close', src: 'dev-b', payload: { reason: 'transport-timeout' } });
      expect(h.client.canSendPush('dev-b')).toBe(false);
      expect(h.client.canSendPush('listing-only')).toBe(true);
      expect(h.client.getStatus()).toBe('online');
    } finally { h.client.stop(); }
  });

  it.each(['outbound-close', 'inbound-link-close'] as const)(
    'returns false from canSendPush after %s without affecting other peers or unlinked legacy pushes, and recovers on reopen',
    async (closeMode) => {
      const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
      h.client.start();
      await tick();
      h.current().ack();
      try {
        await establishInboundReliableLink(h, 'stream-b', 1, 'dev-b');
        await establishInboundReliableLink(h, 'stream-c', 1, 'dev-c');
        expect(h.client.canSendPush('dev-b')).toBe(true);
        expect(h.client.canSendPush('dev-c')).toBe(true);

        if (closeMode === 'outbound-close') {
          h.client.closeLink('dev-b', 'user');
        } else {
          h.current().push({ v: 1, kind: 'link-close', src: 'dev-b', payload: { reason: 'user' } });
        }

        const hasStagedPush = vi.fn(() => true);
        expect(h.client.canSendPush('dev-b', hasStagedPush)).toBe(false);
        expect(hasStagedPush).not.toHaveBeenCalled();
        expect(h.client.canSendPush('dev-c')).toBe(true);
        expect(h.client.canSendPush('listing-only')).toBe(true);

        expect(() => h.client.sendPush('dev-b', SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'running' }))
          .toThrow(expect.objectContaining({ code: 'LINK_NOT_OPEN' }));
        for (const legacyChannel of [
          PLUGIN_SYNC_CHANNEL,
          'device-link:voice:dictionary:snapshot',
          'device-link:remote-control-consent',
        ]) {
          expect(() => h.client.sendPush('dev-b', legacyChannel, { ok: true })).not.toThrow();
        }

        await establishInboundReliableLink(h, 'stream-b-reopened', 1, 'dev-b');
        expect(h.client.canSendPush('dev-b')).toBe(true);
        expect(h.client.hasReliableSendProgress('dev-b')).toBe(true);
        expect(h.client.hasReliableSendProgress('listing-only')).toBe(false);
        expect(() => h.client.sendPush('dev-b', SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'completed' }))
          .not.toThrow();
      } finally {
        h.client.stop();
      }
    },
  );

  it('reports hasReliableSendProgress false for online legacy peers and true for reliable, closed, or offline peers', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    h.client.start();
    await tick();
    h.current().ack();
    try {
      expect(h.client.hasReliableSendProgress('legacy-peer')).toBe(false);
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'legacy-open-1',
        src: 'legacy-peer',
        payload: { controllerName: 'Legacy', protocolVersion: 1, appVersion: '1.0.0', capabilities: [] },
      });
      h.client.sendLinkAccept('legacy-peer', 'legacy-open-1', { appVersion: '1.0.0', allowlistHash: 'hash' });
      expect(h.client.hasReliableSendProgress('legacy-peer')).toBe(false);

      await establishInboundReliableLink(h, 'stream-r', 1, 'reliable-peer');
      expect(h.client.hasReliableSendProgress('reliable-peer')).toBe(true);

      h.client.closeLink('reliable-peer', 'user');
      expect(h.client.hasReliableSendProgress('reliable-peer')).toBe(true);

      h.current().emit('close', 1006, 'offline');
      expect(h.client.hasReliableSendProgress('legacy-peer')).toBe(true);
    } finally {
      h.client.stop();
    }
  });

  it('1013 计入拥塞连击,握手成功不清零,稳定在线满窗口才清零;普通断线不计入', async () => {
    const h = makeHarness({
      timing: {
        reconnectBaseMs: 1,
        reconnectMaxMs: 5,
        reconnectStableResetMs: 20,
        congestionStableResetMs: 80,
        congestionBackoffBaseMs: 2,
        congestionBackoffMaxMs: 8,
        pingIntervalMs: 60_000,
      },
    });
    const internals = h.client as unknown as { congestionCloseStreak: number };
    h.client.start();
    await tick();
    h.current().ack();
    expect(internals.congestionCloseStreak).toBe(0);

    h.current().emit('close', 1013, 'inbound backpressure');
    expect(internals.congestionCloseStreak).toBe(1);

    await tick(40);
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
    expect(internals.congestionCloseStreak).toBe(1);

    await tick(40);
    expect(internals.congestionCloseStreak).toBe(1);

    await tick(80);
    expect(internals.congestionCloseStreak).toBe(0);

    h.current().emit('close', 1006, 'heartbeat lost');
    expect(internals.congestionCloseStreak).toBe(0);
    h.client.stop();
  });

  it('拥塞冷却不被请求路径打穿:waitUntilOnline 不 un-park,显式用户意图 override 才立即重连', async () => {
    const h = makeHarness({
      timing: {
        reconnectBaseMs: 1,
        reconnectMaxMs: 5,
        congestionBackoffBaseMs: 60_000,
        congestionBackoffMaxMs: 60_000,
        pingIntervalMs: 60_000,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    const socketsBefore = h.sockets.length;

    h.current().emit('close', 1013, 'inbound backpressure');
    await expect(h.client.waitUntilOnline(30)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(h.sockets.length).toBe(socketsBefore);

    h.client.connectNow('appstate-active', { overrideCongestionCooldown: true });
    await tick();
    expect(h.sockets.length).toBe(socketsBefore + 1);
    h.client.stop();
  });

  it('waitUntilOnline: abort detaches only the cancelled waiter and leaves the shared connection running', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const other = h.client.waitUntilOnline(1_000);
      const timers = vi.getTimerCount();
      const controller = new AbortController();
      const reason = new Error('route changed');
      const waiting = h.client.waitUntilOnline(1_000, controller.signal);
      controller.abort(reason);
      await expect(waiting).rejects.toBe(reason);
      await expect(h.client.waitUntilOnline(1_000, controller.signal)).rejects.toBe(reason);
      expect(vi.getTimerCount()).toBe(timers);
      h.current().ack();
      await expect(other).resolves.toBeUndefined();
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('waitUntilOnline:timeout and stop settle only their waiters without bypassing backoff', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { reconnectBaseMs: 10_000, reconnectMaxMs: 30_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      h.current().emit('close', 4429, 'too many connections');
      const expired = expect(h.client.waitUntilOnline(100)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      const cancelled = h.client.waitUntilOnline(30_000).catch((error: DeviceLinkError) => error);
      await vi.advanceTimersByTimeAsync(100);
      await expired;
      expect(h.sockets).toHaveLength(1);
      h.client.stop();
      await expect(cancelled).resolves.toMatchObject({ code: 'NOT_CONNECTED' });
      await expect(h.client.waitUntilOnline()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.sockets).toHaveLength(1);
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      await expect(h.client.waitUntilOnline()).resolves.toBeUndefined();
      expect(h.sockets).toHaveLength(2);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('多 peer 拓扑:冷却是连接级的,两个控制端对称受影响、pending 均保留并在重连后各自重放', async () => {
    const h = makeHarness({
      timing: {
        reconnectBaseMs: 1,
        reconnectMaxMs: 5,
        congestionBackoffBaseMs: 20,
        congestionBackoffMaxMs: 20,
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'stream-a', 1, 'ctrl-a');
    await establishInboundReliableLink(h, 'stream-b', 1, 'ctrl-b');

    const reliableResultsTo = (dst: string): Envelope[] => h.current().sent.filter(
      (e) => e.kind === 'invoke-result' && e.dst === dst && parseTransportPayload(e.payload) !== null,
    );
    h.client.sendInvokeResult('ctrl-a', 'req-a', { ok: true, result: 'a' });
    h.client.sendInvokeResult('ctrl-b', 'req-b', { ok: true, result: 'b' });
    expect(reliableResultsTo('ctrl-a')).toHaveLength(1);
    expect(reliableResultsTo('ctrl-b')).toHaveLength(1);

    const socketsBefore = h.sockets.length;
    h.current().emit('close', 1013, 'inbound backpressure');

    await tick(8);
    expect(h.sockets.length).toBe(socketsBefore);

    await tick(30);
    expect(h.sockets.length).toBe(socketsBefore + 1);
    h.current().ack();
    await establishInboundReliableLink(h, 'stream-a', 1, 'ctrl-a');
    await establishInboundReliableLink(h, 'stream-b', 1, 'ctrl-b');
    await tick();
    const replayedA = reliableResultsTo('ctrl-a');
    const replayedB = reliableResultsTo('ctrl-b');
    expect(replayedA).toHaveLength(1);
    expect(replayedB).toHaveLength(1);
    expect(parseTransportPayload(replayedA[0]!.payload)!.meta.seq).toBe(1);
    expect(parseTransportPayload(replayedB[0]!.payload)!.meta.seq).toBe(1);
    h.client.stop();
  });

  it('stopped 后经 connectNow 拉起 = 新生命周期:拥塞连击清零(与 start 对齐)', async () => {
    const h = makeHarness({
      timing: { reconnectBaseMs: 1, reconnectMaxMs: 5, pingIntervalMs: 60_000 },
    });
    const internals = h.client as unknown as { congestionCloseStreak: number };
    h.client.start();
    await tick();
    h.current().ack();
    h.current().emit('close', 1013, 'inbound backpressure');
    expect(internals.congestionCloseStreak).toBe(1);

    h.client.stop();
    h.client.connectNow('relaunch');
    expect(internals.congestionCloseStreak).toBe(0);
    h.client.stop();
  });
});

describe('定时重发的单趟预算(TRANSPORT_RETRY_PASS_BUDGET)', () => {
  function sendsBySeq(ws: FakeWs, kind: Envelope['kind'] = 'invoke-result'): Map<number, number> {
    const counts = new Map<number, number>();
    for (const env of ws.sent) {
      if (env.kind !== kind) continue;
      const parsed = parseTransportPayload(env.payload);
      if (!parsed) continue;
      if (parsed.meta.segment && parsed.meta.segment.index !== 0) continue;
      counts.set(parsed.meta.seq, (counts.get(parsed.meta.seq) ?? 0) + 1);
    }
    return counts;
  }
  function framesSent(ws: FakeWs, kind: Envelope['kind'] = 'invoke-result'): number {
    return ws.sent.filter((env) => (
      env.kind === kind && parseTransportPayload(env.payload) !== null
    )).length;
  }
  const retriedSeqs = (counts: Map<number, number>): number[] =>
    [...counts.entries()].filter(([, n]) => n > 1).map(([seq]) => seq).sort((a, b) => a - b);

  it('invoke 结果传输编码:大结果 gzip,内容未变只回 notModified,调用方拿到的结果不变', async () => {
    const codec = {
      gzipBase64: (text: string) => gzipSync(Buffer.from(text, 'utf8')).toString('base64'),
      gunzipBase64: (base64: string, maxChars: number) => gunzipSync(Buffer.from(base64, 'base64'), { maxOutputLength: maxChars }).toString('utf8'),
      contentTag: (text: string) => createHash('sha256').update(text).digest('base64url'),
    };
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: codec });
    const metrics = vi.fn();
    const controller = makeRelayClient(relay, 'ios', undefined, { transferCodec: codec,
      invokeMetrics: { enabled: () => true, record: metrics } });
    let rows = Array.from({ length: 400 }, (_, i) => ({ id: `session-${i}`, title: '弱网任务', status: 'idle' }));
    const handled: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        handled.push(env);
        host.sendInvokeResult(env.src, env.id, { ok: true, result: rows });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
    await Promise.all([
      controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500),
      relay.settle(),
    ]);
    const resultBytes = () => (relay.deliveredTo.get('ios') ?? [])
      .filter((env) => env.kind === 'invoke-result')
      .reduce((sum, env) => sum + JSON.stringify(env.payload).length, 0);
    const call = async () => {
      const pending = controller.invoke('desktop', { channel: 'local-db:sessions:list', args: [{ filter: 'active' }] }, 1_000);
      await relay.settle();
      return pending;
    };

    const first = await call();
    expect(first).toEqual({ ok: true, result: rows });
    expect(handled[0]!.payload).toMatchObject({ transfer: { gzip: 1 } });
    const plainBytes = JSON.stringify(rows).length;
    const firstBytes = resultBytes();
    expect(firstBytes).toBeLessThan(plainBytes / 4);

    const second = await call();
    expect(second).toEqual({ ok: true, result: rows });
    expect((handled[1]!.payload as InvokePayload).transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(resultBytes() - firstBytes).toBeLessThan(1_000);
    expect(metrics.mock.calls.map(([event]) => event.phase)).toEqual(['sent', 'result', 'decoded', 'sent', 'result', 'decoded']);
    expect(metrics.mock.calls[2][0]).toMatchObject({ inflateMs: expect.any(Number), parseMs: expect.any(Number) });
    const encodedResponses = (relay.deliveredTo.get('ios') ?? []).filter(env => env.kind === 'invoke-result')
      .map(env => Buffer.byteLength(parseTransportPayload(env.payload)?.data ?? JSON.stringify(env.payload)));
    expect(metrics.mock.calls[1][0]).toMatchObject({ gzip: true, notModified: false, payloadBytes: encodedResponses[0] });
    expect(metrics.mock.calls[4][0]).toMatchObject({ notModified: true, payloadBytes: encodedResponses[1] });
    metrics.mockImplementation(() => { throw new Error('diagnostic sink failed'); });
    expect(second.ok && second.result).not.toBe(first.ok && first.result);

    rows = rows.map((row, i) => (i === 0 ? { ...row, status: 'running' } : row));
    await expect(call()).resolves.toEqual({ ok: true, result: rows });
    expect(handled).toHaveLength(3);

    const burst = Array.from({ length: 13 }, () => controller.invoke('desktop', {
      channel: 'local-db:sessions:list', args: [{ filter: 'archived' }],
    }, 1_000));
    await relay.settle();
    expect(await Promise.all(burst)).toEqual(Array.from({ length: 13 }, () => ({ ok: true, result: rows })));
    expect((handled.at(-1)!.payload as InvokePayload).transfer?.ifNoneMatch).toEqual(expect.any(String));

    offHost();
    host.stop();
    controller.stop();
  }, 10_000);

  it('invoke 结果增量:列表只回变化的行,坏增量不带基准重发,退后台停连保留基准', async () => {
    const codec = {
      gzipBase64: (text: string) => gzipSync(Buffer.from(text, 'utf8')).toString('base64'),
      gunzipBase64: (base64: string, maxChars: number) => gunzipSync(Buffer.from(base64, 'base64'), { maxOutputLength: maxChars }).toString('utf8'),
      contentTag: (text: string) => createHash('sha256').update(text).digest('base64url'),
    };
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: codec });
    const controller = makeRelayClient(relay, 'ios', undefined, { transferCodec: codec });
    let rows = Array.from({ length: 200 }, (_, i) => ({ id: `session-${i}`, title: `任务 ${i}`,
      preview: createHash('sha256').update(String(i)).digest('hex'), status: 'idle' }));
    let corrupt = false;
    const handled: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind !== 'invoke' || !env.src || !env.id) return;
      handled.push(env);
      const transfer = (env.payload as InvokePayload).transfer;
      if (corrupt && transfer?.ifNoneMatch) {
        host.sendInvokeResult(env.src, env.id, { ok: true, result: null, transfer: { tag: 'x', delta: { base: transfer.ifNoneMatch, length: 1, sample: 0, patch: { a: [0] } } } });
      } else host.sendInvokeResult(env.src, env.id, { ok: true, result: rows });
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
    await Promise.all([controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
    const responseBytes = () => (relay.deliveredTo.get('ios') ?? []).filter((env) => env.kind === 'invoke-result')
      .map((env) => Buffer.byteLength(JSON.stringify(env.payload)));
    const call = async () => {
      const pending = controller.invoke('desktop', { channel: 'local-db:sessions:list', args: [200, 'active'] }, 1_000);
      await relay.settle();
      return pending;
    };

    await expect(call()).resolves.toEqual({ ok: true, result: rows });
    expect((handled[0]!.payload as InvokePayload).transfer).toEqual({ gzip: 1, delta: 1 });
    rows = [{ ...rows[7]!, status: 'running' }, ...rows.filter((_, i) => i !== 7)];
    await expect(call()).resolves.toEqual({ ok: true, result: rows });
    const [full, delta] = responseBytes();
    expect(delta).toBeLessThan(full! / 4);

    controller.stop({ retainResultCache: true });
    controller.start();
    await relay.settleUntil(() => controller.getStatus() === 'online');
    await Promise.all([controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
    rows = rows.map((row, i) => (i === 3 ? { ...row, title: '改名' } : row));
    await expect(call()).resolves.toEqual({ ok: true, result: rows });
    expect(responseBytes().at(-1)).toBeLessThan(full! / 4);

    corrupt = true;
    const before = handled.length;
    await expect(call()).resolves.toEqual({ ok: true, result: rows });
    expect(handled.slice(before).map((env) => (env.payload as InvokePayload).transfer?.ifNoneMatch === undefined)).toEqual([false, true]);

    offHost();
    host.stop();
    controller.stop();
  }, 10_000);

  it('retains historyViewDelta bases and messageReuse bodies across stop({ retainResultCache: true }) and clears them on full stop()', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const versionA = 'a'.repeat(64);
    const seenHistoryBases: Array<string | undefined> = [];
    const seenKnownBodies: Array<Array<[string, string]>> = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        const payload = env.payload as InvokePayload;
        const opts = (payload.args?.[1] ?? {}) as {
          historyDelta?: { version: number; base?: string };
          messageBodies?: { version: number; known?: Array<[string, string]> };
        };
        if (payload.channel === 'local-db:messages:view') {
          seenHistoryBases.push(opts.historyDelta?.base);
          host.sendInvokeResult(env.src, env.id, {
            ok: true,
            result: {
              version: 1,
              items: opts.historyDelta?.base === 'tok-1'
                ? [{ type: 'same', from: 0, count: 1 }]
                : [{ type: 'messages', key: 'm1', messages: [{ id: 'm1', role: 'assistant', content: 'hi', remoteBodyVersion: versionA }] }],
              hasMore: false,
              nextCursor: null,
              historyDelta: { version: 1, token: 'tok-1', ...(opts.historyDelta?.base === 'tok-1' ? { base: 'tok-1' } : {}) },
            },
          });
        } else if (payload.channel === 'local-db:messages:list') {
          seenKnownBodies.push(opts.messageBodies?.known ?? []);
          host.sendInvokeResult(env.src, env.id, {
            ok: true,
            result: [{ id: 'm1', role: 'assistant', content: 'hi', remoteBodyVersion: versionA }],
          });
        }
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
    await Promise.all([controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);

    const invokeView = async () => {
      const pending = controller.invoke('desktop', { channel: 'local-db:messages:view', args: ['s1', { lazyDetails: true }] }, 1_000);
      await relay.settle();
      return pending;
    };
    const invokeList = async () => {
      const pending = controller.invoke('desktop', { channel: 'local-db:messages:list', args: ['s1', {}] }, 1_000);
      await relay.settle();
      return pending;
    };

    await expect(invokeView()).resolves.toMatchObject({ ok: true });
    await expect(invokeList()).resolves.toMatchObject({ ok: true });

    controller.stop({ retainResultCache: true });
    controller.start();
    await relay.settleUntil(() => controller.getStatus() === 'online');
    await Promise.all([controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);

    await expect(invokeView()).resolves.toMatchObject({
      ok: true,
      result: { items: [{ type: 'messages', key: 'm1', messages: [{ id: 'm1', content: 'hi' }] }] },
    });
    await expect(invokeList()).resolves.toMatchObject({ ok: true });
    expect(seenHistoryBases).toEqual([undefined, 'tok-1']);
    expect(seenKnownBodies[1]).toEqual([['m1', versionA]]);

    controller.stop();
    controller.start();
    await relay.settleUntil(() => controller.getStatus() === 'online');
    await Promise.all([controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
    await expect(invokeList()).resolves.toMatchObject({ ok: true });
    await expect(invokeView()).resolves.toMatchObject({ ok: true });
    expect(seenKnownBodies[2]).toEqual([]);
    expect(seenHistoryBases[2]).toBeUndefined();

    offHost();
    host.stop();
    controller.stop();
  }, 10_000);

  it('invoke 结果传输编码:未注入编码器的旧控制端收到的结果与 wire 格式都不变', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, {
      transferCodec: {
        gzipBase64: (text: string) => gzipSync(Buffer.from(text, 'utf8')).toString('base64'),
        contentTag: (text: string) => createHash('sha256').update(text).digest('base64url'),
      },
    });
    const controller = makeRelayClient(relay, 'ios');
    const rows = Array.from({ length: 400 }, (_, i) => ({ id: `session-${i}` }));
    const handled: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        handled.push(env);
        host.sendInvokeResult(env.src, env.id, { ok: true, result: rows });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
    await Promise.all([
      controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500),
      relay.settle(),
    ]);
    for (let i = 0; i < 2; i += 1) {
      const pending = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 1_000);
      await relay.settle();
      await expect(pending).resolves.toEqual({ ok: true, result: rows });
    }
    expect(handled.map((env) => env.payload)).toEqual([
      { channel: 'maker:provider:list', args: [] },
      { channel: 'maker:provider:list', args: [] },
    ]);

    offHost();
    host.stop();
    controller.stop();
  }, 10_000);

  it('历史页增量:调用方总拿到完整页,有基页时不上传已知正文,无法还原时自动整页重读', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const page = (items: unknown[], historyDelta?: unknown) => ({ version: 1, items, hasMore: false, nextCursor: null,
      ...(historyDelta ? { historyDelta } : {}) });
    const userItem = { type: 'messages', key: 'c1', messages: [{ id: 'm1', clientId: 'c1', role: 'user', content: 'hello', createdAt: '2026-11-11T00:00:00.000Z' }] };
    const work = (revision: string, isStreaming = false) => ({ type: 'work', key: isStreaming ? 'work-c4' : 'work-c2', summary: {
      key: isStreaming ? 'work-c4' : 'work-c2', firstMessageId: 'm2', lastMessageId: 'm3', startedAtMs: 1, endedAtMs: 2,
      isStreaming, messageCount: 2, toolCount: 1, revision } });
    const responses = [
      page([userItem, work('m3:2:9:epoch:1')], { version: 1, token: 't1', revisionSuffix: ':epoch:1' }),
      page([{ type: 'same', from: 0, count: 2 }, work('m5:1:7:epoch:2', true)],
        { version: 1, token: 't2', base: 't1', revisionSuffix: ':epoch:2' }),
      page([{ type: 'same', from: 0, count: 1 }], { version: 1, token: 't3', base: 't1', revisionSuffix: ':epoch:3' }),
      page([userItem], { version: 1, token: 't4' }),
    ];
    const handled: InvokePayload[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        handled.push(env.payload as InvokePayload);
        host.sendInvokeResult(env.src, env.id, { ok: true, result: responses[handled.length - 1] });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
    await Promise.all([
      controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500),
      relay.settle(),
    ]);
    const read = async () => {
      const pending = controller.invoke('desktop', { channel: 'local-db:messages:view', args: ['s1', { lazyDetails: true, workLines: true }] }, 1_000);
      await relay.settle();
      return pending;
    };

    await expect(read()).resolves.toEqual({ ok: true, result: page([userItem, work('m3:2:9:epoch:1')]) });
    expect(handled[0].args[1]).toMatchObject({ historyDelta: { version: 1 }, messageBodies: { version: 1 } });
    expect(handled[0].args[1]).not.toHaveProperty('historyDelta.base');

    await expect(read()).resolves.toEqual({ ok: true,
      result: page([userItem, work('m3:2:9:epoch:2'), work('m5:1:7:epoch:2', true)]) });
    expect(handled[1].args[1]).toMatchObject({ lazyDetails: true, workLines: true, historyDelta: { version: 1, base: 't1' } });
    expect(handled[1].args[1]).not.toHaveProperty('messageBodies');

    await expect(read()).resolves.toEqual({ ok: true, result: page([userItem]) });
    expect(handled).toHaveLength(4);
    expect(handled[3].args[1]).toMatchObject({ historyDelta: { version: 1 }, messageBodies: { version: 1 } });
    expect(handled[3].args[1]).not.toHaveProperty('historyDelta.base');

    offHost();
    host.stop();
    controller.stop();
  }, 10_000);

  it('增量重发预算:列表只在剩余预算内重发,历史页总整页重读,两者重发前都复核调用方', async () => {
    const codec = {
      gzipBase64: (text: string) => gzipSync(Buffer.from(text, 'utf8')).toString('base64'),
      gunzipBase64: (base64: string, maxChars: number) => gunzipSync(Buffer.from(base64, 'base64'), { maxOutputLength: maxChars }).toString('utf8'),
      contentTag: (text: string) => createHash('sha256').update(text).digest('base64url'),
    };
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: codec });
    const controller = makeRelayClient(relay, 'ios', undefined, { transferCodec: codec });
    const realNow = performance.now.bind(performance);
    let skewMs = 0;
    let deltaCostMs = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + skewMs);
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, preview: createHash('sha256').update(String(i)).digest('hex') }));
    const fullPage = { version: 1, items: [{ type: 'messages', key: 'c1', messages: [{ id: 'm1', clientId: 'c1', role: 'user', content: 'hi', createdAt: '2026-11-11T00:00:00.000Z' }] }],
      hasMore: false, nextCursor: null };
    let scene: 'list' | 'history' | 'valid-history' | 'broken-history' = 'list';
    let lastFullToken = '';
    const handled: InvokePayload[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind !== 'invoke' || !env.src || !env.id) return;
      const invoke = env.payload as InvokePayload;
      handled.push(invoke);
      const options = invoke.args[1] as { historyDelta?: { base?: string } } | undefined;
      if (scene === 'list' && invoke.transfer?.ifNoneMatch) {
        skewMs += deltaCostMs;
        host.sendInvokeResult(env.src, env.id, { ok: true, result: null, transfer: { tag: 'x', delta: { base: invoke.transfer.ifNoneMatch, length: 1, sample: 0, patch: { a: [0] } } } });
      } else if (scene === 'valid-history' && options?.historyDelta?.base) {
        host.sendInvokeResult(env.src, env.id, { ok: true, result: { ...fullPage, items: [{ type: 'same', from: 0, count: 1 }],
          historyDelta: { version: 1, token: 'next', base: options.historyDelta.base } } });
      } else if ((scene === 'history' && options?.historyDelta?.base) || scene === 'broken-history') {
        skewMs += 5_000;
        host.sendInvokeResult(env.src, env.id, { ok: true, result: { ...fullPage, items: [{ type: 'same', from: 0, count: 1 }],
          historyDelta: { version: 1, token: 't9', base: 'unknown' } } });
      } else if (scene === 'history') {
        lastFullToken = `t${handled.length}`;
        host.sendInvokeResult(env.src, env.id, { ok: true, result: { ...fullPage, historyDelta: { version: 1, token: lastFullToken } } });
      } else host.sendInvokeResult(env.src, env.id, { ok: true, result: rows });
    });
    try {
      host.start();
      controller.start();
      await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
      await Promise.all([controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
      let preSends = 0;
      const call = async (channel: string, args: unknown[]) => {
        const pending = controller.invoke('desktop', { channel, args }, 1_000, { preSend: () => { preSends += 1; } });
        await relay.settle();
        return pending;
      };
      const list: [string, unknown[]] = ['local-db:sessions:list', [200, 'active']];
      const resend = async (channel: string, args: unknown[]) => {
        preSends = 0;
        const before = handled.length;
        const result = await call(channel, args);
        return { result, sent: handled.length - before, preSends };
      };

      await expect(call(...list)).resolves.toEqual({ ok: true, result: rows });
      await expect(resend(...list)).resolves.toEqual({ result: { ok: true, result: rows }, sent: 2, preSends: 2 });
      deltaCostMs = 5_000;
      await expect(resend(...list)).resolves.toMatchObject({ result: { ok: false }, sent: 1, preSends: 1 });

      scene = 'history';
      const view = ['s1', { lazyDetails: true }];
      await expect(call('local-db:messages:view', view)).resolves.toEqual({ ok: true, result: fullPage });
      await expect(resend('local-db:messages:view', view)).resolves.toEqual({ result: { ok: true, result: fullPage }, sent: 2, preSends: 2 });
      const historyBase = () => (handled.at(-1)!.args[1] as { historyDelta?: { base?: string } }).historyDelta?.base;
      expect(historyBase()).toBeUndefined();

      const rereadToken = lastFullToken;
      scene = 'valid-history';
      await expect(resend('local-db:messages:view', view)).resolves.toEqual({ result: { ok: true, result: fullPage }, sent: 1, preSends: 1 });
      expect(historyBase()).toBe(rereadToken);

      scene = 'history';
      const refused = new DeviceLinkError('REMOTE_DISABLED', 'remote device is unavailable');
      let checks = 0;
      let sentBefore = handled.length;
      const rejectedRead = controller.invoke('desktop', { channel: 'local-db:messages:view', args: view }, 1_000, {
        preSend: () => { checks += 1; if (checks === 2) throw refused; },
      });
      const rejectedAsCaller = expect(rejectedRead).rejects.toBe(refused);
      await relay.settle();
      await rejectedAsCaller;
      expect([handled.length - sentBefore, checks]).toEqual([1, 2]);
      expect(historyBase()).toBe('next');

      scene = 'broken-history';
      sentBefore = handled.length;
      const broken = controller.invoke('desktop', { channel: 'local-db:messages:view', args: view }, 1_000);
      const rejected = expect(broken).rejects.toMatchObject({ name: 'HistoryViewDeltaMiss' });
      await relay.settle();
      await rejected;
      expect(handled.length - sentBefore).toBe(2);
    } finally {
      clock.mockRestore();
      offHost();
      host.stop();
      controller.stop();
    }
  }, 10_000);

  it('新确认阶段:首个 link-accept 丢失时不提前发可靠帧,同 stream 重开确认后恢复小帧', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const receivedInvokes: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    const offController = controller.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        receivedInvokes.push(env);
        controller.sendInvokeResult(env.src, env.id, { ok: true, result: 'small-live-result' });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');

    relay.dropNext((senderId, env) => senderId === 'desktop' && env.kind === 'link-accept');
    const firstOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 50);
    const firstOpenRejection = expect(firstOpen).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    await relay.settle();

    const liveInvoke = host.invoke('ios', {
      channel: 'maker:small-live-request',
      args: [],
    }, 1_000);
    await relay.settle();
    const rawBeforeConfirm = relay.deliveredTo.get('ios') ?? [];
    expect(rawBeforeConfirm.some((env) => parseTransportPayload(env.payload) !== null)).toBe(false);
    await firstOpenRejection;

    const secondOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settleUntil(() => receivedInvokes.length === 1);
    await expect(secondOpen).resolves.toMatchObject({
      capabilities: expect.arrayContaining([
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
      ]),
    });
    expect(receivedInvokes[0]).toMatchObject({
      kind: 'invoke',
      payload: { channel: 'maker:small-live-request', args: [] },
    });
    await expect(liveInvoke).resolves.toEqual({ ok: true, result: 'small-live-result' });
    expect(host.getReliableSendQueueDepth('ios')).toBe(0);

    offHost();
    offController();
    host.stop();
    controller.stop();
  }, 10_000);

  it('新确认阶段:迟到的旧 request id 不跨代放行,只接受当前 link-open 的确认', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const receivedInvokes: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    const offController = controller.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        receivedInvokes.push(env);
        controller.sendInvokeResult(env.src, env.id, { ok: true, result: 'confirmed-current' });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');

    relay.dropNext((senderId, env) => senderId === 'desktop' && env.kind === 'link-accept');
    const staleOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 50);
    const staleOpenRejection = expect(staleOpen).rejects.toMatchObject({
      code: 'INVOKE_TIMEOUT',
    });
    await relay.settle();
    const staleRequestId = (relay.deliveredTo.get('desktop') ?? [])
      .filter((env) => env.kind === 'link-open')
      .at(-1)?.id;
    expect(staleRequestId).toBeTruthy();
    await staleOpenRejection;

    const liveInvoke = host.invoke('ios', {
      channel: 'maker:cross-generation-request',
      args: [],
    }, 1_000);
    relay.dropNext((senderId, env) => (
      senderId === 'ios' && parseTransportAck(env)?.linkRequestId !== undefined
    ));
    const currentOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settle();
    const accepted = await currentOpen;
    const currentRequestId = (relay.deliveredTo.get('desktop') ?? [])
      .filter((env) => env.kind === 'link-open')
      .at(-1)?.id;
    expect(currentRequestId).toBeTruthy();
    expect(currentRequestId).not.toBe(staleRequestId);
    expect(host.isLinkReady('ios')).toBe(false);

    controller.sendPush('desktop', DEVICE_LINK_TRANSPORT_ACK_CHANNEL, {
      streamId: accepted.transportStreamId,
      ackSeq: Number.MAX_SAFE_INTEGER,
      linkRequestId: currentRequestId,
    });
    await relay.settle();
    expect(host.isLinkReady('ios')).toBe(false);

    controller.sendPush('desktop', DEVICE_LINK_TRANSPORT_ACK_CHANNEL, {
      streamId: accepted.transportStreamId,
      ackSeq: 0,
      linkRequestId: staleRequestId,
    });
    await relay.settle();
    expect(host.isLinkReady('ios')).toBe(false);
    expect(receivedInvokes).toHaveLength(0);

    controller.sendPush('desktop', DEVICE_LINK_TRANSPORT_ACK_CHANNEL, {
      streamId: accepted.transportStreamId,
      ackSeq: 0,
      linkRequestId: currentRequestId,
    });
    await relay.settleUntil(() => receivedInvokes.length === 1);
    expect(host.isLinkReady('ios')).toBe(true);
    await expect(liveInvoke).resolves.toEqual({ ok: true, result: 'confirmed-current' });

    offHost();
    offController();
    host.stop();
    controller.stop();
  }, 10_000);

  it('新确认阶段:控制器对已建立同 stream 上迟到的自发 link-accept 回发一次性确认 ACK 解除对端 awaiting-confirm', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const receivedInvokes: Envelope[] = [];
    const heldLinkOpens: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        if (heldLinkOpens.length === 0) {
          heldLinkOpens.push(env);
          return;
        }
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    const offController = controller.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        receivedInvokes.push(env);
        controller.sendInvokeResult(env.src, env.id, { ok: true, result: 'unblocked' });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');

    const timedOutOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 50);
    const timedOutRejection = expect(timedOutOpen).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    await relay.settle();
    await timedOutRejection;
    expect(heldLinkOpens).toHaveLength(1);

    const activeOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settle();
    await activeOpen;
    await relay.settleUntil(() => host.isLinkReady('ios'));

    const lateOpen = heldLinkOpens[0]!;
    host.sendLinkAccept(lateOpen.src!, lateOpen.id!, { appVersion: '1', allowlistHash: 'hash' });
    await relay.settleUntil(() => host.isLinkReady('ios'));

    const liveInvoke = host.invoke('ios', {
      channel: 'maker:post-late-accept',
      args: [],
    }, 1_000);
    await relay.settleUntil(() => receivedInvokes.length === 1);
    await expect(liveInvoke).resolves.toEqual({ ok: true, result: 'unblocked' });
    expect(receivedInvokes).toHaveLength(1);

    offHost();
    offController();
    host.stop();
    controller.stop();
  }, 10_000);

  it('新确认阶段:同 stream 可靠业务帧不能替代当前代确认 ACK', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', {
      transportRetryIntervalMs: 1_000,
      transportMaxRetryAttempts: 3,
    });
    const controller = makeRelayClient(relay, 'ios', {
      transportRetryIntervalMs: 1_000,
      transportMaxRetryAttempts: 3,
    });
    const receivedInvokes: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      } else if (env.kind === 'invoke' && env.src && env.id) {
        host.sendInvokeResult(env.src, env.id, { ok: true, result: 'host-ready' });
      }
    });
    const offController = controller.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        receivedInvokes.push(env);
        controller.sendInvokeResult(env.src, env.id, { ok: true, result: 'reopened' });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');

    relay.dropNext((senderId, env) => (
      senderId === 'ios' && parseTransportAck(env)?.linkRequestId !== undefined
    ));
    const firstOpen = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settle();
    const accepted = await firstOpen;
    const currentRequestId = (relay.deliveredTo.get('desktop') ?? [])
      .filter((env) => env.kind === 'link-open')
      .at(-1)?.id;
    expect(currentRequestId).toBeTruthy();
    expect(host.isLinkReady('ios')).toBe(false);

    const liveInvoke = host.invoke('ios', {
      channel: 'maker:held-until-reopen',
      args: [],
    }, 1_000);
    await relay.settle();
    expect(receivedInvokes).toHaveLength(0);

    const inboundEvidence = controller.invoke('desktop', {
      channel: 'maker:prove-accept-was-processed',
      args: [],
    }, 500);
    await relay.settleUntil(() => (
      relay.deliveredTo.get('ios') ?? []
    ).some((env) => env.kind === 'invoke-result'));
    await expect(inboundEvidence).resolves.toEqual({ ok: true, result: 'host-ready' });
    expect(host.isLinkReady('ios')).toBe(false);

    controller.sendPush('desktop', DEVICE_LINK_TRANSPORT_ACK_CHANNEL, {
      streamId: accepted.transportStreamId,
      ackSeq: 0,
      linkRequestId: currentRequestId,
    });
    await relay.settleUntil(() => receivedInvokes.length === 1);
    await expect(liveInvoke).resolves.toEqual({ ok: true, result: 'reopened' });
    expect(host.isLinkReady('ios')).toBe(true);

    offHost();
    offController();
    host.stop();
    controller.stop();
  }, 10_000);

  it('新确认阶段:确认 ACK 丢失后自动有界重发,无需等待下一条控制端业务', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', {
      transportRetryIntervalMs: 20,
      transportMaxRetryAttempts: 3,
    });
    const controller = makeRelayClient(relay, 'ios', {
      transportRetryIntervalMs: 20,
      transportMaxRetryAttempts: 3,
    });
    const receivedInvokes: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    const offController = controller.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        receivedInvokes.push(env);
        controller.sendInvokeResult(env.src, env.id, { ok: true, result: 'retry-confirmed' });
      }
    });
    const settleRelay = () => relay.settle(() => Promise.resolve());
    try {
      host.start();
      controller.start();
      await vi.advanceTimersByTimeAsync(0);
      await settleRelay();
      expect(host.getStatus()).toBe('online');
      expect(controller.getStatus()).toBe('online');

      relay.dropNext((senderId, env) => (
        senderId === 'ios' && parseTransportAck(env)?.linkRequestId !== undefined
      ));
      const opened = controller.openLink('desktop', {
        controllerName: 'iPhone',
        protocolVersion: 1,
        appVersion: '1',
      }, 500);
      await settleRelay();
      await expect(opened).resolves.toBeTruthy();
      expect(host.isLinkReady('ios')).toBe(false);

      const linkRequestId = (relay.deliveredTo.get('desktop') ?? [])
        .filter((env) => env.kind === 'link-open')
        .at(-1)?.id;
      expect(linkRequestId).toBeTruthy();

      await vi.advanceTimersByTimeAsync(20);
      await settleRelay();
      expect(host.isLinkReady('ios')).toBe(true);
      const retryConfirmationAcks = (relay.deliveredTo.get('desktop') ?? []).filter((env) => (
        parseTransportAck(env)?.linkRequestId !== undefined
      ));
      expect(retryConfirmationAcks).toHaveLength(1);
      expect(parseTransportAck(retryConfirmationAcks[0])?.linkRequestId).toBe(linkRequestId);

      await vi.advanceTimersByTimeAsync(40);
      await settleRelay();
      const boundedConfirmationAcks = (relay.deliveredTo.get('desktop') ?? []).filter((env) => (
        parseTransportAck(env)?.linkRequestId !== undefined
      ));
      expect(boundedConfirmationAcks).toHaveLength(2);
      expect(boundedConfirmationAcks.every((env) => (
        parseTransportAck(env)?.linkRequestId === linkRequestId
      ))).toBe(true);

      const liveInvoke = host.invoke('ios', {
        channel: 'maker:confirmed-by-retry',
        args: [],
      }, 500);
      await settleRelay();
      expect(receivedInvokes).toHaveLength(1);
      await expect(liveInvoke).resolves.toEqual({ ok: true, result: 'retry-confirmed' });

      const confirmationAcks = (relay.deliveredTo.get('desktop') ?? []).filter((env) => (
        parseTransportAck(env)?.linkRequestId !== undefined
      ));
      expect(confirmationAcks).toHaveLength(3);
      expect(confirmationAcks.every((env) => (
        linkRequestId!.startsWith(parseTransportAck(env)?.linkRequestId ?? '\u0000')
      ))).toBe(true);
    } finally {
      offHost();
      offController();
      host.stop();
      controller.stop();
      vi.useRealTimers();
    }
  }, 10_000);

  it('新确认阶段:旧帧执行完才提交的新基线会刷新确认 ACK,不复用首次 stale ackSeq', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 1_000,
        transportRetryIntervalMs: 50,
        transportMaxRetryAttempts: 3,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const openLink = async (transportBaseSeq: number): Promise<string> => {
      const opening = h.client.openLink('dev-b', {
        controllerName: 'Test iPhone',
        protocolVersion: 1,
        appVersion: '1',
      }, 500);
      const requestId = h.current().sent.filter((env) => env.kind === 'link-open').at(-1)!.id!;
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: requestId,
        src: 'dev-b',
        payload: {
          appVersion: '1',
          allowlistHash: 'hash',
          capabilities: [
            DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
            DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
          ],
          transportStreamId: 'remote-stream',
          transportBaseSeq,
        },
      });
      await opening;
      return requestId;
    };

    await openLink(1);
    let release: (() => void) | undefined;
    h.client.onFrame((env) => {
      if (env.kind !== 'push') return;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    h.current().push(encodeReliableFrames({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: { channel: 'maker:event', payload: { text: 'old-running-frame' } },
    }, 'remote-stream', 1)[0]);
    await tick();
    expect(release).toBeTypeOf('function');

    const reopenedRequestId = await openLink(2);
    const confirmationAcks = () => h.current().sent
      .map((env) => parseTransportAck(env))
      .filter((ack) => ack?.linkRequestId === reopenedRequestId);
    expect(confirmationAcks().at(-1)).toMatchObject({ ackSeq: 0 });

    release?.();
    await tick();
    expect(confirmationAcks().at(-1)).toMatchObject({ ackSeq: 1 });

    h.client.stop();
  }, 10_000);

  it('新确认阶段:确认重试全部丢失后超时重置 peer,通知控制端重开而非永久等待', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', {
      handshakeTimeoutMs: 20,
      transportRetryIntervalMs: 20,
      transportMaxRetryAttempts: 3,
    });
    const controller = makeRelayClient(relay, 'ios', {
      transportRetryIntervalMs: 20,
      transportMaxRetryAttempts: 3,
    });
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');

    for (let i = 0; i < 3; i++) {
      relay.dropNext((senderId, env) => (
        senderId === 'ios' && parseTransportAck(env)?.linkRequestId !== undefined
      ));
    }
    const opened = controller.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settle();
    await expect(opened).resolves.toBeTruthy();
    await relay.settleUntil(() => (
      (relay.deliveredTo.get('ios') ?? []).some((env) => (
        env.kind === 'link-close'
        && (env.payload as { reason?: string } | undefined)?.reason === 'transport-timeout'
      ))
    ));
    expect(host.isLinkReady('ios')).toBe(false);

    offHost();
    host.stop();
    controller.stop();
  }, 10_000);

  it('新确认阶段:对端进程换 stream 后按新基线确认并重放 live 请求', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const firstController = makeRelayClient(relay, 'ios');
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    host.start();
    firstController.start();
    await relay.settleUntil(() => (
      host.getStatus() === 'online' && firstController.getStatus() === 'online'
    ));

    const firstOpen = firstController.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settleUntil(() => host.isLinkReady('ios'));
    await expect(firstOpen).resolves.toBeTruthy();

    relay.disconnect('ios');
    firstController.stop();
    const liveInvoke = host.invoke('ios', {
      channel: 'maker:survive-controller-restart',
      args: [],
    }, 1_000);
    await relay.settle();
    expect(host.getReliableSendQueueDepth('ios')).toBe(1);

    const restartedController = makeRelayClient(relay, 'ios');
    const receivedInvokes: Envelope[] = [];
    const offRestarted = restartedController.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        receivedInvokes.push(env);
        restartedController.sendInvokeResult(env.src, env.id, {
          ok: true,
          result: 'new-stream-result',
        });
      }
    });
    restartedController.start();
    await relay.settleUntil(() => restartedController.getStatus() === 'online');
    const reopened = restartedController.openLink('desktop', {
      controllerName: 'iPhone',
      protocolVersion: 1,
      appVersion: '2',
    }, 500);
    await relay.settleUntil(() => receivedInvokes.length === 1);

    await expect(reopened).resolves.toBeTruthy();
    await expect(liveInvoke).resolves.toEqual({ ok: true, result: 'new-stream-result' });
    expect(host.isLinkReady('ios')).toBe(true);
    expect(host.getReliableSendQueueDepth('ios')).toBe(0);

    offHost();
    offRestarted();
    host.stop();
    restartedController.stop();
  }, 10_000);

  it('新确认阶段:一个 peer 卡在确认不影响另一个 peer 的发送与 ACK', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const stalledController = makeRelayClient(relay, 'ios-stalled');
    const healthyController = makeRelayClient(relay, 'ios-healthy');
    const stalledInvokes: Envelope[] = [];
    const healthyInvokes: Envelope[] = [];
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
    });
    const offStalled = stalledController.onFrame((env) => {
      if (env.kind === 'invoke') stalledInvokes.push(env);
    });
    const offHealthy = healthyController.onFrame((env) => {
      if (env.kind === 'invoke' && env.src && env.id) {
        healthyInvokes.push(env);
        healthyController.sendInvokeResult(env.src, env.id, { ok: true, result: 'healthy' });
      }
    });
    host.start();
    stalledController.start();
    healthyController.start();
    await relay.settleUntil(() => (
      host.getStatus() === 'online'
      && stalledController.getStatus() === 'online'
      && healthyController.getStatus() === 'online'
    ));

    const healthyOpen = healthyController.openLink('desktop', {
      controllerName: 'Healthy iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settleUntil(() => host.isLinkReady('ios-healthy'));
    await expect(healthyOpen).resolves.toBeTruthy();

    relay.dropNext((senderId, env) => (
      senderId === 'ios-stalled' && parseTransportAck(env)?.linkRequestId !== undefined
    ));
    const stalledOpen = stalledController.openLink('desktop', {
      controllerName: 'Stalled iPhone',
      protocolVersion: 1,
      appVersion: '1',
    }, 500);
    await relay.settle();
    await expect(stalledOpen).resolves.toBeTruthy();
    expect(host.isLinkReady('ios-stalled')).toBe(false);

    const stalledInvoke = host.invoke('ios-stalled', {
      channel: 'maker:must-stay-held',
      args: [],
    }, 5_000);
    const stalledOutcome = stalledInvoke.catch((err: unknown) => err);
    const healthyInvoke = host.invoke('ios-healthy', {
      channel: 'maker:must-stay-independent',
      args: [],
    }, 1_000);
    await relay.settleUntil(() => healthyInvokes.length === 1);

    await expect(healthyInvoke).resolves.toEqual({ ok: true, result: 'healthy' });
    expect(stalledInvokes).toHaveLength(0);
    expect(host.getReliableSendQueueDepth('ios-stalled')).toBe(1);
    expect(host.getReliableSendQueueDepth('ios-healthy')).toBe(0);

    offHost();
    offStalled();
    offHealthy();
    host.stop();
    stalledController.stop();
    healthyController.stop();
    await expect(stalledOutcome).resolves.toMatchObject({ code: 'NOT_CONNECTED' });
  }, 10_000);

  async function withFakeTimers(
    fn: (h: Harness, advance: (ms: number) => Promise<void>) => Promise<void>,
    timing: NonNullable<Parameters<typeof makeHarness>[0]>['timing'],
    logger?: NonNullable<Parameters<typeof makeHarness>[0]>['logger'],
  ): Promise<void> {
    vi.useFakeTimers();
    try {
      const h = makeHarness({ timing, logger });
      const advance = async (ms: number): Promise<void> => {
        await vi.advanceTimersByTimeAsync(ms);
      };
      h.client.start();
      await advance(1);
      h.current().ack();
      const linked = establishInboundReliableLink(h, 'remote-stream');
      await advance(1);
      await linked;
      await fn(h, advance);
      h.client.stop();
    } finally {
      vi.useRealTimers();
    }
  }

  it.each(['timely', 'unattended', 'unscoped', 'caller-retries', 'cancelled', 'replaced', 'exhausted', 'written', 'remote-error'] as const)(
    'orders remote controls behind a fragmented push and retires expired calls (%s)', async mode => {
      const info = vi.fn();
      await withFakeTimers(async (h, advance) => {
        const ws = h.current();
        const runId = '00000000-0000-0000-0000-000000000001';
        const callId = '00000000-0000-0000-0000-000000000002';
        const invoke = (input: unknown, options?: Parameters<DeviceLinkClient['invoke']>[3]) =>
          h.client.invoke('dev-b', { channel: REMOTE_AGENT_CHANNEL, args: [input] }, 30_000, options)
            .catch((error: unknown) => error);
        const direct = h.client.attachDirectPath('dev-b', { send() {}, close() {} });
        const push = invoke({ op: 'push', runId, seq: 1, frames: ['a', 'b'].map(connId => ({
          connId, kind: 'message', data: 'x'.repeat(1_021_750),
        })) });
        await advance(1);
        direct.closed();
        await advance(1);
        const head = ws.sent.find(e => e.kind === 'invoke')!;
        const meta = parseTransportPayload(head.payload)!.meta;
        const ack = (seq: number) => ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
          payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: seq } } });
        let replySeq = 1;
        const respond = (frame: Envelope, payload: InvokeResultPayload = { ok: true, result: null }) => encodeReliableFrames({
          v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: frame.id, payload,
        }, 'remote-stream', replySeq++).forEach(f => ws.push(f));
        const tailFrames = () => ws.sent.filter(e => e.dst === 'dev-b' && e.kind === 'invoke' && e.id !== head.id);
        const receipts: string[] = [];
        let valid = true;
        const poll = invoke({ op: 'poll', runs: [{ runId, cursor: 0 }] }, { onRequestWritten: () => receipts.push('poll') });
        const model = invoke({ op: 'call', method: 'setModel', runId, callId, payload: { json: ['fixture'] } }, {
          onRequestWritten: () => receipts.push('setModel'),
          ...(mode === 'caller-retries' ? { skipScheduledModelRetry: true } : {}),
          ...(mode === 'unscoped' ? {} : { assertScheduledModelCurrent: () => {
            if (!valid) throw new Error('fixture invalidated');
          } }),
        });
        await advance(1);
        expect(tailFrames()).toHaveLength(0);
        const timely = mode === 'timely' || mode === 'written' || mode === 'remote-error';
        if (!timely) {
          await advance(10_288);
          expect(await poll).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
          expect(receipts).toEqual([]);
          if (mode === 'unattended') {
            const healthy = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] });
            const request = ws.sent.find(e => e.dst === 'dev-c' && e.kind === 'invoke')!;
            ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: request.id,
              payload: { ok: true, result: ['healthy'] } });
            expect(await healthy).toMatchObject({ ok: true, result: ['healthy'] });
            expect(ws.sent.filter(e => e.dst === 'dev-c' && e.kind === 'invoke')).toHaveLength(1);
          }
          if (mode === 'cancelled') valid = false;
          if (mode === 'replaced' || mode === 'exhausted') {
            await advance(350);
            if (mode === 'exhausted') await advance(10_000);
            valid = false;
          }
        }
        ack(meta.seq);
        respond(head);
        await advance(500);
        const business: Envelope[] = [];
        const skips = new Set<number>();
        for (const frame of tailFrames()) {
          const parsed = parseTransportPayload(frame.payload)!;
          const body = JSON.parse(parsed.data);
          if (isTransportSkipPayload(body)) skips.add(parsed.meta.seq);
          else business.push(frame);
        }
        const successful = timely || mode === 'unattended';
        expect(receipts).toEqual(timely ? ['poll', 'setModel'] : successful ? ['setModel'] : []);
        expect(business.map(f => parseTransportPayload(f.payload)!.meta.seq)).toEqual(
          timely ? [meta.seq + 1, meta.seq + 2] : successful ? [meta.seq + 3] : [],
        );
        if (!timely) {
          const expectedSkips = [meta.seq + 1, meta.seq + 2];
          if (mode === 'exhausted' || mode === 'replaced') expectedSkips.push(meta.seq + 3);
          expect([...skips].sort()).toEqual(expectedSkips);
        }
        for (const frame of business) {
          const command = JSON.parse(parseTransportPayload(frame.payload)!.data).args[0];
          if (command.op === 'call') {
            expect(command).toMatchObject({ method: 'setModel', callId });
            if (mode === 'written') continue;
            if (mode === 'remote-error') {
              respond(frame, { ok: false, error: { code: 'BACKPRESSURE', message: 'unknown delivery' } });
              continue;
            }
          }
          respond(frame);
        }
        const finalSeq = Math.max(...tailFrames().map(f => parseTransportPayload(f.payload)!.meta.seq));
        ack(finalSeq);
        expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
        if (mode === 'written') {
          await advance(30_500);
          expect(await model).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
          expect(tailFrames()).toHaveLength(2);
        } else if (mode === 'remote-error') {
          expect(await model).toMatchObject({ ok: false, error: { code: 'BACKPRESSURE' } });
          await advance(500);
          expect(tailFrames()).toHaveLength(2);
        } else if (successful) expect(await model).toMatchObject({ ok: true });
        else if (mode === 'unscoped' || mode === 'caller-retries' || mode === 'exhausted') expect(await model).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
        else expect(await model).toMatchObject({ message: 'fixture invalidated' });
        if (mode === 'unattended') {
          const rows = info.mock.calls.map(([line]) => String(line))
            .filter(line => line.startsWith('device-link diagnostic '))
            .map(line => JSON.parse(line.slice('device-link diagnostic '.length)));
          expect(rows).toContainEqual(expect.objectContaining({ stage: 'request', operation: 'call:setModel',
            outcome: 'timeout', firstWriteWaitMs: null, transport: expect.objectContaining({
              retired: { seq: meta.seq + 2, gate: 'recovery-ack' },
            }),
          }));
          expect(rows).toContainEqual(expect.objectContaining({ outcome: 'retry-retired-before-write', backoffMs: 350 }));
        }
        if (timely) expect(await poll).toMatchObject({ ok: true });
        expect(await push).toMatchObject({ ok: true });
      }, { pingIntervalMs: 600_000, transportRetryPassBudget: 4, transportRetryIntervalMs: 20_000 },
      { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() });
    },
  );

  it('expires an unsent request as local backpressure and never replays its command', async () => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      const reset = vi.fn();
      h.client.onPeerTransportReset(reset);
      socket.bufferedAmount = 700 * 1024;
      const result = h.client.invoke('dev-b', { channel: 'maker:send', args: ['never-send'] }, 59_000)
        .catch((error: unknown) => error);
      await advance(10_000);
      expect(await result).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
      socket.bufferedAmount = 0;
      await advance(250);
      const frames = socket.sent.filter(env => env.kind === 'invoke' && env.dst === 'dev-b');
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.every(env => isTransportSkipPayload(JSON.parse(parseTransportPayload(env.payload)!.data)))).toBe(true);
      const healthy = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] });
      const request = socket.sent.at(-1)!;
      socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: request.id,
        payload: { ok: true, result: ['healthy'] } });
      await expect(healthy).resolves.toMatchObject({ result: ['healthy'] });
      expect(reset).not.toHaveBeenCalled();
      expect(socket.closed).toBeNull();
    }, { pingIntervalMs: 600_000 });
  });

  it('runs the write receipt once at the first socket write of the request itself, never for an unwritten one', async () => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      const invokes = () => socket.sent.filter(env => env.kind === 'invoke' && env.dst === 'dev-b');
      const refusedReceipt = vi.fn();
      const cancelled = new Error('stopped before the write');
      await expect(h.client.invoke('dev-b', { channel: 'maker:send', args: ['refused'] }, 5_000,
        { preSend: () => { throw cancelled; }, onRequestWritten: refusedReceipt })).rejects.toBe(cancelled);
      expect(refusedReceipt).not.toHaveBeenCalled();
      const expiredReceipt = vi.fn();
      socket.bufferedAmount = 700 * 1024;
      const expired = h.client.invoke('dev-b', { channel: 'maker:send', args: ['expired'] }, 59_000,
        { onRequestWritten: expiredReceipt }).catch((error: unknown) => error);
      await advance(10_000);
      expect(await expired).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
      expect(expiredReceipt).not.toHaveBeenCalled();
      socket.bufferedAmount = 0;
      await advance(250);
      const before = invokes().length;
      const writtenReceipt = vi.fn(() => { expect(invokes().length).toBeGreaterThan(before); });
      const written = h.client.invoke('dev-b', { channel: 'maker:send', args: ['written'] }, 1_000,
        { onRequestWritten: writtenReceipt }).catch((error: unknown) => error);
      await advance(1);
      expect(writtenReceipt).toHaveBeenCalledTimes(1);
      await advance(2_000);
      expect(await written).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      expect(writtenReceipt).toHaveBeenCalledTimes(1);
      const order: string[] = [];
      const replied = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] }, 5_000,
        { onRequestWritten: () => order.push('written') }).then(() => order.push('result'));
      await advance(1);
      const request = invokes().at(-1)!;
      encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: request.id,
        payload: { ok: true, result: [] } }, 'remote-stream', 1).forEach(frame => socket.push(frame));
      await advance(1);
      await replied;
      expect(order).toEqual(['written', 'result']);
    }, { pingIntervalMs: 600_000 });
  });

  it('yields an unsent invoke on a ready, backlogged peer without replaying it after drain', async () => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      socket.bufferedAmount = 700 * 1024;
      for (let i = 0; i < 27; i++) h.client.sendPush('dev-b', 'maker:event', { i });
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(27);
      const request = { channel: 'device-link:remote-desktop:v1', args: [{ op: 'start', displayId: '1' }] };
      await expect(h.client.invoke('dev-b', request, 10_000, { canRerouteBeforeWrite: () => true }))
        .rejects.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(h.client.hasPendingRequestsTo('dev-b')).toBe(false);
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(27);
      socket.bufferedAmount = 0;
      await advance(1_000);
      expect(socket.sent.some(env => env.kind === 'invoke')).toBe(false);
      expect(socket.sent.some(env => env.kind === 'push')).toBe(true);
    }, { pingIntervalMs: 600_000 });
  });

  it('retires the reserved sequence before yielding a request held by a direct buffer', async () => {
    await withFakeTimers(async (h, advance) => {
      const frames: Envelope[] = [];
      let buffered = DIRECT_PATH_HIGH_WATER_BYTES;
      const direct = h.client.attachDirectPath('dev-b', {
        get bufferedAmount() { return buffered; },
        send: data => frames.push(JSON.parse(data)), close() {},
      });
      const request = { channel: 'device-link:remote-desktop:v1', args: [{ op: 'start', displayId: '1' }] };
      await expect(h.client.invoke('dev-b', request, 10_000, { canRerouteBeforeWrite: () => true }))
        .rejects.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(h.client.hasPendingRequestsTo('dev-b')).toBe(false);
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(1);
      buffered = 0;
      direct!.drained();
      await advance(250);
      const commands = frames.filter(env => env.kind === 'invoke');
      expect(commands.length).toBeGreaterThan(0);
      expect(commands.every(env => isTransportSkipPayload(JSON.parse(parseTransportPayload(env.payload)!.data)))).toBe(true);
    }, { pingIntervalMs: 600_000 });
  });

  it.each(['stop', 'closeLink'] as const)('reports partial writes separately from unsent commands on %s', async (action) => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      const send = socket.send.bind(socket);
      let chunks = 0;
      const writer = vi.spyOn(socket, 'send').mockImplementation(data => {
        if (JSON.parse(data).kind === 'invoke' && ++chunks === 2) throw new Error('socket write interrupted');
        send(data);
      });
      const written = h.client.invoke('dev-b', { channel: 'maker:send', args: ['x'.repeat(200 * 1024)] }, 12_000,
        { canRerouteBeforeWrite: () => true }).catch((error: unknown) => error);
      expect(chunks).toBe(2);
      expect(socket.sent.filter(env => env.kind === 'invoke')).toHaveLength(1);
      writer.mockRestore();
      socket.bufferedAmount = 700 * 1024;
      const queued = h.client.invoke('dev-b', { channel: 'maker:send', args: ['never-send'] }, 12_000)
        .catch((error: unknown) => error);
      if (action === 'stop') h.client.stop();
      else h.client.closeLink('dev-b', 'user');
      expect(await written).toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });
      expect(await queued).toMatchObject({ code: 'NOT_CONNECTED', inFlight: false });
      expect(await written).not.toBe(await queued);
      await advance(13_000);
    }, { pingIntervalMs: 600_000 });
  });

  it.each([true, false])('gives a queued request its response budget without renewing it on retries (reply=%s)', async (reply) => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      socket.bufferedAmount = 700 * 1024;
      let settled = false;
      const result = h.client.invoke('dev-b', { channel: 'local-db:sessions:list', args: [] }, 12_000)
        .then(value => { settled = true; return value; }, error => { settled = true; return error; });
      await advance(9_000);
      socket.bufferedAmount = 0;
      await advance(250);
      const request = socket.sent.find(env => env.kind === 'invoke' && env.dst === 'dev-b')!;
      expect(request).toBeDefined();
      await advance(11_000);
      expect(settled).toBe(false);
      expect(socket.sent.filter(env => env.id === request.id).length).toBeGreaterThan(1);
      if (reply) {
        encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: request.id,
          payload: { ok: true, result: ['arrived'] },
        }, 'remote-stream', 1).forEach(frame => socket.push(frame));
        await advance(1);
        expect(await result).toMatchObject({ result: ['arrived'] });
      } else {
        await advance(1_001);
        expect(await result).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
      }
      expect(h.sockets).toHaveLength(1);
    }, { pingIntervalMs: 600_000 });
  });

  it('retires unwritten reliable invokes on offline presence before the socket drains', async () => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      socket.bufferedAmount = 700 * 1024;
      const rejected = vi.fn();
      void h.client.invoke('dev-b', { channel: 'maker:send', args: ['never-send'] }).catch(rejected);
      socket.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'dev-b', online: false } });
      await advance(1);
      expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: 'DEVICE_OFFLINE', inFlight: false }));
      socket.bufferedAmount = 0;
      socket.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'dev-b', online: true } });
      await advance(500);
      expect(socket.sent.some(env => JSON.stringify(env.payload)?.includes('never-send'))).toBe(false);
    }, { pingIntervalMs: 600_000 });
  });

  it.each(['disconnect', 'restart'])('retires only unsent reliable commands on %s and preserves the written request', async (mode) => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      const written = h.client.invoke('dev-b', { channel: 'maker:send', args: ['already-written'] }, 12_000);
      const request = socket.sent.at(-1)!;
      socket.bufferedAmount = 700 * 1024;
      const queued = h.client.invoke('dev-b', { channel: 'maker:send', args: ['never-send'] }, 12_000)
        .catch((error: unknown) => error);
      if (mode === 'disconnect') socket.emit('close', 1006, 'offline');
      else h.client.restartConnection('test-resume');
      await advance(1_001);
      expect(await queued).toMatchObject({ code: 'NOT_CONNECTED', inFlight: false });
      h.current().ack();
      const linked = establishInboundReliableLink(h, 'remote-stream');
      await advance(1);
      await linked;
      encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: request.id,
        payload: { ok: true, result: 'receipt' },
      }, 'remote-stream', 1).forEach(frame => h.current().push(frame));
      await advance(1);
      await expect(written).resolves.toMatchObject({ result: 'receipt' });
      expect(h.current().sent.some(env => JSON.stringify(env.payload).includes('never-send'))).toBe(false);
    }, { pingIntervalMs: 600_000 });
  });

  it.each([false, true])('waits for a slow link confirmation without disturbing another peer (learned RTT=%s)', async (learnedRtt) => {
    await withFakeTimers(async (h, advance) => {
      const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow')
        .mockImplementation(() => Date.now());
      try {
        const socket = h.current();
        const reset = vi.fn();
        h.client.onPeerTransportReset(reset);
        if (learnedRtt) {
          h.client.sendInvokeResult('dev-b', 'rtt-sample', { ok: true, result: true });
          const meta = parseTransportPayload(socket.sent.at(-1)!.payload)!.meta;
          await advance(5_000);
          socket.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
            channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq },
          } });
        }
        const linked = establishInboundReliableLink(h, 'changed-stream', 1, 'dev-b', [
          DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
          DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        ]);
        await advance(1);
        await linked;
        const accept = socket.sent.filter(env => env.kind === 'link-accept').at(-1)!;
        const payload = accept.payload as LinkAcceptPayload;
        await advance(learnedRtt ? 40_000 : 25_000);
        expect(reset).not.toHaveBeenCalled();
        expect(h.client.isLinkReady('dev-b')).toBe(false);
        const healthy = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] });
        const request = socket.sent.at(-1)!;
        socket.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: request.id,
          payload: { ok: true, result: ['healthy'] } });
        await expect(healthy).resolves.toMatchObject({ result: ['healthy'] });
        socket.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: payload.transportStreamId, ackSeq: (payload.transportBaseSeq ?? 1) - 1, linkRequestId: accept.id },
        } });
        expect(h.client.isLinkReady('dev-b')).toBe(true);
        await advance(30_000);
        expect(reset).not.toHaveBeenCalled();
        expect(h.sockets).toHaveLength(1);
      } finally { clock.mockRestore(); }
    }, { pingIntervalMs: 600_000 });
  });

  it('bounds a missing confirmation at 30s while another reliable peer completes its request', async () => {
    await withFakeTimers(async (h, advance) => {
      const socket = h.current();
      const healthyLink = establishInboundReliableLink(h, 'healthy-stream', 1, 'dev-c');
      await advance(1);
      await healthyLink;
      const reset = vi.fn();
      h.client.onPeerTransportReset(reset);
      const linked = establishInboundReliableLink(h, 'changed-stream', 1, 'dev-b', [
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
        DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
      ]);
      await advance(1);
      await linked;
      const healthy = h.client.invoke('dev-c', { channel: 'local-db:sessions:list', args: [] }, 60_000);
      const request = socket.sent.at(-1)!;
      const meta = parseTransportPayload(request.payload)!.meta;
      socket.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-c', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: meta.streamId, ackSeq: meta.seq },
      } });
      await advance(29_000);
      expect(reset).not.toHaveBeenCalled();
      await advance(1_000);
      expect(reset).toHaveBeenCalledTimes(1);
      expect(socket.sent.some(env => env.kind === 'link-close' && env.dst === 'dev-b')).toBe(true);
      encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-c', id: request.id,
        payload: { ok: true, result: ['healthy'] },
      }, 'healthy-stream', 1).forEach(frame => socket.push(frame));
      await advance(1);
      await expect(healthy).resolves.toMatchObject({ result: ['healthy'] });
      expect(h.client.isLinkReady('dev-c')).toBe(true);
      expect(socket.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
    }, { pingIntervalMs: 600_000 });
  });

  it('holds a large future response locally until ACK frees receive slots, then sends without the 30s retry wait', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      for (let i = 0; i < 16; i++) {
        h.client.sendInvokeResult('dev-b', `before-${i}`, { ok: true, result: i });
      }
      h.client.sendInvokeResult('dev-b', 'large-future', { ok: true, result: 'x'.repeat(322_115) });
      h.client.sendInvokeResult('dev-b', 'after-large', { ok: true, result: 'latest' });
      expect(ws.sent.filter(e => e.id === 'large-future')).toHaveLength(0);
      expect(ws.sent.filter(e => e.id === 'after-large')).toHaveLength(0);
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(18);
      const meta = parseTransportPayload(ws.sent.find(e => e.id === 'before-15')!.payload)!.meta;
      await advance(100);
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: meta.streamId, ackSeq: meta.seq },
      } });
      expect(ws.sent.filter(e => e.id === 'large-future')).toHaveLength(3);
      expect(ws.sent.filter(e => e.id === 'after-large')).toHaveLength(1);
      await advance(18_000);
      expect(ws.sent.filter(e => e.id === 'large-future')).toHaveLength(3);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('a full receive window queues locally even with a full socket and does not block another peer', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      const linked = establishInboundReliableLink(h, 'healthy-stream', 1, 'healthy');
      await advance(1);
      await linked;
      for (let i = 0; i < 16; i++) h.client.sendInvokeResult('dev-b', `held-${i}`, { ok: true, result: null });
      ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      expect(() => h.client.sendInvokeResult('dev-b', 'local-only', { ok: true, result: null })).not.toThrow();
      expect(ws.sent.some(e => e.id === 'local-only')).toBe(false);
      ws.bufferedAmount = 0;
      h.client.sendInvokeResult('healthy', 'healthy-result', { ok: true, result: null });
      expect(ws.sent.some(e => e.id === 'healthy-result')).toBe(true);
      expect(h.client.isLinkReady('healthy')).toBe(true);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('does not send a queued scheduled setModel after pause, even when ACK advances', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      const healthy = establishInboundReliableLink(h, 'healthy-stream', 1, 'healthy');
      await advance(1);
      await healthy;
      for (let i = 0; i < 16; i++) h.client.sendInvokeResult('dev-b', `held-${i}`, { ok: true, result: null });
      const paused = new AbortController();
      const admitted = vi.fn();
      const written = vi.fn();
      const retry = h.client.invoke('dev-b', {
        channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'setModel', callId: 'retry-model' }],
      }, 30_000, { beforeDispatch: admitted, onRequestWritten: written, cancelBeforeWrite: paused.signal })
        .catch((error: unknown) => error);
      await advance(1);
      expect(admitted).toHaveBeenCalledOnce();
      expect(written).not.toHaveBeenCalled();
      paused.abort();
      expect(await retry).toMatchObject({ name: 'AbortError' });
      h.client.sendInvokeResult('healthy', 'healthy-result', { ok: true, result: null });
      expect(ws.sent.some(e => e.id === 'healthy-result')).toBe(true);
      const meta = parseTransportPayload(ws.sent.find(e => e.id === 'held-15')!.payload)!.meta;
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq },
      } });
      await advance(2_000);
      const tail = ws.sent.filter(e => e.kind === 'invoke' && e.dst === 'dev-b');
      expect(tail.length).toBeGreaterThan(0);
      for (const env of tail) {
        const frame = parseTransportPayload(env.payload)!;
        expect(frame.meta.seq).toBe(meta.seq + 1);
        expect(frame.data).toBe(JSON.stringify(makeTransportSkipPayload()));
      }
      expect(written).not.toHaveBeenCalled();
      expect(h.client.isLinkReady('healthy')).toBe(true);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('retires an in-flight viewer wait without timing out or affecting its replacement', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      const closed = new AbortController();
      const payload = { channel: 'device-link:remote-desktop:v1', args: [{ op: 'frame', lease: 'old' }] };
      const first = h.client.invoke('dev-b', payload, 59_000, { cancelWait: closed.signal })
        .catch((error: unknown) => error);
      await advance(1);
      const request = ws.sent.find(e => e.kind === 'invoke')!;
      expect(request.id).toBeTruthy();
      closed.abort();
      await advance(1);
      expect(await first).toMatchObject({ name: 'AbortError' });
      const next = h.client.invoke('dev-b', { ...payload, args: [{ op: 'frame', lease: 'new' }] }, 59_000);
      await advance(1);
      const current = ws.sent.find(e => e.kind === 'invoke' && e.id !== request.id)!;
      expect(current.id).toBeTruthy();
      for (const [id, result] of [[request.id, 'late'], [current.id, 'current']]) {
        ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id, payload: { ok: true, result } });
      }
      await expect(next).resolves.toEqual({ ok: true, result: 'current' });
      await advance(60_000);
      expect(ws.sent.filter(e => e.kind === 'invoke' && e.id === request.id)
        .slice(1).every(e => parseTransportPayload(e.payload)?.data === JSON.stringify(makeTransportSkipPayload()))).toBe(true);
    }, { pingIntervalMs: 600_000 });
  });

  it('does not write a viewer request cancelled during admission', async () => {
    await withFakeTimers(async (h, advance) => {
      const closed = new AbortController();
      const result = h.client.invoke('dev-b', {
        channel: 'device-link:remote-desktop:v1', args: [{ op: 'heartbeat', lease: 'old' }],
      }, 59_000, { cancelWait: closed.signal, beforeDispatch: () => closed.abort() });
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      await advance(2_000);
      expect(h.current().sent.some(e => e.kind === 'invoke')).toBe(false);
    }, { pingIntervalMs: 600_000 });
  });

  it('keeps the result of a guarded invoke that was already written when paused', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      const paused = new AbortController();
      const written = vi.fn();
      const result = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 30_000,
        { onRequestWritten: written, cancelBeforeWrite: paused.signal });
      await advance(1);
      expect(written).toHaveBeenCalledOnce();
      const request = ws.sent.find(e => e.kind === 'invoke')!;
      paused.abort();
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-b', id: request.id,
        payload: { ok: true, result: 'already executed' } });
      await expect(result).resolves.toMatchObject({ ok: true, result: 'already executed' });
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('a timed-out invoke outside the receive window becomes a skip delivered when ACK advances', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      for (let i = 0; i < 16; i++) h.client.sendInvokeResult('dev-b', `held-${i}`, { ok: true, result: null });
      const outcome = h.client.invoke('dev-b', { channel: 'maker:list-active', args: [] }, 100)
        .catch((error: unknown) => error);
      await advance(101);
      expect(await outcome).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
      expect(ws.sent.some(e => e.kind === 'invoke')).toBe(false);
      const meta = parseTransportPayload(ws.sent.find(e => e.id === 'held-15')!.payload)!.meta;
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: meta.streamId, ackSeq: meta.seq },
      } });
      const skip = ws.sent.find(e => e.kind === 'invoke')!;
      expect(parseTransportPayload(skip.payload)!.meta.seq).toBe(meta.seq + 1);
      expect(parseTransportPayload(skip.payload)!.data).toBe(JSON.stringify(makeTransportSkipPayload()));
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('waits for a two-minute large delivery, learns its rate, and keeps another peer responsive', async () => {
    await withFakeTimers(async (h, advance) => {
      const linked = establishInboundReliableLink(h, 'healthy-stream', 1, 'healthy');
      await advance(1);
      await linked;
      const ws = h.current();
      const resets = vi.fn();
      h.client.onPeerTransportReset(resets);
      h.client.sendInvokeResult('dev-b', 'large-page', { ok: true, result: 'x'.repeat(1_852_521) });
      const first = ws.sent.find(e => e.kind === 'invoke-result')!;
      const meta = parseTransportPayload(first.payload)!.meta;
      const request = h.client.invoke('healthy', { channel: 'file-browser:remote-op', args: [{ op: 'stat' }] });
      const sent = ws.sent.find(e => e.kind === 'invoke' && e.dst === 'healthy')!;
      const healthyMeta = parseTransportPayload(sent.payload)!.meta;
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'healthy', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: healthyMeta.streamId, ackSeq: healthyMeta.seq },
      } });
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'healthy', id: sent.id, payload: { ok: true, result: 'ok' } });
      await expect(request).resolves.toEqual({ ok: true, result: 'ok' });
      await advance(116_000);
      expect(sendsBySeq(ws).get(meta.seq)).toBe(1);
      expect(resets).not.toHaveBeenCalled();
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq },
      } });
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
      h.client.sendInvokeResult('dev-b', 'next-page', { ok: true, result: 'y'.repeat(200 * 1024) });
      const next = parseTransportPayload(ws.sent.find(e => e.id === 'next-page')!.payload)!.meta;
      await advance(24_000);
      expect(sendsBySeq(ws).get(next.seq)).toBe(1);
      await advance(2_000);
      expect(sendsBySeq(ws).get(next.seq)).toBe(2);
      expect(ws.closed).toBeNull();
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('samples cumulative delivery bytes together so a small tail does not delay a later lost frame', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      h.client.sendInvokeResult('dev-b', 'burst-head', { ok: true, result: 'x'.repeat(200 * 1024) });
      h.client.sendInvokeResult('dev-b', 'burst-tail', { ok: true, result: 'x'.repeat(64 * 1024) });
      const tail = parseTransportPayload(ws.sent.find(e => e.id === 'burst-tail')!.payload)!.meta;
      await advance(9_000);
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: tail.streamId, ackSeq: tail.seq },
      } });
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
      h.client.sendInvokeResult('dev-b', 'lost-next', { ok: true, result: 'x'.repeat(200 * 1024) });
      const next = parseTransportPayload(ws.sent.find(e => e.id === 'lost-next')!.payload)!.meta;
      await advance(26_000);
      expect(sendsBySeq(ws).get(next.seq)).toBe(2);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('a large response delivered after 18s is not duplicated while waiting for its first ACK', async () => {
    await withFakeTimers(async (h, advance) => {
      h.client.sendInvokeResult('dev-b', 'slow-page', { ok: true, result: 'x'.repeat(200 * 1024) });
      const ws = h.current();
      const first = ws.sent.find((env) => env.kind === 'invoke-result')!;
      const meta = parseTransportPayload(first.payload)!.meta;
      await advance(18_000);
      expect([...sendsBySeq(ws).values()]).toEqual([1]);
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: meta.streamId, ackSeq: meta.seq },
        },
      });
      await advance(40_000);
      expect([...sendsBySeq(ws).values()]).toEqual([1]);
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
      h.client.sendInvokeResult('dev-b', 'paced-next', { ok: true, result: 'x'.repeat(200 * 1024) });
      const next = parseTransportPayload(ws.sent.find(e => e.id === 'paced-next')!.payload)!.meta;
      await advance(26_000);
      expect(sendsBySeq(ws).get(next.seq)).toBe(1);
      await advance(2_000);
      expect(sendsBySeq(ws).get(next.seq)).toBe(2);
      expect(ws.closed).toBeNull();
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('bounds relay push copies until the first outstanding small result is acknowledged', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      h.client.sendInvokeResult('dev-b', 'first', { ok: true, result: 1 });
      h.client.sendPush('dev-b', 'maker:schedule:event', { revision: 2 });
      const head = parseTransportPayload(ws.sent.find(e => e.id === 'first')!.payload)!.meta;
      await advance(8_000);
      expect(ws.sent.filter(e => e.id === 'first').length).toBeGreaterThan(2);
      expect(sendsBySeq(ws, 'push').get(head.seq + 1)).toBe(2);
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: head.streamId, ackSeq: head.seq },
      } });
      await advance(22_000);
      expect(sendsBySeq(ws, 'push').get(head.seq + 1)).toBeGreaterThan(2);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('suppresses premature tail retransmits on an ordered relay while a large head is cooling down, then resumes when head expires or ACKs', async () => {
    await withFakeTimers(async (h, advance) => {
      h.client.sendInvokeResult('dev-b', 'slow-page', { ok: true, result: 'x'.repeat(200 * 1024) });
      h.client.sendInvokeResult('dev-b', 'small-request', { ok: true, result: 'ok' });
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      expect(seqs).toHaveLength(2);

      await advance(2_000);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);
      await advance(23_999);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);

      h.client.sendInvokeResult('dev-b', 'small-new', { ok: true, result: 'new' });
      const allSeqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      expect(allSeqs).toHaveLength(3);
      expect(sendsBySeq(ws).get(allSeqs[2])).toBe(1);

      await advance(1);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual([seqs[0], seqs[1]]);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  }, 10_000);

  it('learns slow delivery bandwidth even after a large response needed a retransmit so the next large response avoids duplicating', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      h.client.sendInvokeResult('dev-b', 'slow-1', { ok: true, result: 'x'.repeat(200 * 1024) });
      const first = ws.sent.find((env) => env.id === 'slow-1')!;
      const firstMeta = parseTransportPayload(first.payload)!.meta;

      await advance(26_000);
      expect(sendsBySeq(ws).get(firstMeta.seq)).toBe(2);
      await advance(9_000);
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: firstMeta.streamId, ackSeq: firstMeta.seq },
        },
      });
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);

      h.client.sendInvokeResult('dev-b', 'slow-2', { ok: true, result: 'y'.repeat(200 * 1024) });
      const second = ws.sent.find((env) => env.id === 'slow-2')!;
      const secondMeta = parseTransportPayload(second.payload)!.meta;
      await advance(36_000);
      expect(sendsBySeq(ws).get(secondMeta.seq)).toBe(1);
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: secondMeta.streamId, ackSeq: secondMeta.seq },
        },
      });
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('does not suppress direct-path ack-timeout fallback behind a cooling large relay head', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      h.client.sendInvokeResult('dev-b', 'relay-head', { ok: true, result: 'x'.repeat(200 * 1024) });
      const headSeq = parseTransportPayload(ws.sent.find((env) => env.id === 'relay-head')!.payload)!.meta.seq;

      const peer = h.client['peerTransport'].get('dev-b')!;
      const directSent: string[] = [];
      const directClosed = vi.fn();
      const clientWithMigration = h.client as unknown as { moveRelayPendingToDirect(dst: string): number };
      const migration = vi.spyOn(clientWithMigration, 'moveRelayPendingToDirect').mockReturnValueOnce(0);
      h.client.attachDirectPath('dev-b', {
        send: (data: string) => { directSent.push(data); },
        close: directClosed,
      });
      migration.mockRestore();
      h.client.sendInvokeResult('dev-b', 'direct-tail', { ok: true, result: 'small' });
      expect(h.client.getPeerPath('dev-b')).toBe('direct');
      expect(directSent.map((text) => JSON.parse(text).id)).toEqual(['direct-tail']);
      expect([...peer.pending.values()].map(({ envelope, sent, path }) => [envelope.id, sent, path])).toEqual([
        ['relay-head', true, 'relay'],
        ['direct-tail', true, 'direct'],
      ]);

      await advance(2_000);
      expect(h.client.getPeerPath('dev-b')).toBe('relay');
      expect(directClosed).toHaveBeenCalled();
      expect(sendsBySeq(ws).get(headSeq)).toBe(1);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('a small tail cannot reset a slow large head after 35s without ACK or disturb another peer', async () => {
    await withFakeTimers(async (h, advance) => {
      const resets = vi.fn();
      h.client.onPeerTransportReset(resets);
      const healthyLink = establishInboundReliableLink(h, 'healthy-stream', 1, 'dev-healthy');
      await advance(1);
      await healthyLink;
      const ws = h.current();
      h.client.sendInvokeResult('dev-b', 'slow-page', { ok: true, result: 'x'.repeat(200 * 1024) });
      h.client.sendInvokeResult('dev-b', 'small-request', { ok: true, result: 'ok' });
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      const healthyRequest = h.client.invoke('dev-healthy', { channel: 'maker:healthy', args: [] }, 60_000);
      void healthyRequest.catch(() => {});
      const healthyFrame = ws.sent.find((env) => env.kind === 'invoke' && env.dst === 'dev-healthy')!;
      const healthyMeta = parseTransportPayload(healthyFrame.payload)!.meta;
      ws.push({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-healthy',
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: {
          streamId: healthyMeta.streamId, ackSeq: healthyMeta.seq,
        } },
      });

      await advance(25_999);
      expect(sendsBySeq(ws).get(seqs[0])).toBe(1);
      await advance(9_001);
      expect(resets).not.toHaveBeenCalled();
      expect(h.client.isLinkReady('dev-b')).toBe(true);
      expect(h.client.isLinkReady('dev-healthy')).toBe(true);
      expect(ws.sent.filter((env) => env.kind === 'link-close')).toHaveLength(0);
      expect(sendsBySeq(ws).get(seqs[0])).toBe(2);
      expect(sendsBySeq(ws).get(seqs[1])).toBe(2);
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke-result', src: 'dev-healthy',
        id: healthyFrame.id, payload: { ok: true, result: 'healthy' } });
      await expect(healthyRequest).resolves.toEqual({ ok: true, result: 'healthy' });

      await advance(100_000);
      expect(resets).toHaveBeenCalledTimes(1);
      expect(resets.mock.calls[0][0]).toMatchObject({ deviceId: 'dev-b', seq: seqs[0] });
      expect(h.client.isLinkReady('dev-healthy')).toBe(true);
      expect(ws.closed).toBeNull();
      expect(h.sockets).toHaveLength(1);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it('measures only the current uninterrupted wait for an acknowledgement', async () => {
    await withFakeTimers(async (h, advance) => {
      const ws = h.current();
      expect(h.client.getReliableAckWaitMs('dev-b')).toBe(0);
      for (const id of ['one', 'two']) h.client.sendInvokeResult('dev-b', id, { ok: true, result: id });
      const meta = parseTransportPayload(ws.sent.find(env => env.kind === 'invoke-result')!.payload)!.meta;
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      await advance(1100);
      expect(h.client.getReliableAckWaitMs('dev-b')).toBe(1100);
      const ack = (ackSeq: number) => ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq } } });
      ack(seqs[0]!);
      expect(h.client.getReliableAckWaitMs('dev-b')).toBe(0);
      await advance(150);
      expect(h.client.getReliableAckWaitMs('dev-b')).toBe(150);
      ack(seqs[1]!);
      await advance(2000);
      expect(h.client.getReliableAckWaitMs('dev-b')).toBe(0);
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it.each([true, false])('a small tail resumes bounded retries after its large head is acknowledged (tail ACK=%s)', async (ackTail) => {
    await withFakeTimers(async (h, advance) => {
      const resets = vi.fn();
      h.client.onPeerTransportReset(resets);
      h.client.sendInvokeResult('dev-b', 'slow-page', { ok: true, result: 'x'.repeat(200 * 1024) });
      h.client.sendInvokeResult('dev-b', 'small-request', { ok: true, result: 'ok' });
      const ws = h.current();
      const first = ws.sent.find((env) => env.kind === 'invoke-result')!;
      const meta = parseTransportPayload(first.payload)!.meta;
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      await advance(35_000);
      expect(resets).not.toHaveBeenCalled();
      ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: {
          streamId: meta.streamId, ackSeq: seqs[0],
        } } });
      await advance(2_000);
      expect(sendsBySeq(ws).get(seqs[1])).toBe(3);
      if (ackTail) {
        ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
          payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: {
            streamId: meta.streamId, ackSeq: seqs[1],
          } } });
      }
      await advance(35_000);
      if (ackTail) {
        expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);
        expect(resets).not.toHaveBeenCalled();
      } else {
        expect(resets).toHaveBeenCalledTimes(1);
        expect(resets.mock.calls[0][0]).toMatchObject({ deviceId: 'dev-b', seq: seqs[1] });
      }
      expect(ws.closed).toBeNull();
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 });
  });

  it.each([1, 2])('a small tail respects a retry limit of %s behind a large head', async (transportMaxRetryAttempts) => {
    await withFakeTimers(async (h, advance) => {
      const resets = vi.fn();
      h.client.onPeerTransportReset(resets);
      h.client.sendInvokeResult('dev-b', 'slow-page', { ok: true, result: 'x'.repeat(200 * 1024) });
      h.client.sendInvokeResult('dev-b', 'small-request', { ok: true, result: 'ok' });
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      await advance(25_999);
      expect(resets).not.toHaveBeenCalled();
      expect(sendsBySeq(ws).get(seqs[0])).toBe(1);
      expect(sendsBySeq(ws).get(seqs[1])).toBe(1);
      await advance(1);
      if (transportMaxRetryAttempts === 1) {
        expect(resets).toHaveBeenCalledTimes(1);
        expect(resets.mock.calls[0][0]).toMatchObject({ deviceId: 'dev-b', seq: seqs[0] });
        expect(sendsBySeq(ws).get(seqs[1])).toBe(1);
      } else {
        expect(resets).not.toHaveBeenCalled();
        expect(sendsBySeq(ws).get(seqs[0])).toBe(2);
        expect(sendsBySeq(ws).get(seqs[1])).toBe(2);
        await advance(30_000);
        expect(resets).toHaveBeenCalledTimes(1);
        expect(resets.mock.calls[0][0]).toMatchObject({ deviceId: 'dev-b', seq: seqs[0] });
      }
      expect(ws.closed).toBeNull();
    }, { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000, transportMaxRetryAttempts });
  });

  it('队头冷却时仍允许后续小请求重传', async () => {
    await withFakeTimers(async (h, advance) => {
      for (let i = 0; i < 9; i += 1) {
        h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      expect(seqs).toHaveLength(9);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);

      await advance(200);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 3));

      await advance(200);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 6));
      expect(seqs.slice(0, 3).map((seq) => sendsBySeq(ws).get(seq))).toEqual([2, 2, 2]);
      await advance(200);
      const headCounts = seqs.slice(0, 3).map((seq) => sendsBySeq(ws).get(seq));
      expect(headCounts).toEqual([3, 3, 3]);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: 3,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('队头被累计 ACK 后窗口前移,后续消息才轮到重发', async () => {
    await withFakeTimers(async (h, advance) => {
      for (let i = 0; i < 6; i += 1) {
        h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      const streamId = parseTransportPayload(
        ws.sent.find((env) => env.kind === 'invoke-result' && parseTransportPayload(env.payload))!.payload,
      )!.meta.streamId;

      await advance(200);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 2));

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId, ackSeq: seqs[2] },
        },
      });
      await advance(400);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual([...seqs.slice(0, 2), seqs[3], seqs[4]]);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: 2,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('分片消息按**帧**扣预算:一条大消息就能用满一趟(不再让 8 条放出上百帧)', async () => {
    await withFakeTimers(async (h, advance) => {
      const chunky = 'x'.repeat(2 * 128 * 1024 + 1_000);
      for (let i = 0; i < 4; i += 1) {
        h.client.sendInvokeResult('dev-b', `big-${i}`, { ok: true, result: chunky });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      expect(seqs).toHaveLength(4);
      expect(framesSent(ws)).toBeGreaterThan(8);
      expect([...sendsBySeq(ws).values()]).toEqual([1, 1, 1, 1]);

      const framesBefore = framesSent(ws);
      await advance(3_400);
      const retried = retriedSeqs(sendsBySeq(ws));
      expect(retried).toEqual([seqs[0]]);
      const passFrames = framesSent(ws) - framesBefore;
      expect(passFrames).toBeLessThanOrEqual(4);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: 4,
      transportMaxRetryAttempts: 50,
    });
  }, 15_000);

  it('队头单条就超预算时:本趟只发它一条,后面的一条都不带(上限 = max(预算, 队头分片数))', async () => {
    await withFakeTimers(async (h, advance) => {
      const chunky = 'x'.repeat(3 * 128 * 1024 + 1_000);
      h.client.sendInvokeResult('dev-b', 'big', { ok: true, result: chunky });
      for (let i = 0; i < 5; i += 1) {
        h.client.sendInvokeResult('dev-b', `small-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      await advance(5_000);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual([seqs[0]]);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: 2,
      transportMaxRetryAttempts: 50,
    });
  }, 15_000);

  it('预算字段被显式塞成 undefined 时回退到常量默认,不是静默关掉限流', async () => {
    await withFakeTimers(async (h, advance) => {
      for (let i = 0; i < 20; i += 1) {
        h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      await advance(200);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, TRANSPORT_RETRY_PASS_BUDGET));
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: undefined as unknown as number,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('超时生成的 skip 占位一定被发出(哪怕队头压着超过预算的 pending),且不顺带重放全窗口', async () => {
    await withFakeTimers(async (h, advance) => {
      for (let i = 0; i < 12; i += 1) {
        h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);

      const invoke = h.client.invoke('dev-b', { channel: 'maker:slow', args: [] }, 50)
        .then(() => null, (err: unknown) => err);
      const invokeFrame = ws.sent.filter((env) => (
        env.kind === 'invoke' && parseTransportPayload(env.payload)
      )).at(-1)!;
      const invokeSeq = parseTransportPayload(invokeFrame.payload)!.meta.seq;
      expect(invokeSeq).toBeGreaterThan(seqs.at(-1)!);

      await advance(60);
      expect(await invoke).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      const skipSent = ws.sent.some((env) => {
        const parsed = parseTransportPayload(env.payload);
        if (!parsed || parsed.meta.seq !== invokeSeq) return false;
        return JSON.parse(parsed.data)?.__cindyDeviceLinkTransportSkip === true;
      });
      expect(skipSent).toBe(true);

      expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 10_000,
      transportRetryPassBudget: 3,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('同连接代重复 link-open 不再全量 replay', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    for (let i = 0; i < 7; i += 1) {
      h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
    }
    const ws = h.current();
    expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);

    await establishInboundReliableLink(h, 'remote-stream');
    await tick();
    expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);

    h.client.stop();
  }, 10_000);

  it('同连接同 stream 重复 link-open 确认后恢复 pending retry timer', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 20,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const capabilities = [
      DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
      DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
      DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
    ];
    const sendInboundOpen = async (id: string): Promise<void> => {
      const off = h.client.onFrame((env) => {
        if (env.kind !== 'link-open' || env.id !== id || !env.src) return;
        h.client.sendLinkAccept(env.src, env.id, {
          appVersion: '1',
          allowlistHash: 'hash',
        });
      });
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src: 'dev-b',
        payload: {
          controllerName: 'Remote',
          protocolVersion: 1,
          appVersion: '1',
          capabilities,
          transportStreamId: 'same-remote-stream',
          transportBaseSeq: 1,
        },
      });
      await tick();
      off();
    };
    const confirmInboundOpen = (id: string): void => {
      const accept = h.current().sent.filter((env) => (
        env.kind === 'link-accept' && env.id === id
      )).at(-1)!;
      const payload = accept.payload as { transportStreamId?: string };
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: {
            streamId: payload.transportStreamId,
            ackSeq: 0,
            linkRequestId: id,
          },
        },
      });
    };

    await sendInboundOpen('duplicate-open-1');
    confirmInboundOpen('duplicate-open-1');

    h.client.sendInvokeResult('dev-b', 'pending-before-duplicate', {
      ok: true,
      result: 'pending',
    });
    const ws = h.current();
    const first = ws.sent.filter((env) => (
      env.kind === 'invoke-result' && parseTransportPayload(env.payload)
    )).at(-1)!;
    const firstMeta = parseTransportPayload(first.payload)!.meta;

    await sendInboundOpen('duplicate-open-2');
    confirmInboundOpen('duplicate-open-2');

    await vi.waitFor(() => {
      const retries = ws.sent.filter((env) => {
        const parsed = parseTransportPayload(env.payload);
        return env.kind === 'invoke-result'
          && parsed?.meta.seq === firstMeta.seq;
      });
      expect(retries.length).toBeGreaterThan(1);
    }, { timeout: 500 });

    h.client.stop();
  }, 10_000);

  it('发送方向已 ready 时同 stream 重复 open 不再打回 awaiting-confirm', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const capabilities = [
      DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
      DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
      DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
    ];
    const sendInboundOpen = async (id: string): Promise<void> => {
      const off = h.client.onFrame((env) => {
        if (env.kind !== 'link-open' || env.id !== id || !env.src) return;
        h.client.sendLinkAccept(env.src, env.id, {
          appVersion: '1',
          allowlistHash: 'hash',
        });
      });
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src: 'dev-b',
        payload: {
          controllerName: 'Remote',
          protocolVersion: 1,
          appVersion: '1',
          capabilities,
          transportStreamId: 'same-remote-stream',
          transportBaseSeq: 1,
        },
      });
      await tick();
      off();
    };
    const confirmInboundOpen = (id: string): void => {
      const accept = h.current().sent.filter((env) => (
        env.kind === 'link-accept' && env.id === id
      )).at(-1)!;
      const payload = accept.payload as { transportStreamId?: string };
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: {
            streamId: payload.transportStreamId,
            ackSeq: 0,
            linkRequestId: id,
          },
        },
      });
    };

    await sendInboundOpen('ready-open-1');
    confirmInboundOpen('ready-open-1');
    h.client.sendInvokeResult('dev-b', 'live-1', { ok: true, result: 1 });

    await sendInboundOpen('ready-open-2');
    const internals = h.client as unknown as {
      peerTransport: Map<string, { sendPhase: string }>;
      outboundRouteGenerationByPeer: Map<string, Map<string, unknown>>;
    };
    expect(internals.peerTransport.get('dev-b')!.sendPhase).toBe('ready');
    const routeSize = (): number => internals.outboundRouteGenerationByPeer.get('dev-b')?.size ?? 0;
    const afterFirstDup = routeSize();
    for (let index = 0; index < 30; index += 1) {
      await sendInboundOpen(`ready-open-dup-${index}`);
    }
    expect(internals.peerTransport.get('dev-b')!.sendPhase).toBe('ready');
    expect(routeSize()).toBe(afterFirstDup);

    h.client.sendInvokeResult('dev-b', 'live-2', { ok: true, result: 2 });
    const live2 = h.current().sent.filter((env) => (
      env.kind === 'invoke-result' && parseTransportPayload(env.payload)
    )).at(-1)!;
    expect(parseTransportPayload(live2.payload)?.meta).toMatchObject({ seq: expect.any(Number) });

    h.client.stop();
  }, 10_000);

  it('多 peer 拓扑:一个 peer 重复 open 不暂停发送,另一个 peer 的在途请求零感知', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();

    const capabilities = [
      DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
      DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
      DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
    ];
    const sendInboundOpen = async (src: string, streamId: string, id: string): Promise<void> => {
      const off = h.client.onFrame((env) => {
        if (env.kind !== 'link-open' || env.id !== id || env.src !== src) return;
        h.client.sendLinkAccept(env.src, env.id, {
          appVersion: '1',
          allowlistHash: 'hash',
        });
      });
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src,
        payload: {
          controllerName: src,
          protocolVersion: 1,
          appVersion: '1',
          capabilities,
          transportStreamId: streamId,
          transportBaseSeq: 1,
        },
      });
      await tick();
      off();
    };
    const confirmInboundOpen = (src: string, id: string): void => {
      const accept = h.current().sent.filter((env) => (
        env.kind === 'link-accept' && env.id === id && env.dst === src
      )).at(-1)!;
      const payload = accept.payload as { transportStreamId?: string };
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src,
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: {
            streamId: payload.transportStreamId,
            ackSeq: 0,
            linkRequestId: id,
          },
        },
      });
    };

    await sendInboundOpen('dev-b', 'stream-b', 'b-open-1');
    confirmInboundOpen('dev-b', 'b-open-1');
    await sendInboundOpen('dev-c', 'stream-c', 'c-open-1');
    confirmInboundOpen('dev-c', 'c-open-1');

    h.client.sendInvokeResult('dev-c', 'c-live-1', { ok: true, result: 'c1' });
    const ws = h.current();
    const cReliable = () => ws.sent.filter((env) => (
      env.kind === 'invoke-result'
      && env.dst === 'dev-c'
      && parseTransportPayload(env.payload) !== null
    ));
    expect(cReliable()).toHaveLength(1);
    const cMeta = parseTransportPayload(cReliable()[0]!.payload)!.meta;

    await sendInboundOpen('dev-b', 'stream-b', 'b-open-2');
    await sendInboundOpen('dev-b', 'stream-b', 'b-open-3');

    const internals = h.client as unknown as {
      peerTransport: Map<string, { sendPhase: string }>;
    };
    expect(internals.peerTransport.get('dev-b')!.sendPhase).toBe('ready');
    expect(internals.peerTransport.get('dev-c')!.sendPhase).toBe('ready');

    h.client.sendInvokeResult('dev-c', 'c-live-2', { ok: true, result: 'c2' });
    expect(cReliable()).toHaveLength(2);

    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-c',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: cMeta.streamId, ackSeq: 2 },
      },
    });
    const afterAck = h.client.getReliableSendQueueDepth('dev-c');
    expect(afterAck).toBe(0);
    expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(0);

    h.client.stop();
  }, 10_000);

  it('对端换 stream 视为真正恢复,按探测预算 replay', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    for (let i = 0; i < 7; i += 1) {
      h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
    }
    const ws = h.current();
    const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
    expect(retriedSeqs(sendsBySeq(ws))).toEqual([]);

    await establishInboundReliableLink(h, 'remote-stream-restarted');
    await tick();
    expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 2));

    h.client.stop();
  }, 10_000);

  it('真正恢复时 replay 受探测预算约束,ACK 后再继续 drain', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    for (let i = 0; i < 7; i += 1) {
      h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
    }
    const ws = h.current();
    const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
    expect(seqs).toHaveLength(7);

    const internals = h.client as unknown as {
      peerTransport: Map<string, { sendPhase: string; receiveReady: boolean }>;
    };
    internals.peerTransport.get('dev-b')!.sendPhase = 'down';
    internals.peerTransport.get('dev-b')!.receiveReady = false;

    await establishInboundReliableLink(h, 'remote-stream-2');
    await tick();
    expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 2));

    h.client.sendInvokeResult('dev-b', 'extra-during-recovery', { ok: true, result: 'x' });
    expect([...sendsBySeq(ws).keys()]).toHaveLength(7);

    const streamId = parseTransportPayload(
      ws.sent.find((env) => env.kind === 'invoke-result' && parseTransportPayload(env.payload))!.payload,
    )!.meta.streamId;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId, ackSeq: seqs[1] },
      },
    });
    await tick();
    expect(retriedSeqs(sendsBySeq(ws))).toEqual([...seqs.slice(0, 2), ...seqs.slice(2, 4)]);

    h.client.stop();
  }, 10_000);

  it('恢复预算还剩一点时,放不下的大消息先入队不发出', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 3,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    h.client.sendInvokeResult('dev-b', 'small-0', { ok: true, result: 0 });
    h.client.sendInvokeResult('dev-b', 'small-1', { ok: true, result: 1 });
    const ws = h.current();
    const before = framesSent(ws);
    const internals = h.client as unknown as {
      peerTransport: Map<string, { sendPhase: string; receiveReady: boolean }>;
    };
    internals.peerTransport.get('dev-b')!.sendPhase = 'down';
    internals.peerTransport.get('dev-b')!.receiveReady = false;
    await establishInboundReliableLink(h, 'remote-stream-2');
    await tick();

    const chunky = 'x'.repeat(2 * 128 * 1024 + 1_000);
    h.client.sendInvokeResult('dev-b', 'too-big', { ok: true, result: chunky });
    expect(framesSent(ws)).toBe(before + 2);

    h.client.stop();
  }, 10_000);

  it('空队列恢复后新入队流量仍走探测预算', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    h.client.sendInvokeResult('dev-b', 'warmup', { ok: true, result: 0 });
    const ws = h.current();
    const warmup = parseTransportPayload(
      ws.sent.find((env) => env.kind === 'invoke-result' && parseTransportPayload(env.payload))!.payload,
    )!;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: warmup.meta.streamId, ackSeq: warmup.meta.seq },
      },
    });
    await tick();

    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();
    await establishInboundReliableLink(h, 'remote-stream');

    const before = framesSent(ws);
    for (let i = 0; i < 7; i += 1) {
      h.client.sendInvokeResult('dev-b', `after-${i}`, { ok: true, result: i });
    }
    expect(framesSent(ws)).toBe(before + 2);

    h.client.stop();
  }, 10_000);

  it('恢复期 hold 时不因共享 ws 缓冲满而 BACKPRESSURE', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    h.client.sendInvokeResult('dev-b', 'warmup', { ok: true, result: 0 });
    const ws = h.current();
    const warmup = parseTransportPayload(
      ws.sent.find((env) => env.kind === 'invoke-result' && parseTransportPayload(env.payload))!.payload,
    )!;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: warmup.meta.streamId, ackSeq: warmup.meta.seq },
      },
    });
    await tick();
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();
    await establishInboundReliableLink(h, 'remote-stream');

    ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
    expect(() => h.client.sendInvokeResult('dev-b', 'probe', { ok: true, result: 0 })).toThrow(
      expect.objectContaining({ code: 'BACKPRESSURE' }),
    );

    ws.bufferedAmount = 0;
    h.client.sendInvokeResult('dev-b', 'probe-0', { ok: true, result: 0 });
    h.client.sendInvokeResult('dev-b', 'probe-1', { ok: true, result: 1 });
    const before = framesSent(ws);
    ws.bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
    expect(() => h.client.sendInvokeResult('dev-b', 'held', { ok: true, result: 2 })).not.toThrow();
    expect(framesSent(ws)).toBe(before);

    h.client.stop();
  }, 10_000);

  it('已发探针被驱逐后恢复期允许再发一帧换 ACK', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    h.client.sendInvokeResult('dev-b', 'warmup', { ok: true, result: 0 });
    const ws = h.current();
    const warmup = parseTransportPayload(
      ws.sent.find((env) => env.kind === 'invoke-result' && parseTransportPayload(env.payload))!.payload,
    )!;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: warmup.meta.streamId, ackSeq: warmup.meta.seq },
      },
    });
    await tick();
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();
    await establishInboundReliableLink(h, 'remote-stream');

    h.client.sendInvokeResult('dev-b', 'probe-0', { ok: true, result: 0 });
    h.client.sendInvokeResult('dev-b', 'probe-1', { ok: true, result: 1 });
    const internals = h.client as unknown as {
      peerTransport: Map<string, {
        pending: Map<number, { sent: boolean; bytes: number }>;
        pendingBytes: number;
      }>;
    };
    const peer = internals.peerTransport.get('dev-b')!;
    for (const [seq, pending] of [...peer.pending]) {
      if (!pending.sent) continue;
      peer.pending.delete(seq);
      peer.pendingBytes -= pending.bytes;
    }

    const before = framesSent(ws);
    h.client.sendInvokeResult('dev-b', 'reprobe', { ok: true, result: 2 });
    expect(framesSent(ws)).toBe(before + 1);

    h.client.stop();
  }, 10_000);

  it('恢复期内部分写出的分片也计入探测预算', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 60_000,
        transportRetryPassBudget: 3,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'remote-stream');

    h.client.sendInvokeResult('dev-b', 'warmup', { ok: true, result: 0 });
    const ws = h.current();
    const warmup = parseTransportPayload(
      ws.sent.find((env) => env.kind === 'invoke-result' && parseTransportPayload(env.payload))!.payload,
    )!;
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-b',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: warmup.meta.streamId, ackSeq: warmup.meta.seq },
      },
    });
    await tick();
    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'dev-b',
      payload: { reason: 'transport-timeout' },
    });
    await tick();
    await establishInboundReliableLink(h, 'remote-stream');

    const before = framesSent(ws);
    const origSend = ws.send.bind(ws);
    let reliableFrames = 0;
    ws.send = (data: string) => {
      const env = JSON.parse(data) as Envelope;
      if (env.kind === 'invoke-result' && parseTransportPayload(env.payload)) {
        reliableFrames += 1;
        if (reliableFrames >= 2) throw new Error('socket raced');
      }
      origSend(data);
    };
    const chunky = 'x'.repeat(2 * 128 * 1024 + 1_000);
    h.client.sendInvokeResult('dev-b', 'partial', { ok: true, result: chunky });
    expect(framesSent(ws)).toBe(before + 1);

    ws.send = origSend;
    for (let i = 0; i < 5; i += 1) {
      h.client.sendInvokeResult('dev-b', `after-${i}`, { ok: true, result: i });
    }
    expect(framesSent(ws)).toBe(before + 3);

    h.client.stop();
  }, 10_000);

  it('恢复探测未 ACK 时定时器仍重发已发出的探针,不放行新帧', async () => {
    await withFakeTimers(async (h, advance) => {
      for (let i = 0; i < 7; i += 1) {
        h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      const internals = h.client as unknown as {
        peerTransport: Map<string, { sendPhase: string; receiveReady: boolean }>;
      };
      internals.peerTransport.get('dev-b')!.sendPhase = 'down';
      internals.peerTransport.get('dev-b')!.receiveReady = false;

      const id = `inbound-link-${++inboundLinkId}`;
      const off = h.client.onFrame((env) => {
        if (env.kind !== 'link-open' || env.id !== id || !env.src) return;
        h.client.sendLinkAccept(env.src, env.id, {
          appVersion: '1',
          allowlistHash: 'hash',
        });
      });
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src: 'dev-b',
        payload: {
          controllerName: 'Remote',
          protocolVersion: 1,
          appVersion: '1',
          capabilities: [
            DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
            DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
          ],
          transportStreamId: 'remote-stream-2',
          transportBaseSeq: 1,
        },
      });
      await advance(1);
      off();
      expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 2));

      await advance(200);
      expect(retriedSeqs(sendsBySeq(ws))).toEqual(seqs.slice(0, 2));
      expect(seqs.slice(0, 2).map((seq) => sendsBySeq(ws).get(seq))).toEqual([3, 3]);
      expect(seqs.slice(2).every((seq) => sendsBySeq(ws).get(seq) === 1)).toBe(true);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: 2,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('恢复探测收到 ACK 后只放开预算,不立刻重发刚写出、仍在途的探针', async () => {
    await withFakeTimers(async (h, advance) => {
      for (let i = 0; i < 6; i += 1) {
        h.client.sendInvokeResult('dev-b', `req-${i}`, { ok: true, result: i });
      }
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      const streamId = parseTransportPayload(ws.sent.find((env) => env.kind === 'invoke-result')!.payload)!.meta.streamId;
      const internals = h.client as unknown as {
        peerTransport: Map<string, { sendPhase: string; receiveReady: boolean }>;
      };
      internals.peerTransport.get('dev-b')!.sendPhase = 'down';
      internals.peerTransport.get('dev-b')!.receiveReady = false;

      const id = `inbound-link-${++inboundLinkId}`;
      const off = h.client.onFrame((env) => {
        if (env.kind !== 'link-open' || env.id !== id || !env.src) return;
        h.client.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      });
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src: 'dev-b',
        payload: {
          controllerName: 'Remote',
          protocolVersion: 1,
          appVersion: '1',
          capabilities: [
            DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
            DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
          ],
          transportStreamId: 'remote-stream-2',
          transportBaseSeq: 1,
        },
      });
      await advance(1);
      off();
      expect(seqs.slice(0, 3).map((seq) => sendsBySeq(ws).get(seq))).toEqual([2, 2, 2]);
      expect(seqs.slice(3).map((seq) => sendsBySeq(ws).get(seq))).toEqual([1, 1, 1]);

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId, ackSeq: seqs[0] },
        },
      });
      await advance(1);
      expect(seqs.slice(1, 3).map((seq) => sendsBySeq(ws).get(seq))).toEqual([2, 2]);
      expect(seqs.slice(3).map((seq) => sendsBySeq(ws).get(seq))).toEqual([2, 2, 2]);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 10_000,
      transportRetryPassBudget: 3,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('重连后未在本轮重发就被确认的消息不把离线时长算进往返估计', async () => {
    await withFakeTimers(async (h, advance) => {
      const internals = h.client as unknown as {
        monotonicNow(): number;
        peerTransport: Map<string, { sendPhase: string; receiveReady: boolean; rtt: { srttMs: number | null } }>;
      };
      const realNow = internals.monotonicNow.bind(h.client);
      let offset = 0;
      internals.monotonicNow = () => realNow() + offset;
      h.client.sendInvokeResult('dev-b', 'before-0', { ok: true, result: 0 });
      h.client.sendInvokeResult('dev-b', 'before-1', { ok: true, result: 1 });
      const ws = h.current();
      const seqs = [...sendsBySeq(ws).keys()].sort((a, b) => a - b);
      const streamId = parseTransportPayload(ws.sent.find((env) => env.kind === 'invoke-result')!.payload)!.meta.streamId;
      internals.peerTransport.get('dev-b')!.sendPhase = 'down';
      internals.peerTransport.get('dev-b')!.receiveReady = false;
      offset = 60_000;

      const id = `inbound-link-${++inboundLinkId}`;
      const off = h.client.onFrame((env) => {
        if (env.kind !== 'link-open' || env.id !== id || !env.src) return;
        h.client.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      });
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id,
        src: 'dev-b',
        payload: {
          controllerName: 'Remote',
          protocolVersion: 1,
          appVersion: '1',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
          transportStreamId: 'remote-stream-2',
          transportBaseSeq: 1,
        },
      });
      await advance(1);
      off();
      expect(seqs.map((seq) => sendsBySeq(ws).get(seq))).toEqual([2, 1]);
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq: seqs[1] } },
      });
      await advance(1);
      const srtt = internals.peerTransport.get('dev-b')!.rtt.srttMs;
      expect(srtt === null || srtt < 1_000).toBe(true);
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 10_000,
      transportRetryPassBudget: 1,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('多 peer 拓扑:慢链路 peer 的往返估计只放宽它自己的重发,另一个 peer 节奏不变', async () => {
    await withFakeTimers(async (h, advance) => {
      const linked = establishInboundReliableLink(h, 'stream-c', 1, 'dev-c');
      await advance(1);
      await linked;
      const ws = h.current();
      const sendsTo = (dst: string, id: string) => ws.sent.filter((env) => (
        env.kind === 'invoke-result' && env.dst === dst && parseTransportPayload(env.payload) !== null
        && env.id === id
      )).length;
      const ack = (src: string, id: string) => {
        const frame = ws.sent.find((env) => (
          env.kind === 'invoke-result' && env.dst === src && parseTransportPayload(env.payload) !== null
          && env.id === id
        ))!;
        const meta = parseTransportPayload(frame.payload)!.meta;
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'push',
          src,
          payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq } },
        });
      };

      h.client.sendInvokeResult('dev-b', 'b-slow', { ok: true, result: 'b' });
      await advance(3_000);
      expect(sendsTo('dev-b', 'b-slow')).toBeGreaterThan(1);
      ack('dev-b', 'b-slow');
      await advance(1);

      h.client.sendInvokeResult('dev-b', 'b-next', { ok: true, result: 'b' });
      h.client.sendInvokeResult('dev-c', 'c-next', { ok: true, result: 'c' });
      await advance(1_000);
      expect(sendsTo('dev-c', 'c-next')).toBe(3);
      expect(sendsTo('dev-b', 'b-next')).toBe(1);
      await advance(9_000);
      expect(sendsTo('dev-b', 'b-next')).toBe(2);
      expect(ws.closed).toBeNull();
    }, {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 200,
      transportRetryPassBudget: 8,
      transportMaxRetryAttempts: 50,
    });
  }, 10_000);

  it('多 peer 拓扑:一个 peer 停止 ACK 被限流,另一个 peer 的投递零感知', async () => {
    const h = makeHarness({
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 200,
        transportRetryPassBudget: 2,
        transportMaxRetryAttempts: 50,
      },
    });
    h.client.start();
    await tick();
    h.current().ack();
    await establishInboundReliableLink(h, 'stream-b', 1, 'dev-b');
    await establishInboundReliableLink(h, 'stream-c', 1, 'dev-c');

    for (let i = 0; i < 8; i += 1) {
      h.client.sendInvokeResult('dev-b', `b-${i}`, { ok: true, result: i });
    }
    h.client.sendInvokeResult('dev-c', 'c-0', { ok: true, result: 'c' });

    const ws = h.current();
    const cFrames = () => ws.sent.filter((env) => {
      if (env.kind !== 'invoke-result' || env.dst !== 'dev-c') return false;
      return parseTransportPayload(env.payload) !== null;
    });
    expect(cFrames()).toHaveLength(1);
    const cStreamId = parseTransportPayload(cFrames()[0]!.payload)!.meta.streamId;

    ws.push({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'dev-c',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: cStreamId, ackSeq: 1 },
      },
    });

    await vi.waitFor(() => {
      const bRetried = ws.sent.filter((env) => env.dst === 'dev-b' && env.kind === 'invoke-result');
      expect(bRetried.length).toBeGreaterThan(8);
    });
    expect(cFrames()).toHaveLength(1);

    h.client.stop();
  }, 10_000);
});

describe('physical addressing with explicit shared task scope', () => {
  it('isolates ordinary remote control and two shared reliable streams on the same host', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000, transportRetryIntervalMs: 50 } });
    h.client.start(); await tick(); h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);
    const peers = ['desktop', sharedTaskHostPeer('task-a', 'desktop'), sharedTaskHostPeer('task-b', 'desktop')];
    const received: string[] = [];
    h.client.onFrame(env => { if (env.kind === 'push') received.push(env.src!); });
    const inbound = (index: number, env: Envelope): Envelope => ({ ...env, src: 'desktop', dst: 'dev-self',
      ...(index ? { sharedTask: { sharedTaskId: index === 1 ? 'task-a' : 'task-b', source: { role: 'host' as const }, target: { role: 'guest' as const, memberId: 'member' } } } : {}),
    });
    try {
      for (let index = 0; index < peers.length; index++) {
        const opened = h.client.openLink(peers[index], { controllerName: 'Test' });
        const request = h.current().sent.filter(env => env.kind === 'link-open').at(-1)!;
        expect(request.dst).toBe('desktop');
        h.current().push(inbound(index, { v: 1, kind: 'link-accept', id: request.id, payload: {
          appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'same-remote-stream',
        } }));
        await opened;
      }
      for (let index = 0; index < peers.length; index++) {
        const push = inbound(index, { v: 1, kind: 'push', payload: { channel: 'maker:event', payload: {} } });
        for (const part of encodeReliableFrames(push, 'same-remote-stream', 1)) h.current().push(part);
      }
      await tick();
      expect(received).toEqual(peers);
      const acks = h.current().sent.filter(env => parseTransportAck(env));
      expect(acks).toHaveLength(3);
      expect(acks.map(env => env.sharedTask?.sharedTaskId)).toEqual([undefined, 'task-a', 'task-b']);
      expect(acks.every(env => env.dst === 'desktop')).toBe(true);
      const settled: number[] = [];
      const requests = peers.map((peer, index) => h.client.invoke(peer, { channel: 'local-db:sessions:get', args: ['original-session'] })
        .then(value => { settled.push(index); return value; }));
      const outbound = h.current().sent.filter(env => env.kind === 'invoke');
      expect(outbound).toHaveLength(3);
      h.current().push(inbound(2, { v: 1, kind: 'invoke-result', id: outbound[1].id, payload: { ok: true, result: 'wrong-scope' } }));
      h.current().push({ v: 1, kind: 'relay-error', id: outbound[1].id,
        sharedTask: { sharedTaskId: 'task-b', target: { role: 'host' } },
        payload: { code: 'DEVICE_OFFLINE', message: 'offline', dst: 'desktop' } });
      await tick(); expect(settled).toEqual([]);
      for (let index = 0; index < peers.length; index++) {
        const result = inbound(index, { v: 1, kind: 'invoke-result', id: outbound[index].id, payload: { ok: true, result: index } });
        for (const part of encodeReliableFrames(result, 'same-remote-stream', 2)) h.current().push(part);
      }
      expect(await Promise.all(requests)).toEqual([0, 1, 2].map(result => ({ ok: true, result })));
      const count = (index: number) => h.current().sent.filter(env => env.kind === 'invoke' && env.id === outbound[index].id).length;
      const beforeAck = peers.map((_, index) => count(index));
      const sent = parseTransportPayload(outbound[1].payload)!;
      h.current().push(inbound(1, { v: 1, kind: 'push', payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: sent.meta.streamId, ackSeq: sent.meta.seq } } }));
      await vi.waitFor(() => { expect(count(0)).toBeGreaterThan(beforeAck[0]); expect(count(2)).toBeGreaterThan(beforeAck[2]); });
      expect(count(1)).toBe(beforeAck[1]);
      h.client.closeLink(peers[1], 'user');
      expect(h.current().sent.at(-1)).toMatchObject({ kind: 'link-close', dst: 'desktop', sharedTask: { sharedTaskId: 'task-a' } });
      for (const index of [0, 2]) h.client.sendPush(peers[index], 'maker:event', {});
      expect(h.current().sent.slice(-2).map(env => env.sharedTask?.sharedTaskId)).toEqual([undefined, 'task-b']);
      expect(h.sockets).toHaveLength(1);
    } finally { h.client.stop(); }
  });
  it('refuses shared frames on an old relay while allowing a legacy prefixed physical device', async () => {
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    h.client.start(); await tick(); h.current().ack();
    try {
      await expect(h.client.openLink(sharedTaskHostPeer('task', 'desktop'), { controllerName: 'Test' })).rejects.toMatchObject({ code: 'VERSION_MISMATCH' });
      expect(h.current().sent.some(env => env.kind === 'link-open')).toBe(false);
      const device = 'shared-task~task~host';
      const opened = h.client.openLink(device, { controllerName: 'Test' });
      const frame = h.current().sent.find(env => env.kind === 'link-open')!;
      expect(frame.dst).toBe(device); expect(frame.sharedTask).toBeUndefined();
      h.current().push({ v: 1, kind: 'link-accept', id: frame.id, src: device, payload: { appVersion: '1', allowlistHash: 'hash' } });
      await opened;
    } finally { h.client.stop(); }
  });
});


describe('confirmed duplicate-open gap repair', () => {
  it('repairs a lost reply after only the controller reconnects without disturbing another controller', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'desktop', { transportRetryIntervalMs: 2000 });
    const phone = makeRelayClient(relay, 'phone', { transportRetryIntervalMs: 2000 });
    const healthy = makeRelayClient(relay, 'healthy');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const off = host.onFrame((env) => {
      if (!env.src || !env.id) return;
      if (env.kind === 'link-open') host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') host.sendInvokeResult(env.src, env.id, {
        ok: true, result: (env.payload as { channel: string }).channel === 'maker:provider:list' ? 'x'.repeat(100000) : 'fresh',
      });
    });
    try {
      for (const c of [host, phone, healthy]) c.start();
      await vi.advanceTimersByTimeAsync(1); await pump();
      const open = async (c: DeviceLinkClient) => {
        const p = c.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
        await pump(); await p;
      };
      await open(phone); await open(healthy);
      for (let i = 0; i < 12; i++) relay.dropNext((sender, env) => sender === 'desktop' && env.dst === 'phone' && env.kind === 'invoke-result');
      const old = Promise.all(Array.from({ length: 14 }, () => phone.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 60000, { background: false, noResultCache: true }).catch(e => e)));
      await pump(); await vi.advanceTimersByTimeAsync(1000);
      phone.restartConnection('phone-only-reconnect');
      await vi.advanceTimersByTimeAsync(1); await pump(); await open(phone);
      const fresh = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 12000);
      const other = healthy.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 12000);
      await pump();
      await expect(fresh).resolves.toEqual({ ok: true, result: 'fresh' });
      await expect(other).resolves.toEqual({ ok: true, result: 'fresh' });
      expect(host.isLinkReady('healthy')).toBe(true);
      expect(sockets.mock.calls.filter(x => x[0] === 'desktop')).toHaveLength(1);
      expect(sockets.mock.calls.filter(x => x[0] === 'healthy')).toHaveLength(1);
      const oldResults = await old;
      expect(oldResults.slice(0, 12)).toEqual(Array.from({ length: 12 }, () => ({ ok: true, result: 'x'.repeat(100000) })));
      for (const result of oldResults.slice(12)) {
        expect(result).toMatchObject({ code: 'NOT_CONNECTED' });
        expect(result.inFlight).not.toBe(true);
      }
    } finally { off(); for (const c of [host, phone, healthy]) c.stop(); sockets.mockRestore(); vi.useRealTimers(); }
  });

  async function fixture(bytes = 100000, budget = 8) {
    const h = makeHarness({ timing: { pingIntervalMs: 600000, transportRetryIntervalMs: 2000, transportRetryPassBudget: budget } });
    h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
    h.client.onFrame(e => { if (e.kind === 'link-open' && e.id && e.src) h.client.sendLinkAccept(e.src, e.id, { appVersion: '1', allowlistHash: 'hash' }); });
    const open = async (id: string, confirm = true) => {
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-open', id, src: 'phone', payload: {
        controllerName: 'Viewer', protocolVersion: 1, appVersion: '1', transportStreamId: 'phone-stream', transportBaseSeq: 1,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, ...(confirm ? [DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM] : [])],
      } });
      await vi.advanceTimersByTimeAsync(1);
    };
    const ack = (id?: string, seq = 0, stream?: string) => {
      const accept = h.current().sent.filter(e => e.kind === 'link-accept').at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'phone', payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: stream ?? (accept.payload as { transportStreamId: string }).transportStreamId, ackSeq: seq, ...(id ? { linkRequestId: id } : {}) },
      } });
    };
    await open('initial'); ack('initial');
    h.client.sendInvokeResult('phone', 'head', { ok: true, result: 'x'.repeat(bytes) });
    const copies = () => h.current().sent.filter(e => e.kind === 'invoke-result' && e.id === 'head').length;
    return { h, open, ack, copies };
  }

  it('requires current confirmation and gap, sends only the head once despite duplicate opens and ACKs', async () => {
    vi.useFakeTimers(); const f = await fixture();
    try {
      f.h.client.sendInvokeResult('phone', 'tail', { ok: true, result: 'tail' });
      await f.open('stale'); await f.open('current');
      f.ack(); f.ack('stale'); f.ack('current', 0, 'wrong-stream');
      expect(f.copies()).toBe(1);
      f.ack('current'); expect(f.copies()).toBe(2);
      f.ack('current');
      for (let i=0; i<5; i++) { await f.open('again-'+i); f.ack('again-'+i); }
      expect(f.copies()).toBe(2);
      expect(f.h.current().sent.filter(e => e.kind === 'invoke-result' && e.id === 'tail')).toHaveLength(1);
    } finally { f.h.client.stop(); vi.useRealTimers(); }
  });

  it.each(['acknowledged','legacy','backpressure','closed','oversize'] as const)('preserves normal retry policy for %s', async mode => {
    vi.useFakeTimers(); const f = await fixture(mode === 'oversize' ? MAX_TRANSPORT_CHUNK_BYTES * 2 : 100000, mode === 'oversize' ? 1 : 8);
    try {
      const before = f.copies(); await f.open('again', mode !== 'legacy');
      if (mode === 'backpressure') f.h.current().bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      if (mode === 'closed') f.h.client.closeLink('phone', 'user');
      f.ack('again', mode === 'acknowledged' ? 1 : 0);
      expect(f.copies()).toBe(before);
    } finally { f.h.client.stop(); vi.useRealTimers(); }
  });

  it('rate limits repairs across advancing heads without suppressing later eligible gaps', async () => {
    vi.useFakeTimers(); const f = await fixture();
    try {
      await f.open('first'); f.ack('first'); expect(f.copies()).toBe(2);
      f.ack(undefined, 1);
      f.h.client.sendInvokeResult('phone','second',{ok:true,result:'x'.repeat(100000)});
      await f.open('too-soon'); f.ack('too-soon',1);
      const copies = () => f.h.current().sent.filter(e=>e.id==='second'&&e.kind==='invoke-result').length;
      expect(copies()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      await f.open('later'); f.ack('later',1);
      expect(copies()).toBe(2);
    } finally { f.h.client.stop(); vi.useRealTimers(); }
  });

  it('continues the captured backlog only after each repaired head is acknowledged', async () => {
    vi.useFakeTimers(); const f = await fixture();
    try {
      for (let i = 2; i <= 10; i++) f.h.client.sendInvokeResult('phone', `old-${i}`, { ok: true, result: 'old' });
      await f.open('reconnect'); f.ack('reconnect');
      const copies = (id: string) => f.h.current().sent.filter(e => e.kind === 'invoke-result' && e.id === id).length;
      f.h.client.sendInvokeResult('phone', 'new', { ok: true, result: 'new' });
      expect(copies('old-2')).toBe(1);
      await f.open('again'); f.ack('again');
      for (let seq = 1; seq < 10; seq++) {
        f.ack(undefined, seq);
        expect(copies(`old-${seq + 1}`)).toBe(2);
        f.ack(undefined, seq);
        expect(copies(`old-${seq + 1}`)).toBe(2);
        if (seq < 9) expect(copies(`old-${seq + 2}`)).toBe(1);
      }
      f.ack(undefined, 10);
      expect(copies('new')).toBe(1);
    } finally { f.h.client.stop(); vi.useRealTimers(); }
  });

  it.each(['backpressure', 'oversize', 'closed'] as const)('stops ACK-paced repair on %s', async mode => {
    vi.useFakeTimers(); const f = await fixture(100000, 1);
    try {
      f.h.client.sendInvokeResult('phone', 'tail', { ok: true, result: 'x'.repeat(mode === 'oversize' ? MAX_TRANSPORT_CHUNK_BYTES * 2 : 100) });
      await f.open('again'); f.ack('again');
      const copies = () => f.h.current().sent.filter(e => e.kind === 'invoke-result' && e.id === 'tail').length;
      const before = copies();
      if (mode === 'backpressure') f.h.current().bufferedAmount = MAX_TRANSPORT_WEBSOCKET_BUFFERED_BYTES;
      if (mode === 'closed') f.h.client.closeLink('phone', 'user');
      f.ack(undefined, 1);
      expect(copies()).toBe(before);
    } finally { f.h.client.stop(); vi.useRealTimers(); }
  });

  it('does not include an unsent tail in the captured repair prefix', async () => {
    vi.useFakeTimers(); const f = await fixture();
    try {
      f.h.current().bufferedAmount = 1024 * 1024;
      f.h.client.sendInvokeResult('phone', 'unsent', { ok: true, result: 'queued' });
      f.h.current().bufferedAmount = 0;
      await f.open('again'); f.ack('again');
      f.ack(undefined, 1);
      const copies = () => f.h.current().sent.filter(e => e.kind === 'invoke-result' && e.id === 'unsent').length;
      expect(copies()).toBe(1);
      f.ack(undefined, 1);
      expect(copies()).toBe(1);
    } finally { f.h.client.stop(); vi.useRealTimers(); }
  });
});

describe('mobile control handshakes on one relay', () => {
  const offer = { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };

  it('keeps one confirmation owner when foreground readers race and a second accept would be delayed', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const phone = makeRelayClient(relay, 'phone', { requestTimeoutMs: 15_000 }, { coalesceControllerOpens: true });
    const host = makeRelayClient(relay, 'host');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const opened = new Set<string>();
    const pushes: unknown[] = [];
    host.onFrame(e => {
      if (e.kind !== 'link-open' || !e.src || !e.id) return;
      opened.add(e.id);
      if (opened.size > 1) relay.dropNext((src, reply) => src === 'host' && reply.kind === 'link-accept' && reply.id === e.id);
      host.sendLinkAccept(e.src, e.id, { appVersion: '1', allowlistHash: 'hash' });
    });
    phone.onFrame(e => {
      if (e.kind === 'push' && (e.payload as PushPayload).channel === 'test:state') pushes.push(e.payload);
    });
    try {
      host.start();
      phone.start();
      await pump();
      const first = phone.openLink('host', offer);
      await vi.advanceTimersByTimeAsync(7);
      const results = Promise.allSettled([first, phone.openLink('host', { ...offer })]);
      await pump();
      host.sendInvokeResult('phone', 'sample', { ok: true, result: 1 });
      host.sendPush('phone', 'test:state', { value: 1 });
      await pump();
      await vi.advanceTimersByTimeAsync(500);
      await pump();
      expect(pushes).toHaveLength(1);
      expect(opened.size).toBe(1);
      expect(host.getReliableSendQueueDepth('phone')).toBe(0);
      expect((await results).map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('checks beforeDispatch before sending, keeps sharing the handshake and ignores later changes', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const phone = makeRelayClient(relay, 'phone', undefined, { coalesceControllerOpens: true });
    const host = makeRelayClient(relay, 'host');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const opens = () => relay.deliveredTo.get('host')?.filter(e => e.kind === 'link-open') ?? [];
    let allowed = true;
    const beforeDispatch = vi.fn(() => { if (!allowed) throw new DeviceLinkError('LINK_NOT_OPEN', 'refused locally'); });
    try {
      for (const target of [phone, host]) target.start();
      await pump();
      phone.closeLink('host', 'user');
      allowed = false;
      await expect(phone.openLink('host', offer, undefined, { beforeDispatch })).rejects.toThrow('refused locally');
      await pump();
      expect(opens()).toHaveLength(0);
      allowed = true;
      beforeDispatch.mockClear();
      const pending = [phone.openLink('host', offer, undefined, { beforeDispatch }), phone.openLink('host', offer, undefined, { beforeDispatch })];
      await pump();
      expect(opens()).toHaveLength(1);
      allowed = false;
      host.sendLinkAccept('phone', opens()[0]!.id!, { appVersion: '1', allowlistHash: 'hash' });
      await pump();
      await expect(Promise.all(pending)).resolves.toMatchObject([{ appVersion: '1' }, { appVersion: '1' }]);
      expect(beforeDispatch).toHaveBeenCalledTimes(2);
    } finally {
      for (const target of [phone, host]) target.stop();
      vi.useRealTimers();
    }
  });

  it('bounds sharing by peer, offer, guards, deadline, settled state and local close', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const phone = makeRelayClient(relay, 'phone', undefined, { coalesceControllerOpens: true });
    const host = makeRelayClient(relay, 'host');
    const other = makeRelayClient(relay, 'other');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    try {
      for (const target of [phone, host, other]) target.start();
      await pump();
      const changed = { ...offer, capabilities: ['v2'] };
      const pending = Promise.allSettled([
        phone.openLink('host', offer), phone.openLink('host', offer), phone.openLink('other', offer),
        phone.openLink('host', changed), phone.openLink('host', changed, 900),
        phone.openLink('host', changed, undefined, { preSend: () => {} }),
      ]);
      await pump();
      const count = (id: string) => relay.deliveredTo.get(id)?.filter(e => e.kind === 'link-open').length;
      expect(count('host')).toBe(4);
      expect(count('other')).toBe(1);
      phone.closeLink('host', 'user');
      phone.closeLink('other', 'user');
      expect((await pending).every(r => r.status === 'rejected')).toBe(true);
      for (const n of [5, 6]) {
        const result = phone.openLink('host', changed).catch(e => e.code);
        await pump();
        expect(count('host')).toBe(n);
        await vi.advanceTimersByTimeAsync(2100);
        expect(await result).toBe('INVOKE_TIMEOUT');
      }
    } finally {
      for (const target of [phone, host, other]) target.stop();
      vi.useRealTimers();
    }
  });
});

describe('repeated link-open on the controlled device', () => {
  const payload = { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' };

  it('answers a repeated link-open with the accept it already sent, without moving its baseline', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      const replayed: boolean[] = [];
      h.client.onFrame(e => {
        if (e.kind === 'link-open' && e.id && e.src) replayed.push(h.client.sendLinkAccept(e.src, e.id, { appVersion: '1', allowlistHash: 'hash' }));
      });
      const open = async (id: string) => {
        h.current().push({ v: PROTOCOL_VERSION, kind: 'link-open', id, src: 'phone', payload: {
          ...payload, transportStreamId: 'phone-stream', transportBaseSeq: 1,
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM],
        } });
        await vi.advanceTimersByTimeAsync(1);
      };
      const accepts = () => h.current().sent.filter(e => e.kind === 'link-accept');
      await open('open-1');
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'phone', payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: (accepts()[0]!.payload as { transportStreamId: string }).transportStreamId, ackSeq: 0, linkRequestId: 'open-1' } } });
      h.client.sendPush('phone', 'test:state', { n: 1 });
      const outbound = h.client.openLink('phone', payload);
      await vi.advanceTimersByTimeAsync(1);
      const outboundId = h.current().sent.filter(e => e.kind === 'link-open').at(-1)!.id;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: outboundId, src: 'phone', payload: { appVersion: '1', allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'phone-stream', transportBaseSeq: 1 } });
      await outbound;
      await open('open-1');
      expect(accepts()).toHaveLength(2);
      expect(accepts()[1]).toEqual(accepts()[0]);
      expect(replayed).toEqual([false, true]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps the accepted inbound session token across a reverse outbound accept and retires it on replacement, close and stop', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      h.client.onFrame(e => {
        if (e.kind === 'link-open' && e.id && e.src) h.client.sendLinkAccept(e.src, e.id, { appVersion: '1', allowlistHash: 'hash' });
      });
      const open = async (id: string) => {
        h.current().push({ v: PROTOCOL_VERSION, kind: 'link-open', id, src: 'phone', payload: {
          ...payload, transportStreamId: 'phone-stream', transportBaseSeq: 1,
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM],
        } });
        await vi.advanceTimersByTimeAsync(1);
      };
      expect(h.client.getInboundSessionToken('phone')).toBeUndefined();
      await open('open-1');
      const firstAccept = h.current().sent.filter(e => e.kind === 'link-accept')[0]!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'phone', payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: (firstAccept.payload as { transportStreamId: string }).transportStreamId, ackSeq: 0, linkRequestId: 'open-1' } } });
      const accepted = h.client.getInboundSessionToken('phone');
      expect(typeof accepted).toBe('symbol');
      const generation = h.client.getPeerLinkGeneration('phone');
      const outbound = h.client.openLink('phone', payload);
      await vi.advanceTimersByTimeAsync(1);
      const outboundId = h.current().sent.filter(e => e.kind === 'link-open').at(-1)!.id;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: outboundId, src: 'phone', payload: { appVersion: '1', allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'phone-stream', transportBaseSeq: 1 } });
      await outbound;
      expect(h.client.getPeerLinkGeneration('phone')).toBeGreaterThan(generation);
      expect(h.client.getInboundSessionToken('phone')).toBe(accepted);
      await open('open-1');
      expect(h.client.getInboundSessionToken('phone')).toBe(accepted);
      await open('open-2');
      const replacement = h.client.getInboundSessionToken('phone');
      expect(typeof replacement).toBe('symbol');
      expect(replacement).not.toBe(accepted);
      h.client.closeLink('phone', 'user', 'inbound');
      expect(h.client.getInboundSessionToken('phone')).toBeUndefined();
      await open('open-3');
      const reopened = h.client.getInboundSessionToken('phone');
      expect(typeof reopened).toBe('symbol');
      expect([accepted, replacement]).not.toContain(reopened);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'phone', payload: { reason: 'revoked' } });
      await vi.advanceTimersByTimeAsync(1);
      expect(h.client.getInboundSessionToken('phone')).toBeUndefined();
      await open('open-4');
      expect(typeof h.client.getInboundSessionToken('phone')).toBe('symbol');
      h.client.stop();
      expect(h.client.getInboundSessionToken('phone')).toBeUndefined();
    } finally { h.client.stop(); vi.useRealTimers(); }
  });
});

describe('a computer that is listed online but not reached yet', () => {
  const unreachable = (h: Harness, id: string, src?: string) => h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id,
    ...(src ? { src } : {}), payload: { code: PEER_UNREACHABLE, message: 'dialing', dst: 'dev-b' } } as unknown as Envelope);
  const opens = (h: Harness) => h.current().sent.filter(e => e.kind === 'link-open');

  it('fails the request as not connected and lets the next one try again at once', async () => {
    const h = makeHarness({ backoffOfflineLinkOpen: true });
    const states: string[] = [];
    h.client.onPeerRouteStateChanged(change => { states.push(change.state); });
    h.client.start(); await tick(); h.current().ack();
    try {
      const first = h.client.openLink('dev-b', {});
      unreachable(h, opens(h)[0]!.id!);
      await expect(first).rejects.toMatchObject({
        code: 'NOT_CONNECTED', message: expect.stringContaining('peer is listed online but could not be reached yet'),
      });
      const second = h.client.openLink('dev-b', {});
      expect(opens(h)).toHaveLength(2);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(h)[1]!.id, src: 'dev-b', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(second).resolves.toMatchObject({ allowlistHash: 'hash' });
      expect(states).not.toContain('offline');
    } finally { h.client.stop(); }
  });

  it('closes an open link without announcing the computer as offline', async () => {
    const h = makeHarness();
    const states: string[] = [];
    h.client.onPeerRouteStateChanged(change => { states.push(change.state); });
    h.client.start(); await tick(); h.current().ack();
    try {
      const opened = h.client.openLink('dev-b', {});
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(h)[0]!.id, src: 'dev-b', payload: { appVersion: '1', allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'remote-stream' } });
      await opened;
      expect(h.client.isLinkReady('dev-b')).toBe(true);
      const invoke = h.client.invoke('dev-b', { channel: 'maker:list', args: [] });
      unreachable(h, h.current().sent.find(e => e.kind === 'invoke')!.id!);
      await expect(invoke).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(h.client.isLinkReady('dev-b')).toBe(false);
      expect(states).not.toContain('offline');
    } finally { h.client.stop(); }
  });

  it.each([
    ['a shared task', sharedTaskHostPeer('task', 'dev-b'), true],
    ['an own computer', 'dev-b', false],
  ] as const)('says whether opening %s left the request unsent, however often the open was repeated', async (_name, peer, notSent) => {
    const h = makeHarness();
    h.client.start(); await tick(); h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);
    try {
      for (const repeated of [false, true]) {
        const opened = h.client.openLink(peer, {}).catch((error: unknown) => error);
        const { id, sharedTask } = opens(h).at(-1)!;
        const fail = (code: string) => h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id,
          ...(sharedTask ? { sharedTask } : {}), payload: { code, message: 'dialing', dst: 'dev-b' } } as unknown as Envelope);
        if (repeated) fail(LINK_OPEN_LOST);
        expect(opens(h).filter(open => open.id === id)).toHaveLength(repeated ? 2 : 1);
        fail(PEER_UNREACHABLE);
        const error = await opened as DeviceLinkError;
        expect(error.code).toBe('NOT_CONNECTED');
        expect(error.message).toBe(notSent ? PEER_NOT_REACHED_UNSENT_MESSAGE : PEER_NOT_REACHED_MESSAGE);
      }
    } finally { h.client.stop(); }
  });

  it.each([
    ['its socket says it was never written', 'task', 0, false, true],
    ['its socket does not vouch for it', 'task', null, false, false],
    ['a repeated copy is still on its way to the socket', 'task', 1, false, false],
    ['an earlier socket may have carried it', 'task', 0, true, false],
    ['it went to an own computer', null, 0, false, false],
  ] as const)('reports a message as unsent only when that is certain: %s', async (_name, task, copiesOnTheWay, replaced, notSent) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 120_000, transportRetryIntervalMs: 50 } });
    const peer = task ? sharedTaskHostPeer(task, 'dev-b') : 'dev-b';
    const scope = task ? { sharedTask: { sharedTaskId: task, source: { role: 'host' as const }, target: { role: 'guest' as const, memberId: 'member' } } } : {};
    const writes = () => h.current().sent.filter(e => e.kind === 'invoke');
    const connect = async () => {
      await vi.advanceTimersByTimeAsync(1); h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);
      const opened = h.client.openLink(peer, {});
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(h).at(-1)!.id, src: 'dev-b', dst: 'dev-self', ...scope,
        payload: { appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'remote-stream' } });
      await opened;
    };
    try {
      h.client.start(); await connect();
      const invoke = h.client.invoke(peer, { channel: 'maker:input:enqueue', args: [] }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      expect(writes().length).toBeGreaterThan(1);
      const { id } = writes()[0]!;
      if (replaced) {
        const before = h.sockets.length;
        h.current().close();
        for (let i = 0; i < 60 && h.sockets.length === before; i++) await vi.advanceTimersByTimeAsync(1_000);
        expect(h.sockets.length).toBeGreaterThan(before);
        await connect();
        await vi.advanceTimersByTimeAsync(500);
        expect(writes().some(e => e.id === id)).toBe(true);
      }
      const handedOver = h.sockets.flatMap(socket => socket.sent).filter(e => e.id === id).length;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id, ...(task ? { sharedTask: writes()[0]!.sharedTask } : {}),
        payload: { code: PEER_UNREACHABLE, message: 'dialing', dst: 'dev-b',
          ...(copiesOnTheWay === null ? {} : { neverWritten: { [id!]: handedOver - copiesOnTheWay } }) } } as unknown as Envelope);
      expect(await invoke).toMatchObject({ code: 'NOT_CONNECTED', message: notSent ? PEER_NOT_REACHED_UNSENT_MESSAGE : PEER_NOT_REACHED_MESSAGE });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each([
    ['the socket vouches for it', 'local', 0, true],
    ['a repeated copy is still on its way to the socket', 'local', 1, false],
    ['another computer claims it', 'peer', 0, false],
  ] as const)('judges a message behind a failed read on its own when %s', async (_name, from, copiesOnTheWay, notSent) => {
    const h = makeHarness();
    const peer = sharedTaskHostPeer('task', 'dev-b');
    h.client.start(); await tick(); h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);
    try {
      const opened = h.client.openLink(peer, {});
      const scope = { sharedTask: { sharedTaskId: 'task', source: { role: 'host' as const }, target: { role: 'guest' as const, memberId: 'member' } } };
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(h).at(-1)!.id, src: 'dev-b', dst: 'dev-self', ...scope,
        payload: { appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'remote-stream' } });
      await opened;
      const read = h.client.invoke(peer, { channel: 'local-db:sessions:get', args: ['session'] }).catch((error: unknown) => error);
      const message = h.client.invoke(peer, { channel: 'maker:input:enqueue', args: [] }).catch((error: unknown) => error);
      await tick();
      const [first, second] = h.current().sent.filter(e => e.kind === 'invoke');
      h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: first!.id, sharedTask: first!.sharedTask, ...(from === 'peer' ? { src: 'dev-b' } : {}),
        payload: { code: 'DEVICE_OFFLINE', message: 'DEVICE_OFFLINE', dst: 'dev-b', neverWritten: { [first!.id!]: 1, [second!.id!]: 1 - copiesOnTheWay } } } as unknown as Envelope);
      expect(await read).toMatchObject({ code: from === 'local' ? 'DEVICE_OFFLINE' : 'NOT_CONNECTED' });
      expect(await message).toMatchObject({ code: notSent ? 'DEVICE_OFFLINE' : 'NOT_CONNECTED' });
    } finally { h.client.stop(); }
  });

  it.each([
    ['the relay hands back its only copy', { task: 'task', copies: 'one', from: 'relay', vouched: undefined }, true],
    ['the relay hands back one of several copies', { task: 'task', copies: 'several', from: 'relay', vouched: undefined }, false],
    ['an earlier connection may have carried it', { task: 'task', copies: 'reconnected', from: 'relay', vouched: undefined }, false],
    ['its socket says no copy was written', { task: 'task', copies: 'several', from: 'relay', vouched: 'all' }, true],
    ['its socket does not vouch for it', { task: 'task', copies: 'one', from: 'relay', vouched: 'none' }, false],
    ['another computer claims it', { task: 'task', copies: 'one', from: 'peer', vouched: 'all' }, false],
    ['it went to an own computer', { task: null, copies: 'several', from: 'relay', vouched: undefined }, true],
  ] as const)('decides whether a message to an offline computer was undelivered when %s', async (_name, { task, copies, from, vouched }, undelivered) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 120_000, transportRetryIntervalMs: 50 } });
    const peer = task ? sharedTaskHostPeer(task, 'dev-b') : 'dev-b';
    const scope = task ? { sharedTask: { sharedTaskId: task, source: { role: 'host' as const }, target: { role: 'guest' as const, memberId: 'member' } } } : {};
    const writes = () => h.sockets.flatMap(socket => socket.sent).filter(e => e.kind === 'invoke');
    const connect = async () => {
      await vi.advanceTimersByTimeAsync(1); h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);
      const opened = h.client.openLink(peer, {});
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(h).at(-1)!.id, src: 'dev-b', dst: 'dev-self', ...scope,
        payload: { appVersion: '1', allowlistHash: 'hash', capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'remote-stream' } });
      await opened;
    };
    try {
      h.client.start(); await connect();
      const invoke = h.client.invoke(peer, { channel: 'maker:input:enqueue', args: [] }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(copies === 'one' ? 1 : 500);
      if (copies === 'reconnected') {
        const before = h.sockets.length;
        h.current().close();
        for (let i = 0; i < 60 && h.sockets.length === before; i++) await vi.advanceTimersByTimeAsync(1_000);
        expect(h.sockets.length).toBeGreaterThan(before);
        await connect();
        await vi.advanceTimersByTimeAsync(500);
      }
      const { id, sharedTask } = writes()[0]!;
      const handedOver = writes().filter(e => e.id === id).length;
      if (copies === 'one') expect(handedOver).toBe(1); else expect(handedOver).toBeGreaterThan(1);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id, ...(sharedTask ? { sharedTask } : {}), ...(from === 'peer' ? { src: 'dev-b' } : {}),
        payload: { code: 'DEVICE_OFFLINE', message: 'offline', dst: 'dev-b',
          ...(vouched ? { neverWritten: vouched === 'all' ? { [id!]: handedOver } : {} } : {}) } } as unknown as Envelope);
      const error = await invoke;
      expect(error).toMatchObject({ code: undelivered ? 'DEVICE_OFFLINE' : 'NOT_CONNECTED', inFlight: true });
      expect(isPeerOfflineUnconfirmedError(error)).toBe(!undelivered);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('ignores the local-only code when another computer sends it', async () => {
    const h = makeHarness();
    h.client.start(); await tick(); h.current().ack();
    try {
      const opened = h.client.openLink('dev-b', {});
      unreachable(h, opens(h)[0]!.id!, 'dev-b');
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(h)[0]!.id, src: 'dev-b', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(opened).resolves.toMatchObject({ allowlistHash: 'hash' });
    } finally { h.client.stop(); }
  });
});

describe('link-open lost with a replaced connection', () => {
  const payload = { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' };
  const opens = (h: Harness) => h.current().sent.filter(e => e.kind === 'link-open').map(e => e.id);
  const lost = (h: Harness, id: string, src?: string) => h.current().push({ v: PROTOCOL_VERSION, kind: 'relay-error', id,
    ...(src ? { src } : {}), payload: { code: LINK_OPEN_LOST, message: 'lost', dst: 'desktop' } });

  it('re-sends it once with its id while the caller still waits, never after a cancel or timeout', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 1_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack(); await vi.advanceTimersByTimeAsync(1);
      const waiting = h.client.openLink('desktop', payload);
      await vi.advanceTimersByTimeAsync(1);
      const [first] = opens(h);
      lost(h, first!, 'desktop');
      expect(opens(h)).toEqual([first]);
      lost(h, first!); lost(h, first!);
      expect(opens(h)).toEqual([first, first]);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: first, src: 'desktop', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(waiting).resolves.toMatchObject({ appVersion: '1' });

      const cancelled = h.client.openLink('desktop', payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const second = opens(h).at(-1)!;
      h.client.closeLink('desktop', 'user');
      lost(h, second);
      expect(opens(h).filter(id => id === second)).toHaveLength(1);
      expect(await cancelled).toMatchObject({ code: 'LINK_NOT_OPEN' });

      const slept = h.client.openLink('desktop', payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const third = opens(h).at(-1)!;
      vi.setSystemTime(Date.now() + 1_500);
      lost(h, third);
      expect(opens(h).filter(id => id === third)).toHaveLength(1);
      expect(await slept).toMatchObject({ code: 'INVOKE_TIMEOUT' });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('recovers a silent first link-open within four seconds without renewing the deadline', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 4_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      const recovered = h.client.openLink('desktop', payload).catch((error: unknown) => error);
      const failed = h.client.openLink('silent', payload).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_999);
      const [first, second] = opens(h);
      expect(opens(h)).toEqual([first, second]);
      await vi.advanceTimersByTimeAsync(1);
      expect(opens(h)).toEqual([first, second, first, second]);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: first, src: 'desktop', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(recovered).resolves.toMatchObject({ appVersion: '1' });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await failed).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true, message: 'no link-accept within 4000ms after first socket write' });
      expect(opens(h)).toHaveLength(4);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('keeps the timed retry when a reopened link moves off its previous connection and the new reply is lost', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 4_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      const accept = (id: string) => h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id, src: 'desktop',
        payload: { appVersion: '1', allowlistHash: 'hash' } });
      const initial = h.client.openLink('desktop', payload);
      const first = opens(h)[0]!;
      accept(first);
      await initial;
      const reopened = h.client.openLink('desktop', payload).catch((error: unknown) => error);
      const next = opens(h)[1]!;
      await vi.advanceTimersByTimeAsync(75);
      lost(h, next);
      expect(opens(h)).toEqual([first, next, next]);
      await vi.advanceTimersByTimeAsync(1_925);
      expect(opens(h)).toEqual([first, next, next, next]);
      accept(next);
      await expect(reopened).resolves.toMatchObject({ appVersion: '1' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(opens(h)).toHaveLength(4);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('skips a short-window retry when offline or already resent and rechecks authorization', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 4_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack();
      let allowed = true;
      const waiting = ['desktop', 'offline', 'guarded'].map(dst => h.client.openLink(dst, payload, undefined, {
        preSend: () => { if (dst === 'guarded' && !allowed) throw new Error('revoked'); },
      }).catch((error: unknown) => error));
      const initial = opens(h);
      expect(initial).toHaveLength(3);
      lost(h, initial[0]!);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'offline', online: false } });
      allowed = false;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(opens(h)).toEqual([...initial, initial[0]]);
      expect(await Promise.all(waiting)).toMatchObject([{ code: 'INVOKE_TIMEOUT' }, { code: 'INVOKE_TIMEOUT' }, { message: 'revoked' }]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('re-sends link-open on bounded backoff and presence recovery while enforcing preSend and toggle-off fast-fail', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, requestTimeoutMs: 30_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack(['provider-share-v1']); await vi.advanceTimersByTimeAsync(1);

      const retried = h.client.openLink('desktop', payload);
      await vi.advanceTimersByTimeAsync(1);
      const firstId = opens(h).at(-1)!;
      expect(opens(h).filter(id => id === firstId)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(opens(h).filter(id => id === firstId)).toHaveLength(2);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: firstId, src: 'desktop', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(retried).resolves.toMatchObject({ appVersion: '1' });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(opens(h).filter(id => id === firstId)).toHaveLength(2);

      let allowed = true;
      const guarded = h.client.openLink('desktop-guarded', payload, 30_000, {
        preSend: () => { if (!allowed) throw new Error('REVOKED_DURING_HANDSHAKE'); },
      }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const guardedId = opens(h).at(-1)!;
      allowed = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await guarded).toMatchObject({ message: 'REVOKED_DURING_HANDSHAKE' });
      expect(opens(h).filter(id => id === guardedId)).toHaveLength(1);

      const presenceRecovered = h.client.openLink('desktop-sleep', payload);
      await vi.advanceTimersByTimeAsync(1);
      const sleepId = opens(h).at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-sleep', online: false, remoteControlEnabled: true } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-sleep', online: true, remoteControlEnabled: true } });
      expect(opens(h).filter(id => id === sleepId)).toHaveLength(2);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: sleepId, src: 'desktop-sleep', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(presenceRecovered).resolves.toMatchObject({ appVersion: '1' });

      const stalePresenceDisabled = h.client.openLink('desktop-off-presence', payload);
      await vi.advanceTimersByTimeAsync(1);
      const stalePresenceId = opens(h).at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-off-presence', online: true, remoteControlEnabled: false } });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(opens(h).filter(id => id === stalePresenceId)).toHaveLength(1);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: stalePresenceId, src: 'desktop-off-presence', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(stalePresenceDisabled).resolves.toMatchObject({ appVersion: '1' });

      const disabledByClose = h.client.openLink('desktop-off-close', payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-close', src: 'desktop-off-close', payload: { reason: 'toggle-off' } });
      expect(await disabledByClose).toMatchObject({ code: 'REMOTE_DISABLED' });

      const exhausted = h.client.openLink('desktop-dead', payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const deadId = opens(h).at(-1)!;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await exhausted).toMatchObject({ code: 'INVOKE_TIMEOUT', message: 'no link-accept within 30000ms after first socket write' });
      expect(opens(h).filter(id => id === deadId)).toHaveLength(3);

      const busyFlap = h.client.openLink('desktop-busy-flap', payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const busyId = opens(h).at(-1)!;
      await vi.advanceTimersByTimeAsync(2_000);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-busy-flap', online: true, remoteControlEnabled: true, busy: true } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-busy-flap', online: true, remoteControlEnabled: true, busy: false } });
      expect(opens(h).filter(id => id === busyId)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(13_000);
      expect(opens(h).filter(id => id === busyId)).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await busyFlap).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      const doubleOffline = h.client.openLink('desktop-double-flap', payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const flapId = opens(h).at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-double-flap', online: false, remoteControlEnabled: true } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-double-flap', online: true, remoteControlEnabled: true } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-double-flap', online: false, remoteControlEnabled: true } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-double-flap', online: true, remoteControlEnabled: true } });
      expect(opens(h).filter(id => id === flapId)).toHaveLength(2);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: flapId, src: 'desktop-double-flap', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(doubleOffline).resolves.toMatchObject({ appVersion: '1' });

      const scopedPeer = providerShareHostPeer('share-1', 'host-1');
      const scopedClose = h.client.openLink(scopedPeer, payload).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const scopedCloseId = opens(h).at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: scopedPeer, online: false, remoteControlEnabled: false } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: scopedPeer, online: true, remoteControlEnabled: false } });
      expect(opens(h).filter(id => id === scopedCloseId)).toHaveLength(2);
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'host-1',
        dst: 'dev-self',
        providerShare: { shareId: 'share-1', source: { role: 'host' }, target: { role: 'guest', memberId: 'member-1' } },
        payload: { reason: 'toggle-off' },
      });
      expect(await scopedClose).toMatchObject({ code: 'LINK_NOT_OPEN' });

      const notedDisabled = h.client.openLink('desktop-noted-off', payload);
      await vi.advanceTimersByTimeAsync(1);
      const notedId = opens(h).at(-1)!;
      h.client.noteRemoteControlDisabled('desktop-noted-off');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(opens(h).filter(id => id === notedId)).toHaveLength(1);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: notedId, src: 'desktop-noted-off', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(notedDisabled).resolves.toMatchObject({ appVersion: '1' });
      h.client.noteRemoteControlEnabled('desktop-noted-off');

      let releaseAsyncGate = () => {};
      let preSendAsyncCalls = 0;
      const asyncGuarded = h.client.openLink('desktop-async-lock', payload, 30_000, {
        preSendAsync: () => {
          preSendAsyncCalls += 1;
          if (preSendAsyncCalls === 1) return Promise.resolve();
          return new Promise<void>((resolve) => { releaseAsyncGate = resolve; });
        },
      });
      await vi.advanceTimersByTimeAsync(1);
      const asyncId = opens(h).at(-1)!;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(preSendAsyncCalls).toBe(2);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-async-lock', online: false, remoteControlEnabled: true } });
      h.current().push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'desktop-async-lock', online: true, remoteControlEnabled: true } });
      expect(preSendAsyncCalls).toBe(2);
      releaseAsyncGate();
      await vi.advanceTimersByTimeAsync(1);
      expect(opens(h).filter(id => id === asyncId)).toHaveLength(2);
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: asyncId, src: 'desktop-async-lock', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(asyncGuarded).resolves.toMatchObject({ appVersion: '1' });
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('rejects link-open resend when relay signing session rotates during preSendAsync and preserves outbound direct path on inbound closeLink', async () => {
    vi.useFakeTimers();
    let currentSession: object = { id: 1 };
    let releaseGate = () => {};
    let calls = 0;
    const h = makeHarness({
      timing: { pingIntervalMs: 600_000, requestTimeoutMs: 30_000 },
      frameAuth: () => ({
        sign: () => ({ signature: 'unit' }),
        verify: () => true,
        peerChallenge: {
          session: currentSession,
          state: () => 'ready' as const,
        },
      }),
    });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(1); h.current().ack(['provider-share-v1']); await vi.advanceTimersByTimeAsync(1);
      const opening = h.client.openLink('desktop-session', payload, 30_000, {
        preSendAsync: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve();
          return new Promise<void>((resolve) => { releaseGate = resolve; });
        },
      }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(5_000);
      currentSession = { id: 2 };
      releaseGate();
      await vi.advanceTimersByTimeAsync(1);
      expect(await opening).toMatchObject({ code: 'NOT_CONNECTED', message: 'relay signing identity changed' });

      const activeOpen = h.client.openLink('desktop-bidir', payload);
      await vi.advanceTimersByTimeAsync(1);
      const bidirId = opens(h).at(-1)!;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', id: bidirId, src: 'desktop-bidir', payload: { appVersion: '1', allowlistHash: 'hash' } });
      await expect(activeOpen).resolves.toMatchObject({ appVersion: '1' });
      expect(h.client.hasActiveOutboundLink('desktop-bidir')).toBe(true);
      let directClosed = false;
      h.client.attachDirectPath('desktop-bidir', {
        send: () => {},
        close: () => { directClosed = true; },
      });
      expect(h.client.getPeerPath('desktop-bidir')).toBe('direct');
      h.client.closeLink('desktop-bidir', 'toggle-off', 'inbound');
      expect(directClosed).toBe(false);
      expect(h.client.getPeerPath('desktop-bidir')).toBe('direct');
    } finally { h.client.stop(); vi.useRealTimers(); }
  });
});

describe('answered requests when the link reopens', () => {
  type Call = { channel: string; label: string };
  const isAck = (env: Envelope) => env.kind === 'push'
    && (env.payload as PushPayload | undefined)?.channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL;

  async function setup(extraTiming: ConstructorParameters<typeof DeviceLinkClient>[0]['timing'] = {}) {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const relay = new MemoryRelay();
    const timing = { transportRetryIntervalMs: 2_000, requestTimeoutMs: 30_000, pingIntervalMs: 60_000, ...extraTiming };
    const executed: string[] = [];
    const slow = new Map<string, () => void>();
    const makeHost = () => {
      slow.forEach((_reply, label) => slow.set(label, () => {}));
      const client = makeRelayClient(relay, 'host', timing);
      client.onFrame(env => {
        if (!env.src || !env.id) return;
        if (env.kind === 'link-open') client.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke') {
          const { src, id } = env;
          const label = String((env.payload as InvokePayload).args[0]);
          const firstRun = !executed.includes(label);
          executed.push(label);
          const reply = () => { client.sendInvokeResult(src, id, { ok: true, result: label }); };
          if (firstRun && slow.has(label)) slow.set(label, reply);
          else reply();
        }
      });
      return client;
    };
    let host = makeHost();
    const mac = makeRelayClient(relay, 'mac', timing);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await pump(); };
    const open = async () => {
      const opened = mac.openLink('host', { controllerName: 'Mac', protocolVersion: 1, appVersion: '1' });
      await pump();
      await opened;
    };
    host.start();
    mac.start();
    await advance(1);
    await open();
    return {
      relay, mac, executed, slow, pump, advance, open,
      loseReceipts: () => {
        let losing = true;
        for (let i = 0; i < 200; i++) relay.dropNext((src, env) => losing && src === 'host' && isAck(env));
        return () => { losing = false; };
      },
      call: ({ channel, label }: Call, ...rest: unknown[]) => mac.invoke('host', { channel, args: [label, ...rest] }),
      runs: (label: string) => executed.filter(entry => entry === label).length,
      invokesTo: (from: number) => (relay.deliveredTo.get('host') ?? []).slice(from).filter(env => env.kind === 'invoke'),
      delivered: () => relay.deliveredTo.get('host')?.length ?? 0,
      host: () => host,
      queue: () => (mac as unknown as { peerTransport: Map<string, {
        pending: Map<number, unknown>; pendingBytes: number; rtt: object;
      }> }).peerTransport.get('host')!,
      received: () => [...(host as unknown as { peerTransport: Map<string, {
        receive: Map<string, { bufferedBytes: number; lastDeliveredSeq: number }>;
      }> }).peerTransport.get('mac')!.receive.values()].at(-1)!,
      reconnect: async (peer: 'same process' | 'restarted') => {
        if (peer === 'restarted') {
          host.stop();
          relay.disconnect('host');
          host = makeHost();
          host.start();
        } else {
          relay.disconnect('mac');
        }
        await advance(1_000);
        expect([host.getStatus(), mac.getStatus()]).toEqual(['online', 'online']);
      },
      stop: () => {
        host.stop();
        mac.stop();
        random.mockRestore();
        vi.useRealTimers();
      },
    };
  }

  const write = (label: string): Call => ({ channel: 'maker:send', label });
  const read = (label: string): Call => ({ channel: 'local-db:sessions:list', label });
  const isSkip = (env: Envelope) => {
    const parsed = parseTransportPayload(env.payload);
    return !!parsed && !parsed.meta.segment && isTransportSkipPayload(JSON.parse(parsed.data));
  };

  it('does not run a write again after its result arrived but its transport receipt was lost', async () => {
    const t = await setup();
    try {
      t.relay.dropNext((src, env) => src === 'host' && isAck(env));
      const result = t.call(write('a'));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      await t.reconnect('restarted');
      await t.open();
      await t.advance(5_000);
      expect(t.executed).toEqual(['a']);
      expect(t.mac.getReliableSendQueueDepth('host')).toBe(0);
    } finally { t.stop(); }
  });

  it.each([
    ['same process', undefined], ['restarted', undefined], ['same process', 1], ['restarted', 1],
  ] as const)('keeps unanswered neighbours in order around answered writes (%s, pass budget %s)', async (peer, transportRetryPassBudget) => {
    const t = await setup(transportRetryPassBudget ? { transportRetryPassBudget } : {});
    try {
      t.slow.set('before', () => {}).set('after', () => {});
      const keepReceipts = t.loseReceipts();
      const outcomes = [write('first'), read('before'), write('middle'), read('after')].map(call => {
        const state = { label: call.label, result: undefined as unknown };
        void t.call(call).then(result => { state.result = result; }, error => { state.result = error; });
        return state;
      });
      await t.pump();
      expect(t.executed).toEqual(['first', 'before', 'middle', 'after']);
      expect(outcomes.filter(({ result }) => result).map(({ label }) => label)).toEqual(['first', 'middle']);
      const ids = t.invokesTo(0).map(env => env.id);
      const from = t.delivered();
      await t.reconnect(peer);
      keepReceipts();
      await t.open();
      t.slow.forEach(reply => reply());
      const next = t.call(write('next'));
      await t.advance(12_000);
      await expect(next).resolves.toEqual({ ok: true, result: 'next' });
      expect(outcomes.map(({ label, result }) => [label, result])).toEqual(
        ['first', 'before', 'middle', 'after'].map(label => [label, { ok: true, result: label }]));
      const readRuns = peer === 'restarted' ? 2 : 1;
      expect(['first', 'before', 'middle', 'after', 'next'].map(t.runs)).toEqual([1, readRuns, 1, readRuns, 1]);
      expect(t.executed.slice(4)).toEqual(peer === 'restarted' ? ['before', 'after', 'next'] : ['next']);
      const resent = new Map(t.invokesTo(from).map(env => [parseTransportPayload(env.payload)!.meta.seq, [env.id, isSkip(env)]]));
      if (peer === 'restarted') {
        expect([...resent].sort(([a], [b]) => a - b)).toEqual(
          [[1, [ids[0], true]], [2, [ids[1], false]], [3, [ids[2], true]], [4, [ids[3], false]], [5, [expect.any(String), false]]]);
      } else {
        expect(resent.get(1)).toEqual([ids[0], true]);
        expect(Math.max(...resent.keys())).toBe(5);
      }
      expect(t.invokesTo(from).every(env => {
        const { seq, baseSeq } = parseTransportPayload(env.payload)!.meta;
        return (baseSeq ?? 1) <= seq;
      })).toBe(true);
      expect(t.queue()).toMatchObject({ pendingBytes: 0, pending: new Map() });
    } finally { t.stop(); }
  });

  it.each(['same process', 'restarted'] as const)('replaces every chunk of an answered large write with one small frame (%s)', async peer => {
    const t = await setup();
    try {
      const keepReceipts = t.loseReceipts();
      const result = t.call(write('large'), 'x'.repeat(600 * 1024));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'large' });
      expect(t.invokesTo(0).length).toBeGreaterThan(1);
      const from = t.delivered();
      await t.reconnect(peer);
      keepReceipts();
      await t.open();
      const next = t.call(write('next'));
      await t.pump();
      await expect(next).resolves.toEqual({ ok: true, result: 'next' });
      expect(t.executed).toEqual(['large', 'next']);
      expect(t.invokesTo(from).filter(isSkip)).toHaveLength(1);
      expect(t.invokesTo(from)).toHaveLength(2);
      expect(t.mac.getReliableSendQueueDepth('host')).toBe(0);
    } finally { t.stop(); }
  });

  it.each(['before', 'after'] as const)('accepts a late receipt that arrives %s the link reopens', async moment => {
    const t = await setup();
    try {
      let late: Envelope | undefined;
      t.relay.dropNext((src, env) => {
        if (src !== 'host' || !isAck(env)) return false;
        late = env;
        return true;
      });
      const result = t.call(write('a'));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      const keepReceipts = t.loseReceipts();
      const deliverLate = async () => {
        keepReceipts();
        t.relay.route('host', undefined as never, late!);
        await t.pump();
      };
      await t.reconnect('restarted');
      if (moment === 'before') {
        await deliverLate();
        await t.open();
      } else {
        const from = t.delivered();
        await t.open();
        expect(t.invokesTo(from).map(isSkip)).toEqual([true]);
        expect(t.queue().pending.size).toBe(1);
        const timing = { ...t.queue().rtt };
        await deliverLate();
        expect(t.queue().pending.size).toBe(0);
        expect(t.queue().rtt).toEqual(timing);
      }
      const next = t.call(write('next'));
      await t.pump();
      await expect(next).resolves.toEqual({ ok: true, result: 'next' });
      expect(t.executed).toEqual(['a', 'next']);
      expect(t.queue().pending.size).toBe(0);
    } finally { t.stop(); }
  });

  it.each(['same process', 'restarted'] as const)('works with a peer that offers only the original reliable transport (%s)', async peer => {
    const t = await setup();
    try {
      const route = t.relay.route.bind(t.relay);
      t.relay.route = (src, ws, env) => route(src, ws, env.kind === 'link-open' || env.kind === 'link-accept'
        ? { ...env, payload: { ...env.payload as LinkAcceptPayload, capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT] } } : env);
      await t.open();
      const keepReceipts = t.loseReceipts();
      await expect(Promise.all([t.call(write('a')), t.pump()])).resolves.toMatchObject([{ ok: true, result: 'a' }, undefined]);
      const from = t.delivered();
      await t.reconnect(peer);
      keepReceipts();
      await t.open();
      const next = t.call(write('next'));
      await t.pump();
      await expect(next).resolves.toEqual({ ok: true, result: 'next' });
      expect(t.executed).toEqual(['a', 'next']);
      expect(t.invokesTo(from).filter(isSkip)).toHaveLength(1);
      expect(t.mac.getReliableSendQueueDepth('host')).toBe(0);
    } finally { t.stop(); }
  });

  it('settles an answered write by ordinary retransmission without reopening the link', async () => {
    const t = await setup();
    try {
      t.relay.dropNext((src, env) => src === 'host' && isAck(env));
      const result = t.call(write('a'));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      const from = t.delivered();
      await t.advance(5_000);
      expect(t.invokesTo(from).map(isSkip)).toEqual([true]);
      expect(t.executed).toEqual(['a']);
      expect(t.mac.getReliableSendQueueDepth('host')).toBe(0);
    } finally { t.stop(); }
  });

  it('does not run an answered write again when it moves from a closed direct path to the relay', async () => {
    const t = await setup();
    try {
      const direct = connectDirect({ id: 'mac', client: t.mac }, { id: 'host', client: t.host() });
      const { receive } = direct.handles.left!;
      direct.handles.left!.receive = text => { if (!isAck(JSON.parse(text) as Envelope)) receive.call(direct.handles.left, text); };
      const result = t.call(write('a'));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      expect(direct.frames.toRight.filter(env => env.kind === 'invoke').map(isSkip)).toEqual([false]);
      expect(t.invokesTo(0)).toEqual([]);
      await t.reconnect('restarted');
      expect(direct.isOpen()).toBe(false);
      await t.open();
      await t.advance(5_000);
      expect(t.invokesTo(0).map(isSkip)).toEqual([true]);
      expect(t.executed).toEqual(['a']);
      expect(t.queue().pending.size).toBe(0);
    } finally { t.stop(); }
  });

  it.each([10, 200 * 1024])('keeps the receive buffer count exact when a placeholder replaces a request still being handled (%i bytes)', async size => {
    const t = await setup();
    try {
      let release = () => {};
      t.host().onFrame(env => env.kind === 'invoke' && !t.executed.includes('next')
        ? new Promise<void>(resolve => { release = resolve; }) : undefined);
      const result = t.call(write('a'), 'x'.repeat(size));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      const from = t.delivered();
      for (let i = 0; i < 60 && !t.invokesTo(from).length; i++) await t.advance(1_000);
      expect(t.invokesTo(from).map(isSkip)).toEqual([true]);
      release();
      await t.pump();
      const next = t.call(write('next'));
      await t.pump();
      await expect(next).resolves.toEqual({ ok: true, result: 'next' });
      expect(t.executed).toEqual(['a', 'next']);
      expect(t.received()).toMatchObject({ bufferedBytes: 0, lastDeliveredSeq: 2 });
      expect(t.queue()).toMatchObject({ pendingBytes: 0 });
    } finally { t.stop(); }
  });

  it('gives up on a peer that never confirms an answered write after the usual number of attempts', async () => {
    const t = await setup({ transportMaxRetryAttempts: 3 });
    try {
      t.loseReceipts();
      const result = t.call(write('a'));
      await t.pump();
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      const statuses: string[] = [];
      t.mac.onStatusChange(status => statuses.push(status));
      for (let i = 0; i < 60 && !statuses.length; i++) await t.advance(1_000);
      expect(statuses.length).toBeGreaterThan(0);
      expect(t.invokesTo(0).map(isSkip)).toEqual([false, true, true]);
      expect(t.executed).toEqual(['a']);
    } finally { t.stop(); }
  });

  it('keeps resending an unanswered write unchanged on the same link', async () => {
    const t = await setup();
    try {
      t.relay.dropNext((src, env) => src === 'mac' && env.kind === 'invoke');
      const result = t.call(write('a'));
      await t.pump();
      expect(t.executed).toEqual([]);
      const from = t.delivered();
      await t.advance(5_000);
      await expect(result).resolves.toEqual({ ok: true, result: 'a' });
      expect(t.invokesTo(from).map(isSkip)).toEqual([false]);
      expect(t.executed).toEqual(['a']);
    } finally { t.stop(); }
  });
});

describe('host-triggered recovery of previously reliable links', () => {
  it.each([1006, 1012])('recovers from relay close %s without replaying writes or disturbing the healthy controller', async (closeCode) => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'host');
    const phone = makeRelayClient(relay, 'phone');
    const healthy = makeRelayClient(relay, 'healthy');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executed: string[] = [];
    host.onFrame(env => {
      if (!env.src || !env.id) return;
      if (env.kind === 'link-open') host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executed.push(env.src + ':' + (env.payload as InvokePayload).channel);
        host.sendInvokeResult(env.src, env.id, { ok: true, result: 'ready' });
      }
    });
    const open = (c: DeviceLinkClient) => c.openLink('host', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
    try {
      for (const c of [host, phone, healthy]) c.start();
      await vi.advanceTimersByTimeAsync(1); await pump();
      expect(phone.needsLinkRecovery('host')).toBe(false);
      const opened = Promise.all([open(phone), open(healthy)]); await pump(); await opened;
      relay.dropNext((src, env) => src === 'host' && env.dst === 'phone' && env.kind === 'invoke-result');
      const oldWrite = phone.invoke('host', { channel: 'maker:send', args: ['synthetic'] });
      await pump();
      expect(executed.filter(x => x === 'phone:maker:send')).toHaveLength(1);
      relay.disconnect('phone', closeCode);
      const other = healthy.invoke('host', { channel: 'local-db:sessions:list', args: [] });
      await vi.advanceTimersByTimeAsync(30);
      await pump();
      await expect(other).resolves.toEqual({ ok: true, result: 'ready' });
      if (closeCode === 1012) {
        expect(phone.getStatus()).toBe('connecting');
        await vi.advanceTimersByTimeAsync(1_000);
        await pump();
      }
      expect(phone.getStatus()).toBe('online');
      expect(phone.needsLinkRecovery('host')).toBe(true);
      const send = async (channel: string) => {
        if (phone.needsLinkRecovery('host')) await open(phone);
        return phone.invoke('host', { channel, args: [] });
      };
      const listing = send('device-link:subscribe'); await pump();
      await expect(listing).resolves.toEqual({ ok: true, result: 'ready' });
      await expect(oldWrite).resolves.toEqual({ ok: true, result: 'ready' });
      expect(executed.filter(x => x === 'phone:maker:send')).toHaveLength(1);
      const input = send('remote-desktop'); await pump();
      await expect(input).resolves.toEqual({ ok: true, result: 'ready' });
      expect(executed.filter(x => x === 'phone:remote-desktop')).toHaveLength(1);
      expect(phone.needsLinkRecovery('host')).toBe(false);
      expect(host.isLinkReady('healthy')).toBe(true);
      expect(sockets.mock.calls.filter(x => x[0] === 'host')).toHaveLength(1);
      expect(sockets.mock.calls.filter(x => x[0] === 'healthy')).toHaveLength(1);
      phone.closeLink('host', 'user');
      expect(phone.needsLinkRecovery('host')).toBe(false);
    } finally {
      for (const c of [host, phone, healthy]) c.stop();
      sockets.mockRestore();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  describe('reopening a link the host lost without an offline notice', () => {
    async function reopenFixture(limits: { transportMaxRetryAttempts?: number } = {}) {
      const relay = new MemoryRelay();
      const sockets = vi.spyOn(relay, 'makeWebSocket');
      const timing = { transportRetryIntervalMs: 2000, ...limits };
      const host = makeRelayClient(relay, 'host', timing);
      const mac = makeRelayClient(relay, 'mac', timing);
      const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
      let accepting = true;
      const heldOpens: Array<() => void> = [];
      host.onFrame(env => {
        const { src, id } = env;
        if (!src || !id) return;
        if (env.kind === 'link-open') {
          const accept = () => { host.sendLinkAccept(src, id, { appVersion: '1', allowlistHash: 'hash' }); };
          if (accepting) accept(); else heldOpens.push(accept);
        }
        if (env.kind === 'invoke') host.sendInvokeResult(src, id, { ok: true, result: 'ok' });
      });
      const open = async () => {
        const opening = mac.openLink('host', { controllerName: 'Mac', protocolVersion: 1, appVersion: '1' });
        await pump();
        await opening;
      };
      const push = (bytes: number) => mac.sendPush('host', 'device-link:voice:dictionary:sync-state', { data: 'x'.repeat(bytes) });
      const dropHostUnseen = async () => {
        relay.disconnect('host');
        await vi.advanceTimersByTimeAsync(50);
        await pump();
      };
      const pushFrames = () => (relay.deliveredTo.get('host') ?? []).filter(env =>
        env.src === 'mac' && env.kind === 'push' && (env.payload as { channel?: string }).channel !== DEVICE_LINK_TRANSPORT_ACK_CHANNEL).length;
      host.start();
      mac.start();
      await vi.advanceTimersByTimeAsync(1);
      await pump();
      await open();
      return {
        relay, mac, sockets, pump, open, push, dropHostUnseen, pushFrames,
        holdOpens: () => { accepting = false; },
        releaseOpens: () => { accepting = true; for (const accept of heldOpens.splice(0)) accept(); },
        stop: () => { host.stop(); mac.stop(); sockets.mockRestore(); },
      };
    }

    it.each([
      ['a lost large push', [190 * 1024]],
      ['a lost large push behind a small one', [200, 190 * 1024]],
      ['two lost large pushes', [190 * 1024, 190 * 1024]],
    ] as const)('delivers %s before queued reads expire behind it', async (_name, sizes) => {
      vi.useFakeTimers();
      const f = await reopenFixture();
      try {
        await f.dropHostUnseen();
        const socketsBefore = f.sockets.mock.calls.length;
        for (const bytes of sizes) f.push(bytes);
        await f.open();
        const channels = ['maker:provider:list', 'maker:get-capabilities', 'maker:model-catalog:read', 'maker:remote-resources:manifest',
          'local-db:sessions:list'];
        const outcomes = Promise.all(channels.map(channel => f.mac.invoke('host', { channel, args: [] }, 12_000, { background: true })
          .then(() => 'ok', (error: DeviceLinkError) => error.code)));
        for (let second = 0; second < 13; second++) {
          await vi.advanceTimersByTimeAsync(1000);
          await f.pump();
        }
        await expect(outcomes).resolves.toEqual(channels.map(() => 'ok'));
        expect(f.sockets.mock.calls).toHaveLength(socketsBefore);
      } finally { f.stop(); vi.useRealTimers(); }
    });

    it('does not give up on the link early when no resend is left', async () => {
      vi.useFakeTimers();
      const f = await reopenFixture({ transportMaxRetryAttempts: 1 });
      try {
        await f.dropHostUnseen();
        const socketsBefore = f.sockets.mock.calls.length;
        f.push(190 * 1024);
        await f.pump();
        await f.open();
        const route = vi.spyOn(f.relay, 'route');
        await vi.advanceTimersByTimeAsync(5000);
        await f.pump();
        expect(route.mock.calls.filter(([src, , env]) => src === 'mac' && env.kind === 'link-close')).toEqual([]);
        expect(f.sockets.mock.calls).toHaveLength(socketsBefore);
        route.mockRestore();
      } finally { f.stop(); vi.useRealTimers(); }
    });

    it('confirms the reopened link before resending the lost push', async () => {
      vi.useFakeTimers();
      const f = await reopenFixture();
      try {
        await f.dropHostUnseen();
        f.push(190 * 1024);
        await f.pump();
        const route = vi.spyOn(f.relay, 'route');
        await f.open();
        await vi.advanceTimersByTimeAsync(2100);
        await f.pump();
        const channels = route.mock.calls.filter(([src, , env]) => src === 'mac' && env.kind === 'push')
          .map(([, , env]) => (env.payload as { channel?: string }).channel === DEVICE_LINK_TRANSPORT_ACK_CHANNEL ? 'confirm' : 'push');
        expect(channels[0]).toBe('confirm');
        expect(channels).toContain('push');
        route.mockRestore();
      } finally { f.stop(); vi.useRealTimers(); }
    });

    it('repairs a lost push once however often the link is reopened', async () => {
      vi.useFakeTimers();
      const f = await reopenFixture();
      try {
        await f.dropHostUnseen();
        f.push(190 * 1024);
        await f.pump();
        const written = f.pushFrames();
        expect(written).toBeGreaterThan(0);
        const dropAll = () => { for (let i = 0; i < written; i++) f.relay.dropNext((src, env) => src === 'mac' && env.kind === 'push'
          && (env.payload as { channel?: string }).channel !== DEVICE_LINK_TRANSPORT_ACK_CHANNEL); };
        const dropped = vi.spyOn(f.relay, 'route');
        const writes = () => dropped.mock.calls.filter(([src, , env]) => src === 'mac' && env.kind === 'push'
          && (env.payload as { channel?: string }).channel !== DEVICE_LINK_TRANSPORT_ACK_CHANNEL).length;
        dropAll();
        for (let i = 0; i < 5; i++) {
          await f.open();
          await vi.advanceTimersByTimeAsync(2100);
        }
        expect(writes()).toBe(written);
        dropped.mockRestore();
      } finally { f.stop(); vi.useRealTimers(); }
    });

    it.each(['delivered', 'small', 'written after the reopen'] as const)('does not resend a push that is %s', async (mode) => {
      vi.useFakeTimers();
      const f = await reopenFixture();
      try {
        const bytes = mode === 'small' ? 8 * 1024 : 190 * 1024;
        if (mode !== 'delivered') await f.dropHostUnseen();
        if (mode === 'written after the reopen') f.holdOpens();
        else f.push(bytes);
        await f.pump();
        const opening = f.open();
        if (mode === 'written after the reopen') {
          await f.pump();
          f.push(bytes);
          await f.pump();
          f.releaseOpens();
        }
        const before = f.pushFrames();
        await f.pump();
        await opening;
        await vi.advanceTimersByTimeAsync(mode === 'small' ? 500 : 5000);
        await f.pump();
        expect(before).toBeGreaterThan(0);
        expect(f.pushFrames()).toBe(before);
      } finally { f.stop(); vi.useRealTimers(); }
    });
  });

  it('clears a lost large head push and replays lost invokes immediately when recovering after relayPeerWentOffline on the same remote stream', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'host');
    const mac = makeRelayClient(relay, 'mac');
    const healthy = makeRelayClient(relay, 'healthy');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const receivedInvokes: string[] = [];
    host.onFrame(env => {
      if (!env.src || !env.id) return;
      if (env.kind === 'link-open') host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        receivedInvokes.push(`${env.src}:${(env.payload as InvokePayload).channel}`);
        host.sendInvokeResult(env.src, env.id, { ok: true, result: 'ok' });
      }
    });
    const open = (c: DeviceLinkClient) => c.openLink('host', { controllerName: 'Mac', protocolVersion: 1, appVersion: '1' });
    try {
      for (const c of [host, mac, healthy]) c.start();
      await vi.advanceTimersByTimeAsync(1);
      await pump();
      const macWs = sockets.mock.results.find((_, idx) => sockets.mock.calls[idx]?.[0] === 'mac')?.value as RelayWs;
      const opened = Promise.all([open(mac), open(healthy)]);
      await pump();
      await opened;

      macWs.push({
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: { deviceId: 'host', deviceName: 'Host', platform: 'linux', online: false, remoteControlEnabled: true, busy: false },
      });
      await pump();
      expect(mac.needsLinkRecovery('host')).toBe(true);

      macWs.push({
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: { deviceId: 'host', deviceName: 'Host', platform: 'linux', online: true, remoteControlEnabled: true, busy: false },
      });
      await pump();

      const largePush = 'x'.repeat(190 * 1024);
      relay.dropNext((src, env) => src === 'mac' && env.dst === 'host' && env.kind === 'push');
      relay.dropNext((src, env) => src === 'mac' && env.dst === 'host' && env.kind === 'push');
      mac.sendPush('host', 'device-link:voice:dictionary:sync-state', { data: largePush });
      relay.dropNext((src, env) => src === 'mac' && env.dst === 'host' && env.kind === 'invoke');
      let earlyDone = false;
      let sessionsDone = false;
      let healthyDone = false;
      const replayTiming = vi.fn();
      const earlyInvoke = mac.invoke('host', { channel: 'maker:provider:list', args: [] }, 12_000,
        { background: true, onRequestTiming: replayTiming })
        .finally(() => { earlyDone = true; });
      await pump();

      const recovered = open(mac);
      await pump();
      await recovered;
      expect(mac.needsLinkRecovery('host')).toBe(false);

      const sessionsList = mac.invoke('host', { channel: 'local-db:sessions:list', args: [] }, 12_000, { background: true })
        .finally(() => { sessionsDone = true; });
      const healthyRead = healthy.invoke('host', { channel: 'local-db:sessions:list', args: [] }, 12_000, { background: true })
        .finally(() => { healthyDone = true; });
      await vi.advanceTimersByTimeAsync(50);
      await pump();

      expect({ earlyDone, sessionsDone, healthyDone }).toEqual({
        earlyDone: true,
        sessionsDone: true,
        healthyDone: true,
      });
      await expect(earlyInvoke).resolves.toEqual({ ok: true, result: 'ok' });
      expect(replayTiming).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        outcome: 'ok', writes: 2, lastWritePath: 'relay', firstWriteToAckMs: null,
      }));
      await expect(sessionsList).resolves.toEqual({ ok: true, result: 'ok' });
      await expect(healthyRead).resolves.toEqual({ ok: true, result: 'ok' });
      expect(mac.getReliableSendQueueDepth('host')).toBe(0);
      expect(receivedInvokes).toEqual([
        'mac:maker:provider:list',
        'mac:local-db:sessions:list',
        'healthy:local-db:sessions:list',
      ]);

      const secondOpen = open(mac);
      await pump();
      await secondOpen;
      expect(mac.needsLinkRecovery('host')).toBe(false);
      expect(sockets.mock.calls.filter(x => x[0] === 'mac')).toHaveLength(1);
      expect(sockets.mock.calls.filter(x => x[0] === 'healthy')).toHaveLength(1);
    } finally {
      for (const c of [host, mac, healthy]) c.stop();
      sockets.mockRestore();
      random.mockRestore();
      vi.useRealTimers();
    }
  });
});

it.each(['socket close', 'factory refusal'])('stops automatic reconnect after device removal (%s)', async (source) => {
  let removed = source === 'factory refusal';
  const h = makeHarness({ beforeSocket: () => { if (removed) throw new DeviceLinkRegistrationRemovedError(); } });
  h.client.start();
  await tick();
  if (source === 'socket close') {
    h.current().ack();
    h.current().emit('close', 4410, 'device removed');
  }
  const initialSockets = h.sockets.length;
  expect(h.client.getStatus()).toBe('stopped');
  expect(h.client.getConnectionIssue()?.kind).toBe('device-removed');
  h.client.connectNow('foreground');
  h.client.restartConnection('token-refresh');
  await tick(50);
  expect(h.sockets).toHaveLength(initialSockets);
  removed = false;
  h.client.start();
  await tick();
  expect(h.sockets).toHaveLength(initialSockets + 1);
  h.current().ack();
  expect(h.client.getStatus()).toBe('online');
  expect(h.client.getConnectionIssue()).toBeNull();
  h.client.stop();
});

it.each([
  { label: 'no server deadline', retryAfterMs: null, earliestMs: 0, rollbackMs: 0 },
  { label: 'Retry-After 60s', retryAfterMs: 60_000, earliestMs: 60_000, rollbackMs: 0 },
  { label: 'Retry-After beyond the cap', retryAfterMs: 2 * 60 * 60_000, earliestMs: SERVER_RETRY_MAX_WAIT_MS, rollbackMs: 0 },
  { label: 'Retry-After 60s, clock rolled back 1h', retryAfterMs: 60_000, earliestMs: 60_000, rollbackMs: 60 * 60_000 },
])('does not call the socket factory before a server retry deadline ($label)', async ({ retryAfterMs, earliestMs, rollbackMs }) => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.9999);
  let attempts = 0;
  const h = makeHarness({
    timing: { reconnectBaseMs: 1_000, reconnectMaxMs: 30_000, pingIntervalMs: 60 * 60_000 },
    beforeSocket: () => {
      attempts++;
      if (attempts > 1) return;
      throw Object.assign(new Error('TOO_MANY_REQUESTS'), {
        status: 429,
        retryAt: retryAfterMs === null ? undefined : Date.now() + retryAfterMs,
      });
    },
  });
  try {
    h.client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    if (rollbackMs > 0) vi.setSystemTime(Date.now() - rollbackMs);
    if (earliestMs > 0) {
      await vi.advanceTimersByTimeAsync(earliestMs - 1_000);
      h.client.connectNow('foreground', { overrideCongestionCooldown: true });
      h.client.restartConnection('system-resume');
      h.client.stop();
      h.client.start();
      await vi.advanceTimersByTimeAsync(500);
      expect(attempts).toBe(1);
      expect(h.client.getStatus()).toBe('connecting');
      await vi.advanceTimersByTimeAsync(600);
      expect(attempts).toBe(1);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempts).toBe(2);
    h.current().ack();
    expect(h.client.getStatus()).toBe('online');
  } finally {
    h.client.stop();
    random.mockRestore();
    vi.useRealTimers();
  }
});

function connectDirect(
  left: { id: string; client: DeviceLinkClient },
  right: { id: string; client: DeviceLinkClient },
) {
  const drop = { toLeft: false, toRight: false };
  const failSend = { left: false, right: false };
  const buffered = { left: 0, right: 0 };
  const frames = { toLeft: [] as Envelope[], toRight: [] as Envelope[] };
  const closeReasons: string[] = [];
  let open = true;
  const handles: { left?: DeviceLinkDirectPathHandle; right?: DeviceLinkDirectPathHandle } = {};
  const channel = (from: 'left' | 'right'): DeviceLinkDirectChannel => {
    const direction = from === 'left' ? 'toRight' : 'toLeft';
    const target = from === 'left' ? 'right' : 'left';
    return {
      get bufferedAmount() { return buffered[from]; },
      send(text) {
        if (!open || failSend[from]) throw new Error('direct channel unavailable');
        frames[direction].push(JSON.parse(text) as Envelope);
        if (!drop[direction]) setTimeout(() => handles[target]?.receive(text), 0);
      },
      close(reason) {
        closeReasons.push(reason);
        if (!open) return;
        open = false;
        setTimeout(() => { handles.left?.closed(); handles.right?.closed(); }, 0);
      },
    };
  };
  handles.left = left.client.attachDirectPath(right.id, channel('left'));
  handles.right = right.client.attachDirectPath(left.id, channel('right'));
  return { drop, failSend, buffered, frames, closeReasons, handles, isOpen: () => open };
}

const reliableKinds = (envs: readonly Envelope[] | undefined, kind: Envelope['kind'], src?: string): number =>
  (envs ?? []).filter(env => env.kind === kind && parseTransportPayload(env.payload) && (!src || env.src === src)).length;

class MemoryDirectRuntime {
  readonly sessions = new Map<string, Array<{ events: DirectRuntimeEvents; closed: boolean; drop: boolean }>>();
  frames = 0;
  createRuntime(options?: Parameters<typeof createDirectRuntimeBridge>[0]): DirectRuntime {
    const native: DirectRuntime = { create: (id, events) => {
      const row = { events, closed: false, drop: false };
      const pair = this.sessions.get(id) ?? [];
      this.sessions.set(id, pair);
      pair.push(row);
      return {
        offer: async () => id, accept: async () => id,
        answer: async () => { queueMicrotask(() => pair.forEach(p => { if (!p.closed) p.events.open(); })); },
        send: (text) => {
          if (row.closed) throw new Error('closed');
          this.frames++;
          const other = pair.find(p => p !== row);
          if (!row.drop && other && !other.closed) setTimeout(() => other.events.message(text), 0);
        },
        bufferedAmount: 0,
        close: () => pair.forEach(p => { if (!p.closed) { p.closed = true; p.events.closed(); } }),
      };
    } };
    const bridge = createDirectRuntimeBridge(options);
    const host = createDirectRuntimeHost(native, event => bridge.receive(event));
    const detach = bridge.attach(command => { void host.command(command); });
    return { ...bridge.runtime, suspend: () => { detach(); host.dispose(); } };
  }
}

describe('automatic LAN connection through platform bridges', () => {
  it.each(['network', 'urgent-network', 'peer-timeout'] as const)(
    'keeps direct recovery scoped for %s', async hint => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.999999);
      const relay = new MemoryRelay();
      const create = vi.fn(() => { throw new Error('unavailable RTC'); });
      const timing = { pingIntervalMs: 1000, pongMissLimit: 1000 };
      const controller = makeRelayClient(relay, 'a-controller', timing,
        { directRuntime: { create }, isPeerBusy: () => true });
      const host = makeRelayClient(relay, 'z-host', timing, { directRuntime: { create } });
      const sockets = vi.spyOn(relay, 'makeWebSocket');
      const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
      host.onFrame(env => {
        if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      });
      try {
        controller.start(); host.start(); await pump();
        const opening = controller.openLink('z-host', { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
        await vi.advanceTimersByTimeAsync(35_000);
        expect(create).toHaveBeenCalledTimes(4);
        const socketCount = sockets.mock.calls.length;
        if (hint === 'peer-timeout') expect(controller.confirmRelayForPeerTimeout()).toBe(false);
        else controller.notifyNetworkChanged({ urgent: hint === 'urgent-network' });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(create).toHaveBeenCalledTimes(hint === 'peer-timeout' ? 4 : 5);
        expect(sockets).toHaveBeenCalledTimes(socketCount);
        expect(controller.isLinkReady('z-host')).toBe(true);
      } finally {
        controller.stop(); host.stop(); vi.restoreAllMocks(); vi.useRealTimers();
      }
    },
  );

  it('serves a full peer over relay then upgrades it when a slot is released, with anonymous reasons', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    let reportCapacity!: (line: string) => void;
    const capacityDiagnostic = new Promise<string>(resolve => { reportCapacity = resolve; });
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'a-host', undefined, { directRuntime: rtc.createRuntime({ maxPeers: 1 }),
      logger: { debug() {}, info: (...args) => {
        const line = args.join(' ');
        if (line.includes('reason=capacity-full')) reportCapacity(line);
      }, warn() {}, error() {} } });
    const first = makeRelayClient(relay, 'b-first', undefined, { directRuntime: rtc.createRuntime() });
    const second = makeRelayClient(relay, 'c-second', undefined, { directRuntime: rtc.createRuntime() });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let executions = 0;
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') { executions++; host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'fixture-result' }); }
    });
    try {
      host.start(); first.start(); second.start(); await pump();
      for (const client of [first, second]) {
        const opening = client.openLink('a-host', { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
      }
      expect(first.getPeerPath('a-host')).toBe('direct');
      expect(second.getPeerPath('a-host')).toBe('relay');
      const result = second.invoke('a-host', { channel: 'maker:remote-agent:v1', args: ['fixture'] });
      await pump(); expect(await result).toEqual({ ok: true, result: 'fixture-result' });
      const socketCount = sockets.mock.calls.length;
      host.closeLink('b-first', 'user', 'inbound'); await pump();
      expect(second.getPeerPath('a-host')).toBe('direct');
      expect(second.isLinkReady('a-host')).toBe(true);
      expect(sockets).toHaveBeenCalledTimes(socketCount);
      expect(executions).toBe(1);
      const diagnostic = await capacityDiagnostic;
      expect(diagnostic).toMatch(/peerHash=[0-9a-f]{16} kind=device active=1 limit=1 queued=1/);
      expect(diagnostic).not.toContain('c-second');
    } finally { host.stop(); first.stop(); second.stop(); vi.useRealTimers(); }
  });
  const wireDirectHost = (client: ReturnType<typeof makeRelayClient>, result: string) => client.onFrame(env => {
    if (env.kind === 'link-open') client.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
    if (env.kind === 'invoke') client.sendInvokeResult(env.src!, env.id!, { ok: true, result });
  });

  it('protects an offline-retained direct path from a shared-pool waiter until its original grace expires', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const shared = rtc.createRuntime({ maxPeers: 1 });
    const offlineTiming = { reconnectBaseMs: 1_000_000_000, reconnectMaxMs: 1_000_000_000,
      pingIntervalMs: 1_000_000_000, requestTimeoutMs: 2_000 };
    const a = makeRelayClient(relay, 'a-main', offlineTiming, { directRuntime: shared, retainDirectPathsOnRelayLoss: true });
    const b = makeRelayClient(relay, 'b-cross', undefined, { directRuntime: shared, retainDirectPathsOnRelayLoss: true,
      isPeerBusy: peer => peer === 'host-2' });
    const h1 = makeRelayClient(relay, 'host-1', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const h2 = makeRelayClient(relay, 'host-2', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const advance = async (ms: number) => {
      for (let remaining = ms; remaining > 0; remaining -= 30_000) {
        await vi.advanceTimersByTimeAsync(Math.min(remaining, 30_000)); await pump();
      }
    };
    const pushes: Envelope[] = [];
    a.onFrame(env => { if (env.kind === 'push') pushes.push(env); });
    const off1 = wireDirectHost(h1, 'h1-result'), off2 = wireDirectHost(h2, 'h2-result');
    try {
      for (const client of [a, b, h1, h2]) client.start(); await pump();
      const open = (client: ReturnType<typeof makeRelayClient>, peer: string) => client.openLink(peer,
        { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
      const oa = open(a, 'host-1'); await pump(); await oa;
      const ob = open(b, 'host-2'); await pump(); await ob;
      expect(a.getPeerPath('host-1')).toBe('direct');
      expect(b.getPeerPath('host-2')).toBe('relay');
      relay.disconnect('a-main'); await pump();
      expect(a.hasOfflineDirectPath('host-1')).toBe(true);
      await advance(5 * 60_000);
      expect(a.getStatus()).not.toBe('online');
      expect(a.hasOfflineDirectPath('host-1')).toBe(true);
      expect(a.getPeerPath('host-1')).toBe('direct');
      expect(b.getPeerPath('host-2')).toBe('relay');
      const result = a.invoke('host-1', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] });
      await pump(); await expect(result).resolves.toEqual({ ok: true, result: 'h1-result' });
      h1.sendPush('a-main', 'maker:event', { retained: true }); await pump();
      expect(pushes).toHaveLength(1);
      await advance(25 * 60_000);
      expect(a.hasOfflineDirectPath('host-1')).toBe(false);
      expect(a.getPeerPath('host-1')).toBe('relay');
      expect(b.getPeerPath('host-2')).toBe('direct');
      await advance(5 * 60_000);
      expect(a.hasOfflineDirectPath('host-1')).toBe(false);
    } finally {
      off1(); off2(); for (const client of [a, b, h1, h2]) client.stop(); vi.useRealTimers();
    }
  });

  it('releases the offline-retained protection once relay signaling recovers', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const shared = rtc.createRuntime({ maxPeers: 1 });
    const offlineTiming = { reconnectBaseMs: 1_000_000_000, reconnectMaxMs: 1_000_000_000,
      pingIntervalMs: 1_000_000_000, requestTimeoutMs: 2_000 };
    const a = makeRelayClient(relay, 'a-main', offlineTiming, { directRuntime: shared, retainDirectPathsOnRelayLoss: true });
    const b = makeRelayClient(relay, 'b-cross', undefined, { directRuntime: shared, retainDirectPathsOnRelayLoss: true,
      isPeerBusy: peer => peer === 'host-2' });
    const h1 = makeRelayClient(relay, 'host-1', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const h2 = makeRelayClient(relay, 'host-2', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const off1 = wireDirectHost(h1, 'h1-result'), off2 = wireDirectHost(h2, 'h2-result');
    try {
      for (const client of [a, b, h1, h2]) client.start(); await pump();
      const open = (client: ReturnType<typeof makeRelayClient>, peer: string) => client.openLink(peer,
        { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
      const oa = open(a, 'host-1'); await pump(); await oa;
      const ob = open(b, 'host-2'); await pump(); await ob;
      relay.disconnect('a-main'); await pump();
      await vi.advanceTimersByTimeAsync(5 * 60_000); await pump();
      expect(a.getPeerPath('host-1')).toBe('direct');
      a.connectNow('test-relay-recovery'); await pump();
      expect(a.getStatus()).toBe('online');
      await vi.advanceTimersByTimeAsync(60_000); await pump();
      expect(b.getPeerPath('host-2')).toBe('direct');
      expect(a.getPeerPath('host-1')).toBe('relay');
    } finally {
      off1(); off2(); for (const client of [a, b, h1, h2]) client.stop(); vi.useRealTimers();
    }
  });

  it('still yields an online idle path to a shared-pool waiter', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const shared = rtc.createRuntime({ maxPeers: 1 });
    const offlineTiming = { reconnectBaseMs: 1_000_000_000, reconnectMaxMs: 1_000_000_000,
      pingIntervalMs: 1_000_000_000, requestTimeoutMs: 2_000 };
    const a = makeRelayClient(relay, 'a-main', offlineTiming, { directRuntime: shared, retainDirectPathsOnRelayLoss: true });
    const b = makeRelayClient(relay, 'b-cross', undefined, { directRuntime: shared, retainDirectPathsOnRelayLoss: true,
      isPeerBusy: peer => peer === 'host-2' });
    const h1 = makeRelayClient(relay, 'host-1', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const h2 = makeRelayClient(relay, 'host-2', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const off1 = wireDirectHost(h1, 'h1-result'), off2 = wireDirectHost(h2, 'h2-result');
    try {
      for (const client of [a, b, h1, h2]) client.start(); await pump();
      const open = (client: ReturnType<typeof makeRelayClient>, peer: string) => client.openLink(peer,
        { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
      const oa = open(a, 'host-1'); await pump(); await oa;
      const ob = open(b, 'host-2'); await pump(); await ob;
      await vi.advanceTimersByTimeAsync(5 * 60_000); await pump();
      expect(b.getPeerPath('host-2')).toBe('direct');
     expect(a.getPeerPath('host-1')).toBe('relay');
   } finally {
     off1(); off2(); for (const client of [a, b, h1, h2]) client.stop(); vi.useRealTimers();
   }
 });

  it('protects a locally offline provider-share lease from a shared-pool waiter', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const shared = rtc.createRuntime({ maxPeers: 1 });
    const offlineTiming = { reconnectBaseMs: 1_000_000_000, reconnectMaxMs: 1_000_000_000,
      pingIntervalMs: 1_000_000_000, requestTimeoutMs: 2_000 };
    const a = makeRelayClient(relay, 'a-share', offlineTiming, { directRuntime: shared, retainDirectPathsOnRelayLoss: true });
    const b = makeRelayClient(relay, 'b-cross', undefined, { directRuntime: shared, isPeerBusy: peer => peer === 'host-2' });
    const h1 = makeRelayClient(relay, 'host-1', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const h2 = makeRelayClient(relay, 'host-2', undefined, { directRuntime: rtc.createRuntime() });
    const hostPeer = providerShareHostPeer('share-lease', 'host-1');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const advance = async (ms: number) => {
      for (let remaining = ms; remaining > 0; remaining -= 30_000) {
        await vi.advanceTimersByTimeAsync(Math.min(remaining, 30_000)); await pump();
      }
    };
    const off1 = wireDirectHost(h1, 'h1-result'), off2 = wireDirectHost(h2, 'h2-result');
    try {
      for (const client of [a, b, h1, h2]) client.start(); await pump();
      const oa = a.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await oa;
      const ob = b.openLink('host-2', { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
      await pump(); await ob;
      expect(a.getPeerPath(hostPeer)).toBe('direct');
      expect(b.getPeerPath('host-2')).toBe('relay');
      relay.disconnect('a-share'); await pump();
      expect(a.hasOfflineDirectPath(hostPeer)).toBe(true);
      await advance(5 * 60_000);
      expect(a.hasOfflineDirectPath(hostPeer)).toBe(true);
      expect(b.getPeerPath('host-2')).toBe('relay');
      const result = a.invoke(hostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] });
      await pump(); await expect(result).resolves.toEqual({ ok: true, result: 'h1-result' });
      await advance(25 * 60_000);
      expect(a.hasOfflineDirectPath(hostPeer)).toBe(false);
      expect(b.getPeerPath('host-2')).toBe('direct');
    } finally {
      off1(); off2(); for (const client of [a, b, h1, h2]) client.stop(); vi.useRealTimers();
    }
  });

  it('does not pin an online provider-share lease against a shared-pool waiter', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const shared = rtc.createRuntime({ maxPeers: 1 });
    const a = makeRelayClient(relay, 'a-share', undefined, { directRuntime: shared, retainDirectPathsOnRelayLoss: true });
    const b = makeRelayClient(relay, 'b-cross', undefined, { directRuntime: shared, isPeerBusy: peer => peer === 'host-2' });
    const h1 = makeRelayClient(relay, 'host-1', undefined, { directRuntime: rtc.createRuntime() });
    const h2 = makeRelayClient(relay, 'host-2', undefined, { directRuntime: rtc.createRuntime() });
    const hostPeer = providerShareHostPeer('share-lease', 'host-1');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const off1 = wireDirectHost(h1, 'h1-result'), off2 = wireDirectHost(h2, 'h2-result');
    try {
      for (const client of [a, b, h1, h2]) client.start(); await pump();
      const oa = a.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await oa;
      const ob = b.openLink('host-2', { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' });
      await pump(); await ob;
      await vi.advanceTimersByTimeAsync(15_000); await pump();
      expect(b.getPeerPath('host-2')).toBe('direct');
      expect(a.getPeerPath(hostPeer)).toBe('relay');
    } finally {
      off1(); off2(); for (const client of [a, b, h1, h2]) client.stop(); vi.useRealTimers();
    }
  });

  it('does not let provider-share catalog traffic pin or wake direct slots against an active remote-agent guest', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const host = makeRelayClient(relay, 'm-host', undefined, { directRuntime: rtc.createRuntime({ maxPeers: 1 }) });
    const catalogGuest = makeRelayClient(relay, 'a-catalog', undefined, { directRuntime: rtc.createRuntime() });
    const activeGuest = makeRelayClient(relay, 'z-active', undefined, { directRuntime: rtc.createRuntime() });
    const catalogHostPeer = providerShareHostPeer('share-1', 'm-host');
    const activeHostPeer = providerShareHostPeer('share-2', 'm-host');
    const catalogGuestPeer = providerShareGuestPeer('share-1', 'member', 'a-catalog');
    const activeGuestPeer = providerShareGuestPeer('share-2', 'member', 'z-active');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let holdCatalogReply = false;
    let delayedReply: (() => void) | null = null;
    const off = host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        if (holdCatalogReply && env.src === catalogGuestPeer) {
          delayedReply = () => host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'late-ok' });
          return;
        }
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' });
      }
    });
    try {
      for (const client of [host, catalogGuest, activeGuest]) client.start();
      await pump();
      const o1 = catalogGuest.openLink(catalogHostPeer, { controllerName: 'Catalog', protocolVersion: 1, appVersion: '1' });
      await pump(); await o1;
      expect(catalogGuest.getPeerPath(catalogHostPeer)).toBe('direct');
      expect(host.getPeerPath(catalogGuestPeer)).toBe('direct');

      await vi.advanceTimersByTimeAsync(10_000);
      await pump();
      const listRes = catalogGuest.invoke(catalogHostPeer, { channel: 'maker:provider:list', args: [] });
      const capRes = catalogGuest.invoke(catalogHostPeer, { channel: 'maker:get-capabilities', args: ['claude-code'] });
      host.sendPush(catalogGuestPeer, 'maker:provider:changed', { revision: 2 });
      await pump();
      await expect(listRes).resolves.toEqual({ ok: true, result: 'ok' });
      await expect(capRes).resolves.toEqual({ ok: true, result: 'ok' });

      await vi.advanceTimersByTimeAsync(6_000);
      const o2 = activeGuest.openLink(activeHostPeer, { controllerName: 'Active', protocolVersion: 1, appVersion: '1' });
      await pump(); await o2;
      const runRes = activeGuest.invoke(activeHostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'open' }] });
      await pump();
      await expect(runRes).resolves.toEqual({ ok: true, result: 'ok' });
      expect(activeGuest.getPeerPath(activeHostPeer)).toBe('direct');
      expect(host.getPeerPath(activeGuestPeer)).toBe('direct');
      expect(catalogGuest.getPeerPath(catalogHostPeer)).toBe('relay');
      expect(host.getPeerPath(catalogGuestPeer)).toBe('relay');

      const relayedBefore = reliableKinds(relay.deliveredTo.get('m-host'), 'invoke', activeGuestPeer);
      const listAfter = catalogGuest.invoke(catalogHostPeer, { channel: 'maker:provider:list', args: [] });
      const pollAfter = activeGuest.invoke(activeHostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
      await pump();
      await expect(listAfter).resolves.toEqual({ ok: true, result: 'ok' });
      await expect(pollAfter).resolves.toEqual({ ok: true, result: 'ok' });
      expect(catalogGuest.getPeerPath(catalogHostPeer)).toBe('relay');
      expect(activeGuest.getPeerPath(activeHostPeer)).toBe('direct');
      expect(reliableKinds(relay.deliveredTo.get('m-host'), 'invoke', activeGuestPeer)).toBe(relayedBefore);

      activeGuest.closeLink(activeHostPeer, 'user');
      await pump();
      holdCatalogReply = true;
      const timedOut = catalogGuest.invoke(catalogHostPeer, { channel: 'maker:provider:list', args: [] }, 500);
      const timedOutRejection = expect(timedOut).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      await pump();
      await vi.advanceTimersByTimeAsync(500);
      await timedOutRejection;
      expect(delayedReply).not.toBeNull();
      delayedReply!();
      await pump();
      expect(catalogGuest.getPeerPath(catalogHostPeer)).toBe('relay');
      expect(host.getPeerPath(catalogGuestPeer)).toBe('relay');
    } finally {
      off(); for (const client of [host, catalogGuest, activeGuest]) client.stop(); vi.useRealTimers();
    }
  });

  it.each(['success', 'retry-after-lost-accept'] as const)(
    'extends a provider-share lease without replacing its established WebRTC session: %s', async mode => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'desktop', undefined, { directRuntime: rtc.createRuntime() });
    const guest = makeRelayClient(relay, 'viewer', undefined, { directRuntime: rtc.createRuntime() });
    const hostPeer = providerShareHostPeer('share', 'desktop');
    const guestPeer = providerShareGuestPeer('share', 'member', 'viewer');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const advance = async (ms: number) => {
      for (let remaining = ms; remaining > 0; remaining -= 30_000) {
        await vi.advanceTimersByTimeAsync(Math.min(remaining, 30_000));
        await pump();
      }
    };
    let executions = 0;
    const changes: string[] = [];
    guest.onPeerPathChanged(change => changes.push(change.path));
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions++;
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'renewed direct result' });
      }
    });
    try {
      host.start(); guest.start(); await pump();
      const opening = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      expect(guest.getPeerPath(hostPeer)).toBe('direct');
      const originalSessions = [...rtc.sessions.entries()];
      expect(originalSessions).toHaveLength(1);
      await advance(20 * 60_000);
      if (mode === 'retry-after-lost-accept') {
        relay.dropNext((sender, env) => sender === 'desktop' && env.kind === 'link-accept');
        const rejected = expect(guest.openLink(hostPeer, {
          controllerName: 'Guest', protocolVersion: 1, appVersion: '1',
        })).rejects.toThrow();
        await pump();
        await advance(2_100);
        await rejected;
        expect(guest.getPeerPath(hostPeer)).toBe('direct');
        expect(host.getPeerPath(guestPeer)).toBe('direct');
        expect(originalSessions[0]![1].every(session => !session.closed)).toBe(true);
      }
      const renewal = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await renewal;
      await advance(11 * 60_000);
      expect(guest.getPeerPath(hostPeer)).toBe('direct');
      expect(host.getPeerPath(guestPeer)).toBe('direct');
      expect([...rtc.sessions.entries()]).toEqual(originalSessions);
      expect(originalSessions[0]![1].every(session => !session.closed)).toBe(true);
      expect(changes).toEqual(['direct']);
      expect(sockets).toHaveBeenCalledTimes(2);
      const relayed = reliableKinds(relay.deliveredTo.get('desktop'), 'invoke');
      const result = guest.invoke(hostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'task' }] });
      await pump();
      expect(await result).toEqual({ ok: true, result: 'renewed direct result' });
      expect(executions).toBe(1);
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke')).toBe(relayed);
      await advance(20 * 60_000);
      expect(guest.getPeerPath(hostPeer)).toBe('relay');
      expect(host.getPeerPath(guestPeer)).toBe('relay');
      expect(sockets).toHaveBeenCalledTimes(2);
    } finally { host.stop(); guest.stop(); vi.useRealTimers(); }
  });

  it('keeps an authorized provider share working over WebRTC during a relay restart', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const host = makeRelayClient(relay, 'desktop', { requestTimeoutMs: 5_000 }, { directRuntime: rtc.createRuntime() });
    const guest = makeRelayClient(relay, 'viewer', { requestTimeoutMs: 5_000 }, { directRuntime: rtc.createRuntime() });
    const hostPeer = providerShareHostPeer('share', 'desktop');
    const guestPeer = providerShareGuestPeer('share', 'member', 'viewer');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let executions = 0;
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions++;
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'direct result' });
      }
    });
    try {
      host.start(); guest.start(); await pump();
      const opening = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      expect(guest.getPeerPath(hostPeer)).toBe('direct');
      expect(host.getPeerPath(guestPeer)).toBe('direct');
      const relayedInvokes = reliableKinds(relay.deliveredTo.get('desktop'), 'invoke');
      relay.disconnect('desktop'); relay.disconnect('viewer');
      expect(guest.getStatus()).not.toBe('online');
      expect(host.getStatus()).not.toBe('online');
      const result = guest.invoke(hostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'task' }] });
      await pump();
      expect(await result).toEqual({ ok: true, result: 'direct result' });
      expect(executions).toBe(1);
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke')).toBe(relayedInvokes);
      host.closeLink(guestPeer, 'revoked', 'inbound');
      expect(host.getPeerPath(guestPeer)).toBe('relay');
    } finally { host.stop(); guest.stop(); vi.useRealTimers(); }
  });
  it.each(['old-relay', 'mixed-relay'] as const)(
    'keeps provider-share invokes on the reliable relay when signaling meets a %s', async mode => {
      vi.useFakeTimers();
      const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
      relay.providerShareDirectSignalEnabled = mode === 'mixed-relay';
      relay.rejectGuestProviderShareDirectSignals = true;
      const host = makeRelayClient(relay, 'desktop', undefined, { directRuntime: rtc.createRuntime() });
      const guest = makeRelayClient(relay, 'viewer', undefined, { directRuntime: rtc.createRuntime() });
      const hostPeer = providerShareHostPeer('share', 'desktop');
      const guestPeer = providerShareGuestPeer('share', 'member', 'viewer');
      const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
      let executions = 0;
      const guestRouteChanges: string[] = [];
      guest.onPeerRouteStateChanged(change => guestRouteChanges.push(change.state));
      host.onFrame(env => {
        if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke') {
          executions++;
          host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'relay result' });
        }
      });
      try {
        host.start(); guest.start(); await pump();
        const opening = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
        expect(guest.getPeerPath(hostPeer)).toBe('relay');
        expect(host.getPeerPath(guestPeer)).toBe('relay');
        expect(guest.isLinkReady(hostPeer)).toBe(true);
        expect(host.isLinkReady(guestPeer)).toBe(true);
        expect(guestRouteChanges).not.toContain('offline');
        expect(relay.rejectedDirectSignals.length).toBe(mode === 'mixed-relay' ? 1 : 0);
        if (mode === 'mixed-relay') {
          expect(relay.rejectedDirectSignals[0]?.id).toEqual(expect.any(String));
          expect(guest.getStatus()).toBe('online');
        } else {
          expect([...relay.deliveredTo.values()].flat().some(env => env.kind === 'push'
            && (env.payload as { channel?: string } | undefined)?.channel === DIRECT_LINK_SIGNAL)).toBe(false);
        }
        const result = guest.invoke(hostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'task' }] });
        await pump();
        expect(await result).toEqual({ ok: true, result: 'relay result' });
        expect(executions).toBe(1);
        expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke')).toBe(1);
      } finally { host.stop(); guest.stop(); vi.useRealTimers(); }
    },
  );

  it('keeps an established provider-share WebRTC path after reconnecting to an old relay', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const host = makeRelayClient(relay, 'desktop', undefined, { directRuntime: rtc.createRuntime() });
    const guest = makeRelayClient(relay, 'viewer', undefined, { directRuntime: rtc.createRuntime() });
    const hostPeer = providerShareHostPeer('share', 'desktop');
    const guestPeer = providerShareGuestPeer('share', 'member', 'viewer');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let executions = 0;
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions++;
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'still direct' });
      }
    });
    try {
      host.start(); guest.start(); await pump();
      const opening = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      expect(guest.getPeerPath(hostPeer)).toBe('direct');
      relay.providerShareDirectSignalEnabled = false;
      relay.disconnect('desktop'); relay.disconnect('viewer');
      for (let n = 0; n < 10 && (host.getStatus() !== 'online' || guest.getStatus() !== 'online'); n++) {
        await vi.advanceTimersByTimeAsync(20); await pump();
      }
      expect(host.getStatus()).toBe('online');
      expect(guest.getStatus()).toBe('online');
      expect(guest.hasServerCapability(PROVIDER_SHARE_DIRECT_SIGNAL_CAPABILITY)).toBe(false);
      expect(guest.getPeerPath(hostPeer)).toBe('direct');
      expect(host.getPeerPath(guestPeer)).toBe('direct');
      const relayedInvokes = reliableKinds(relay.deliveredTo.get('desktop'), 'invoke');
      const result = guest.invoke(hostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'task' }] });
      await pump();
      expect(await result).toEqual({ ok: true, result: 'still direct' });
      expect(executions).toBe(1);
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke')).toBe(relayedInvokes);
    } finally { host.stop(); guest.stop(); vi.useRealTimers(); }
  });
  it.each(['both', 'old-host', 'old-viewer', 'unavailable'] as const)('negotiates automatically and keeps %s compatible', async mode => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), rtc = new MemoryDirectRuntime();
    const unavailable: DirectRuntime = { create: () => { throw new Error('native not ready'); } };
    const host = makeRelayClient(relay, 'desktop', undefined,
      mode === 'old-host' ? {} : { directRuntime: mode === 'unavailable' ? unavailable : rtc.createRuntime() });
    const viewer = makeRelayClient(relay, 'viewer', undefined,
      mode === 'old-viewer' ? {} : { directRuntime: rtc.createRuntime() });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let executions = 0;
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') { executions++; host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'remote-provider-result' }); }
    });
    try {
      host.start(); viewer.start(); await pump();
      const opening = viewer.openLink('desktop', { controllerName: 'Phone', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      expect(viewer.getPeerPath('desktop')).toBe(mode === 'both' ? 'direct' : 'relay');
      const before = reliableKinds(relay.deliveredTo.get('desktop'), 'invoke');
      const result = viewer.invoke('desktop', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'one' }] });
      await pump(); expect(await result).toEqual({ ok: true, result: 'remote-provider-result' });
      expect(executions).toBe(1);
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke') - before).toBe(mode === 'both' ? 0 : 1);
    } finally { host.stop(); viewer.stop(); vi.useRealTimers(); }
  });

  it.each(['close', 'silent-result'] as const)('falls back after %s without executing twice or disturbing a second controller', async failure => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), rtc = new MemoryDirectRuntime();
    const options = { requestTimeoutMs: 30_000, transportRetryIntervalMs: 500 };
    const host = makeRelayClient(relay, 'desktop', options, { directRuntime: rtc.createRuntime() });
    const a = makeRelayClient(relay, 'viewer-a', options, { directRuntime: rtc.createRuntime() });
    const b = makeRelayClient(relay, 'viewer-b', options, { directRuntime: rtc.createRuntime() });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') { executions.push(env.src!); host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'done' }); }
    });
    try {
      host.start(); a.start(); b.start(); await pump();
      for (const viewer of [a, b]) {
        const opening = viewer.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
      }
      expect(a.getPeerPath('desktop')).toBe('direct'); expect(b.getPeerPath('desktop')).toBe('direct');
      const first = [...rtc.sessions.values()][0];
      if (failure === 'close') first[0].events.closed(); else first[0].drop = true;
      const result = a.invoke('desktop', { channel: 'maker:remote-agent:v1', args: [{ op: 'send' }] });
      const other = b.invoke('desktop', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
      await pump();
      for (let n = 0; n < 5 && a.getPeerPath('desktop') !== 'relay'; n++) {
        await vi.advanceTimersByTimeAsync(500); await pump();
      }
      await pump();
      expect(await result).toEqual({ ok: true, result: 'done' });
      expect(await other).toEqual({ ok: true, result: 'done' });
      expect(executions.sort()).toEqual(['viewer-a', 'viewer-b']);
      expect(a.getPeerPath('desktop')).toBe('relay'); expect(b.getPeerPath('desktop')).toBe('direct');
      expect(host.getStatus()).toBe('online');
      a.closeLink('desktop', 'user'); await pump();
      await vi.advanceTimersByTimeAsync(65_000); await pump();
      expect(a.getPeerPath('desktop')).toBe('relay');
      expect([...rtc.sessions.values()][0].every(p => p.closed)).toBe(true);
    } finally { host.stop(); a.stop(); b.stop(); vi.useRealTimers(); }
  });
});

describe('直连优先、中继兜底(Device Link direct path)', () => {
  it('链路快照反映路径、就绪、往返与业务收发,关链后消失', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 1_000_000, transportRetryIntervalMs: 1_000 } });
    const internals = h.client as unknown as { monotonicNow(): number };
    const realNow = internals.monotonicNow.bind(h.client);
    let offset = 0;
    internals.monotonicNow = () => realNow() + offset;
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      expect(h.client.getPeerLinkSnapshots()).toEqual([]);
      const opening = establishInboundReliableLink(h, 'peer-stream');
      await vi.advanceTimersByTimeAsync(0); await opening;
      expect(h.client.getPeerLinkSnapshots()).toEqual([
        { deviceId: 'dev-b', path: 'relay', rttMs: null, open: true, sentAgoMs: null, receivedAgoMs: null },
      ]);
      h.client.sendInvokeResult('dev-b', 'r1', { ok: true, result: 1 });
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      const meta = parseTransportPayload(ws.sent.find((env) => env.kind === 'invoke-result')!.payload)!.meta;
      ws.push({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId: meta.streamId, ackSeq: meta.seq } },
      });
      await vi.advanceTimersByTimeAsync(0);
      offset += 40;
      const acked = h.client.getPeerLinkSnapshots()[0];
      expect(acked.rttMs).not.toBeNull();
      expect(acked.rttMs).toBeGreaterThanOrEqual(0);
      expect(acked.sentAgoMs).toBeGreaterThanOrEqual(40);
      expect(acked.receivedAgoMs).toBeNull();
      const splitFrames = encodeReliableFrames({
        v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: 'maker:event', payload: { text: 'x'.repeat(300_000) } },
      }, 'peer-stream', 1);
      expect(splitFrames.length).toBeGreaterThan(1);
      ws.push(splitFrames[0]);
      await vi.advanceTimersByTimeAsync(0);
      offset += 10;
      const assembling = h.client.getPeerLinkSnapshots()[0];
      expect(assembling.receivedAgoMs).toBeGreaterThanOrEqual(10);
      for (const frame of splitFrames.slice(1)) ws.push(frame);
      await vi.advanceTimersByTimeAsync(0);
      offset += 25;
      const received = h.client.getPeerLinkSnapshots()[0];
      expect(received.receivedAgoMs).toBeGreaterThanOrEqual(25);
      expect(received.receivedAgoMs).toBeLessThan(received.sentAgoMs!);
      h.client.attachDirectPath('dev-b', { send() {}, close() {} });
      expect(h.client.getPeerLinkSnapshots()[0]).toMatchObject({ deviceId: 'dev-b', path: 'direct', open: true });
      h.client.closeLink('dev-b', 'user');
      expect(h.client.getPeerLinkSnapshots()).toEqual([]);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('records migrated pending paths before replaying a partially written direct head over relay', async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const h = makeHarness({ logger: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() }, timing: { pingIntervalMs: 1_000_000, transportRetryIntervalMs: 1_000 } });
    try {
      h.client.start(); await vi.advanceTimersByTimeAsync(0); h.current().ack();
      const opening = establishInboundReliableLink(h, 'peer-stream');
      await vi.advanceTimersByTimeAsync(0); await opening;
      h.client.sendInvokeResult('dev-b', 'head', {
        ok: true, result: 'x'.repeat(MAX_TRANSPORT_CHUNK_BYTES * (TRANSPORT_RETRY_PASS_BUDGET + 1)),
      });
      h.client.sendInvokeResult('dev-b', 'tail', {
        ok: true, result: 'y'.repeat(MAX_TRANSPORT_CHUNK_BYTES * (TRANSPORT_RETRY_PASS_BUDGET + 4)),
      });
      const initial = h.current().sent.slice();
      const initialHead = initial.filter(env => env.id === 'head');
      const initialTail = initial.filter(env => env.id === 'tail');
      let writes = 0;
      h.client.attachDirectPath('dev-b', {
        send() { if (++writes > TRANSPORT_RETRY_PASS_BUDGET) throw new Error('direct write interrupted'); },
        close() {},
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(writes).toBe(TRANSPORT_RETRY_PASS_BUDGET + 1);
      expect(h.client.getPeerPath('dev-b')).toBe('relay');
      const rows = info.mock.calls.filter(([s]) => s.startsWith('device-link diagnostic '))
        .map(([s]) => JSON.parse(s.slice('device-link diagnostic '.length)));
      const headOf = (row: Record<string, any>): any[] => row.transport?.head ?? row['transport.head'] ?? [];
      const movedRow = rows.find(row => row.stage === 'send' && row.outcome === 'moved-to-direct');
      expect(movedRow).toMatchObject({ moved: 2 });
      expect(headOf(movedRow!)).toEqual([
        expect.objectContaining({ seq: 1, bytes: expect.any(Number), path: 'relay', sent: true }),
        expect.objectContaining({ seq: 2, bytes: expect.any(Number), path: 'relay', sent: true }),
      ]);
      const pathRows = rows.filter(row => row.stage === 'path');
      expect(pathRows[0]).toMatchObject({ reason: 'send-failed' });
      expect(headOf(pathRows[0])).toEqual([
        expect.objectContaining({ seq: parseTransportPayload(initialHead[0].payload)?.meta.seq,
          bytes: expect.any(Number), path: 'direct', sent: true, attempts: expect.any(Number) }),
        expect.objectContaining({ seq: parseTransportPayload(initialTail[0].payload)?.meta.seq,
          bytes: expect.any(Number), path: 'unsent', sent: false }),
      ]);
      const fallbackHead = h.current().sent.slice(initial.length).filter(env => env.id === 'head');
      expect(fallbackHead).toHaveLength(initialHead.length);
      expect(fallbackHead.map(env => parseTransportPayload(env.payload)?.meta))
        .toEqual(initialHead.map(env => parseTransportPayload(env.payload)?.meta));
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it.each(['ack-timeout', 'send-failed', 'single-large'])('completes fragmented results through relay after %s', async (trigger) => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', { transportRetryIntervalMs: 1_000, requestTimeoutMs: 30_000 });
    const a = makeRelayClient(relay, 'viewer-a', { requestTimeoutMs: 30_000 });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const large = 'x'.repeat(MAX_TRANSPORT_CHUNK_BYTES * (TRANSPORT_RETRY_PASS_BUDGET + 1));
    const results: unknown[] = [];
    const request = (index: number) => {
      void a.invoke('desktop', { channel: 'local-db:sessions:get', args: [String(index)] }).then(
        value => { results[index] = value; }, error => { results[index] = error; },
      );
    };
    let executions = 0;
    host.onFrame((env) => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions++;
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: executions === 1 ? large : 'small' });
      }
    });
    try {
      host.start(); a.start();
      await pump();
      const opening = a.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      const direct = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      direct.drop.toLeft = true;
      const requestCount = trigger === 'single-large' ? 1 : 2;
      for (let index = 0; index < requestCount; index++) request(index);
      await pump();
      expect(executions).toBe(requestCount);
      expect(results).toHaveLength(0);
      if (trigger === 'send-failed') {
        direct.failSend.right = true;
        request(2);
      } else if (trigger === 'single-large') {
        for (let second = 0; second < 35 && results.length === 0; second++) {
          await vi.advanceTimersByTimeAsync(1_000);
          await pump();
        }
      } else {
        await vi.advanceTimersByTimeAsync(1_100);
      }
      await pump();
      const expectedCount = trigger === 'send-failed' ? 3 : requestCount;
      expect(results).toHaveLength(expectedCount);
      expect(results[0]).toHaveProperty('ok', true);
      expect(results[0]).toEqual({ ok: true, result: large });
      for (const result of results.slice(1)) expect(result).toEqual({ ok: true, result: 'small' });
      expect(executions).toBe(expectedCount);
      expect(host.getPeerPath('viewer-a')).toBe('relay');
    } finally {
      host.stop(); a.stop();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('handles direct buffer pressure before the first write (stalled=%s)', async (stalled) => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const timing = { transportRetryIntervalMs: 1_000, requestTimeoutMs: 30_000 };
    const host = makeRelayClient(relay, 'desktop', timing);
    const a = makeRelayClient(relay, 'viewer-a', timing);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let executions = 0;
    host.onFrame((env) => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions++;
        host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' });
      }
    });
    try {
      host.start(); a.start();
      await pump();
      const opening = a.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      const direct = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      direct.buffered.left = DIRECT_PATH_HIGH_WATER_BYTES;
      let result: unknown;
      void a.invoke('desktop', { channel: 'local-db:sessions:get', args: ['s1'] }).then(
        value => { result = value; }, error => { result = error; },
      );
      await pump();
      expect(executions).toBe(0);
      expect(result).toBeUndefined();
      expect(a.getPeerPath('desktop')).toBe('direct');
      await vi.advanceTimersByTimeAsync(500);
      if (stalled) {
        direct.buffered.left--;
        direct.handles.left!.drained();
        await vi.advanceTimersByTimeAsync(600);
        expect(a.getPeerPath('desktop')).toBe('direct');
        await vi.advanceTimersByTimeAsync(1_000);
      } else {
        direct.buffered.left = 0;
        direct.handles.left!.drained();
      }
      await pump();
      expect(result).toEqual({ ok: true, result: 'ok' });
      expect(executions).toBe(1);
      expect(a.getPeerPath('desktop')).toBe(stalled ? 'relay' : 'direct');
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke')).toBe(stalled ? 1 : 0);
    } finally {
      host.stop(); a.stop();
      vi.useRealTimers();
    }
  });

  it('falls back to relay on a stalled direct path without re-running the command or disturbing another controller', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const timing = { transportRetryIntervalMs: 1_000, requestTimeoutMs: 30_000 };
    const host = makeRelayClient(relay, 'desktop', { ...timing, transportRetryIntervalMs: 10_000 });
    const a = makeRelayClient(relay, 'viewer-a', timing);
    const b = makeRelayClient(relay, 'viewer-b', timing);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executed: string[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      executed.push(`${env.src}:${env.id}`);
      host.sendInvokeResult(env.src!, env.id!, { ok: true, result: `done-${executed.length}` });
    });
    const pathChanges: DeviceLinkPeerPathChanged[] = [];
    a.onPeerPathChanged(change => pathChanges.push(change));
    try {
      for (const client of [host, a, b]) client.start();
      await pump();
      for (const client of [a, b]) {
        const opening = client.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
        await pump(); await opening;
      }
      const directA = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      const directB = connectDirect({ id: 'viewer-b', client: b }, { id: 'desktop', client: host });
      const relayInvokesBefore = reliableKinds(relay.deliveredTo.get('desktop'), 'invoke');

      const first = a.invoke('desktop', { channel: 'local-db:sessions:get', args: ['s1'] });
      await pump();
      await expect(first).resolves.toMatchObject({ ok: true });
      expect(reliableKinds(directA.frames.toRight, 'invoke')).toBe(1);
      expect(reliableKinds(directA.frames.toLeft, 'invoke-result')).toBe(1);
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke')).toBe(relayInvokesBefore);
      expect(reliableKinds(relay.deliveredTo.get('viewer-a'), 'invoke-result')).toBe(0);

      directA.drop.toLeft = true;
      let second: unknown;
      void a.invoke('desktop', { channel: 'local-db:sessions:get', args: ['s2'] }).then(v => { second = v; });
      await pump();
      expect(executed).toHaveLength(2);
      expect(second).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_100);
      await pump();

      expect(second).toMatchObject({ ok: true, result: 'done-2' });
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke', 'viewer-a')).toBe(1);
      expect(executed.filter(entry => entry.startsWith('viewer-a:'))).toHaveLength(2);
      expect(pathChanges.at(-1)).toMatchObject({ deviceId: 'desktop', path: 'relay', reason: 'ack-timeout', resent: 1 });
      expect(a.getPeerPath('desktop')).toBe('relay');
      expect(host.getPeerPath('viewer-a')).toBe('relay');
      expect(directA.isOpen()).toBe(false);

      const third = b.invoke('desktop', { channel: 'local-db:sessions:get', args: ['s3'] });
      await pump();
      await expect(third).resolves.toMatchObject({ ok: true });
      expect(reliableKinds(directB.frames.toRight, 'invoke')).toBe(1);
      expect(reliableKinds(relay.deliveredTo.get('desktop'), 'invoke', 'viewer-b')).toBe(0);
      expect(host.getPeerPath('viewer-b')).toBe('direct');
      expect(a.isLinkReady('desktop')).toBe(true);
      expect(b.isLinkReady('desktop')).toBe(true);
      expect(sockets).toHaveBeenCalledTimes(3);
      for (const result of sockets.mock.results) expect(result.value.closed).toBeNull();
    } finally {
      for (const client of [host, a, b]) client.stop();
      vi.useRealTimers();
    }
  });

  function makeGuardedRelayPair() {
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const timing = { transportRetryIntervalMs: TRANSPORT_RETRY_INTERVAL_MS };
    const host = makeRelayClient(relay, 'desktop', timing);
    const phone = makeRelayClient(relay, 'phone', timing, { remoteControlEnabled: false });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(0); });
    const received: unknown[] = [];
    host.onFrame(env => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
    });
    phone.onFrame(env => { if (env.kind === 'push') received.push(env.payload); });
    const open = async (): Promise<RelayWs> => {
      host.start(); phone.start();
      await pump();
      const opening = phone.openLink('desktop', { controllerName: 'Phone', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      return sockets.mock.results.find(({ value }) => value.ownerId === 'desktop')!.value;
    };
    const output = { sessionId: 'term-test', generation: 'g1', event: { type: 'data', seq: 1, chunk: 'sample' } };
    const dropPush = () => relay.dropNext((sender, env) => sender === 'desktop' && env.kind === 'push');
    return { relay, host, phone, pump, received, open, output, dropPush };
  }

  it.each(['delivered', 'lost', 'mixed'])('preserves guarded relay retries on direct attach (%s)', async scenario => {
    vi.useFakeTimers();
    const { relay, host, phone, pump, received, open, output, dropPush } = makeGuardedRelayPair();
    const attachAtMs = 50;
    try {
      const socket = await open();
      if (scenario === 'lost') dropPush();
      host.sendPush('phone', DL_REMOTE_TERMINAL_EVENT_CHANNEL, output, undefined, { isAuthorized: () => true });
      await pump();
      expect(received).toHaveLength(scenario === 'lost' ? 0 : 1);
      expect(host.getReliableSendQueueDepth('phone')).toBe(1);
      if (scenario === 'mixed') {
        dropPush();
        host.sendPush('phone', 'ordinary', 'next');
      }
      const initialWrites = scenario === 'mixed' ? 2 : 1;
      expect(reliableKinds(socket.sent, 'push')).toBe(initialWrites);
      await vi.advanceTimersByTimeAsync(attachAtMs);
      const direct = connectDirect({ id: 'desktop', client: host }, { id: 'phone', client: phone });
      await pump();
      expect(reliableKinds(socket.sent, 'push')).toBe(initialWrites);
      if (scenario === 'lost') {
        await vi.advanceTimersByTimeAsync(TRANSPORT_RETRY_INTERVAL_MS - attachAtMs - 1);
        expect(reliableKinds(socket.sent, 'push')).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await pump();
        expect(reliableKinds(socket.sent, 'push')).toBe(2);
      }
      await vi.advanceTimersByTimeAsync(TRANSPORT_DELAYED_ACK_MS);
      await pump();
      expect(reliableKinds(direct.frames.toRight, 'push')).toBe(scenario === 'mixed' ? 1 : 0);
      expect(reliableKinds(relay.deliveredTo.get('phone'), 'push')).toBe(1);
      expect(received).toEqual([
        { channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: output },
        ...(scenario === 'mixed' ? [{ channel: 'ordinary', payload: 'next' }] : []),
      ]);
      expect(host.getReliableSendQueueDepth('phone')).toBe(0);
    } finally {
      host.stop(); phone.stop();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('waits for a guarded relay gap before judging a migrated direct frame (direct lost=%s)', async directLost => {
    vi.useFakeTimers();
    const { relay, host, phone, pump, received, open, output, dropPush } = makeGuardedRelayPair();
    try {
      const socket = await open();
      dropPush();
      dropPush();
      host.sendPush('phone', DL_REMOTE_TERMINAL_EVENT_CHANNEL, output, undefined, { isAuthorized: () => true });
      await vi.advanceTimersByTimeAsync(TRANSPORT_RETRY_INTERVAL_MS);
      dropPush();
      host.sendPush('phone', 'ordinary', 'next');
      const attachAtMs = 50;
      await vi.advanceTimersByTimeAsync(attachAtMs);
      const direct = connectDirect({ id: 'desktop', client: host }, { id: 'phone', client: phone });
      direct.drop.toRight = directLost;
      await pump();
      expect(reliableKinds(direct.frames.toRight, 'push')).toBe(1);
      expect(received).toEqual([]);
      await vi.advanceTimersByTimeAsync(2 * TRANSPORT_RETRY_INTERVAL_MS - attachAtMs - 1);
      expect(reliableKinds(socket.sent, 'push')).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(direct.isOpen()).toBe(true);
      expect(reliableKinds(socket.sent, 'push')).toBe(4);
      await pump();
      await vi.advanceTimersByTimeAsync(TRANSPORT_DELAYED_ACK_MS);
      await pump();
      expect(host.getReliableSendQueueDepth('phone')).toBe(directLost ? 1 : 0);
      await vi.advanceTimersByTimeAsync(TRANSPORT_RETRY_INTERVAL_MS);
      await pump();
      await vi.advanceTimersByTimeAsync(TRANSPORT_DELAYED_ACK_MS);
      await pump();
      expect(direct.closeReasons).toEqual(directLost ? ['ack-timeout', 'channel-closed'] : []);
      expect(reliableKinds(relay.deliveredTo.get('phone'), 'push')).toBe(directLost ? 2 : 1);
      expect(received).toEqual([
        { channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload: output },
        { channel: 'ordinary', payload: 'next' },
      ]);
      expect(host.getReliableSendQueueDepth('phone')).toBe(0);
    } finally {
      host.stop(); phone.stop();
      vi.useRealTimers();
    }
  });

  it.each([1, TRANSPORT_RETRY_PASS_BUDGET + 2])('keeps a new direct path when older relay frames hold back the ACK (lost=%i)', async (lost) => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const timing = { transportRetryIntervalMs: 1_000, requestTimeoutMs: 30_000 };
    const host = makeRelayClient(relay, 'desktop', timing);
    const a = makeRelayClient(relay, 'viewer-a', timing);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executed: string[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      executed.push(env.id!);
      host.sendInvokeResult(env.src!, env.id!, { ok: true, result: `done-${executed.length}` });
    });
    const pathChanges: DeviceLinkPeerPathChanged[] = [];
    a.onPeerPathChanged(change => pathChanges.push(change));
    try {
      host.start(); a.start();
      await pump();
      const opening = a.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      const results: unknown[] = [];
      for (let index = 0; index < lost; index++) {
        relay.dropNext((sender, env) => sender === 'viewer-a' && env.kind === 'invoke');
        void a.invoke('desktop', { channel: 'local-db:sessions:get', args: ['x'.repeat(64 * 1024)] })
          .then(value => { results[index] = value; });
      }
      await pump();
      expect(executed).toHaveLength(0);

      const direct = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      void a.invoke('desktop', { channel: 'local-db:sessions:get', args: ['after-attach'] })
        .then(value => { results[lost] = value; });
      await pump();
      await vi.advanceTimersByTimeAsync(2_500);
      await pump();

      expect(results).toEqual(Array.from({ length: lost + 1 }, (_, index) => ({ ok: true, result: `done-${index + 1}` })));
      expect(executed).toHaveLength(lost + 1);
      expect(pathChanges.filter(change => change.path === 'relay')).toEqual([]);
      expect(a.getPeerPath('desktop')).toBe('direct');
      expect(direct.isOpen()).toBe(true);
      expect(reliableKinds(direct.frames.toRight, 'invoke')).toBe(lost + 1);
    } finally {
      host.stop(); a.stop();
      vi.useRealTimers();
    }
  });

  it('keeps link control, scopes and peer identity under relay authority', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const timing = { transportRetryIntervalMs: 1_000, requestTimeoutMs: 30_000 };
    const host = makeRelayClient(relay, 'desktop', timing);
    const a = makeRelayClient(relay, 'viewer-a', timing);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const hostFrames: Envelope[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke' || env.kind === 'link-close') hostFrames.push(env);
      if (env.kind === 'invoke') host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' });
    });
    try {
      host.start(); a.start();
      await pump();
      const opening = a.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;

      const scopedClose = vi.fn();
      const scoped = host.attachDirectPath(sharedTaskHostPeer('task-a', 'viewer-a'), { send: vi.fn(), close: scopedClose });
      expect(scoped.isActive()).toBe(false);
      expect(scopedClose).toHaveBeenCalledWith('not-eligible');

      const direct = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      const inject = (env: Record<string, unknown>) => direct.handles.right!.receive(JSON.stringify(env));
      inject({ v: PROTOCOL_VERSION, kind: 'link-close', dst: 'desktop', payload: { reason: 'revoked' } });
      inject({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'legacy-1', src: 'viewer-b', dst: 'desktop',
        payload: { channel: 'local-db:sessions:get', args: [] } });
      await pump();
      expect(hostFrames).toHaveLength(0);
      expect(host.isLinkReady('viewer-a')).toBe(true);

      direct.failSend.left = true;
      const viaRelay = a.invoke('desktop', { channel: 'local-db:sessions:get', args: ['s1'] });
      await pump();
      await expect(viaRelay).resolves.toEqual({ ok: true, result: 'ok' });
      expect(hostFrames.filter(env => env.kind === 'invoke' && env.src === 'viewer-a')).toHaveLength(1);
      expect(direct.closeReasons).toContain('send-failed');
      expect(a.getPeerPath('desktop')).toBe('relay');

      const again = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      expect(host.getPeerPath('viewer-a')).toBe('direct');
      const hostSocket = sockets.mock.results.find(entry => entry.value.ownerId === 'desktop')!.value;
      hostSocket.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: {
        deviceId: 'viewer-a', online: false, deviceName: 'viewer-a', platform: 'darwin', appVersion: '1',
        lastSeenAt: 0, remoteControlEnabled: true, busy: false,
      } });
      expect(again.closeReasons).toContain('peer-offline');
      expect(host.getPeerPath('viewer-a')).toBe('relay');

      const last = connectDirect({ id: 'viewer-a', client: a }, { id: 'desktop', client: host });
      a.stop();
      expect(last.closeReasons).toContain('stopped');
      expect(a.getPeerPath('desktop')).toBe('relay');
    } finally {
      host.stop(); a.stop();
      vi.useRealTimers();
    }
  });
});

describe('explicit provider-share relay rejection', () => {
  it.each([false, true])('closes an explicitly rejected share path (ordinary retention=%s)', async retainDirectPathsOnRelayLoss => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const host = makeRelayClient(relay, 'desktop', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss });
    const guest = makeRelayClient(relay, 'viewer', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss });
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const hostPeer = providerShareHostPeer('share', 'desktop');
    const guestPeer = providerShareGuestPeer('share', 'member', 'viewer');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    host.onFrame(env => { if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' }); });
    try {
      host.start(); guest.start(); await pump();
      const opening = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      expect(guest.hasOfflineDirectPath(hostPeer)).toBe(true);
      const socket: RelayWs = sockets.mock.results.find(r => r.value.ownerId === 'viewer')!.value;
      const routedOpen = socket.sent.find(env => env.kind === 'link-open')!;
      socket.push({ ...routedOpen, id: undefined, kind: 'relay-error',
        payload: { code: 'DEVICE_OFFLINE', message: 'provider share unavailable', dst: 'desktop' } });
      await pump();
      expect(guest.getPeerPath(hostPeer)).toBe('relay');
      expect(guest.hasOfflineDirectPath(hostPeer)).toBe(false);


      expect(host.getPeerPath(guestPeer)).toBe('relay');
    } finally { host.stop(); guest.stop(); vi.useRealTimers(); }
  });

  it('peeks an expired provider-share lease without detaching and lets actual I/O clean it', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(true), rtc = new MemoryDirectRuntime();
    const host = makeRelayClient(relay, 'desktop', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const guest = makeRelayClient(relay, 'viewer', undefined, { directRuntime: rtc.createRuntime(), retainDirectPathsOnRelayLoss: true });
    const hostPeer = providerShareHostPeer('share', 'desktop');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const pathChanges: unknown[] = [];
    guest.onPeerPathChanged(change => pathChanges.push(change));
    host.onFrame(env => { if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' }); });
    try {
      host.start(); guest.start(); await pump();
      const opening = guest.openLink(hostPeer, { controllerName: 'Guest', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      expect(guest.peekOfflineDirectPath(hostPeer)).toBe(true);
      expect(guest.hasOfflineDirectPath(hostPeer)).toBe(true);
      relay.disconnect('viewer');
      expect(guest.peekOfflineDirectPath(hostPeer)).toBe(true);
      const eventsBefore = pathChanges.length;
      vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
      expect(guest.peekOfflineDirectPath(hostPeer)).toBe(false);
      expect(pathChanges).toHaveLength(eventsBefore);
      await expect(guest.invoke(hostPeer, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] }))
        .rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(pathChanges.length).toBeGreaterThan(eventsBefore);
    } finally { host.stop(); guest.stop(); vi.useRealTimers(); }
  });
});


describe('bounded ordinary direct continuity', () => {
  const timing = { reconnectBaseMs: 1_000_000_000, reconnectMaxMs: 1_000_000_000,
    pingIntervalMs: 1_000_000_000, requestTimeoutMs: 2_000 };
  const continuity = { retainDirectPathsOnRelayLoss: true };
  const presence = (deviceId: string, online: boolean, remoteControlEnabled = true): Envelope => ({ v: PROTOCOL_VERSION,
    kind: 'presence-changed', payload: { deviceId, online, remoteControlEnabled,
      deviceName: deviceId, platform: 'darwin', appVersion: '1', lastSeenAt: 0, busy: false } });

  it.each(['presence', 'reverse capability handshake', 'token lookup'] as const)(
    'cannot restore an expired inbound session when %s runs before the grace timer', async event => {
      vi.useFakeTimers();
      const h = makeHarness({ timing, ...continuity, directRuntime: new MemoryDirectRuntime().createRuntime() });
      const peer = 'viewer';
      const streamId = 'viewer-stream';
      const caps = [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DIRECT_LINK_CAPABILITY];
      const tokensAtClose: (symbol | undefined)[] = [];
      const closePath = vi.fn(() => { tokensAtClose.push(h.client.getInboundSessionToken(peer)); });
      try {
        h.client.start();
        await vi.advanceTimersByTimeAsync(1);
        h.current().ack();
        const inbound = establishInboundReliableLink(h, streamId, 1, peer, caps);
        await vi.advanceTimersByTimeAsync(1);
        await inbound;
        const original = h.client.getInboundSessionToken(peer)!;
        expect(typeof original).toBe('symbol');
        h.client.attachDirectPath(peer, { send() {}, close: closePath });
        h.current().emit('close', 1012, 'service restart');
        expect(h.client.hasOfflineDirectPath(peer)).toBe(true);
        h.client.connectNow('relay restored', { overrideCongestionCooldown: true });
        await vi.advanceTimersByTimeAsync(1);
        h.current().ack();
        expect(h.client.getInboundSessionToken(peer)).toBe(original);

        const reverse = event === 'reverse capability handshake'
          ? h.client.openLink(peer, { controllerName: 'host', protocolVersion: 1, appVersion: '1' })
          : undefined;
        const reverseId = h.current().sent.find(env => env.kind === 'link-open')?.id;
        const beforeExpiry = Date.now();
        vi.setSystemTime(beforeExpiry + DIRECT_PATH_SIGNALING_GRACE_MS + 1);
        expect(closePath).not.toHaveBeenCalled();

        if (reverse) {
          expect(reverseId).toBeDefined();
          h.current().push({ v: PROTOCOL_VERSION, kind: 'link-accept', src: peer, id: reverseId,
            payload: { appVersion: '1', allowlistHash: 'hash', transportStreamId: streamId, transportBaseSeq: 1, capabilities: caps } });
          await reverse;
        } else if (event === 'presence') h.current().push(presence(peer, true));
        else expect(h.client.getInboundSessionToken(peer)).toBeUndefined();

        expect(closePath).toHaveBeenCalledExactlyOnceWith('link-closed');
        expect(tokensAtClose).toEqual([undefined]);
        vi.setSystemTime(beforeExpiry);
        h.current().push(presence(peer, true));
        expect(h.client.getInboundSessionToken(peer)).toBeUndefined();
        expect(h.client.hasDetachedInboundSession(peer, original)).toBe(true);
        const reopened = establishInboundReliableLink(h, streamId, 1, peer, caps);
        await vi.advanceTimersByTimeAsync(1);
        await reopened;
        const replacement = h.client.getInboundSessionToken(peer);
        expect(typeof replacement).toBe('symbol');
        expect(replacement).not.toBe(original);
        expect(h.client.hasDetachedInboundSession(peer, original)).toBe(false);
      } finally {
        h.client.stop();
        vi.useRealTimers();
      }
    },
  );

  it.each(['after deadline', 'before deadline', 'offline', 'revoked', 'idle'] as const)(
    'rechecks the original history reply when presence returns (%s)', async mode => {
      vi.useFakeTimers();
      const relay = new MemoryRelay();
      const sockets = vi.spyOn(relay, 'makeWebSocket');
      const makeClient = (id: string) => new DeviceLinkClient({
        getWsUrl: () => 'ws://fixture', getToken: async () => 'fixture',
        getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: '1', busy: false, remoteControlEnabled: true }),
        createWebSocket: () => relay.makeWebSocket(id),
      });
      const host = makeClient('host'), reader = makeClient('reader');
      const pump = () => relay.settle(() => vi.advanceTimersByTimeAsync(1).then(() => undefined));
      const open = () => reader.openLink('host', { controllerName: 'reader', protocolVersion: 1, appVersion: '1' });
      let resets = 0;
      host.onPeerTransportReset(() => { resets++; });
      const route = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((src, socket, env) => {
        if (!resets && src === 'reader' && parseTransportAck(env)?.linkRequestId) return;
        route(src, socket, env);
      });
      const answer = vi.fn((env: Envelope) => host.sendInvokeResult('reader', env.id!, { ok: true, result: 'history' }));
      host.onFrame(env => {
        if (env.kind === 'link-open') host.sendLinkAccept('reader', env.id!, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke') answer(env);
      });
      reader.onFrame(env => {
        if (env.kind === 'link-close' && (env.payload as LinkClosePayload).reason === 'transport-timeout') void open();
      });
      try {
        host.start(); reader.start(); await pump();
        const hostSocket = sockets.mock.results.find(({ value }) => value.ownerId === 'host')!.value;
        hostSocket.push(presence('reader', true));
        const opening = open(); await pump(); await opening;
        await vi.advanceTimersByTimeAsync(12_000);
        relay.dropNext((src, env) => src === 'host' && env.kind === 'invoke-result' && !parseTransportPayload(env.payload));
        const read = mode === 'idle' ? undefined : reader.invoke('host', { channel: 'local-db:history:query', args: [] })
          .catch((error: DeviceLinkError) => ({ code: error.code }));
        await pump();
        expect(host.getReliableSendQueueDepth('reader')).toBe(mode === 'idle' ? 0 : 1);
        hostSocket.push(presence('reader', false));
        if (mode === 'before deadline') hostSocket.push(presence('reader', true));
        if (mode === 'revoked') host.closeLink('reader', 'revoked', 'inbound');
        await vi.advanceTimersByTimeAsync(16_000); await pump();
        expect(resets).toBe(0);
        await vi.advanceTimersByTimeAsync(4_000); await pump();
        if (mode !== 'before deadline') expect(resets).toBe(0);
        if (mode !== 'offline') hostSocket.push(presence('reader', true));
        await vi.advanceTimersByTimeAsync(2_000); await pump();
        if (mode === 'after deadline' || mode === 'before deadline') {
          expect(resets).toBe(1);
          await expect(read).resolves.toEqual({ ok: true, result: 'history' });
          expect(answer).toHaveBeenCalledTimes(1);
        } else {
          expect(resets).toBe(0);
        }
      } finally { host.stop(); reader.stop(); vi.useRealTimers(); }
    });

  it.each(['healthy', 'confirm', 'controller-only', 'outbound-closed', 'missed-online', 'down', 'permanent', 'idle', 'offline', 'closed', 'revoked', 'reconnect'] as const)(
    'bounds pending peer recovery through the public link lifecycle (%s)', async mode => {
      vi.useFakeTimers();
      const relay = new MemoryRelay();
      const sockets = vi.spyOn(relay, 'makeWebSocket');
      const settings = { ...timing, handshakeTimeoutMs: 100, transportRetryIntervalMs: 100,
        transportMaxRetryAttempts: 2, stalledLinkPendingMaxAgeMs: 2_500, requestTimeoutMs: 120_000 };
      const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const mac = makeRelayClient(relay, 'mac', settings, { logger: log });
      const controllerOnly = mode === 'controller-only' || mode === 'revoked';
      const windows = makeRelayClient(relay, 'windows', settings, { remoteControlEnabled: !controllerOnly });
      const recoveringRead = mode === 'confirm' || mode === 'controller-only' || mode === 'outbound-closed' || mode === 'missed-online' || mode === 'down';
      const third = makeRelayClient(relay, 'third', settings);
      const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
      const advance = async (ms: number) => {
        for (let elapsed = 0; elapsed < ms; elapsed += 250) { await vi.advanceTimersByTimeAsync(250); await pump(); }
      };
      const open = (c: DeviceLinkClient, dst: string) => c.openLink(dst, { controllerName: 'test', appVersion: '1', protocolVersion: 1 });
      const read = (c: DeviceLinkClient, dst: string) => c.invoke(dst, { channel: 'local-db:history:query', args: [] });
      const recovery = () => log.info.mock.calls.map(([line]) => String(line)).filter(line => line.includes('stalled peer recovery'));
      let allowConfirmation = mode === 'healthy';
      let resets = 0;
      let firstReadSettled = false;
      let pendingAtRecovery = false;
      let firstRequest: string | undefined;
      let releaseOldAck: (() => void) | undefined;
      let deliveredOldAck = false;
      const writes: string[] = [];
      const route = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((src, ws, env) => {
        if ((recoveringRead) && !allowConfirmation
          && src === 'mac' && env.dst === 'windows' && env.kind === 'invoke-result' && !parseTransportPayload(env.payload)) return;
        const request = parseTransportAck(env)?.linkRequestId;
        if (src === 'windows' && env.dst === 'mac' && request && !allowConfirmation) {
          if (mode === 'permanent' && !firstRequest) {
            firstRequest = request;
            releaseOldAck = () => route(src, ws, env);
          } else if (releaseOldAck && request !== firstRequest) {
            releaseOldAck();
            releaseOldAck = undefined;
            deliveredOldAck = true;
          }
          return;
        }
        if (mode === 'down' && src === 'mac' && env.kind === 'link-close' && !recovery().length) return;
        route(src, ws, env);
      });
      mac.onPeerTransportReset(() => {
        resets++;
        if ((recoveringRead) && recovery().length) {
          pendingAtRecovery = !firstReadSettled;
          allowConfirmation = true;
        }
      });
      for (const [peer, id] of [[mac, 'mac'], [windows, 'windows'], [third, 'third']] as const) {
        peer.onFrame(env => {
          if (!env.src) return;
          if (peer === windows && env.kind === 'link-close' && (env.payload as LinkClosePayload).reason === 'transport-timeout') {
            void open(windows, 'mac').catch(() => {});
          }
          if (!env.id) return;
          if (env.kind === 'link-open') peer.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
          if (env.kind === 'invoke') {
            if ((env.payload as InvokePayload).channel === 'maker:send') writes.push(env.id);
            peer.sendInvokeResult(env.src, env.id, { ok: true, result: id });
          }
        });
        peer.start();
      }
      try {
        await pump();
        for (const { value: ws } of sockets.mock.results) {
          for (const id of ['mac', 'windows', 'third']) if (ws.ownerId !== id) ws.push(presence(id, true, id !== 'windows' || !controllerOnly));
        }
        if (mode === 'outbound-closed') {
          const prior = open(mac, 'windows'); await pump(); await prior;
          mac.closeLink('windows', 'user', 'outbound'); await pump();
        }
        if (mode === 'missed-online') {
          sockets.mock.results.find(({ value }) => value.ownerId === 'mac')!.value.push(presence('windows', false));
        }
        const initial = Promise.all([open(windows, 'mac'), open(windows, 'third')]);
        await pump(); await initial;
        let firstRead: Promise<unknown> | undefined;
        if (mode !== 'idle') {
          firstRead = read(windows, 'mac').catch(error => ({ code: error.code })).finally(() => { firstReadSettled = true; });
          if (recoveringRead) {
            void windows.invoke('mac', { channel: 'maker:send', args: ['synthetic'] }).catch(() => {});
          }
          await pump();
        }
        if (recoveringRead) expect(firstReadSettled).toBe(false);
        await advance(750);
        if (mode === 'offline') sockets.mock.results.find(({ value }) => value.ownerId === 'mac')!.value.push(presence('windows', false));
        if (mode === 'closed') mac.closeLink('windows', 'user');
        if (mode === 'revoked') mac.closeLink('windows', 'revoked', 'inbound');
        if (mode === 'reconnect') mac.restartConnection('test');
        await advance(24_000);
        const control = read(windows, 'third'); await pump();
        await expect(control).resolves.toEqual({ ok: true, result: 'third' });
        const opensToMac = () => (relay.deliveredTo.get('mac') ?? []).filter(env => env.kind === 'link-open' && env.src === 'windows').length;
        if (mode === 'idle') expect(opensToMac()).toBe(1);
        if (mode === 'permanent') {
          expect(opensToMac()).toBe(4);
          const hostSocket = sockets.mock.results.find(({ value }) => value.ownerId === 'mac')!.value;
          hostSocket.push(presence('windows', false));
          hostSocket.push(presence('windows', true));
          await advance(10_000);
          expect(opensToMac()).toBe(4);
          expect(deliveredOldAck).toBe(true);
          expect(resets).toBe(3);
          expect(recovery()).toHaveLength(2);
          allowConfirmation = true;
          const manual = open(windows, 'mac'); await pump(); await manual;
          expect(mac.isLinkReady('windows')).toBe(true);
          windows.closeLink('mac', 'transport-timeout', 'inbound');
          await pump();
          allowConfirmation = false;
          const next = open(windows, 'mac'); await pump(); await next;
          void read(windows, 'mac').catch(() => {}); await pump();
          await advance(750);
          expect(resets).toBe(4);
          allowConfirmation = true;
          const finish = open(windows, 'mac'); await pump(); await finish;
        } else if (recoveringRead) {
          expect(pendingAtRecovery).toBe(true);
          await expect(firstRead).resolves.toEqual({ ok: true, result: 'mac' });
          expect(writes).toHaveLength(1);
          expect(resets).toBe(2);
          expect(recovery()).toHaveLength(1);
          expect(recovery()[0]).toContain(mode === 'down' ? 'phase=down' : 'phase=awaiting-confirm');
          if (mode === 'outbound-closed') expect(mac.isOutboundExplicitlyClosed('windows')).toBe(true);
          if (controllerOnly) {
            await expect(open(mac, 'windows')).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
            await expect(read(mac, 'windows')).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
            expect(relay.deliveredTo.get('windows')?.some(env => env.kind === 'link-open' || env.kind === 'invoke')).toBe(false);
          }
        } else {
          expect(recovery()).toHaveLength(0);
          expect(resets).toBe(mode === 'healthy' || mode === 'idle' ? 0 : 1);
        }
        if (mode === 'confirm' || mode === 'down' || mode === 'healthy' || mode === 'permanent') {
          const reverse = open(mac, 'windows'); await pump(); await reverse;
          const both = Promise.all([read(windows, 'mac'), read(mac, 'windows')]); await pump();
          await expect(both).resolves.toEqual([{ ok: true, result: 'mac' }, { ok: true, result: 'windows' }]);
          expect(sockets).toHaveBeenCalledTimes(3);
        }
      } finally { mac.stop(); windows.stop(); third.stop(); vi.useRealTimers(); }
    });

  it.each([
    ['mac', 'channel-closed'], ['windows', 'channel-closed'],
    ['mac', 'ack-timeout'], ['windows', 'ack-timeout'],
  ] as const)('recovers a %s-side %s while the other endpoint opens over relay', async (closing, reason) => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const rtc = new MemoryDirectRuntime();
    const remote = closing === 'mac' ? 'windows' : 'mac';
    const directFrames: Envelope[] = [];
    let closeChannel: (() => void) | undefined;
    let interrupt = false;
    const runtime = (id: string): DirectRuntime => {
      const native = rtc.createRuntime();
      return { ...native, create(sessionId, events, options) {
        if (id === closing) closeChannel = () => events.closed();
        const session = native.create(sessionId, { ...events, open() {
          if (!interrupt) events.open();
        } }, options);
        return { ...session, send(text) {
          const frame = JSON.parse(text) as Envelope;
          directFrames.push(frame);
          if (!interrupt || id !== closing) session.send(text);
        } };
      } };
    };
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const endpointTiming = { ...timing, transportRetryIntervalMs: 500, transportMaxRetryAttempts: 2, stalledLinkPendingMaxAgeMs: 50 };
    const peers = {
      mac: makeRelayClient(relay, 'mac', endpointTiming, { directRuntime: runtime('mac'), logger: log }),
      windows: makeRelayClient(relay, 'windows', endpointTiming, { directRuntime: runtime('windows'), logger: log }),
      third: makeRelayClient(relay, 'third', timing),
    };
    const open = (from: keyof typeof peers, to: keyof typeof peers) => peers[from].openLink(to, {
      controllerName: from, protocolVersion: PROTOCOL_VERSION, appVersion: '1',
    });
    const read = (from: keyof typeof peers, to: keyof typeof peers) =>
      peers[from].invoke(to, { channel: 'local-db:history:query', args: [] });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const changes: DeviceLinkPeerPathChanged[] = [];
    peers[closing].onPeerPathChanged(change => changes.push(change));
    for (const [id, peer] of Object.entries(peers)) {
      peer.onFrame(env => {
        if (!env.src || !env.id) return;
        if (env.kind === 'link-open') peer.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke') peer.sendInvokeResult(env.src, env.id, { ok: true, result: id });
      });
      peer.start();
    }
    try {
      await pump();
      for (const { value: socket } of sockets.mock.results) {
        for (const id of Object.keys(peers)) if (id !== socket.ownerId) socket.push(presence(id, true));
      }
      const initial = Promise.all([open('mac', 'windows'), open('windows', 'mac'), open('mac', 'third'), open('windows', 'third')]);
      await pump();
      await initial;
      expect(peers[closing].getPeerPath(remote)).toBe('direct');
      relay.deliveredTo.clear();
      interrupt = true;
      const pending = read(closing, remote);
      await pump();
      const frame = directFrames.find(env => env.kind === 'invoke')!;
      expect(frame.id).toBeTruthy();
      if (reason === 'channel-closed') closeChannel!();
      else await vi.advanceTimersByTimeAsync(1_100);
      const reopening = open(remote, closing);
      await pump();
      await reopening;
      await expect(pending).resolves.toEqual({ ok: true, result: remote });
      expect(changes).toContainEqual(expect.objectContaining({ reason, path: 'relay', resent: 1 }));
      const replay = relay.deliveredTo.get(remote)?.find(env => env.kind === 'invoke' && env.id === frame.id);
      expect(parseTransportPayload(replay?.payload)?.meta).toEqual(parseTransportPayload(frame.payload)?.meta);
      const incoming = relay.deliveredTo.get(closing) ?? [];
      const request = incoming.filter(env => env.kind === 'link-open' && env.src === remote).at(-1)!;
      expect(request.id).toBeTruthy();
      expect(incoming.some(env => parseTransportAck(env)?.linkRequestId === request.id)).toBe(true);
      expect(directFrames.some(env => parseTransportAck(env)?.linkRequestId === request.id)).toBe(false);
      await vi.advanceTimersByTimeAsync(5_100);
      await pump();
      expect(rtc.sessions.size).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(15_100);
      await pump();
      expect(log.info.mock.calls.some(([line]) => String(line).includes('reason=negotiation-timeout'))).toBe(true);
      expect(peers.mac.getPeerPath('windows')).toBe('relay');
      expect(peers.windows.getPeerPath('mac')).toBe('relay');
      let waitingForReset = true;
      let downAtReset: boolean | undefined;
      let recovery: Promise<unknown> | undefined;
      const requesterSocket: RelayWs = sockets.mock.results.find(({ value }) => value.ownerId === remote)!.value;
      const acceptArrival = new Map<string, boolean>();
      const deliver = requesterSocket.push.bind(requesterSocket);
      vi.spyOn(requesterSocket, 'push').mockImplementation(env => {
        if (env.kind === 'link-accept' && env.src === closing && env.id) {
          acceptArrival.set(env.id, peers[remote].needsLinkRecovery(closing));
        }
        deliver(env);
      });
      const ackAtWrite: Array<{ request: string; ready: boolean }> = [];
      const route = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((src, ws, env) => {
        const ack = parseTransportAck(env);
        if (src === closing && env.dst === remote && waitingForReset && ack) return;
        if (src === remote && env.dst === closing && ack?.linkRequestId) {
          ackAtWrite.push({ request: ack.linkRequestId, ready: peers[remote].isLinkReady(closing) });
        }
        route(src, ws, env);
      });
      peers[remote].onPeerTransportReset(({ deviceId }) => {
        if (deviceId !== closing || !waitingForReset) return;
        downAtReset = peers[remote].needsLinkRecovery(closing);
        waitingForReset = false;
        peers[remote].sendPush(closing, 'maker:event', { sessionId: 'next' });
        recovery = open(remote, closing);
      });
      peers[remote].sendPush(closing, 'maker:event', { sessionId: 'test' });
      await pump();
      for (let n = 0; n < 30 && waitingForReset; n++) {
        await vi.advanceTimersByTimeAsync(500);
        await pump();
      }
      expect(downAtReset).toBe(true);
      expect(log.warn.mock.calls.some(([line]) => String(line).includes('from stalled queue') && String(line).includes('sendPhase=down'))).toBe(true);
      await recovery;
      const resetRequest = relay.deliveredTo.get(closing)?.filter(env => env.kind === 'link-open' && env.src === remote).at(-1);
      expect(resetRequest?.id).toBeTruthy();
      expect(resetRequest?.id).not.toBe(request.id);
      const id = resetRequest!.id!;
      const sent = (src: string): Envelope[] => sockets.mock.results.find(({ value }) => value.ownerId === src)!.value.sent;
      expect(sent(remote).some(env => env.kind === 'link-open' && env.id === id && env.dst === closing)).toBe(true);
      expect(sent(closing).some(env => env.kind === 'link-accept' && env.id === id && env.dst === remote)).toBe(true);
      expect(acceptArrival.get(id)).toBe(true);
      expect(relay.deliveredTo.get(closing)?.some(env => env.src === remote && parseTransportAck(env)?.linkRequestId === id)).toBe(true);
      expect(ackAtWrite).toContainEqual({ request: resetRequest!.id, ready: true });
      expect(log.info.mock.calls.some(([line]) => String(line).includes('trigger=link-confirm-ack')
        && String(line).includes('request=' + resetRequest!.id!.slice(0, 8)))).toBe(true);
      const reads = Promise.all([read('mac', 'windows'), read('windows', 'mac'), read('mac', 'third'), read('windows', 'third')]);
      await pump();
      await expect(reads).resolves.toEqual(['windows', 'mac', 'third', 'third'].map(result => ({ ok: true, result })));
      expect(sockets).toHaveBeenCalledTimes(3);
    } finally {
      for (const peer of Object.values(peers)) peer.stop();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('restores mutual history reads after direct closure (first confirmation lost: %s)', async loseConfirmation => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const makePeer = (id: string) => makeRelayClient(relay, id, { ...timing, transportRetryIntervalMs: 500 }, continuity);
    const mac = makePeer('mac'), windows = makePeer('windows'), third = makePeer('third');
    const peers = [mac, windows, third];
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const open = (client: DeviceLinkClient, dst: string) => client.openLink(dst, {
      controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1',
    });
    const read = (client: DeviceLinkClient, dst: string) => client.invoke(dst, {
      channel: 'local-db:history:query', args: [],
    });
    const reopening: Promise<unknown>[] = [];
    for (const [index, peer] of peers.entries()) {
      peer.onFrame(env => {
        if (!env.src) return;
        if (env.kind === 'link-close' && (env.payload as LinkClosePayload).reason === 'transport-timeout') {
          expect(peer.needsLinkRecovery(env.src)).toBe(true);
          reopening.push(open(peer, env.src));
        }
        if (!env.id) return;
        if (env.kind === 'link-open') peer.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke') peer.sendInvokeResult(env.src, env.id, { ok: true, result: index });
      });
    }
    try {
      peers.forEach(peer => peer.start());
      await pump();
      for (const { value: socket } of sockets.mock.results) {
        for (const id of ['mac', 'windows', 'third']) {
          if (id !== socket.ownerId) socket.push(presence(id, true));
        }
      }
      const initial = Promise.all([open(mac, 'windows'), open(windows, 'mac'), open(mac, 'third'), open(windows, 'third')]);
      await pump();
      await initial;
      const direct = connectDirect({ id: 'mac', client: mac }, { id: 'windows', client: windows });
      const baseline = Promise.all([read(mac, 'windows'), read(windows, 'mac')]);
      await pump();
      await expect(baseline).resolves.toEqual([{ ok: true, result: 1 }, { ok: true, result: 0 }]);
      expect(direct.frames.toLeft.some(env => env.kind === 'invoke')).toBe(true);
      expect(direct.frames.toRight.some(env => env.kind === 'invoke')).toBe(true);
      direct.handles.left!.closed();
      await pump();
      expect(mac.getPeerPath('windows')).toBe('relay');
      expect(windows.getPeerPath('mac')).toBe('relay');
      const fallback = Promise.all([read(mac, 'windows'), read(windows, 'mac')]);
      await pump();
      await expect(fallback).resolves.toEqual([{ ok: true, result: 1 }, { ok: true, result: 0 }]);

      let dropped = false;
      if (loseConfirmation) relay.dropNext((src, env) => {
        if (src !== 'windows' || env.dst !== 'mac' || !parseTransportAck(env)?.linkRequestId) return false;
        dropped = true;
        return true;
      });
      relay.deliveredTo.clear();
      mac.closeLink('windows', 'transport-timeout', 'inbound');
      windows.closeLink('mac', 'transport-timeout', 'inbound');
      const controls = Promise.all([read(mac, 'third'), read(windows, 'third')]);
      await pump();
      expect(reopening).toHaveLength(2);
      await Promise.all(reopening);
      await expect(controls).resolves.toEqual([{ ok: true, result: 2 }, { ok: true, result: 2 }]);
      expect(dropped).toBe(loseConfirmation);
      await vi.advanceTimersByTimeAsync(500);
      await pump();
      for (const id of ['mac', 'windows']) {
        const frames = relay.deliveredTo.get(id) ?? [];
        const requestId = frames.find(env => env.kind === 'link-open')?.id;
        expect(requestId).toBeTruthy();
        expect(frames.some(env => parseTransportAck(env)?.linkRequestId === requestId)).toBe(true);
      }
      const recovered = Promise.all([read(mac, 'windows'), read(windows, 'mac')]);
      await pump();
      await expect(recovered).resolves.toEqual([{ ok: true, result: 1 }, { ok: true, result: 0 }]);
      expect(sockets).toHaveBeenCalledTimes(3);
    } finally {
      peers.forEach(peer => peer.stop());
      vi.useRealTimers();
    }
  });

  it('keeps group RPCs and the second controller alive through local relay loss and peer offline presence', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const owner = makeRelayClient(relay, 'group-owner', timing, continuity);
    const executor = makeRelayClient(relay, 'executor', timing, continuity);
    const other = makeRelayClient(relay, 'other-owner', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions.push(env.src!);
        executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'group result' });
      }
    });
    try {
      owner.start(); executor.start(); other.start(); await pump();
      const opening = Promise.all([owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' }), other.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' })]);
      await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      const sibling = connectDirect({ id: 'other-owner', client: other }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      sockets.mock.results.find(r => r.value.ownerId === 'executor')!.value.push(presence('group-owner', false));
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      expect(executor.hasOfflineDirectPath('group-owner')).toBe(true);
      expect(owner.canSendPush('executor')).toBe(true);
      expect(executor.canSendPush('group-owner')).toBe(true);
      await expect(owner.openLink('executor', { controllerName: 'New offline admission', protocolVersion: 1, appVersion: '1' }))
        .rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      const pending = [owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'group-run' }] }),
        other.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })];
      await pump();
      expect(await Promise.all(pending)).toEqual([{ ok: true, result: 'group result' }, { ok: true, result: 'group result' }]);
      expect(executions.sort()).toEqual(['group-owner', 'other-owner']);
      expect(direct.isOpen()).toBe(true);
      expect(sibling.isOpen()).toBe(true);
      expect(owner.getStatus()).not.toBe('online');
      expect(reliableKinds(relay.deliveredTo.get('executor'), 'invoke')).toBe(0);
      expect(owner.getReliableSendQueueDepth('executor')).toBe(0);
      expect(executor.getReliableSendQueueDepth('group-owner')).toBe(0);
    } finally { owner.stop(); executor.stop(); other.stop(); vi.useRealTimers(); }
  });

  it('blocks new outbound control after an explicit control-off but keeps the retained path for reverse traffic', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    const inverse: Envelope[] = [];
    owner.onFrame(env => { if (env.kind === 'push') inverse.push(env); });
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') { executions.push(env.id!); executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' }); }
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' }); await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      const socket = sockets.mock.results.find(r => r.value.ownerId === 'group-owner')!.value;
      socket.push(presence('executor', true, false));
      await pump();
      expect(owner.getPeerPath('executor')).toBe('direct');
      socket.push(presence('executor', false, false));
      await pump();
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      const rejected = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'send' }] })
        .then(result => ({ result }), error => ({ error }));
      await pump();
      expect(await rejected).toMatchObject({ error: { code: 'REMOTE_DISABLED' } });
      expect(executions).toEqual([]);
      executor.sendPush('group-owner', 'maker:event', { sessionId: 'reverse' });
      await pump();
      expect(inverse).toHaveLength(1);
      owner.restartConnection('test-relay-reconnect');
      await pump();
      expect(owner.getStatus()).toBe('online');
      expect(owner.getPeerPath('executor')).toBe('direct');
      const stillRejected = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'send' }] })
        .then(result => ({ result }), error => ({ error }));
      await pump();
      expect(await stillRejected).toMatchObject({ error: { code: 'REMOTE_DISABLED' } });
      expect(executions).toEqual([]);
      owner.noteRemoteControlEnabled('executor');
      const allowed = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
      await pump();
      await expect(allowed).resolves.toMatchObject({ ok: true });
      expect(executions).toHaveLength(1);
      expect(direct.isOpen()).toBe(true);
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it('keeps a fresh directory control-off gate until positive authority arrives', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') { executions.push(env.id!); executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' }); }
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      owner.noteRemoteControlDisabled('executor');
      const rejected = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'send' }] })
        .then(result => ({ result }), error => ({ error }));
      await pump();
      expect(await rejected).toMatchObject({ error: { code: 'REMOTE_DISABLED' } });
      expect(executions).toEqual([]);
      owner.noteRemoteControlEnabled('executor');
      const allowed = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
      await pump();
      await expect(allowed).resolves.toMatchObject({ ok: true });
      expect(executions).toHaveLength(1);
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it.each(['peer presence', 'relay disconnect'] as const)('notifies when a direct path becomes usable offline after %s', async loss => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const owner = makeRelayClient(relay, 'group-owner', timing, continuity);
    const executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const directReadiness: boolean[] = [];
    owner.onPeerPathChanged(({ deviceId, path }) => {
      if (deviceId === 'executor' && path === 'direct') directReadiness.push(owner.hasOfflineDirectPath(deviceId));
    });
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      expect(directReadiness).toEqual([false]);
      if (loss === 'peer presence') {
        const socket = sockets.mock.results.find(result => result.value.ownerId === 'group-owner')!.value;
        socket.push(presence('executor', false));
        socket.push(presence('executor', false));
      } else {
        relay.disconnect('group-owner');
        expect(owner.getStatus()).not.toBe('online');
      }
      expect(directReadiness).toEqual([false, true]);
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it('keeps new outbound control available through an offline presence mask on a retained path', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') { executions.push(env.id!); executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' }); }
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      const socket = sockets.mock.results.find(r => r.value.ownerId === 'group-owner')!.value;
      socket.push(presence('executor', false, false));
      await pump();
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      expect(owner.getPeerPath('executor')).toBe('direct');
      const result = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'send' }] });
      await pump();
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(executions).toHaveLength(1);
      expect(direct.isOpen()).toBe(true);
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it.each(['DEVICE_OFFLINE', 'REMOTE_DISABLED'] as const)('handles a delayed %s without replaying a rejected write', async code => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    const directReadiness: boolean[] = [];
    owner.onPeerPathChanged(({ deviceId, path }) => {
      if (deviceId === 'executor' && path === 'direct') directReadiness.push(owner.hasOfflineDirectPath(deviceId));
    });
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions.push(env.id!);
        executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' });
      }
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' }); await pump(); await opening;
      relay.dropNext((sender, env) => sender === 'group-owner' && env.kind === 'invoke');
      const rejected = expect(owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'send' }] }))
        .rejects.toMatchObject({ code });
      await pump();
      const socket = sockets.mock.results.find(r => r.value.ownerId === 'group-owner')!.value;
      const write = socket.sent.find((env: Envelope) => env.kind === 'invoke')!;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      socket.push({ v: PROTOCOL_VERSION, kind: 'relay-error', id: write.id,
        payload: { code, message: 'route unavailable', dst: 'executor' } });
      await rejected;
      expect(executions).toEqual([]);
      expect(direct.isOpen()).toBe(code === 'DEVICE_OFFLINE');
      expect(directReadiness).toEqual(code === 'DEVICE_OFFLINE' ? [false, true] : [false]);
      if (code === 'DEVICE_OFFLINE') {
        expect(owner.hasOfflineDirectPath('executor')).toBe(true);
        const next = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
        let settled: unknown;
        void next.then(result => { settled = result; }, error => { settled = error; });
        await pump();
        expect(settled).toMatchObject({ ok: true });
        await expect(next).resolves.toMatchObject({ ok: true });
        expect(executions).toHaveLength(1);
        expect(executions).not.toContain(write.id);
      }
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it.each([false, true])('uses recovered relay after direct loss with peerOffline=%s', async peerOffline => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions.push(env.id!);
        executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'via recovered relay' });
      }
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      owner.connectNow('test-relay-recovery'); await pump();
      expect(owner.getStatus()).toBe('online');
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      if (peerOffline) {
        const socket = sockets.mock.results.filter(r => r.value.ownerId === 'group-owner').at(-1)!.value;
        socket.push(presence('executor', false));
      }
      direct.handles.left!.closed(); await pump();
      expect(owner.hasOfflineDirectPath('executor')).toBe(false);
      expect(owner.isLinkReady('executor')).toBe(!peerOffline);
      if (peerOffline) {
        expect(executions).toEqual([]);
      } else {
        const request = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
        await pump();
        await expect(request).resolves.toEqual({ ok: true, result: 'via recovered relay' });
        expect(executions).toHaveLength(1);
        expect(reliableKinds(relay.deliveredTo.get('executor'), 'invoke')).toBe(1);
      }
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it('releases a retained path at its deadline without reporting peer loss after relay recovery', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions.push(env.id!);
        executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'via relay' });
      }
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' });
      await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      owner.connectNow('test-relay-recovery'); await pump();
      expect(owner.getStatus()).toBe('online');
      expect(direct.isOpen()).toBe(true);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(direct.isOpen()).toBe(false);
      expect(owner.hasOfflineDirectPath('executor')).toBe(false);
      expect(owner.isLinkReady('executor')).toBe(true);
      const request = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
      await pump();
      await expect(request).resolves.toEqual({ ok: true, result: 'via relay' });
      expect(executions).toHaveLength(1);
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it('peeks an expired retained path without side effects and cleans only that target', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const owner = makeRelayClient(relay, 'group-owner', timing, continuity);
    const other = makeRelayClient(relay, 'other-owner', timing, continuity);
    const executor = makeRelayClient(relay, 'executor', timing, continuity);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const executions: string[] = [];
    let ownerMono = 0, otherMono = 0;
    const ownerClock = vi.spyOn(owner as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => ownerMono);
    const otherClock = vi.spyOn(other as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => otherMono);
    const pathChanges: unknown[] = [];
    owner.onPeerPathChanged(change => pathChanges.push(change));
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        executions.push(env.src!);
        executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' });
      }
    });
    try {
      owner.start(); other.start(); executor.start(); await pump();
      const ownerOpening = owner.openLink('executor', { controllerName: 'Owner', protocolVersion: 1, appVersion: '1' });
      const otherOpening = other.openLink('executor', { controllerName: 'Other', protocolVersion: 1, appVersion: '1' });
      await pump(); await Promise.all([ownerOpening, otherOpening]);
      const ownerDirect = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      const otherDirect = connectDirect({ id: 'other-owner', client: other }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      relay.disconnect('other-owner');
      expect(owner.peekOfflineDirectPath('executor')).toBe(true);
      expect(other.peekOfflineDirectPath('executor')).toBe(true);
      const eventsBefore = pathChanges.length;
      ownerMono = 30 * 60_000;
      expect(owner.peekOfflineDirectPath('executor')).toBe(false);
      expect(ownerDirect.isOpen()).toBe(true);
      expect(pathChanges).toHaveLength(eventsBefore);
      expect(other.peekOfflineDirectPath('executor')).toBe(true);
      await expect(owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] }))
        .rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(ownerDirect.isOpen()).toBe(false);
      expect(pathChanges.length).toBeGreaterThan(eventsBefore);
      const neighbour = other.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] });
      await pump();
      await expect(neighbour).resolves.toMatchObject({ ok: true });
      expect(executions).toContain('other-owner');
      expect(otherDirect.isOpen()).toBe(true);
      other.noteRemoteControlDisabled('executor');
      expect(other.peekOfflineDirectPath('executor')).toBe(true);
      await expect(other.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] }))
        .rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
      other.noteRemoteControlEnabled('executor');
      vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
      expect(other.peekOfflineDirectPath('executor')).toBe(false);
      expect(otherDirect.isOpen()).toBe(true);
      await expect(other.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] }))
        .rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      other.stop();
      expect(other.peekOfflineDirectPath('executor')).toBe(false);
    } finally {
      ownerClock.mockRestore(); otherClock.mockRestore();
      owner.stop(); other.stop(); executor.stop(); vi.useRealTimers();
    }
  });

  it('bounds signaling loss to thirty minutes without renewal by traffic or repeated offline reports', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    executor.onFrame(env => {
      if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') executor.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'ok' });
    });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' }); await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      const socket = sockets.mock.results.find(r => r.value.ownerId === 'executor')!.value;
      socket.push(presence('group-owner', false));
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      socket.push(presence('group-owner', false));
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      const request = owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runId: 'group-run' }] });
      await pump(); await request;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(owner.hasOfflineDirectPath('executor')).toBe(false);
      expect(direct.isOpen()).toBe(false);
      expect(owner.canSendPush('executor')).toBe(false);
      await expect(owner.invoke('executor', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] }))
        .rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it.each(['close', 'stop', 'channel-failed', 'device-removed', 'auth-failed', 'replaced'] as const)('ends the retained group path immediately on %s', async action => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    executor.onFrame(env => { if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' }); });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' }); await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      if (action === 'close') owner.closeLink('executor', 'revoked');
      else if (action === 'stop') owner.stop();
      else if (action === 'device-removed') sockets.mock.results[0].value.emit('close', 4410, 'device removed');
      else if (action === 'auth-failed') sockets.mock.results[0].value.emit('close', 1006, '401 Unauthorized');
      else if (action === 'replaced') sockets.mock.results[0].value.emit('close', 4409, 'replaced');
      else direct.handles.left!.closed();
      expect(owner.hasOfflineDirectPath('executor')).toBe(false);
      expect(direct.isOpen()).toBe(false);
      expect(owner.canSendPush('executor')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(executor.getPeerPath('group-owner')).toBe('relay');
    } finally { owner.stop(); executor.stop(); vi.useRealTimers(); }
  });

  it.each(['before-receive', 'before-dispatch'] as const)('bounds a suspended grace %s despite wall-clock rollback', async stage => {
    vi.useFakeTimers();
    const relay = new MemoryRelay(), owner = makeRelayClient(relay, 'group-owner', timing, continuity),
      executor = makeRelayClient(relay, 'executor', timing, continuity);
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    let elapsed = 0;
    const received = vi.fn();
    owner.onFrame(received);
    const clock = vi.spyOn(owner as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => elapsed);
    executor.onFrame(env => { if (env.kind === 'link-open') executor.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' }); });
    try {
      owner.start(); executor.start(); await pump();
      const opening = owner.openLink('executor', { controllerName: 'Group owner', protocolVersion: 1, appVersion: '1' }); await pump(); await opening;
      const direct = connectDirect({ id: 'group-owner', client: owner }, { id: 'executor', client: executor });
      relay.disconnect('group-owner');
      expect(owner.hasOfflineDirectPath('executor')).toBe(true);
      direct.drop.toLeft = true;
      executor.sendPush('group-owner', 'maker:event', { sessionId: 'group-run' });
      const incoming = direct.frames.toLeft.find(env => env.kind === 'push')!;
      if (stage === 'before-dispatch') direct.handles.left!.receive(JSON.stringify(incoming));
      vi.setSystemTime(Date.now() - 60_000);
      elapsed = 30 * 60_000;
      if (stage === 'before-receive') direct.handles.left!.receive(JSON.stringify(incoming));
      await pump();
      expect(received).not.toHaveBeenCalled();
      expect(owner.hasOfflineDirectPath('executor')).toBe(false);
      expect(direct.isOpen()).toBe(false);
    } finally { clock.mockRestore(); owner.stop(); executor.stop(); vi.useRealTimers(); }
  });
});

describe('推送传输编码（push-deflate-v1）', () => {
  const nodeCodec = {
    deflateRawBase64: (text: string, dictionary: string) => deflateRawBase64Sync(text, 4, dictionary).compressed.toString('base64'),
    inflateRawBase64: inflateRawBase64TextBounded,
  };
  const openLink = (client: DeviceLinkClient, relay: MemoryRelay) => Promise.all([
    client.openLink('desktop', { controllerName: 'Controller', protocolVersion: 1, appVersion: '1' }, 500),
    relay.settle(),
  ]);
  const deliveredPushes = (relay: MemoryRelay, dst: string, from = 0) => {
    const bySeq = new Map<number, string[]>();
    for (const env of (relay.deliveredTo.get(dst) ?? []).slice(from)) {
      if (env.kind !== 'push') continue;
      const parsed = parseTransportPayload(env.payload);
      if (!parsed) continue;
      const parts = bySeq.get(parsed.meta.seq) ?? [];
      parts[parsed.meta.segment?.index ?? 0] = parsed.data;
      bySeq.set(parsed.meta.seq, parts);
    }
    return [...bySeq.values()].map((parts) => JSON.parse(parts.join('')) as Record<string, unknown>)
      .filter((push) => typeof push.channel === 'string' && push.channel !== DEVICE_LINK_TRANSPORT_ACK_CHANNEL);
  };
  const isCompressed = (push: Record<string, unknown>) => push.payload === null
    && typeof (push.transfer as { deflateBase64?: unknown } | undefined)?.deflateBase64 === 'string';
  const largeBatch = (n: number) => ({
    sessionId: 'session-1',
    events: Array.from({ length: 6 }, (_, i) => ({
      sessionId: 'session-1',
      event: { type: 'text', data: { text: `第 ${n}-${i} 段：弱网下的流式正文 ✓`, isFinal: false }, source: 'claude-code' },
      persistId: `persist-${n}`,
    })),
  });

  it('只压缩声明能力的控制端收到的较大推送，业务收到的内容与顺序不变；旧控制端 wire 不变', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: nodeCodec });
    const phone = makeRelayClient(relay, 'ios', undefined, { transferCodec: nodeCodec });
    const legacy = makeRelayClient(relay, 'android');
    const offered = new Map<string, unknown>();
    host.onFrame((env) => {
      if (env.kind !== 'link-open' || !env.src || !env.id) return;
      offered.set(env.src, (env.payload as { capabilities?: string[] }).capabilities);
      host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
    });
    const received = new Map<string, unknown[]>();
    for (const [id, client] of [['ios', phone], ['android', legacy]] as const) {
      received.set(id, []);
      client.onFrame((env) => { if (env.kind === 'push') received.get(id)!.push(env.payload); });
    }
    for (const client of [host, phone, legacy]) client.start();
    await relay.settleUntil(() => [host, phone, legacy].every((client) => client.getStatus() === 'online'));
    await openLink(phone, relay);
    await openLink(legacy, relay);
    expect(offered.get('ios')).toContain(DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1);
    expect(offered.get('android')).not.toContain(DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1);

    const pushes = [
      { channel: 'maker:history-view-changed', payload: { sessionId: 'session-1' } },
      { channel: 'maker:event:batch', payload: largeBatch(1) },
      { channel: 'maker:status-changed', payload: { sessionId: 'session-1', status: 'idle' } },
      { channel: 'maker:event:batch', payload: largeBatch(2) },
      { channel: 'local-db:messages:created', payload: { sessionId: 'session-1', message: { id: 'm', content: '长'.repeat(200_000) } } },
    ];
    for (const dst of ['ios', 'android']) {
      for (const push of pushes) host.sendPush(dst, push.channel, push.payload, { dataOwnerId: 'owner', ownerGeneration: 3 });
    }
    await relay.settle();

    const expected = pushes.map((push) => ({ ...push, ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 3 } }));
    expect(received.get('ios')).toEqual(expected);
    expect(received.get('android')).toEqual(expected);
    const phoneWire = deliveredPushes(relay, 'ios');
    expect(phoneWire.map(isCompressed)).toEqual([false, true, false, true, false]);
    expect(phoneWire[1]).toMatchObject({ channel: 'maker:event:batch', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 3 } });
    expect(JSON.stringify(phoneWire[1]).length).toBeLessThan(JSON.stringify(expected[1]).length * 0.6);
    expect(deliveredPushes(relay, 'android')).toEqual(expected);
    for (const client of [host, phone, legacy]) client.stop();
  });

  it('控制端换成不认识压缩推送的版本重新建链：积压的压缩推送换成 skip，之后的推送照旧明文', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: nodeCodec });
    const phone = makeRelayClient(relay, 'ios', undefined, { transferCodec: nodeCodec });
    const invokes: Envelope[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') invokes.push(env);
    });
    host.start();
    phone.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && phone.getStatus() === 'online');
    await openLink(phone, relay);
    void phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 1_000).catch(() => {});
    await relay.settle();
    relay.disconnect('ios');
    phone.stop();
    host.sendInvokeResult('ios', invokes[0]!.id!, { ok: true, result: [] });
    host.sendPush('ios', 'maker:event:batch', largeBatch(1));
    await relay.settle();

    const downgraded = makeRelayClient(relay, 'ios');
    const received: unknown[] = [];
    downgraded.onFrame((env) => { if (env.kind === 'push') received.push(env.payload); });
    downgraded.start();
    await relay.settleUntil(() => downgraded.getStatus() === 'online');
    const before = (relay.deliveredTo.get('ios') ?? []).length;
    await openLink(downgraded, relay);
    host.sendPush('ios', 'maker:event:batch', largeBatch(2));
    await relay.settle();

    const replayed = (relay.deliveredTo.get('ios') ?? []).slice(before)
      .map((env) => parseTransportPayload(env.payload)).filter((parsed) => parsed !== null);
    expect(replayed.some((parsed) => isTransportSkipPayload(JSON.parse(parsed!.data)))).toBe(true);
    expect(replayed.some((parsed) => JSON.parse(parsed!.data)?.transfer !== undefined)).toBe(false);
    expect(received).toEqual([{ channel: 'maker:event:batch', payload: largeBatch(2) }]);
    host.stop();
    downgraded.stop();
  });

  it('字典按能力协商：选双方都有的最大 id，线上标明；不认识的字典 id 不交给业务', () => {
    expect(pushDeflateCapabilities()).toContain(DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1);
    expect(selectPushDeflateDictionary([DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1, 'push-deflate-v99'])).toBe(1);
    expect(selectPushDeflateDictionary(['push-deflate-v99'])).toBeUndefined();
    const push = { channel: 'maker:event:batch', payload: largeBatch(1) };
    const encoded = encodePushTransfer(push, nodeCodec, 1);
    expect(encoded).toMatchObject({ payload: null, transfer: { deflateBase64: expect.any(String) } });
    expect('dict' in (encoded as { transfer: object }).transfer).toBe(false);
    expect(decodePushTransfer(encoded as Parameters<typeof decodePushTransfer>[0], nodeCodec)).toEqual({ ok: true, push });
    for (const dict of [99, '2', 1.5]) {
      const future = { ...(encoded as object), transfer: { ...(encoded as { transfer: object }).transfer, dict } } as Parameters<typeof decodePushTransfer>[0];
      expect(decodePushTransfer(future, nodeCodec)).toMatchObject({ ok: false, reason: expect.stringContaining('dictionary') });
    }
    expect(encodePushTransfer(push, nodeCodec, 99)).toBe(push);
  });

  it('解不开的压缩推送不交给业务、不确认；控制端之后不再声明能力，恢复后推送改为明文送达', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: {
      deflateRawBase64: () => Buffer.from('not a deflate stream').toString('base64'),
    } });
    const phone = makeRelayClient(relay, 'ios', undefined, { transferCodec: nodeCodec, logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const offers: unknown[] = [];
    host.onFrame((env) => {
      if (env.kind !== 'link-open' || !env.src || !env.id) return;
      offers.push((env.payload as { capabilities?: string[] }).capabilities);
      host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
    });
    const received: unknown[] = [];
    phone.onFrame((env) => { if (env.kind === 'push') received.push(env.payload); });
    host.start();
    phone.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && phone.getStatus() === 'online');
    await openLink(phone, relay);
    host.sendPush('ios', 'maker:event:batch', largeBatch(1));
    await relay.settle();
    expect(received).toEqual([]);
    expect(deliveredPushes(relay, 'ios').map(isCompressed)).toEqual([true]);

    await openLink(phone, relay);
    host.sendPush('ios', 'maker:event:batch', largeBatch(2));
    await relay.settle();
    expect(offers.at(0)).toContain(DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1);
    expect(offers.at(-1)).not.toContain(DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1);
    expect(received).toEqual([{ channel: 'maker:event:batch', payload: largeBatch(2) }]);
    host.stop();
    phone.stop();
  });

  it('互控时对端在出站 accept 里换了 stream（重启、能力未知）：停止压缩，直到它再以控制端声明', async () => {
    const relay = new MemoryRelay();
    const desktop = makeRelayClient(relay, 'desktop', undefined, { transferCodec: nodeCodec });
    const peer = makeRelayClient(relay, 'peer', undefined, { transferCodec: nodeCodec });
    const accept = (client: DeviceLinkClient) => client.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) client.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
    });
    accept(desktop);
    accept(peer);
    desktop.start();
    peer.start();
    await relay.settleUntil(() => desktop.getStatus() === 'online' && peer.getStatus() === 'online');
    await openLink(peer, relay);
    await Promise.all([desktop.openLink('peer', { controllerName: 'Desktop', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
    desktop.sendPush('peer', 'maker:event:batch', largeBatch(1));
    await relay.settle();
    expect(deliveredPushes(relay, 'peer').map(isCompressed)).toEqual([true]);

    relay.disconnect('peer');
    peer.stop();
    const restarted = makeRelayClient(relay, 'peer');
    accept(restarted);
    restarted.start();
    await relay.settleUntil(() => restarted.getStatus() === 'online');
    const before = (relay.deliveredTo.get('peer') ?? []).length;
    await Promise.all([desktop.openLink('peer', { controllerName: 'Desktop', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
    desktop.sendPush('peer', 'maker:event:batch', largeBatch(2));
    await relay.settle();
    expect(deliveredPushes(relay, 'peer', before).map(isCompressed)).toEqual([false]);
    desktop.stop();
    restarted.stop();
  });
});

describe('可靠层 ACK 编码（ack-v2）', () => {
  it.each([false, true])('只对声明了能力的对端发紧凑且延后的 ACK（declared=%s）', async (declared) => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000 } });
    const settle = () => vi.advanceTimersByTimeAsync(1);
    try {
      h.client.start(); await settle(); h.current().ack();
      const streamId = 'remote-stream-0123456789';
      const linked = establishInboundReliableLink(h, streamId, 1, 'dev-b', [
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE,
        ...(declared ? [DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2] : []),
      ]);
      await settle(); await linked;
      const received: unknown[] = [];
      h.client.onFrame((env) => { if (env.kind === 'push') received.push(env.payload); });
      const acks = () => h.current().sent.map(parseTransportAck).filter((ack) => ack && !ack.linkRequestId);
      for (let seq = 1; seq <= 3; seq++) {
        encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
          payload: { channel: 'maker:event:batch', payload: { seq } } }, streamId, seq).forEach((frame) => h.current().push(frame));
        await settle();
      }
      expect(received).toEqual([1, 2, 3].map((seq) => ({ channel: 'maker:event:batch', payload: { seq } })));
      if (declared) {
        const prefix = streamId.slice(0, 12);
        expect(acks()).toEqual([{ streamId: prefix, ackSeq: 2, streamPrefix: true, delayed: true }]);
        await vi.advanceTimersByTimeAsync(TRANSPORT_DELAYED_ACK_MS);
        expect(acks()).toEqual([2, 3].map((ackSeq) => ({ streamId: prefix, ackSeq, streamPrefix: true, delayed: true })));
      } else {
        expect(acks()).toEqual([1, 2, 3].map((ackSeq) => ({ streamId, ackSeq })));
      }

      const reliableFrames = () => h.current().sent.filter((env) => env.kind === 'push' && parseTransportPayload(env.payload));
      h.client.sendPush('dev-b', 'maker:status-changed', { sessionId: 's', status: 'idle' });
      const small = reliableFrames().at(-1)!.payload as Record<string, unknown>;
      const hostStream = (h.current().sent.find((env) => env.kind === 'link-accept')!.payload as { transportStreamId: string }).transportStreamId;
      const depth = h.client.getReliableSendQueueDepth('dev-b');
      const pushSeq = parseTransportPayload(small)!.meta.seq;
      h.current().push({ v: PROTOCOL_VERSION, kind: 'push', src: 'dev-b',
        payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { s: hostStream.slice(0, 12), a: pushSeq } } });
      await settle();
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(declared ? depth - 1 : depth);
    } finally { h.client.stop(); vi.useRealTimers(); }
  });

  it('新版之间：紧凑 ACK 往返后内容完整，延后窗口到点后发送队列清空', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const phone = makeRelayClient(relay, 'ios');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    try {
      host.onFrame((env) => {
        if (env.kind === 'link-open' && env.src && env.id) host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
        if (env.kind === 'invoke' && env.src && env.id) host.sendInvokeResult(env.src, env.id, { ok: true, result: { echo: env.payload } });
      });
      const pushes: unknown[] = [];
      phone.onFrame((env) => { if (env.kind === 'push') pushes.push(env.payload); });
      host.start();
      phone.start();
      await pump();
      const opening = phone.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500);
      await pump();
      await opening;
      const call = phone.invoke('desktop', { channel: 'local-db:sessions:get', args: ['引号 "与" 反斜杠 \\'] }, 1_000);
      for (let i = 0; i < 3; i++) host.sendPush('ios', 'maker:status-changed', { sessionId: 's', status: `第 ${i} 次 "quoted"` });
      await pump();
      await expect(call).resolves.toEqual({ ok: true, result: { echo: { channel: 'local-db:sessions:get', args: ['引号 "与" 反斜杠 \\'] } } });
      expect(pushes).toEqual([0, 1, 2].map((i) => ({ channel: 'maker:status-changed', payload: { sessionId: 's', status: `第 ${i} 次 "quoted"` } })));
      await vi.advanceTimersByTimeAsync(TRANSPORT_DELAYED_ACK_MS);
      await pump();
      expect(host.getReliableSendQueueDepth('ios')).toBe(0);
      expect(phone.getReliableSendQueueDepth('desktop')).toBe(0);
    } finally {
      host.stop();
      phone.stop();
      vi.useRealTimers();
    }
  });
});

it('keeps history validators across twelve uncached MCP opens and polls while retaining gzip', async () => {
  const codec = {
    gzipBase64: (text: string) => gzipSync(Buffer.from(text)).toString('base64'),
    gunzipBase64: (text: string, maxChars: number) => gunzipSync(Buffer.from(text, 'base64'), { maxOutputLength: maxChars }).toString(),
    contentTag: (text: string) => createHash('sha256').update(text).digest('hex'),
  };
  const relay = new MemoryRelay();
  const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: codec });
  const metrics = vi.fn();
  const viewer = makeRelayClient(relay, 'ios', undefined, { transferCodec: codec, invokeMetrics: { enabled: () => true, record: metrics } });
  const history = { version: 1, items: [{ type: 'messages', key: 'm1', messages: [{
    id: 'm1', clientId: 'm1', role: 'user', content: 'history'.repeat(100_000), createdAt: '2026-11-14T00:00:00.000Z',
  }] }], hasMore: false, nextCursor: null };
  const app = { viewId: 'view', html: '<body>App', sdk: { source: 'sdk'.repeat(120_000) } };
  const handled: InvokePayload[] = [];
  const off = host.onFrame(env => {
    if (env.kind === 'link-open' && env.src && env.id) host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
    if (env.kind === 'invoke' && env.src && env.id) {
      const input = env.payload as InvokePayload;
      handled.push(input);
      host.sendInvokeResult(env.src, env.id, { ok: true, result: input.channel === 'maker:mcp-apps:v1' ? app : history });
    }
  });
  try {
    host.start(); viewer.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && viewer.getStatus() === 'online');
    await Promise.all([viewer.openLink('desktop', { controllerName: 'viewer', protocolVersion: 1, appVersion: '1' }, 500), relay.settle()]);
    const call = async (payload: InvokePayload, noResultCache?: boolean) => {
      const pending = viewer.invoke('desktop', payload, 1_000, { noResultCache });
      await relay.settle();
      return pending;
    };
    const page = { channel: 'local-db:messages:view', args: ['task', { before: 'older' }] };
    await expect(call(page)).resolves.toMatchObject({ ok: true, result: history });
    const open = { channel: 'maker:mcp-apps:v1', args: ['task', { op: 'open', openId: 'cached' }] };
    await call(open);
    await call(open, false);
    expect(handled.at(-1)!.transfer?.ifNoneMatch).toEqual(expect.any(String));
    await call(open, true);
    expect(handled.at(-1)!.transfer).toEqual({ gzip: 1 });
    for (let i = 0; i < 12; i++) for (const op of ['open', 'poll']) {
      await expect(call({ channel: 'maker:mcp-apps:v1', args: ['task', { op, openId: `open-${i}`, after: i }] }, true))
        .resolves.toEqual({ ok: true, result: app });
      expect(handled.at(-1)!.transfer).toEqual({ gzip: 1 });
      expect(handled.at(-1)).not.toHaveProperty('noResultCache');
      expect(metrics.mock.calls.filter(([event]) => event.phase === 'result').at(-1)![0].gzip).toBe(true);
    }
    await expect(call(page)).resolves.toMatchObject({ ok: true, result: history });
    expect(handled.at(-1)!.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(metrics.mock.calls.filter(([event]) => event.phase === 'result').at(-1)![0].notModified).toBe(true);
  } finally { off(); viewer.stop(); host.stop(); }
});

describe('listing read coalescing and stale read invoke-result retirement', () => {
  it('retires queued remote resource listings at the negotiated deadline on reconnect', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 10_000 } });
    let now = 1_000;
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    const open = async (stream: string) => {
      const linked = establishInboundReliableLink(h, stream, 1, 'phone', [
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
      ]);
      await vi.advanceTimersByTimeAsync(1);
      await linked;
    };
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      await open('resources');
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
        const [frame] = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'resources-' + i, dst: 'self',
          payload: { channel: 'maker:remote-resources:list', args: [] } }, 'resources', i + 1, 1, 4_000);
        ws.push({ ...frame!, src: 'phone' });
      }
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
        h.client.sendInvokeResult('phone', 'resources-' + i, { ok: true, result: [] });
      }
      now += 3_999;
      expect(h.client.getReliableSendQueueDepth('phone')).toBe(MAX_TRANSPORT_PENDING_MESSAGES);
      expect(() => h.client.sendInvokeResult('phone', 'live', { ok: true, result: 1 })).toThrow(/buffer is full/);
      expect(h.client.hasPendingInvokeResult('phone', 'resources-0')).toBe(true);
      now += 2;
      const before = ws.sent.length;
      await open('replacement');
      expect(h.client.hasPendingInvokeResult('phone', 'resources-0')).toBe(false);
      h.client.sendInvokeResult('phone', 'live', { ok: true, result: 1 });
      expect(ws.sent.slice(before).filter(env => env.kind === 'invoke-result').map(env => env.id)).toEqual(['live']);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each(['maker:list-agent-commands', 'maker:list-agent-skills'] as const)(
    'coalesces concurrent forced %s reads across palette refresh IDs',
    async (channel) => {
      const coalescer = new RemoteListingReadCoalescer(() => 0);
      const send = vi.fn(async () => ({ ok: true as const, result: [] }));
      const reads = Array.from({ length: 4 }, (_, index) => coalescer.run(
        'scope', 'desktop', { channel, args: ['pi', { forceReload: true, paletteRefreshId: String(index) }] },
        'foreground', 5_000, undefined, (_priority, _budget, execute) => execute(), send,
      ));
      await Promise.all(reads);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each([true, false])('avoids old paired inspections when merging forced Pi reads (dispatched=%s)', async (dispatched) => {
    const coalescer = new RemoteListingReadCoalescer(() => 0);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const read = (paletteRefreshId: string) => coalescer.run(
      'scope', 'desktop', { channel: 'maker:list-agent-skills', args: ['pi', { forceReload: true, paletteRefreshId }] },
      'foreground', 5_000, undefined, (_priority, _budget, execute) => dispatched ? execute() : blocked.then(execute),
      async ({ payload }) => {
        const options = payload.args?.[1] as { paletteRefreshId?: string };
        await blocked;
        return { ok: true, result: options.paletteRefreshId === 'old' ? ['first'] : ['first', 'added'] };
      },
    );
    const active = dispatched ? read('active') : null;
    const old = read('old');
    const latest = read('latest');
    release();
    await Promise.all([active, old]);
    await expect(latest).resolves.toMatchObject({ result: ['first', 'added'] });
  });

  it('reports pre-write backpressure after one admission attempt', async () => {
    const coalescer = new RemoteListingReadCoalescer(() => 0);
    const failure = new DeviceLinkError('BACKPRESSURE', 'queue full');
    const execute = vi.fn();
    const admit = vi.fn(async () => {
      if (admit.mock.calls.length > 1) throw new Error('unexpected immediate retry');
      throw failure;
    });
    const result = coalescer.run('scope', 'desktop', { channel: 'local-db:sessions:list', args: [] },
      'foreground', 500, undefined, admit, execute);
    await expect(result).rejects.toMatchObject({ code: 'BACKPRESSURE' });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps catalog reads coalesced after an account read but invalidates them after an account write settles', async () => {
    const coalescer = new RemoteListingReadCoalescer(() => 0);
    const flights: Array<{ resolve: (result: InvokeResultPayload) => void }> = [];
    const read = () => coalescer.run(
      'scope', 'desktop', { channel: 'maker:list-plugin-engines', args: [] }, 'foreground', 5_000, undefined,
      (_priority, _budget, execute) => execute(),
      () => new Promise(resolve => flights.push({ resolve })),
    )!;

    const first = read();
    coalescer.onInvokeSettled('desktop', 'maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }]);
    const shared = read();
    expect(flights).toHaveLength(1);

    coalescer.onInvokeSettled('desktop', 'maker:subscription-accounts', [{ action: 'switch', providerId: 'openai' }]);
    const fresh = read();
    flights[0]!.resolve({ ok: true, result: ['before-switch'] });
    await expect(first).resolves.toEqual({ ok: true, result: ['before-switch'] });
    await expect(shared).resolves.toEqual({ ok: true, result: ['before-switch'] });
    await vi.waitFor(() => expect(flights).toHaveLength(2));
    flights[1]!.resolve({ ok: true, result: ['after-switch'] });
    await expect(fresh).resolves.toEqual({ ok: true, result: ['after-switch'] });
  });

  it('keeps a longer listing read queued after the shorter read expires before dispatch', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const scheduler = new InvokeScheduler();
    const coalescer = new RemoteListingReadCoalescer(Date.now);
    const payload: InvokePayload = { channel: 'local-db:sessions:list', args: [] };
    const send = vi.fn(async () => ({ ok: true as const, result: 'new list' }));
    const running = Array.from({ length: 12 }, () =>
      scheduler.run('desktop', 'foreground', 2_000, () => blocker));
    const submit = (budget: number) => coalescer.run(
      'scope', 'desktop', payload, 'foreground', budget, undefined,
      (priority, wait, execute) => scheduler.run('desktop', priority, wait, execute),
      send,
    ) ?? scheduler.run('desktop', 'foreground', budget, send);
    try {
      const short = submit(350).catch((error) => error);
      await vi.advanceTimersByTimeAsync(20);
      const long = submit(1_500).catch((error) => error);
      await vi.advanceTimersByTimeAsync(580);
      expect(await short).toMatchObject({ code: 'BACKPRESSURE' });
      expect(send).not.toHaveBeenCalled();
      release();
      await expect(long).resolves.toEqual({ ok: true, result: 'new list' });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all(running);
      vi.useRealTimers();
    }
  });

  it('upgrades a queued command listing payload with forceReload when a forced caller joins before dispatch', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const scheduler = new InvokeScheduler();
    const coalescer = new RemoteListingReadCoalescer(Date.now);
    const plainPayload: InvokePayload = { channel: 'maker:list-agent-commands', args: ['pi'] };
    const forcedPayload: InvokePayload = { channel: 'maker:list-agent-commands', args: ['pi', { forceReload: true }] };
    const send = vi.fn(async (ctx?: { payload: InvokePayload }) => {
      await blocker;
      void ctx;
      return { ok: true as const, result: [] };
    });
    const running = Array.from({ length: 12 }, () =>
      scheduler.run('desktop', 'foreground', 2_000, () => blocker));
    const submit = (payload: InvokePayload, budget: number) => coalescer.run(
      'scope', 'desktop', payload, 'foreground', budget, undefined,
      (priority, wait, execute) => scheduler.run('desktop', priority, wait, execute),
      send,
    ) ?? scheduler.run('desktop', 'foreground', budget, send);
    try {
      const plain = submit(plainPayload, 1_500).catch((error) => error);
      await vi.advanceTimersByTimeAsync(20);
      const forced = submit(forcedPayload, 1_500).catch((error) => error);
      await vi.advanceTimersByTimeAsync(20);
      release();
      await Promise.all([plain, forced]);
      expect(send).toHaveBeenCalledTimes(1);
      const wireCtx = send.mock.calls[0]?.[0] as { payload: InvokePayload } | undefined;
      expect(wireCtx?.payload.args?.[1]).toMatchObject({ forceReload: true });
    } finally {
      release();
      await Promise.all(running);
      vi.useRealTimers();
    }
  });

  it('evicts retired records alongside the inbound request history', () => {
    const host = makeRelayClient(new MemoryRelay(), 'desktop') as unknown as {
      rememberInboundInvokeChannel(env: Envelope): void;
      retireInboundReadResults(dst: string, ids: string[]): void;
      isInboundReadInvokeRetired(dst: string, id: string): boolean;
      inboundInvokeDeadlines: Map<string, number>;
    };
    for (let id = 0; id < 520; id++) {
      host.rememberInboundInvokeChannel({ src: 'ios', id: String(id), payload: { channel: 'local-db:sessions:list' } } as Envelope);
      host.retireInboundReadResults('ios', [String(id)]);
    }
    expect(host.inboundInvokeDeadlines.size).toBe(512);
    expect(host.isInboundReadInvokeRetired('ios', '0')).toBe(false);
    expect(host.isInboundReadInvokeRetired('ios', '519')).toBe(true);
  });

  it('coalesces duplicate listing reads, serializes fresh bursts into one delta follow-up, and isolates per-caller guards and args', async () => {
    vi.useFakeTimers();
    const codec = {
      gzipBase64: (text: string) => gzipSync(Buffer.from(text)).toString('base64'),
      gunzipBase64: (text: string, maxChars: number) => gunzipSync(Buffer.from(text, 'base64'), { maxOutputLength: maxChars }).toString(),
      contentTag: (text: string) => createHash('sha256').update(text).digest('hex'),
    };
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', undefined, { transferCodec: codec });
    const phone = makeRelayClient(relay, 'ios', undefined, { transferCodec: codec });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const pendingHostReplies: Array<{ src: string; id: string; payload: InvokePayload }> = [];
    let version = 1;
    const makeRows = (v: number) => Array.from({ length: 80 }, (_, i) => ({
      id: `s-${i}`,
      title: i === 0 ? `v-${v}` : `steady-${i}`,
      preview: '会话摘要内容'.repeat(20),
    }));
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        pendingHostReplies.push({ src: env.src, id: env.id, payload: env.payload as InvokePayload });
      }
    });
    try {
      host.start();
      phone.start();
      await pump();
      const opening = phone.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500);
      await pump();
      await opening;

      const r1 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 5_000);
      const r2 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'all', { includePinned: false }] }, 5_000);
      const rShort = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 200).catch((e: unknown) => e);
      const rCancelled = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 5_000, {
        preSend: () => { throw new Error('caller-aborted'); },
      }).catch((e: unknown) => e);
      const rActiveOnly = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'active'] }, 5_000);
      await pump();

      expect(await rCancelled).toMatchObject({ message: 'caller-aborted' });
      expect(pendingHostReplies).toHaveLength(2);

      const f1 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'all', { fresh: true }] }, 5_000);
      const f2 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'all', { fresh: true }] }, 5_000);
      const f3 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'all', { fresh: false }] }, 5_000);
      await pump();
      expect(pendingHostReplies).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(250);
      expect(await rShort).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(pendingHostReplies).toHaveLength(2);

      const firstAll = pendingHostReplies[0]!;
      const firstActive = pendingHostReplies[1]!;
      host.sendInvokeResult(firstAll.src, firstAll.id, { ok: true, result: makeRows(version) });
      host.sendInvokeResult(firstActive.src, firstActive.id, { ok: true, result: [{ id: 'active-only' }] });
      await pump();

      const res1 = await r1;
      const res2 = await r2;
      expect(res1).toEqual({ ok: true, result: makeRows(1) });
      expect(res2).toEqual({ ok: true, result: makeRows(1) });
      expect(res1.ok && res2.ok && res1.result !== res2.result).toBe(true);
      await expect(rActiveOnly).resolves.toEqual({ ok: true, result: [{ id: 'active-only' }] });

      expect(pendingHostReplies).toHaveLength(3);
      const followUp = pendingHostReplies[2]!;
      expect(followUp.payload.args?.[2]).toMatchObject({ fresh: true });
      expect(followUp.payload.transfer?.ifNoneMatch).toEqual(expect.any(String));

      version = 2;
      host.sendInvokeResult(followUp.src, followUp.id, { ok: true, result: makeRows(version) });
      await pump();
      await expect(Promise.all([f1, f2, f3])).resolves.toEqual([
        { ok: true, result: makeRows(2) },
        { ok: true, result: makeRows(2) },
        { ok: true, result: makeRows(2) },
      ]);
      expect(pendingHostReplies).toHaveLength(3);
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent maker:get-capabilities and maker:provider:list reads while isolating args, live noResultCache, source pushes and scoped peers', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const pendingHostReplies: Array<{ src: string; id: string; payload: InvokePayload }> = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        pendingHostReplies.push({ src: env.src, id: env.id, payload: env.payload as InvokePayload });
      }
    });
    try {
      host.start();
      controller.start();
      await pump();
      const opening = controller.openLink('desktop', { controllerName: 'Desktop', protocolVersion: 1, appVersion: '1' }, 500);
      await pump();
      await opening;

      const capWin1 = controller.invoke('desktop', { channel: 'maker:get-capabilities', args: ['claude-code'] }, 5_000);
      const capWin4 = controller.invoke('desktop', { channel: 'maker:get-capabilities', args: ['claude-code'] }, 5_000);
      const capCodex = controller.invoke('desktop', { channel: 'maker:get-capabilities', args: ['codex'] }, 5_000);
      const provWin1 = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000);
      const provWin4 = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000);
      const provLive = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000, { noResultCache: true });
      await pump();

      expect(pendingHostReplies).toHaveLength(4);
      const [claudeWire, codexWire, provCoalescedWire, provLiveWire] = pendingHostReplies;

      host.sendInvokeResult(claudeWire!.src, claudeWire!.id, { ok: true, result: { availableModels: [{ id: 'claude-opus' }] } });
      host.sendPush('ios', 'maker:provider:changed', {});
      await pump();
      const provAfterPush = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000);
      await pump();
      expect(pendingHostReplies).toHaveLength(5);

      const provAfterPushWire = pendingHostReplies[4]!;
      host.sendInvokeResult(codexWire!.src, codexWire!.id, { ok: true, result: { availableModels: [{ id: 'gpt-5' }] } });
      host.sendInvokeResult(provCoalescedWire!.src, provCoalescedWire!.id, { ok: true, result: { providers: [{ id: 'v1' }] } });
      host.sendInvokeResult(provLiveWire!.src, provLiveWire!.id, { ok: true, result: { providers: [{ id: 'live' }] } });
      host.sendInvokeResult(provAfterPushWire.src, provAfterPushWire.id, { ok: true, result: { providers: [{ id: 'v2' }] } });
      await pump();

      const [resCap1, resCap4, resCodex, resProv1, resProv4, resProvLive, resProvAfter] = await Promise.all([
        capWin1, capWin4, capCodex, provWin1, provWin4, provLive, provAfterPush,
      ]);
      expect(resCap1).toEqual({ ok: true, result: { availableModels: [{ id: 'claude-opus' }] } });
      expect(resCap4).toEqual({ ok: true, result: { availableModels: [{ id: 'claude-opus' }] } });
      expect(resCap1.ok && resCap4.ok && resCap1.result !== resCap4.result).toBe(true);
      expect(resCodex).toEqual({ ok: true, result: { availableModels: [{ id: 'gpt-5' }] } });
      expect(resProv1).toEqual({ ok: true, result: { providers: [{ id: 'v1' }] } });
      expect(resProv4).toEqual({ ok: true, result: { providers: [{ id: 'v1' }] } });
      expect(resProv1.ok && resProv4.ok && resProv1.result !== resProv4.result).toBe(true);
      expect(resProvLive).toEqual({ ok: true, result: { providers: [{ id: 'live' }] } });
      expect(resProvAfter).toEqual({ ok: true, result: { providers: [{ id: 'v2' }] } });

      for (const [idx, pushChannel] of (['provider-group:changed', 'maker:model-catalog:changed', 'maker:agents:changed'] as const).entries()) {
        const beforeCount = pendingHostReplies.length;
        const preFlight = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000);
        await pump();
        expect(pendingHostReplies).toHaveLength(beforeCount + 1);

        host.sendPush('ios', 'local-db:sessions:changed', {});
        await pump();
        const sameEpochJoin = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000);
        await pump();
        expect(pendingHostReplies).toHaveLength(beforeCount + 1);

        host.sendPush('ios', pushChannel, {});
        await pump();
        const postPushFlight = controller.invoke('desktop', { channel: 'maker:provider:list', args: [] }, 5_000);
        await pump();
        expect(pendingHostReplies).toHaveLength(beforeCount + 2);

        const oldWire = pendingHostReplies[beforeCount]!;
        const freshWire = pendingHostReplies[beforeCount + 1]!;
        host.sendInvokeResult(oldWire.src, oldWire.id, { ok: true, result: { rev: `old-${idx}` } });
        host.sendInvokeResult(freshWire.src, freshWire.id, { ok: true, result: { rev: `fresh-${idx}` } });
        await pump();
        expect(await preFlight).toEqual({ ok: true, result: { rev: `old-${idx}` } });
        expect(await sameEpochJoin).toEqual({ ok: true, result: { rev: `old-${idx}` } });
        expect(await postPushFlight).toEqual({ ok: true, result: { rev: `fresh-${idx}` } });
      }

      const coalescer = new RemoteListingReadCoalescer(() => 0);
      const scopedRun = coalescer.run(
        'scope',
        providerShareHostPeer('share-1', 'desktop'),
        { channel: 'maker:get-capabilities', args: ['claude-code'] },
        'background',
        5_000,
        undefined,
        (_p, _b, exec) => exec(),
        async () => ({ ok: true, result: {} }),
      );
      expect(scopedRun).toBeNull();

      const resourceWireCalls: Array<{ channel: string; args?: unknown[]; resolve(res: InvokeResultPayload): void }> = [];
      const runResource = (channel: string, args: unknown[]) =>
        coalescer.run(
          'scope',
          'desktop',
          { channel, args },
          'background',
          5_000,
          undefined,
          (_p, _b, exec) => exec(),
          (ctx) => new Promise((resolve) => {
            resourceWireCalls.push({ channel: ctx.payload.channel, args: ctx.payload.args, resolve });
          }),
        )!;
      const composer1 = runResource('ghosts:composer-list', ['/repo-a', { iconRefs: 1, knownIcons: ['b', 'a'] }]);
      const composer2 = runResource('ghosts:composer-list', ['/repo-a', { iconRefs: 1, knownIcons: ['a', 'b'] }]);
      expect(resourceWireCalls).toHaveLength(1);
      coalescer.onSourcePush('desktop', 'maker:remote-resources:changed');
      const composerAfterPush = runResource('ghosts:composer-list', ['/repo-a', { iconRefs: 1, knownIcons: ['a', 'b'] }]);
      expect(resourceWireCalls).toHaveLength(2);
      resourceWireCalls[0]!.resolve({ ok: true, result: [{ id: 'old' }] });
      resourceWireCalls[1]!.resolve({ ok: true, result: [{ id: 'new' }] });
      expect(await composer1).toEqual({ ok: true, result: [{ id: 'old' }] });
      expect(await composer2).toEqual({ ok: true, result: [{ id: 'old' }] });
      expect(await composerAfterPush).toEqual({ ok: true, result: [{ id: 'new' }] });

      for (const pushChannel of ['maker:plugin-engines:changed', 'maker:controlled-plugin-engines:changed'] as const) {
        const before = resourceWireCalls.length;
        const engineRead1 = runResource('maker:list-plugin-engines', []);
        const engineRead2 = runResource('maker:list-plugin-engines', []);
        expect(resourceWireCalls).toHaveLength(before + 1);
        coalescer.onSourcePush('desktop', pushChannel);
        const engineReadAfter = runResource('maker:list-plugin-engines', []);
        expect(resourceWireCalls).toHaveLength(before + 2);
        resourceWireCalls[before]!.resolve({ ok: true, result: [{ id: 'old-engine' }] });
        resourceWireCalls[before + 1]!.resolve({ ok: true, result: [{ id: 'fresh-engine' }] });
        expect(await engineRead1).toEqual({ ok: true, result: [{ id: 'old-engine' }] });
        expect(await engineRead2).toEqual({ ok: true, result: [{ id: 'old-engine' }] });
        expect(await engineReadAfter).toEqual({ ok: true, result: [{ id: 'fresh-engine' }] });
      }

      const beforeSwitchDedup = resourceWireCalls.length;
      const bgEngine = runResource('maker:list-plugin-engines', []);
      const fgEngine = coalescer.run(
        'scope',
        'desktop',
        { channel: 'maker:list-plugin-engines', args: [] },
        'foreground',
        5_000,
        undefined,
        (_p, _b, exec) => exec(),
        (ctx) => new Promise((resolve) => {
          resourceWireCalls.push({ channel: ctx.payload.channel, args: ctx.payload.args, resolve });
        }),
      )!;
      expect(resourceWireCalls).toHaveLength(beforeSwitchDedup + 1);
      resourceWireCalls[beforeSwitchDedup]!.resolve({ ok: true, result: [{ id: 'shared-engine' }] });
      expect(await bgEngine).toEqual({ ok: true, result: [{ id: 'shared-engine' }] });
      expect(await fgEngine).toEqual({ ok: true, result: [{ id: 'shared-engine' }] });

      const draftBefore = resourceWireCalls.length;
      const runFg = (channel: string, args: unknown[], noResultCache?: boolean) =>
        coalescer.run(
          'scope',
          'desktop',
          { channel, args },
          'foreground',
          5_000,
          noResultCache ? { noResultCache: true } : undefined,
          (_p, _b, exec) => exec(),
          (ctx) => new Promise((resolve) => {
            resourceWireCalls.push({ channel: ctx.payload.channel, args: ctx.payload.args, resolve });
          }),
        );
      const draft1 = runFg('maker:composer-draft:get', ['sess-1'])!;
      const draft2 = runFg('maker:composer-draft:get', ['sess-1'])!;
      expect(resourceWireCalls).toHaveLength(draftBefore + 1);
      coalescer.onInvokeSettled('desktop', 'maker:composer-draft:mutate', [{ sessionKey: 'sess-1' }]);
      const draftAfterMutate = runFg('maker:composer-draft:get', ['sess-1'])!;
      expect(resourceWireCalls).toHaveLength(draftBefore + 2);
      resourceWireCalls[draftBefore]!.resolve({ ok: true, result: { revision: 1 } });
      resourceWireCalls[draftBefore + 1]!.resolve({ ok: true, result: { revision: 2 } });
      expect(await draft1).toEqual({ ok: true, result: { revision: 1 } });
      expect(await draft2).toEqual({ ok: true, result: { revision: 1 } });
      expect(await draftAfterMutate).toEqual({ ok: true, result: { revision: 2 } });

      const interBefore = resourceWireCalls.length;
      const i1 = runFg('maker:get-pending-interactions', ['sess-1'])!;
      const i2 = runFg('maker:get-pending-interactions', ['sess-1'])!;
      const i3 = runFg('maker:get-pending-interactions', ['sess-1'])!;
      expect(runFg('maker:get-pending-interactions', ['sess-1'], true)).toBeNull();
      expect(resourceWireCalls).toHaveLength(interBefore + 1);
      coalescer.onSourcePush('desktop', 'maker:interaction-request');
      const iAfterPush = runFg('maker:get-pending-interactions', ['sess-1'])!;
      expect(resourceWireCalls).toHaveLength(interBefore + 2);
      resourceWireCalls[interBefore]!.resolve({ ok: true, result: [] });
      resourceWireCalls[interBefore + 1]!.resolve({ ok: true, result: [{ id: 'req-1' }] });
      expect(await Promise.all([i1, i2, i3])).toEqual([
        { ok: true, result: [] },
        { ok: true, result: [] },
        { ok: true, result: [] },
      ]);
      expect(await iAfterPush).toEqual({ ok: true, result: [{ id: 'req-1' }] });

      const skillGate: Array<() => void> = [];
      const skillWireCalls: Array<{ args?: unknown[]; resolve(res: InvokeResultPayload): void }> = [];
      const runSkills = (args: unknown[]) =>
        coalescer.run(
          'scope',
          'desktop',
          { channel: 'maker:list-agent-skills', args },
          'foreground',
          5_000,
          undefined,
          (_p, _b, exec) => new Promise((resolve, reject) => {
            skillGate.push(() => void exec().then(resolve, reject));
          }),
          (ctx) => new Promise((resolve) => {
            skillWireCalls.push({ args: ctx.payload.args, resolve });
          }),
        )!;
      const skillQueued = runSkills(['claude-code', { workingDir: '/repo' }]);
      const skillReloadQueued = runSkills(['claude-code', { workingDir: '/repo', forceReload: true }]);
      expect(skillGate).toHaveLength(1);
      skillGate.shift()!();
      await Promise.resolve();
      expect(skillWireCalls).toHaveLength(1);
      expect(skillWireCalls[0]!.args).toEqual(['claude-code', { workingDir: '/repo', forceReload: true }]);
      const skillReloadInFlight = runSkills(['claude-code', { workingDir: '/repo', forceReload: true }]);
      skillWireCalls[0]!.resolve({ ok: true, result: { skills: ['v1'] } });
      expect(await skillQueued).toEqual({ ok: true, result: { skills: ['v1'] } });
      expect(await skillReloadQueued).toEqual({ ok: true, result: { skills: ['v1'] } });
      await Promise.resolve();
      expect(skillGate).toHaveLength(1);
      skillGate.shift()!();
      await Promise.resolve();
      expect(skillWireCalls).toHaveLength(2);
      expect(skillWireCalls[1]!.args).toEqual(['claude-code', { workingDir: '/repo', forceReload: true }]);
      skillWireCalls[1]!.resolve({ ok: true, result: { skills: ['v2'] } });
      expect(await skillReloadInFlight).toEqual({ ok: true, result: { skills: ['v2'] } });
    } finally {
      controller.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('continues a 1500ms listing caller joined 5ms after a 350ms caller with exact remaining budget and no 100ms floor', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const advance = async (ms: number) => {
      const end = nowMs + ms;
      while (nowMs < end) {
        const step = Math.min(5, end - nowMs);
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    const directCoalescer = new RemoteListingReadCoalescer(() => nowMs);
    let directWireCalls = 0;
    const runDirect = (timeoutMs: number) =>
      directCoalescer.run(
        'scope',
        'desktop',
        { channel: 'local-db:sessions:list', args: [] },
        'foreground',
        timeoutMs,
        undefined,
        (_p, _b, exec) => exec(),
        (ctx) =>
          new Promise((resolve, reject) => {
            directWireCalls += 1;
            const workTimer = setTimeout(() => {
              clearTimeout(deadlineTimer);
              resolve({ ok: true, result: [{ id: 'direct-ok' }] });
            }, 600);
            const deadlineTimer = setTimeout(() => {
              clearTimeout(workTimer);
              const err = new DeviceLinkError('INVOKE_TIMEOUT', `timeout ${ctx.timeoutMs}ms`);
              err.inFlight = true;
              reject(err);
            }, ctx.timeoutMs);
          }),
      )!;
    const dShort = runDirect(350).catch((e: unknown) => e);
    await advance(5);
    const dLong = runDirect(1_500);
    await advance(350);
    expect(await dShort).toMatchObject({ code: 'INVOKE_TIMEOUT' });
    await advance(600);
    await expect(dLong).resolves.toEqual({ ok: true, result: [{ id: 'direct-ok' }] });
    expect(directWireCalls).toBe(2);

    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const phone = makeRelayClient(relay, 'ios');
    vi.spyOn(host as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    vi.spyOn(phone as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    const pump = () => relay.settle(async () => { nowMs += 1; await vi.advanceTimersByTimeAsync(1); });
    let nextHostDelayMs: () => number = () => 600;
    const seenDeadlines: Array<number | undefined> = [];
    const seenInvokes: InvokePayload[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        seenInvokes.push(env.payload as InvokePayload);
        const src = env.src;
        const id = env.id;
        const delay = nextHostDelayMs();
        setTimeout(() => {
          host.sendInvokeResult(src, id, { ok: true, result: [{ id: 'wire-ok' }] });
        }, delay);
      }
    });
    try {
      host.start();
      phone.start();
      await pump();
      const opening = phone.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500);
      await pump();
      await opening;

      const beforeDeliveries = (relay.deliveredTo.get('desktop') ?? []).length;
      const startAt = nowMs;
      let shortAt: number | null = null;
      let longAt: number | null = null;
      const c1 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 350).catch((e: unknown) => {
        shortAt = nowMs - startAt;
        return e;
      });
      await advance(5);
      await relay.settle(async () => {});
      const c2 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 1_500).then((res) => {
        longAt = nowMs - startAt;
        return res;
      });

      await advance(350);
      await relay.settle(async () => {});
      expect(await c1).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(shortAt).not.toBeNull();
      expect(shortAt!).toBeLessThan(370);
      expect(longAt).toBeNull();

      await advance(610);
      await pump();
      await expect(c2).resolves.toEqual({ ok: true, result: [{ id: 'wire-ok' }] });
      expect(longAt).not.toBeNull();
      expect(longAt!).toBeLessThanOrEqual(1_000);
      expect(seenInvokes[1]?.transfer?.retired).toHaveLength(1);

      nextHostDelayMs = () => 90;
      const subStart = nowMs;
      let subBAt: number | null = null;
      const subA = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [50] }, 350).catch((e: unknown) => e);
      await advance(5);
      await relay.settle(async () => {});
      const subB = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [50] }, 380).catch((e: unknown) => {
        subBAt = nowMs - subStart;
        return e;
      });
      await advance(350);
      await relay.settle(async () => {});
      await advance(40);
      await relay.settle(async () => {});
      expect(await subA).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(await subB).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(subBAt).not.toBeNull();
      expect(subBAt!).toBeLessThanOrEqual(395);

      for (const raw of (relay.deliveredTo.get('desktop') ?? []).slice(beforeDeliveries)) {
        const parsed = parseTransportPayload(raw.payload);
        if (parsed && raw.kind === 'invoke' && !isTransportSkipPayload(JSON.parse(parsed.data))) {
          seenDeadlines.push(parsed.meta.deadlineMs);
        }
      }
      expect(seenDeadlines[0]).toBe(350);
      expect(seenDeadlines[1]).toBeGreaterThanOrEqual(1_140);
      expect(seenDeadlines[1]).toBeLessThanOrEqual(1_155);
      expect(seenDeadlines[2]).toBe(350);
      expect(seenDeadlines[3]).toBeGreaterThanOrEqual(1);
      expect(seenDeadlines[3]).toBeLessThanOrEqual(35);

      const delays = [400, 15];
      nextHostDelayMs = () => delays.shift() ?? 15;
      const fastA = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'active'] }, 350).catch((e: unknown) => e);
      await advance(5);
      await relay.settle(async () => {});
      const fastB = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'active'] }, 380);
      await advance(350);
      await relay.settle(async () => {});
      expect(await fastA).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      await advance(20);
      await pump();
      await expect(fastB).resolves.toEqual({ ok: true, result: [{ id: 'wire-ok' }] });
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it.each(['preSend', 'beforeDispatch'] as const)(
    'rechecks %s before dispatching a post-timeout listing continuation and blocks disconnected callers',
    async (guardKind) => {
      vi.useFakeTimers();
      let nowMs = 2_000;
      const advance = async (ms: number) => {
        const end = nowMs + ms;
        while (nowMs < end) {
          const step = Math.min(5, end - nowMs);
          nowMs += step;
          await vi.advanceTimersByTimeAsync(step);
        }
      };
      const relay = new MemoryRelay();
      const host = makeRelayClient(relay, 'desktop');
      const phone = makeRelayClient(relay, 'ios');
      vi.spyOn(host as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
      vi.spyOn(phone as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
      const pump = () => relay.settle(async () => { nowMs += 1; await vi.advanceTimersByTimeAsync(1); });
      const seenInvokeIds: string[] = [];
      let respondAfterMs: number | null = null;
      host.onFrame((env) => {
        if (env.kind === 'link-open' && env.src && env.id) {
          host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
        }
        if (env.kind === 'invoke' && env.src && env.id) {
          seenInvokeIds.push(env.id);
          if (respondAfterMs !== null) {
            const src = env.src;
            const id = env.id;
            const delay = respondAfterMs;
            setTimeout(() => {
              host.sendInvokeResult(src, id, { ok: true, result: [{ id: 'continued-ok' }] });
            }, delay);
          }
        }
      });

      try {
        host.start();
        phone.start();
        await pump();
        const opening = phone.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500);
        await pump();
        await opening;

        const disconnectedErr = new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
        let disconnected = false;
        let guardChecks = 0;
        const short1 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [20] }, 350).catch((e: unknown) => e);
        await advance(5);
        await relay.settle(async () => {});
        const longDisconnected = phone.invoke(
          'desktop',
          { channel: 'local-db:sessions:list', args: [20] },
          1_500,
          {
            [guardKind]: () => {
              guardChecks += 1;
              if (disconnected) throw disconnectedErr;
            },
          },
        ).catch((e: unknown) => e);
        expect(guardChecks).toBe(1);
        expect(seenInvokeIds).toHaveLength(1);

        await advance(200);
        disconnected = true;
        await advance(160);
        await relay.settle(async () => {});

        expect(await short1).toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(await longDisconnected).toBe(disconnectedErr);
        expect(guardChecks).toBe(2);
        expect(seenInvokeIds).toHaveLength(1);

        let mixedCancelled = false;
        let activeChecks = 0;
        const short2 = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [40] }, 350).catch((e: unknown) => e);
        await advance(5);
        await relay.settle(async () => {});
        const mixedAborted = phone.invoke(
          'desktop',
          { channel: 'local-db:sessions:list', args: [40] },
          1_500,
          {
            [guardKind]: () => {
              if (mixedCancelled) throw disconnectedErr;
            },
          },
        ).catch((e: unknown) => e);
        const mixedLive = phone.invoke(
          'desktop',
          { channel: 'local-db:sessions:list', args: [40] },
          1_500,
          {
            [guardKind]: () => {
              activeChecks += 1;
            },
          },
        );
        expect(activeChecks).toBe(1);
        expect(seenInvokeIds).toHaveLength(2);

        await advance(200);
        mixedCancelled = true;
        respondAfterMs = 100;
        await advance(160);
        await relay.settle(async () => {});

        expect(await short2).toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(await mixedAborted).toBe(disconnectedErr);
        expect(activeChecks).toBe(2);
        expect(seenInvokeIds).toHaveLength(3);

        await advance(120);
        await pump();
        await expect(mixedLive).resolves.toEqual({ ok: true, result: [{ id: 'continued-ok' }] });
        expect(seenInvokeIds).toHaveLength(3);
      } finally {
        phone.stop();
        host.stop();
        vi.useRealTimers();
      }
    },
  );

  it.each(['maker:list-active', 'maker:side-chat:list:v1'])('frees the ordered queue after a negotiated %s deadline without losing a live reply', async channel => {
    vi.useFakeTimers();
    const h = makeHarness({ timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 10_000 } });
    let now = 1_000;
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => now);
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      const capabilities = [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1];
      const open = async (src: string, stream: string) => {
        const id = 'open-' + src + stream;
        ws.push({ v: PROTOCOL_VERSION, kind: 'link-open', src, id, payload: {
          controllerName: 'Lab', protocolVersion: 1, appVersion: '1', capabilities,
          transportStreamId: stream, transportBaseSeq: 1,
        } });
        await vi.advanceTimersByTimeAsync(1);
        h.client.sendLinkAccept(src, id, { appVersion: '1', allowlistHash: 'hash' });
      };
      await open('phone', 'stream1');
      const [frame] = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'old', dst: 'self',
        payload: { channel, args: ['session'] } }, 'stream1', 1, 1, 4000);
      ws.push({ ...frame!, src: 'phone' });
      await vi.advanceTimersByTimeAsync(1);
      const [retry] = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'deferred', dst: 'self',
        payload: { channel, args: ['other'] } }, 'stream1', 2, 1, 4000);
      ws.push({ ...retry!, src: 'phone' });
      await vi.advanceTimersByTimeAsync(1);
      h.client.sendInvokeResult('phone', 'old', { ok: true, result: [] });
      const liveReplyIds = Array.from({ length: MAX_TRANSPORT_PENDING_MESSAGES - 1 }, (_, i) => `live-${i}`);
      for (const id of liveReplyIds) h.client.sendInvokeResult('phone', id, { ok: true, result: id });
      now += 3_999;
      expect(() => h.client.sendInvokeResult('phone', 'live', { ok: true, result: 1 })).toThrow(/buffer is full/);
      now += 2;
      const before = ws.sent.length;
      await open('phone', 'stream2');
      h.client.sendInvokeResult('phone', 'deferred', { ok: true, result: [] });
      expect(h.client.hasPendingInvokeResult('phone', 'deferred')).toBe(false);
      h.client.sendInvokeResult('phone', 'latest', { ok: true, result: 2 });
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES && h.client.getReliableSendQueueDepth('phone') > 0; i++) {
        const { streamId, seq } = parseTransportPayload(ws.sent.filter(e => parseTransportPayload(e.payload)).at(-1)!.payload)!.meta;
        ws.push({ v: PROTOCOL_VERSION, kind: 'push', src: 'phone', payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq: seq },
        } });
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(h.client.getReliableSendQueueDepth('phone')).toBe(0);
      const delivered = ws.sent.slice(before).filter(e => e.kind === 'invoke-result').map(e => e.id);
      expect([...new Set(delivered)]).toEqual([...liveReplyIds, 'latest']);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each(['maker:list-active', 'maker:side-chat:list:v1'])('negotiates the deadline for %s without making it retryable on reset', async channel => {
    vi.useFakeTimers();
    const h = makeHarness({ peerResetReadRetry: true });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      const ws = h.current();
      ws.ack();
      const link = h.client.openLink('host', { controllerName: 'Lab', protocolVersion: 1, appVersion: '1' });
      await vi.advanceTimersByTimeAsync(1);
      ws.push({
        v: PROTOCOL_VERSION, kind: 'link-accept', src: 'host', id: ws.sent.find(e => e.kind === 'link-open')!.id,
        payload: { appVersion: '1', allowlistHash: 'hash', transportStreamId: 'stream', transportBaseSeq: 1,
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1] },
      });
      await link;
      const calls = [channel, 'maker:send', 'device-link:unsubscribe'];
      for (const name of calls) {
        void h.client.invoke('host', { channel: name, args: ['session'] }, 30_000).catch(() => {});
      }
      await vi.advanceTimersByTimeAsync(200);
      const requests = ws.sent.filter(e => e.kind === 'invoke');
      expect(requests).toHaveLength(3);
      expect(requests.map(e => parseTransportPayload(e.payload)?.meta.deadlineMs)).toEqual([30_000, undefined, undefined]);
      expect(isPeerResetRetryableInvoke(channel)).toBe(false);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    'local-db:sessions:list', 'maker:list-active', 'maker:side-chat:list:v1',
  ])('retires %s only on explicit notice or a negotiated deadline and preserves legacy and custom timeouts', async channel => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000, transportMaxRetryAttempts: 20 } });
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    const advance = async (ms: number) => {
      nowMs += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };
    try {
      h.client.start();
      await advance(1);
      const ws = h.current();
      ws.ack();
      await advance(1);

      const openInbound = async (src: string, streamId: string, capabilities: string[]) => {
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          src,
          id: `open-${src}`,
          payload: {
            controllerName: src,
            protocolVersion: 1,
            appVersion: '1',
            capabilities,
            transportStreamId: streamId,
            transportBaseSeq: 1,
          },
        });
        await advance(1);
        h.client.sendLinkAccept(src, `open-${src}`, { appVersion: '1', allowlistHash: 'hash' });
        await advance(1);
      };
      await openInbound('legacy-ctrl', 'legacy-stream', [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT]);
      await openInbound('modern-ctrl', 'modern-stream', [
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
      ]);

      for (const src of ['legacy-ctrl', 'modern-ctrl'] as const) {
        for (let i = 0; i < 16; i++) {
          ws.push({ v: PROTOCOL_VERSION, kind: 'invoke', src, id: `${src}-mut-${i}`, payload: { channel: 'maker:send', args: [] } });
          h.client.sendInvokeResult(src, `${src}-mut-${i}`, { ok: true, result: i });
        }
      }
      await advance(1);

      const largeRows = 'x'.repeat(240_000);
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'legacy-ctrl', id: 'legacy-wait-30s', payload: { channel, args: [] } });
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'legacy-ctrl', id: 'legacy-explicit-retire', payload: { channel, args: [50] } });
      ws.push({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'legacy-ctrl', id: 'legacy-write-keep', payload: { channel: 'maker:send', args: ['s1', 'hi'] } });

      const pushModernReliableInvoke = (seq: number, id: string, payload: InvokePayload, deadlineMs?: number) => {
        const [frame] = encodeReliableFrames(
          { v: PROTOCOL_VERSION, kind: 'invoke', id, dst: 'self', payload },
          'modern-stream',
          seq,
          1,
          deadlineMs,
        );
        ws.push({ ...frame!, src: 'modern-ctrl' });
      };
      pushModernReliableInvoke(1, 'modern-short-4s', { channel, args: [] }, 4_000);
      pushModernReliableInvoke(2, 'modern-custom-60s', { channel, args: [50] }, 60_000);
      pushModernReliableInvoke(3, 'modern-no-deadline', { channel, args: [10] }, undefined);
      await advance(5);

      h.client.sendInvokeResult('legacy-ctrl', 'legacy-wait-30s', { ok: true, result: largeRows });
      h.client.sendInvokeResult('legacy-ctrl', 'legacy-explicit-retire', { ok: true, result: largeRows });
      h.client.sendInvokeResult('legacy-ctrl', 'legacy-write-keep', { ok: true, result: { committed: true } });
      h.client.sendInvokeResult('modern-ctrl', 'modern-short-4s', { ok: true, result: largeRows });
      h.client.sendInvokeResult('modern-ctrl', 'modern-custom-60s', { ok: true, result: largeRows });
      h.client.sendInvokeResult('modern-ctrl', 'modern-no-deadline', { ok: true, result: largeRows });

      const legacyPeer = h.client['peerTransport'].get('legacy-ctrl')!;
      const modernPeer = h.client['peerTransport'].get('modern-ctrl')!;
      const findPending = (peer: typeof legacyPeer, id: string) =>
        [...peer.pending.values()].find((p) => p.envelope.id === id)!;

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        src: 'legacy-ctrl',
        id: 'legacy-followup',
        payload: {
          channel,
          args: [50],
          transfer: { retired: ['legacy-explicit-retire', 'legacy-write-keep', 'modern-custom-60s'] },
        },
      });
      await advance(1);
      expect(isTransportSkipPayload(findPending(legacyPeer, 'legacy-explicit-retire').envelope.payload)).toBe(true);
      expect(isTransportSkipPayload(findPending(legacyPeer, 'legacy-write-keep').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-custom-60s').envelope.payload)).toBe(false);

      await advance(6_000);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-short-4s').envelope.payload)).toBe(true);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-custom-60s').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-no-deadline').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(legacyPeer, 'legacy-wait-30s').envelope.payload)).toBe(false);

      await advance(24_000);
      expect(isTransportSkipPayload(findPending(legacyPeer, 'legacy-wait-30s').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-custom-60s').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-no-deadline').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(legacyPeer, 'legacy-write-keep').envelope.payload)).toBe(false);

      await advance(35_000);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-custom-60s').envelope.payload)).toBe(true);
      expect(isTransportSkipPayload(findPending(legacyPeer, 'legacy-wait-30s').envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(findPending(modernPeer, 'modern-no-deadline').envelope.payload)).toBe(false);

      const ctrlH = makeHarness({ timing: { pingIntervalMs: 600_000 } });
      vi.spyOn(ctrlH.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
      ctrlH.client.start();
      await advance(1);
      const ctrlWs = ctrlH.current();
      ctrlWs.ack();
      await advance(1);
      const openP = ctrlH.client.openLink('old-host', { controllerName: 'Mac', protocolVersion: 1, appVersion: '1' }, 1_000);
      await advance(1);
      const openFrame = ctrlWs.sent.find((e) => e.kind === 'link-open')!;
      expect((openFrame.payload as { capabilities?: string[] }).capabilities).toContain(DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1);
      ctrlWs.push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        src: 'old-host',
        id: openFrame.id,
        payload: {
          appVersion: 'old',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: 'old-host-stream',
          transportBaseSeq: 1,
        } satisfies LinkAcceptPayload,
      });
      await advance(1);
      await openP;
      const readP = ctrlH.client.invoke('old-host', { channel, args: [] }, 12_000);
      await advance(1);
      const invokeFrame = ctrlWs.sent.find((e) => e.kind === 'invoke')!;
      const invokeTransport = parseTransportPayload(invokeFrame.payload)!;
      expect(invokeTransport.meta.deadlineMs).toBeUndefined();
      const [replyFrame] = encodeReliableFrames(
        { v: PROTOCOL_VERSION, kind: 'invoke-result', id: invokeFrame.id, dst: 'self', payload: { ok: true, result: [{ id: 'compat-ok' }] } },
        'old-host-stream',
        1,
      );
      ctrlWs.push({ ...replyFrame!, src: 'old-host' });
      await advance(2);
      await expect(readP).resolves.toEqual({ ok: true, result: [{ id: 'compat-ok' }] });
      ctrlH.client.stop();
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('drops a head read that expires between link-accept and link-confirm without emitting a redundant transport-skip frame', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const h = makeHarness({ timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 2_000, transportMaxRetryAttempts: 20 } });
    vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    const advance = async (ms: number) => {
      nowMs += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };
    try {
      h.client.start();
      await advance(1);
      const ws = h.current();
      ws.ack();
      await advance(1);

      const caps = [
        DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
        DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        DEVICE_LINK_CAPABILITY_READ_DEADLINE_V1,
      ];
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        src: 'phone',
        id: 'open-1',
        payload: {
          controllerName: 'phone',
          protocolVersion: 1,
          appVersion: '1',
          capabilities: caps,
          transportStreamId: 'phone-stream',
          transportBaseSeq: 1,
        },
      });
      await advance(1);
      h.client.sendLinkAccept('phone', 'open-1', { appVersion: '1', allowlistHash: 'hash' });
      const firstAccept = ws.sent.find((e) => e.kind === 'link-accept' && e.id === 'open-1')!;
      const hostStreamId = (firstAccept.payload as LinkAcceptPayload).transportStreamId!;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'phone',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: hostStreamId, ackSeq: 0, linkRequestId: 'open-1' },
        },
      });
      await advance(1);

      const pushInvoke = (seq: number, id: string, channel: string, deadlineMs: number) => {
        const [frame] = encodeReliableFrames(
          { v: PROTOCOL_VERSION, kind: 'invoke', id, dst: 'self', payload: { channel, args: [] } },
          'phone-stream',
          seq,
          1,
          deadlineMs,
        );
        ws.push({ ...frame!, src: 'phone' });
      };
      pushInvoke(1, 'expired-read', 'local-db:messages:list', 300);
      pushInvoke(2, 'live-read', 'maker:input:get', 8_000);
      await advance(1);
      h.client.sendInvokeResult('phone', 'expired-read', { ok: true, result: [{ id: 'm1' }] });
      h.client.sendInvokeResult('phone', 'live-read', { ok: true, result: { queuePaused: false } });
      await advance(1);

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'relay-error',
        id: 'expired-read',
        payload: { code: 'DEVICE_OFFLINE', message: 'offline', dst: 'phone' },
      });
      await advance(1);
      expect(h.client.isLinkReady('phone')).toBe(false);

      await advance(200);
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        src: 'phone',
        id: 'open-2',
        payload: {
          controllerName: 'phone',
          protocolVersion: 1,
          appVersion: '1',
          capabilities: caps,
          transportStreamId: 'phone-stream',
          transportBaseSeq: 3,
        },
      });
      await advance(1);
      h.client.sendLinkAccept('phone', 'open-2', { appVersion: '1', allowlistHash: 'hash' });

      await advance(200);
      const sentBeforeConfirm = ws.sent.length;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'phone',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: hostStreamId, ackSeq: 0, linkRequestId: 'open-2' },
        },
      });
      await advance(1);

      const replayed = ws.sent.slice(sentBeforeConfirm).filter((e) => e.kind === 'invoke-result');
      expect(replayed.map((e) => e.id)).toEqual(['live-read']);
      expect(parseTransportPayload(replayed[0]!.payload)?.meta.baseSeq).toBe(2);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('replaces a partially reassembled multi-segment read result at the exact same seq without stalling later write results', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', { transportRetryIntervalMs: 2_000, transportMaxRetryAttempts: 5 });
    const phone = makeRelayClient(relay, 'ios', { transportRetryIntervalMs: 2_000, transportMaxRetryAttempts: 5 });
    vi.spyOn(host as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    vi.spyOn(phone as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    const pump = () => relay.settle(async () => { nowMs += 1; await vi.advanceTimersByTimeAsync(1); });

    const bigPayload = Array.from({ length: 120 }, (_, i) => ({
      id: `sess-${i}`,
      summary: `row-${i}-${'z'.repeat(1_900)}`,
    }));
    let listAttempt = 0;
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        const p = env.payload as InvokePayload;
        if (p.channel === 'local-db:sessions:list') {
          listAttempt += 1;
          host.sendInvokeResult(env.src, env.id, {
            ok: true,
            result: listAttempt === 1 ? bigPayload : [{ id: 'compact-fresh' }],
          });
        } else if (p.channel === 'maker:send') {
          host.sendInvokeResult(env.src, env.id, { ok: true, result: { sent: true } });
        }
      }
    });
    try {
      host.start();
      phone.start();
      await pump();
      const opening = phone.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500);
      await pump();
      await opening;

      relay.dropNext((senderId, env) => (
        senderId === 'desktop'
        && env.kind === 'invoke-result'
        && parseTransportPayload(env.payload)?.meta.segment?.index === 1
      ));

      const staleList = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 300).catch((e: unknown) => e);
      const writeCall = phone.invoke('desktop', { channel: 'maker:send', args: ['s1', 'hello'] }, 5_000);
      await pump();

      const phonePeer = phone['peerTransport'].get('desktop')!;
      const receiveStream = [...phonePeer.receive.values()][0]!;
      expect(receiveStream.assemblies.has(1)).toBe(true);
      expect(receiveStream.ready.has(2)).toBe(true);

      nowMs += 350;
      await vi.advanceTimersByTimeAsync(350);
      expect(await staleList).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      const retryList = phone.invoke('desktop', { channel: 'local-db:sessions:list', args: [] }, 2_000);
      await pump();

      await expect(writeCall).resolves.toEqual({ ok: true, result: { sent: true } });
      await expect(retryList).resolves.toEqual({ ok: true, result: [{ id: 'compact-fresh' }] });
      expect(receiveStream.assemblies.size).toBe(0);
      expect(receiveStream.lastDeliveredSeq).toBe(3);
      expect(host.getReliableSendQueueDepth('ios')).toBe(0);
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('omits meta.deadlineMs for valid custom timeouts exceeding 1 hour so the host never retires them before the caller gives up', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', {
      pingIntervalMs: 10_000_000,
      transportRetryIntervalMs: 60_000,
      transportMaxRetryAttempts: 200,
    });
    const controller = makeRelayClient(relay, 'mac-ctrl', {
      pingIntervalMs: 10_000_000,
      transportRetryIntervalMs: 60_000,
      transportMaxRetryAttempts: 200,
    });
    vi.spyOn(host as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    vi.spyOn(controller as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    const pump = () => relay.settle(async () => { nowMs += 1; await vi.advanceTimersByTimeAsync(1); });

    const largeRows = [{ id: 'over-hour-ok', blob: 'x'.repeat(200_000) }];
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        const p = env.payload as InvokePayload;
        if (p.channel === 'maker:send') {
          host.sendInvokeResult(env.src, env.id, { ok: true, result: { ok: 1 } });
        } else if (p.channel === 'local-db:sessions:list') {
          host.sendInvokeResult(env.src, env.id, { ok: true, result: largeRows });
        }
      }
    });
    try {
      host.start();
      controller.start();
      await pump();
      const opening = controller.openLink('desktop', { controllerName: 'Mac', protocolVersion: 1, appVersion: '1' }, 1_000);
      await pump();
      await opening;

      let blockAcks = true;
      const heldAcks: Array<() => void> = [];
      const origRoute = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((senderId, ws, env) => {
        if (blockAcks && senderId === 'mac-ctrl' && parseTransportAck(env) !== null) {
          heldAcks.push(() => origRoute(senderId, ws, env));
          return;
        }
        origRoute(senderId, ws, env);
      });

      const blockers = Array.from({ length: 16 }, (_, idx) =>
        controller.invoke('desktop', { channel: 'maker:send', args: [`s-${idx}`, 'ping'] }, 6_000_000),
      );
      await pump();
      await Promise.all(blockers);

      const beforeHostDeliveries = (relay.deliveredTo.get('desktop') ?? []).length;
      const longRead = controller.invoke('desktop', { channel: 'local-db:sessions:list', args: [20, 'archived'] }, 5_400_000);
      const longAbandon = controller
        .invoke('desktop', { channel: 'local-db:sessions:list', args: [50, 'archived'] }, 5_400_000)
        .catch((e: unknown) => e);
      await pump();

      const deliveredOverHourInvokes = (relay.deliveredTo.get('desktop') ?? [])
        .slice(beforeHostDeliveries)
        .filter((env) => env.kind === 'invoke');
      expect(deliveredOverHourInvokes).toHaveLength(2);
      for (const inv of deliveredOverHourInvokes) {
        expect(parseTransportPayload(inv.payload)?.meta.deadlineMs).toBeUndefined();
      }

      const hostPeer = host['peerTransport'].get('mac-ctrl')!;
      const queuedEntry = [...hostPeer.pending.values()].find((p) => p.envelope.id === deliveredOverHourInvokes[0]!.id)!;
      const abandonEntry = [...hostPeer.pending.values()].find((p) => p.envelope.id === deliveredOverHourInvokes[1]!.id)!;
      expect(queuedEntry.expiresAt).toBeUndefined();
      expect(abandonEntry.expiresAt).toBeUndefined();

      nowMs += 3_700_000;
      await vi.advanceTimersByTimeAsync(3_700_000);
      expect(isTransportSkipPayload(queuedEntry.envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(abandonEntry.envelope.payload)).toBe(false);

      blockAcks = false;
      for (const release of heldAcks.splice(0)) release();
      await pump();
      await expect(longRead).resolves.toEqual({ ok: true, result: largeRows });
      await expect(longAbandon).resolves.toEqual({ ok: true, result: largeRows });

      blockAcks = true;
      for (let idx = 0; idx < 16; idx++) {
        await (async () => {
          const p = controller.invoke('desktop', { channel: 'maker:send', args: [`s2-${idx}`, 'ping'] }, 6_000_000);
          await pump();
          return p;
        })();
      }
      const beforeSecond = (relay.deliveredTo.get('desktop') ?? []).length;
      const timedOutOverHour = controller
        .invoke('desktop', { channel: 'local-db:sessions:list', args: [10, 'active'] }, 5_400_000)
        .catch((e: unknown) => e);
      await pump();
      const secondInvokeId = (relay.deliveredTo.get('desktop') ?? [])
        .slice(beforeSecond)
        .find((env) => env.kind === 'invoke')!.id!;
      const secondPending = [...hostPeer.pending.values()].find((p) => p.envelope.id === secondInvokeId)!;
      nowMs += 5_400_100;
      await vi.advanceTimersByTimeAsync(5_400_100);
      expect(await timedOutOverHour).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(isTransportSkipPayload(secondPending.envelope.payload)).toBe(false);
      blockAcks = false;
      const followUp = controller.invoke('desktop', { channel: 'local-db:sessions:list', args: [10, 'active'] }, 10_000);
      await pump();
      expect(isTransportSkipPayload(secondPending.envelope.payload)).toBe(true);
      for (const release of heldAcks.splice(0)) release();
      await pump();
      await expect(followUp).resolves.toEqual({ ok: true, result: largeRows });
    } finally {
      controller.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('anchors fragmented invoke read deadlines to the segment-0 arrival instant across retransmissions, out-of-order chunks, and write calls', async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const advance = async (ms: number) => {
      const target = nowMs + ms;
      while (nowMs < target) {
        const step = Math.min(500, target - nowMs);
        nowMs += step;
        await vi.advanceTimersByTimeAsync(step);
      }
    };
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop', {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 2_000,
      transportMaxRetryAttempts: 10,
    });
    const controller = makeRelayClient(relay, 'mac-ctrl', {
      pingIntervalMs: 600_000,
      transportRetryIntervalMs: 2_000,
      transportMaxRetryAttempts: 10,
    });
    vi.spyOn(host as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    vi.spyOn(controller as unknown as { monotonicNow(): number }, 'monotonicNow').mockImplementation(() => nowMs);
    const pump = () => relay.settle(async () => { nowMs += 1; await vi.advanceTimersByTimeAsync(1); });

    const replyBlob = 'r'.repeat(180_000);
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        const p = env.payload as InvokePayload;
        if (p.channel === 'maker:send') {
          const tag = (p.args?.[0] as string) ?? 'ok';
          host.sendInvokeResult(env.src, env.id, { ok: true, result: { sent: tag } });
        } else if (p.channel === 'local-db:sessions:list') {
          const tag = ((p.args?.[2] as { tag?: string } | undefined)?.tag) ?? 'list';
          host.sendInvokeResult(env.src, env.id, { ok: true, result: [{ id: tag, blob: replyBlob }] });
        }
      }
    });

    try {
      host.start();
      controller.start();
      await pump();
      const opening = controller.openLink('desktop', { controllerName: 'Mac', protocolVersion: 1, appVersion: '1' }, 1_000);
      await pump();
      await opening;

      let holdReplyAcks = true;
      const heldReplyAcks: Array<() => void> = [];
      const origRoute = relay.route.bind(relay);
      let dropDupSeg1Once = true;
      let dropOooSeg0Once = true;
      let dropExpiringSeg1Once = true;
      let dropWriteSeg1Once = true;
      vi.spyOn(relay, 'route').mockImplementation((senderId, ws, env) => {
        if (holdReplyAcks && senderId === 'mac-ctrl' && parseTransportAck(env) !== null) {
          heldReplyAcks.push(() => origRoute(senderId, ws, env));
          return;
        }
        if (senderId === 'mac-ctrl' && env.kind === 'invoke') {
          const parsed = parseTransportPayload(env.payload);
          const seg = parsed?.meta.segment;
          if (seg) {
            if (parsed.meta.seq === 17 && seg.index === 1 && dropDupSeg1Once) {
              dropDupSeg1Once = false;
              return;
            }
            if (parsed.meta.seq === 18 && seg.index === 0 && dropOooSeg0Once) {
              dropOooSeg0Once = false;
              return;
            }
            if (parsed.meta.seq === 19 && seg.index === 1 && dropExpiringSeg1Once) {
              dropExpiringSeg1Once = false;
              return;
            }
            if (parsed.meta.seq === 20 && seg.index === 1 && dropWriteSeg1Once) {
              dropWriteSeg1Once = false;
              return;
            }
          }
        }
        origRoute(senderId, ws, env);
      });

      const warmups = Array.from({ length: 16 }, (_, idx) =>
        controller.invoke('desktop', { channel: 'maker:send', args: [`warm-${idx}`, 'x'] }, 120_000),
      );
      await pump();
      await Promise.all(warmups);

      const largeFilterPad = 'f'.repeat(150_000);
      const startAt = nowMs;

      const dupSeg0Read = controller.invoke(
        'desktop',
        { channel: 'local-db:sessions:list', args: [20, 'active', { tag: 'dup-seg0', pad: largeFilterPad }] },
        30_000,
      );
      const outOfOrderRead = controller.invoke(
        'desktop',
        { channel: 'local-db:sessions:list', args: [30, 'active', { tag: 'ooo-seg0', pad: largeFilterPad }] },
        30_000,
      );
      const expiringFragRead = controller
        .invoke('desktop', { channel: 'local-db:sessions:list', args: [40, 'active', { tag: 'expire-frag', pad: largeFilterPad }] }, 23_000)
        .catch((e: unknown) => e);
      const fragmentedWrite = controller.invoke(
        'desktop',
        { channel: 'maker:send', args: ['frag-write', largeFilterPad] },
        60_000,
      );
      await pump();

      const ctrlOnHost = host['peerTransport'].get('mac-ctrl')!;
      const hostRecvStream = [...ctrlOnHost.receive.values()][0]!;
      expect(hostRecvStream.assemblies.size).toBe(4);

      await advance(20_500);
      await relay.settle(async () => {});
      expect(hostRecvStream.assemblies.size).toBe(0);

      const findReplyById = (tag: string) =>
        [...ctrlOnHost.pending.values()].find((p) => {
          const res = (p.envelope.payload as { result?: unknown } | undefined)?.result;
          if (Array.isArray(res)) return (res[0] as { id?: string } | undefined)?.id === tag;
          return (res as { sent?: string } | undefined)?.sent === tag;
        });

      const dupReply = findReplyById('dup-seg0')!;
      const oooReply = findReplyById('ooo-seg0')!;
      const expiringPending = findReplyById('expire-frag')!;
      const writeReply = findReplyById('frag-write')!;
      expect(dupReply).toBeDefined();
      expect(oooReply).toBeDefined();
      expect(expiringPending).toBeDefined();
      expect(writeReply).toBeDefined();
      expect(dupReply.expiresAt).toBeGreaterThanOrEqual(startAt + 30_000);
      expect(oooReply.expiresAt).toBeGreaterThanOrEqual(startAt + 30_000);
      expect(expiringPending.expiresAt).toBeGreaterThanOrEqual(startAt + 23_000);
      expect(expiringPending.expiresAt).toBeLessThan(startAt + 24_500);
      expect(writeReply.expiresAt).toBeUndefined();

      await advance(1_000);
      host.sendPush('mac-ctrl', 'maker:event', { ping: 1 });
      await relay.settle(async () => {});
      expect(isTransportSkipPayload(expiringPending.envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(dupReply.envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(oooReply.envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(writeReply.envelope.payload)).toBe(false);

      await advance(4_500);
      expect(await expiringFragRead).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      host.sendPush('mac-ctrl', 'maker:event', { ping: 2 });
      await relay.settle(async () => {});
      expect(isTransportSkipPayload(expiringPending.envelope.payload)).toBe(true);
      expect(isTransportSkipPayload(dupReply.envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(oooReply.envelope.payload)).toBe(false);
      expect(isTransportSkipPayload(writeReply.envelope.payload)).toBe(false);

      holdReplyAcks = false;
      for (const release of heldReplyAcks.splice(0)) release();
      await pump();
      await advance(2_500);
      await pump();
      await expect(dupSeg0Read).resolves.toEqual({ ok: true, result: [{ id: 'dup-seg0', blob: replyBlob }] });
      await expect(outOfOrderRead).resolves.toEqual({ ok: true, result: [{ id: 'ooo-seg0', blob: replyBlob }] });
      await expect(fragmentedWrite).resolves.toEqual({ ok: true, result: { sent: 'frag-write' } });
    } finally {
      controller.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('replaces queued reliable invoke-result and push payloads on sendGuard revocation across toggle OFF->ON without stalling sequence numbers', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop-host', {
      pingIntervalMs: 60_000,
      transportRetryIntervalMs: 500,
    });
    const phone = makeRelayClient(relay, 'mobile-ctrl', {
      pingIntervalMs: 60_000,
      transportRetryIntervalMs: 500,
    });
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });

    const phonePushes: Array<{ channel: string; payload: unknown }> = [];
    const seenHostInvokes: Envelope[] = [];
    const wireFrames: string[] = [];

    host.onFrame((env) => {
      if (env.kind === 'link-open') {
        host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke') {
        seenHostInvokes.push(env);
      }
    });
    phone.onFrame((env) => {
      if (env.kind === 'push') {
        const p = env.payload as { channel?: string; payload?: unknown };
        if (typeof p?.channel === 'string') {
          phonePushes.push({ channel: p.channel, payload: p.payload });
        }
      }
    });

    try {
      host.start();
      phone.start();
      await pump();

      const opening = phone.openLink('desktop-host', {
        controllerName: 'Phone',
        protocolVersion: 1,
        appVersion: '1',
      });
      await pump();
      await opening;

      const heldAcks: Array<() => void> = [];
      let holdPhoneAcks = true;
      const origRoute = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((senderId, ws, env) => {
        if (senderId === 'desktop-host') {
          wireFrames.push(JSON.stringify(env));
        }
        if (holdPhoneAcks && senderId === 'mobile-ctrl' && parseTransportAck(env) !== null) {
          heldAcks.push(() => origRoute(senderId, ws, env));
          return;
        }
        origRoute(senderId, ws, env);
      });

      const readPromise = phone.invoke('desktop-host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'read', sessionId: 'term_12345678', cursor: 0 }],
      });
      const writePromise = phone.invoke('desktop-host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'write', sessionId: 'term_12345678', data: 'echo ok\r' }],
      });
      await pump();
      const readReq = seenHostInvokes.find(
        (env) => ((env.payload as { args?: Array<{ op?: string }> })?.args?.[0]?.op) === 'read',
      )!;
      const writeReq = seenHostInvokes.find(
        (env) => ((env.payload as { args?: Array<{ op?: string }> })?.args?.[0]?.op) === 'write',
      )!;
      expect(readReq).toBeDefined();
      expect(writeReq).toBeDefined();

      for (let i = 0; i < 32; i += 1) {
        host.sendPush('mobile-ctrl', 'maker:event', { filler: i });
      }
      await pump();

      let terminalEnabled = true;
      let authEpoch = 1;
      const capturedEpoch = authEpoch;
      const isAuthCurrent = () => terminalEnabled && authEpoch === capturedEpoch;
      const revokedPayload: InvokeResultPayload = {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
        },
      };

      host.sendInvokeResult(
        'mobile-ctrl',
        readReq.id!,
        {
          ok: true,
          result: {
            chunks: [{ seq: 1, data: 'RELIABLE_WINDOW_SECRET_REPLY' }],
          },
        },
        { isAuthorized: isAuthCurrent, revokedPayload },
      );
      host.sendPush(
        'mobile-ctrl',
        'device-link:remote-terminal:event',
        {
          sessionId: 'term_12345678',
          generation: 'g1',
          event: { type: 'data', seq: 2, chunk: 'RELIABLE_WINDOW_SECRET_PUSH' },
        },
        undefined,
        { isAuthorized: isAuthCurrent },
      );

      host.sendInvokeResult('mobile-ctrl', writeReq.id!, { ok: true, result: { ok: true } });

      expect(wireFrames.join('\n')).not.toContain('RELIABLE_WINDOW_SECRET_REPLY');
      expect(wireFrames.join('\n')).not.toContain('RELIABLE_WINDOW_SECRET_PUSH');

      terminalEnabled = false;
      authEpoch += 1;
      host.sendPush('mobile-ctrl', 'device-link:remote-terminal:event', {
        sessionId: 'term_12345678',
        generation: 'g1',
        event: { type: 'closed', reason: 'disabled' },
      });
      terminalEnabled = true;

      holdPhoneAcks = false;
      for (const release of heldAcks.splice(0)) release();
      await pump();
      await vi.advanceTimersByTimeAsync(1_000);
      await pump();

      expect(wireFrames.join('\n')).not.toContain('RELIABLE_WINDOW_SECRET_REPLY');
      expect(wireFrames.join('\n')).not.toContain('RELIABLE_WINDOW_SECRET_PUSH');

      await expect(readPromise).resolves.toEqual(revokedPayload);
      await expect(writePromise).resolves.toEqual({ ok: true, result: { ok: true } });
      expect(
        phonePushes.some(
          (p) =>
            p.channel === 'device-link:remote-terminal:event' &&
            (p.payload as { event?: { type?: string; reason?: string } })?.event?.type === 'closed' &&
            (p.payload as { event?: { reason?: string } })?.event?.reason === 'disabled',
        ),
      ).toBe(true);
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('preserves sanitized revoked invoke-result in relayChallenges queue during scrubUnauthorizedPending and delivers it once relay auth completes', async () => {
    vi.useFakeTimers();
    let challengeReady = false;
    const session = {};
    const h = makeHarness({
      frameAuth: () => ({
        sign: () => ({ signature: 'unit' }),
        verify: () => true,
        peerChallenge: {
          session,
          state: () => (challengeReady ? 'ready' : 'needed'),
        },
      }),
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();
      const ws = h.current();

      let authorized = true;
      const revokedPayload: InvokeResultPayload = {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
        },
      };

      h.client.sendInvokeResult(
        'legacy-peer',
        'req-auth-queue',
        { ok: true, result: { chunks: [{ seq: 1, data: 'AUTH_QUEUE_SECRET_REPLY' }] } },
        { isAuthorized: () => authorized, revokedPayload },
      );
      h.client.sendPush(
        'legacy-peer',
        'device-link:remote-terminal:event',
        { sessionId: 'term_12345678', generation: 'g1', event: { type: 'data', seq: 1, chunk: 'AUTH_QUEUE_SECRET_PUSH' } },
        undefined,
        { isAuthorized: () => authorized },
      );

      const challenge = ws.sent.find(
        (env) => env.kind === 'push' && (env.payload as { channel?: string })?.channel === RELAY_AUTH_CHANNEL,
      )!;
      expect(challenge).toBeDefined();
      expect(JSON.stringify(ws.sent)).not.toContain('AUTH_QUEUE_SECRET_REPLY');
      expect(JSON.stringify(ws.sent)).not.toContain('AUTH_QUEUE_SECRET_PUSH');

      authorized = false;
      h.client.scrubUnauthorizedPending();

      challengeReady = true;
      ws.push({
        v: 1,
        kind: 'push',
        src: 'legacy-peer',
        id: challenge.id,
        payload: { channel: RELAY_AUTH_CHANNEL, payload: { type: 'response' } },
      });
      await vi.advanceTimersByTimeAsync(1);

      expect(JSON.stringify(ws.sent)).not.toContain('AUTH_QUEUE_SECRET_REPLY');
      expect(JSON.stringify(ws.sent)).not.toContain('AUTH_QUEUE_SECRET_PUSH');
      const sentReply = ws.sent.find((env) => env.kind === 'invoke-result' && env.id === 'req-auth-queue');
      expect(sentReply?.payload).toEqual(revokedPayload);
      expect(
        ws.sent.some(
          (env) =>
            env.kind === 'push' &&
            (env.payload as { channel?: string })?.channel === 'device-link:remote-terminal:event',
        ),
      ).toBe(false);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('preserves sendGuard and wireGuard on stalled-window bypass invoke-results across encrypted socket queuing and toggle OFF->ON', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const socketQueue: Array<{ data: string; wireGuard?: WsWireGuard }> = [];
    let holdHostSocket = false;
    let hostWsRef: WsLike | null = null;
    const wireFlushed: Envelope[] = [];

    const host = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok-host',
      getHello: () => ({
        deviceId: 'host',
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      createWebSocket: () => {
        const rawWs = relay.makeWebSocket('host');
        const wrapped: WsLike = {
          send(data: string) {
            if (holdHostSocket) {
              socketQueue.push({ data });
              return;
            }
            wireFlushed.push(JSON.parse(data) as Envelope);
            rawWs.send(data);
          },
          sendGuarded(data: string, wireGuard: WsWireGuard) {
            if (holdHostSocket) {
              socketQueue.push({ data, wireGuard });
              return;
            }
            wireFlushed.push(JSON.parse(data) as Envelope);
            rawWs.send(data);
          },
          close(code?: number, reason?: string) { rawWs.close(code, reason); },
          on: rawWs.on.bind(rawWs),
        };
        hostWsRef = wrapped;
        return wrapped;
      },
      timing: {
        reconnectBaseMs: 5,
        reconnectMaxMs: 20,
        pingIntervalMs: 60_000,
        pongMissLimit: 4,
        requestTimeoutMs: 2_000,
        transportRetryIntervalMs: 50,
      },
    });
    const phone = makeRelayClient(relay, 'phone', { transportRetryIntervalMs: 50 });

    const seenHostInvokes: Envelope[] = [];
    try {
      host.onFrame((env) => {
        if (env.kind === 'link-open' && env.src && env.id) {
          host.sendLinkAccept(env.src, env.id, {
            appVersion: '1.0.0',
            allowlistHash: 'hash',
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          });
        }
        if (env.kind === 'invoke') seenHostInvokes.push(env);
      });

      host.start();
      phone.start();
      await pump();
      const openPromise = phone.openLink('host', {
        controllerName: 'Phone',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }, 2_000);
      await pump();
      await openPromise;

      const origRoute = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((senderId, ws, env) => {
        if (senderId === 'phone' && parseTransportAck(env) !== null) return;
        origRoute(senderId, ws, env);
      });

      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES; i++) {
        host.sendInvokeResult('phone', `filler-${i}`, { ok: true, result: { n: i } });
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(host.getReliableSendQueueDepth('phone')).toBe(MAX_TRANSPORT_PENDING_MESSAGES);

      const phoneInvoke = phone.invoke('host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'read', sessionId: 'term-1', cursor: 0 }],
      }, 5_000);
      await pump();
      const bypassReqId = seenHostInvokes.at(-1)!.id!;

      holdHostSocket = true;
      const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
      const expectedEpoch = Atomics.load(wireEpoch, 0);
      let terminalEnabled = true;
      const revokedPayload: InvokeResultPayload = {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
        },
      };

      host.sendInvokeResult(
        'phone',
        bypassReqId,
        { ok: true, result: { chunks: [{ seq: 1, data: 'BYPASS_SECRET_99' }], cursor: 1 } },
        {
          isAuthorized: () => terminalEnabled && Atomics.load(wireEpoch, 0) === expectedEpoch,
          revokedPayload,
          wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: expectedEpoch }],
        },
      );

      const queuedBypass = socketQueue.find((item) => item.data.includes(bypassReqId));
      expect(queuedBypass).toBeDefined();
      expect(queuedBypass!.wireGuard).toBeDefined();
      expect(queuedBypass!.wireGuard!.epochs).toHaveLength(1);
      expect(queuedBypass!.wireGuard!.replacement).toContain('REMOTE_TERMINAL_DISABLED');

      terminalEnabled = false;
      Atomics.add(wireEpoch, 0, 1);
      host.scrubUnauthorizedPending();
      terminalEnabled = true;

      holdHostSocket = false;
      expect(hostWsRef).not.toBeNull();
      for (const item of socketQueue.splice(0)) {
        let out: string | null = item.data;
        if (item.wireGuard) {
          const ok =
            (!item.wireGuard.isAuthorized || item.wireGuard.isAuthorized())
            && (item.wireGuard.epochs ?? []).every((c) => Atomics.load(new Int32Array(c.buffer), 0) === c.expected);
          if (!ok) out = item.wireGuard.replacement;
        }
        if (out !== null) hostWsRef!.send(out);
      }
      await pump();

      const resolved = await phoneInvoke;
      expect(resolved).toEqual(revokedPayload);
      expect(JSON.stringify(wireFlushed)).not.toContain('BYPASS_SECRET_99');
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('cancels partial multi-chunk read assembly on revocation so disabled reply, subsequent write reply, and closed(disabled) push all advance in order', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const host = makeRelayClient(relay, 'host', { transportRetryIntervalMs: 500 });
    const phone = makeRelayClient(relay, 'phone', { transportRetryIntervalMs: 500 });

    const phonePushes: Array<{ channel: string; payload: unknown }> = [];
    phone.onFrame((env) => {
      if (env.kind === 'push') {
        phonePushes.push(env.payload as { channel: string; payload: unknown });
      }
    });

    const inboundRequests: Envelope[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, {
          appVersion: '1.0.0',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        });
      }
      if (env.kind === 'invoke') inboundRequests.push(env);
    });

    try {
      host.start();
      phone.start();
      await pump();
      const openPromise = phone.openLink('host', {
        controllerName: 'Phone',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }, 2_000);
      await pump();
      await openPromise;

      const readPromise = phone.invoke('host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'read', sessionId: 'term-chunk', cursor: 0 }],
      }, 5_000);
      const writePromise = phone.invoke('host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'write', sessionId: 'term-chunk', data: 'ok\n' }],
      }, 5_000);
      await pump();
      expect(inboundRequests).toHaveLength(2);
      const readReqId = inboundRequests[0]!.id!;
      const writeReqId = inboundRequests[1]!.id!;

      let chunk0Delivered = false;
      let dropTrailingSegments = true;
      const origRoute = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((senderId, ws, env) => {
        if (dropTrailingSegments && senderId === 'host' && env.kind === 'invoke-result' && env.id === readReqId) {
          const parsed = parseTransportPayload(env.payload);
          if (parsed?.meta.segment) {
            if (parsed.meta.segment.index === 0) {
              chunk0Delivered = true;
            } else {
              return;
            }
          }
        }
        origRoute(senderId, ws, env);
      });

      let authorized = true;
      const disabledPayload: InvokeResultPayload = {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
        },
      };
      const escapedControlOutput = '\u001b'.repeat(30_000);
      host.sendInvokeResult(
        'phone',
        readReqId,
        { ok: true, result: { chunks: [{ seq: 1, data: escapedControlOutput }], cursor: 1 } },
        { isAuthorized: () => authorized, revokedPayload: disabledPayload },
      );
      host.sendInvokeResult('phone', writeReqId, { ok: true, result: { acceptedBytes: 3 } });
      host.sendPush('phone', 'device-link:remote-terminal:event:v1', {
        sessionId: 'term-chunk',
        generation: 'g1',
        event: { type: 'closed', reason: 'disabled' },
      });

      await pump();
      expect(chunk0Delivered).toBe(true);

      expect(phonePushes).toHaveLength(0);

      dropTrailingSegments = false;
      authorized = false;
      host.scrubUnauthorizedPending();
      await pump();
      await vi.advanceTimersByTimeAsync(600);
      await pump();

      await expect(readPromise).resolves.toEqual(disabledPayload);
      await expect(writePromise).resolves.toEqual({ ok: true, result: { acceptedBytes: 3 } });
      expect(
        phonePushes.some(
          (p) =>
            p.channel === 'device-link:remote-terminal:event:v1'
            && (p.payload as { event?: { type?: string; reason?: string } })?.event?.type === 'closed'
            && (p.payload as { event?: { reason?: string } })?.event?.reason === 'disabled',
        ),
      ).toBe(true);
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('routes guarded remote-terminal frames away from unguarded desktop direct WebRTC bridge while preserving direct transport for normal traffic', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const directFabric = new MemoryDirectRuntime();
    const directBridgeFrames: string[] = [];
    const origCreateRuntime = directFabric.createRuntime.bind(directFabric);
    const instrumentedHostRuntime = (): DirectRuntime => {
      const inner = origCreateRuntime();
      return {
        ...inner,
        create(id, events, options) {
          const session = inner.create(id, events, options);
          return {
            ...session,
            send(text: string) {
              directBridgeFrames.push(text);
              session.send(text);
            },
          };
        },
      };
    };

    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const socketQueue: Array<{ data: string; wireGuard?: WsWireGuard }> = [];
    let holdHostSocket = false;
    let hostWsRef: WsLike | null = null;
    const wireFlushed: string[] = [];

    const host = new DeviceLinkClient({
      getWsUrl: () => 'ws://test/api/device-link/ws',
      getToken: async () => 'jwt-token',
      getHello: () => ({
        deviceName: 'z-host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }),
      directRuntime: instrumentedHostRuntime(),
      createWebSocket: () => {
        const rawWs = relay.makeWebSocket('z-host');
        const wrapped: WsLike = {
          send(data: string) {
            if (holdHostSocket) {
              socketQueue.push({ data });
              return;
            }
            wireFlushed.push(data);
            rawWs.send(data);
          },
          sendGuarded(data: string, wireGuard: WsWireGuard) {
            if (holdHostSocket) {
              socketQueue.push({ data, wireGuard });
              return;
            }
            wireFlushed.push(data);
            rawWs.send(data);
          },
          close(code?: number, reason?: string) { rawWs.close(code, reason); },
          on: rawWs.on.bind(rawWs),
        };
        hostWsRef = wrapped;
        return wrapped;
      },
      timing: {
        reconnectBaseMs: 5,
        reconnectMaxMs: 20,
        pingIntervalMs: 60_000,
        pongMissLimit: 4,
        requestTimeoutMs: 5_000,
        transportRetryIntervalMs: 500,
      },
    });
    const phone = makeRelayClient(
      relay,
      'a-phone',
      { requestTimeoutMs: 5_000, transportRetryIntervalMs: 500 },
      { directRuntime: directFabric.createRuntime() },
    );

    const seenHostInvokes: Envelope[] = [];
    const phonePushes: Array<{ channel: string; payload: unknown }> = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, {
          appVersion: '1.0.0',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        });
      }
      if (env.kind === 'invoke') seenHostInvokes.push(env);
    });
    phone.onFrame((env) => {
      if (env.kind === 'push') {
        phonePushes.push(env.payload as { channel: string; payload: unknown });
      }
    });

    try {
      host.start();
      phone.start();
      await pump();
      const openPromise = phone.openLink('z-host', {
        controllerName: 'Phone',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }, 2_000);
      await pump();
      await openPromise;
      await vi.advanceTimersByTimeAsync(200);
      await pump();
      expect(host.getPeerPath('a-phone')).toBe('direct');

      const writeReq = phone.invoke('z-host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'write', sessionId: 'term-direct', data: 'ok\n' }],
      }, 5_000);
      const readReq = phone.invoke('z-host', {
        channel: 'device-link:remote-terminal:v1',
        args: [{ op: 'read', sessionId: 'term-direct', cursor: 0 }],
      }, 5_000);
      await pump();
      const hostWrite = seenHostInvokes.find((e) => (e.payload as { args?: Array<{ op?: string }> })?.args?.[0]?.op === 'write')!;
      const hostRead = seenHostInvokes.find((e) => (e.payload as { args?: Array<{ op?: string }> })?.args?.[0]?.op === 'read')!;
      expect(hostWrite).toBeDefined();
      expect(hostRead).toBeDefined();

      const directCountBefore = directBridgeFrames.length;
      host.sendInvokeResult('a-phone', hostWrite.id!, { ok: true, result: { acceptedBytes: 3 } });
      await pump();
      await expect(writeReq).resolves.toEqual({ ok: true, result: { acceptedBytes: 3 } });
      expect(directBridgeFrames.length).toBeGreaterThan(directCountBefore);

      holdHostSocket = true;
      const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
      const expectedEpoch = Atomics.load(wireEpoch, 0);
      let terminalEnabled = true;
      const disabledPayload: InvokeResultPayload = {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
        },
      };
      const guard = {
        isAuthorized: () => terminalEnabled && Atomics.load(wireEpoch, 0) === expectedEpoch,
        revokedPayload: disabledPayload,
        wireEpochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected: expectedEpoch }],
      };

      host.sendInvokeResult(
        'a-phone',
        hostRead.id!,
        { ok: true, result: { chunks: [{ seq: 1, data: 'DIRECT_BRIDGE_SECRET_REPLY' }], cursor: 1 } },
        guard,
      );
      host.sendPush(
        'a-phone',
        'device-link:remote-terminal:event:v1',
        { sessionId: 'term-direct', generation: 'g1', event: { type: 'data', seq: 2, chunk: 'DIRECT_BRIDGE_SECRET_PUSH' } },
        undefined,
        { isAuthorized: guard.isAuthorized, wireEpochs: guard.wireEpochs },
      );

      expect(directBridgeFrames.join('\n')).not.toContain('DIRECT_BRIDGE_SECRET_REPLY');
      expect(directBridgeFrames.join('\n')).not.toContain('DIRECT_BRIDGE_SECRET_PUSH');
      expect(socketQueue.some((item) => item.wireGuard !== undefined && item.data.includes(hostRead.id!))).toBe(true);

      terminalEnabled = false;
      Atomics.add(wireEpoch, 0, 1);
      host.scrubUnauthorizedPending();
      host.sendPush('a-phone', 'device-link:remote-terminal:event:v1', {
        sessionId: 'term-direct',
        generation: 'g1',
        event: { type: 'closed', reason: 'disabled' },
      });
      terminalEnabled = true;

      holdHostSocket = false;
      for (const item of socketQueue.splice(0)) {
        let out: string | null = item.data;
        if (item.wireGuard) {
          const ok =
            (!item.wireGuard.isAuthorized || item.wireGuard.isAuthorized())
            && (item.wireGuard.epochs ?? []).every((c) => Atomics.load(new Int32Array(c.buffer), 0) === c.expected);
          if (!ok) out = item.wireGuard.replacement;
        }
        if (out !== null) hostWsRef!.send(out);
      }
      await pump();
      await vi.advanceTimersByTimeAsync(600);
      await pump();

      expect(directBridgeFrames.join('\n')).not.toContain('DIRECT_BRIDGE_SECRET_REPLY');
      expect(directBridgeFrames.join('\n')).not.toContain('DIRECT_BRIDGE_SECRET_PUSH');
      expect(wireFlushed.join('\n')).not.toContain('DIRECT_BRIDGE_SECRET_REPLY');
      expect(wireFlushed.join('\n')).not.toContain('DIRECT_BRIDGE_SECRET_PUSH');

      await expect(readReq).resolves.toEqual(disabledPayload);
      expect(
        phonePushes.some(
          (p) =>
            p.channel === 'device-link:remote-terminal:event:v1'
            && (p.payload as { event?: { type?: string; reason?: string } })?.event?.type === 'closed'
            && (p.payload as { event?: { reason?: string } })?.event?.reason === 'disabled',
        ),
      ).toBe(true);
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('serializes multi-chunk reliable messages in a single prepare pass and decodes once on receive', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const host = makeRelayClient(relay, 'host-sp');
    const phone = makeRelayClient(relay, 'phone-sp');
    const received: unknown[] = [];

    host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, {
          appVersion: '1.0.0',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        });
      }
    });
    phone.onFrame((env) => {
      if (env.kind === 'push') received.push(env.payload);
    });

    try {
      host.start();
      phone.start();
      await pump();
      const opened = phone.openLink('host-sp', {
        controllerName: 'Phone',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }, 2_000);
      await pump();
      await opened;

      const bigPayload = { text: '可靠传输中文测试-'.repeat(16_000) };
      const expectedChunks = Math.ceil(Buffer.byteLength(JSON.stringify({ channel: 'maker:event', payload: bigPayload }), 'utf8') / MAX_TRANSPORT_CHUNK_BYTES);
      expect(expectedChunks).toBeGreaterThan(2);
      const stringifySpy = vi.spyOn(JSON, 'stringify');
      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        host.sendPush('phone-sp', 'maker:event', bigPayload);
        await pump();
        expect(received).toHaveLength(1);
        expect((received[0] as { payload: typeof bigPayload }).payload).toEqual(bigPayload);
        const innerPayloadStringifies = stringifySpy.mock.calls.filter(
          ([arg]) => arg && typeof arg === 'object' && (arg as { payload?: unknown }).payload === bigPayload,
        );
        expect(innerPayloadStringifies).toHaveLength(1);
        const innerPayloadParses = parseSpy.mock.calls.filter(
          ([arg]) => typeof arg === 'string' && arg.startsWith('{"channel":"maker:event"'),
        );
        expect(innerPayloadParses).toHaveLength(1);
        const largeStringifies = stringifySpy.mock.results.filter(
          (res) => res.type === 'return' && typeof res.value === 'string' && res.value.length > 2_000,
        );
        expect(largeStringifies.length).toBeLessThanOrEqual(expectedChunks * 2 + 1);
      } finally {
        stringifySpy.mockRestore();
        parseSpy.mockRestore();
      }
    } finally {
      phone.stop();
      host.stop();
      vi.useRealTimers();
    }
  });

  it('rolls back pendingBytes using replaced pending.bytes when sendGuard shrinks payload before frame 0 throws', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ reliablePeerTransport: () => true, timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack();

      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-rollback',
        src: 'peer-rollback',
        payload: {
          controllerName: 'Phone',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        },
      });
      h.client.sendLinkAccept('peer-rollback', 'open-rollback', {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      });

      const ws = h.current();
      const origSend = ws.send.bind(ws);
      let failOnce = true;
      ws.send = (data: string) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('ws write boom');
        }
        origSend(data);
      };

      let authChecks = 0;
      const revokedPayload: InvokeResultPayload = {
        ok: false,
        error: { code: 'ACCESS_REVOKED', message: 'revoked' },
      };
      expect(() =>
        h.client.sendInvokeResult(
          'peer-rollback',
          'req-rollback',
          { ok: true, result: { data: 'X'.repeat(8_000) } },
          { isAuthorized: () => ++authChecks === 1, revokedPayload },
        ),
      ).toThrow('ws write boom');

      const peerMap = (h.client as unknown as {
        peerTransport: Map<string, { pending: Map<number, unknown>; pendingBytes: number }>;
      }).peerTransport;
      const peerState = peerMap.get('peer-rollback');
      expect(authChecks).toBe(2);
      expect(peerState?.pending.size).toBe(0);
      expect(peerState?.pendingBytes).toBe(0);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('never reuses pre-serialized wire text when live scopeSupport differs from preSerialized scope and sameAsRaw is false', async () => {
    vi.useFakeTimers();
    const h = makeHarness({ reliablePeerTransport: () => true, timing: { pingIntervalMs: 60_000 } });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(1);
      h.current().ack([SHARED_TASK_RELAY_CAPABILITY]);

      const ws = h.current();
      const rawSent: string[] = [];
      const origSend = ws.send.bind(ws);
      ws.send = (data: string) => {
        rawSent.push(data);
        origSend(data);
      };

      const sendEnvelope = (h.client as unknown as {
        sendEnvelope: (
          env: Envelope,
          allowAuthenticationQueue?: boolean,
          sendGuard?: unknown,
          preSerialized?: {
            scope: { sharedTask: boolean; providerShare: boolean };
            sameAsRaw: boolean;
            text: string;
            bytes: number;
          },
        ) => boolean;
      }).sendEnvelope.bind(h.client);

      sendEnvelope(
        {
          v: PROTOCOL_VERSION,
          kind: 'push',
          id: 'scope-guard-1',
          dst: 'plain-peer',
          payload: { channel: 'device-link:test', args: [] },
        },
        true,
        undefined,
        {
          scope: { sharedTask: true, providerShare: true },
          sameAsRaw: false,
          text: '{"stale":"must-not-be-sent"}',
          bytes: 29,
        },
      );

      expect(rawSent).toHaveLength(1);
      expect(rawSent[0]).not.toContain('must-not-be-sent');
      expect(JSON.parse(rawSent[0]!)).toMatchObject({
        kind: 'push',
        id: 'scope-guard-1',
        dst: 'plain-peer',
      });

      const sharedPeer = sharedTaskHostPeer('task-scope-live', 'host-1');
      h.current().push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-shared-scope',
        src: 'host-1',
        sharedTask: { sharedTaskId: 'task-scope-live', source: { role: 'host' }, target: { role: 'guest', memberId: 'm1' } },
        payload: {
          controllerName: 'Host',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        },
      });
      h.client.sendLinkAccept(sharedPeer, 'open-shared-scope', {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      });
      rawSent.length = 0;
      h.client.sendInvokeResult(sharedPeer, 'req-shared-live', { ok: true, result: { ok: 1 } });
      expect(rawSent.length).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(rawSent[0]!)).toMatchObject({
        dst: 'host-1',
        sharedTask: { sharedTaskId: 'task-scope-live', target: { role: 'host' } },
      });

      const providerPeer = providerShareHostPeer('share-unsupported', 'host-1');
      expect(() =>
        sendEnvelope(
          {
            v: PROTOCOL_VERSION,
            kind: 'push',
            id: 'scope-guard-2',
            dst: providerPeer,
            payload: { channel: 'device-link:test', args: [] },
          },
          true,
          undefined,
          {
            scope: { sharedTask: true, providerShare: true },
            sameAsRaw: false,
            text: '{"stale":"must-not-be-sent"}',
            bytes: 29,
          },
        ),
      ).toThrow(/provider share routing requires/);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });
});

describe('superseded inbound peer retirement and cancel logging', () => {
  it('retireSupersededInboundPeer clears pending reliable pushes and retry timer without affecting other peers or outbound links', async () => {
    vi.useFakeTimers();
    const warns: string[] = [];
    const h = makeHarness({
      peerFailurePolicy: 'isolate-peer',
      logger: { debug() {}, info() {}, warn: (msg) => warns.push(String(msg)), error() {} },
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 20,
        transportMaxRetryAttempts: 2,
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(0);

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-a',
        src: 'peer-a',
        payload: {
          controllerName: 'Phone A',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
        },
      });
      h.client.sendLinkAccept('peer-a', 'open-a', {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
      });
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-b',
        src: 'peer-b',
        payload: {
          controllerName: 'Phone B',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
        },
      });
      h.client.sendLinkAccept('peer-b', 'open-b', {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
      });

      const outboundOpen = h.client.openLink('outbound-peer', {
        controllerName: 'Test Mac',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      }, 2_000);
      const openOutFrame = ws.sent.find((f) => f.kind === 'link-open' && f.dst === 'outbound-peer')!;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: openOutFrame.id,
        src: 'outbound-peer',
        payload: {
          appVersion: '1.0.0',
          allowlistHash: 'hash',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        },
      });
      await outboundOpen;
      expect(h.client.isLinkReady('outbound-peer')).toBe(true);

      h.client.sendPush('peer-a', 'maker:sessions:changed', { seq: 1 });
      expect(h.client.getReliableSendQueueDepth('peer-a')).toBeGreaterThan(0);

      h.client.retireSupersededInboundPeer('peer-a');
      h.client.retireSupersededInboundPeer('outbound-peer');

      expect(h.client.getReliableSendQueueDepth('peer-a')).toBe(0);
      expect(h.client.isLinkReady('outbound-peer')).toBe(true);
      expect(ws.closed).toBeNull();

      await vi.advanceTimersByTimeAsync(200);
      expect(warns.filter((w) => w.includes('peer-a'))).toEqual([]);
      expect(h.client.getStatus()).toBe('online');
      expect(h.client.isLinkReady('peer-b')).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('completes deferred inbound peer retirement once an in-flight invoke to the same peer finishes', async () => {
    vi.useFakeTimers();
    const warns: string[] = [];
    const h = makeHarness({
      peerFailurePolicy: 'isolate-peer',
      logger: { debug() {}, info() {}, warn: (msg) => warns.push(String(msg)), error() {} },
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 20,
        transportMaxRetryAttempts: 2,
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(0);

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-busy',
        src: 'peer-busy',
        payload: {
          controllerName: 'Phone Busy',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
        },
      });
      h.client.sendLinkAccept('peer-busy', 'open-busy', {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
      });

      h.client.sendPush('peer-busy', 'maker:sessions:changed', { seq: 1 });
      const pendingInvoke = h.client.invoke('peer-busy', { channel: 'maker:ping', args: [] }, 5_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.client.hasPendingRequestsTo('peer-busy')).toBe(true);
      expect(h.client.getReliableSendQueueDepth('peer-busy')).toBeGreaterThan(0);

      h.client.retireSupersededInboundPeer('peer-busy');
      expect(h.client.hasPendingRequestsTo('peer-busy')).toBe(true);

      const invokeFrame = ws.sent.find((f) => f.kind === 'invoke' && f.dst === 'peer-busy')!;
      expect(invokeFrame).toBeDefined();
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: invokeFrame.id,
        src: 'peer-busy',
        payload: { ok: true, result: 'pong' },
      });
      await expect(pendingInvoke).resolves.toEqual({ ok: true, result: 'pong' });
      await vi.advanceTimersByTimeAsync(0);

      expect(h.client.getReliableSendQueueDepth('peer-busy')).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(warns.filter((w) => w.includes('peer-busy'))).toEqual([]);
      expect(h.client.getStatus()).toBe('online');
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('retains deferred inbound peer retirement when an overlapping openLink fails before link-accept', async () => {
    vi.useFakeTimers();
    const warns: string[] = [];
    const h = makeHarness({
      peerFailurePolicy: 'isolate-peer',
      logger: { debug() {}, info() {}, warn: (msg) => warns.push(String(msg)), error() {} },
      timing: {
        pingIntervalMs: 60_000,
        transportRetryIntervalMs: 20,
        transportMaxRetryAttempts: 2,
      },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(0);

      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'open-busy-2',
        src: 'peer-busy-open',
        payload: {
          controllerName: 'Phone Busy Open',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
        },
      });
      h.client.sendLinkAccept('peer-busy-open', 'open-busy-2', {
        appVersion: '1.0.0',
        allowlistHash: 'hash',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DEVICE_LINK_CAPABILITY_TRANSPORT_TIMEOUT_CLOSE],
      });

      h.client.sendPush('peer-busy-open', 'maker:sessions:changed', { seq: 1 });
      const pendingInvoke = h.client.invoke('peer-busy-open', { channel: 'maker:ping', args: [] }, 5_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.client.hasPendingRequestsTo('peer-busy-open')).toBe(true);
      expect(h.client.getReliableSendQueueDepth('peer-busy-open')).toBeGreaterThan(0);

      h.client.retireSupersededInboundPeer('peer-busy-open');

      const pendingOpen = h.client.openLink('peer-busy-open', {
        controllerName: 'Desktop',
        protocolVersion: PROTOCOL_VERSION,
      }, 5_000);
      await vi.advanceTimersByTimeAsync(0);
      const openFrame = ws.sent.find((f) => f.kind === 'link-open' && f.dst === 'peer-busy-open')!;
      expect(openFrame).toBeDefined();
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'relay-error',
        id: openFrame.id,
        payload: { code: 'DEVICE_OFFLINE', message: 'offline', dst: 'peer-busy-open' },
      });
      await expect(pendingOpen).rejects.toThrow(/offline/i);

      const invokeFrame = ws.sent.find((f) => f.kind === 'invoke' && f.dst === 'peer-busy-open')!;
      expect(invokeFrame).toBeDefined();
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: invokeFrame.id,
        src: 'peer-busy-open',
        payload: { ok: true, result: 'pong' },
      });
      await expect(pendingInvoke).resolves.toEqual({ ok: true, result: 'pong' });
      await vi.advanceTimersByTimeAsync(0);

      expect(h.client.getReliableSendQueueDepth('peer-busy-open')).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(warns.filter((w) => w.includes('peer-busy-open'))).toEqual([]);
      expect(h.client.getStatus()).toBe('online');
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('logs debug cancellation instead of warn timeout when a request is cancelled on stop', async () => {
    vi.useFakeTimers();
    const debugs: string[] = [];
    const warns: string[] = [];
    const h = makeHarness({
      logger: {
        debug: (msg) => debugs.push(String(msg)),
        info() {},
        warn: (msg) => warns.push(String(msg)),
        error() {},
      },
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 5_000 },
    });
    try {
      h.client.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = h.current();
      ws.ack();
      await vi.advanceTimersByTimeAsync(0);

      const pending = h.client.invoke('peer-x', { channel: 'maker:provider:list', args: [] }, 5_000).catch((err) => err);
      await vi.advanceTimersByTimeAsync(0);
      h.client.stop();
      expect(await pending).toBeInstanceOf(DeviceLinkError);
      expect(warns.filter((w) => w.includes('device-link request timeout'))).toEqual([]);
      expect(debugs.some((d) => d.includes('device-link request cancelled'))).toBe(true);
    } finally {
      h.client.stop();
      vi.useRealTimers();
    }
  });

  it('parses each non-segmented reliable frame payload once instead of twice', async () => {
    const relay = new MemoryRelay();
    const host = makeRelayClient(relay, 'desktop');
    const controller = makeRelayClient(relay, 'ios');
    const offHost = host.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        host.sendLinkAccept(env.src, env.id, { appVersion: '1', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        host.sendInvokeResult(env.src, env.id, { ok: true, result: { marker: 'single-parse-check' } });
      }
    });
    host.start();
    controller.start();
    await relay.settleUntil(() => host.getStatus() === 'online' && controller.getStatus() === 'online');
    await Promise.all([
      controller.openLink('desktop', { controllerName: 'iPhone', protocolVersion: 1, appVersion: '1' }, 500),
      relay.settle(),
    ]);
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const pending = controller.invoke('desktop', { channel: 'test:single-parse', args: [] }, 1_000);
      await relay.settle();
      await expect(pending).resolves.toEqual({ ok: true, result: { marker: 'single-parse-check' } });
      const payloadParses = parseSpy.mock.calls.filter(([text]) =>
        typeof text === 'string' && text.includes('single-parse-check') && text.startsWith('{"ok":true'),
      );
      expect(payloadParses).toHaveLength(1);
    } finally {
      parseSpy.mockRestore();
      offHost();
      controller.stop();
      host.stop();
    }
  });

  it('reclaims unwritten discardable pushes behind a non-discardable head so critical invoke-result succeeds without BACKPRESSURE', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 60_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    h.client.start();
    try {
      await tick();
      const ws = h.current();
      ws.ack();
      await establishInboundReliableLink(h, 'stalled-head-b', 1, 'dev-b');
      await establishInboundReliableLink(h, 'healthy-c', 1, 'dev-c');

      h.client.sendInvokeResult('dev-b', 'head-reply', { ok: true, result: { first: true } });
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 1; i++) {
        h.client.sendPush('dev-b', 'local-db:sessions:patched', { sessionId: `s-${i}`, patch: { updatedAt: i } });
      }
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(MAX_TRANSPORT_PENDING_MESSAGES);

      expect(() =>
        h.client.sendInvokeResult('dev-b', 'critical-list', { ok: true, result: { rows: 'x'.repeat(180_000) } }),
      ).not.toThrow();

      expect(h.client.getReliableSendQueueDepth('dev-b')).toBeLessThan(MAX_TRANSPORT_PENDING_MESSAGES);
      expect(h.client.hasPendingInvokeResult('dev-b', 'head-reply')).toBe(true);
      expect(h.client.hasPendingInvokeResult('dev-b', 'critical-list')).toBe(true);

      const headFrame = ws.sent.find((env) => env.dst === 'dev-b' && env.id === 'head-reply')!;
      const streamId = parseTransportPayload(headFrame.payload)!.meta.streamId;
      for (let ackSeq = 1; ackSeq <= 32; ackSeq++) {
        ws.push({
          v: PROTOCOL_VERSION,
          kind: 'push',
          src: 'dev-b',
          payload: { channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL, payload: { streamId, ackSeq } },
        });
      }
      await tick();
      const criticalFrames = ws.sent.filter((env) => env.dst === 'dev-b' && env.id === 'critical-list');
      expect(criticalFrames.length).toBeGreaterThan(0);
      const criticalSeq = parseTransportPayload(criticalFrames[0]!.payload)!.meta.seq;
      expect(criticalSeq).toBeLessThanOrEqual(MAX_TRANSPORT_REASSEMBLIES + 1);
      expect(h.client.isLinkReady('dev-c')).toBe(true);
      expect(ws.closed).toBeNull();
    } finally {
      h.client.stop();
    }
  });

  it('reclaims unwritten pushes while sendPhase=down without regressing nextSeq below awaiting-confirm minimumAckSeq', async () => {
    const h = makeHarness({
      timing: { pingIntervalMs: 60_000, transportRetryIntervalMs: 60_000, stalledLinkPendingMaxAgeMs: 600_000 },
    });
    h.client.start();
    try {
      await tick();
      const ws = h.current();
      ws.ack();
      await establishInboundReliableLink(h, 'confirm-stream', 1, 'dev-b');

      for (let i = 0; i < 4; i++) {
        h.client.sendPush('dev-b', 'maker:event', { i });
      }
      const internals = h.client as unknown as {
        peerTransport: Map<string, { sendPhase: string; pendingLinkConfirmation: { requestId: string; minimumAckSeq: number; timer: ReturnType<typeof setTimeout> | null; resume: boolean; previousSendPhase: string } | null }>;
      };
      const peer = internals.peerTransport.get('dev-b')!;
      peer.sendPhase = 'down';
      h.client.sendInvokeResult('dev-b', 'queued-reply', { ok: true, result: { ok: 1 } });
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 5; i++) {
        h.client.sendPush('dev-b', 'local-db:sessions:patched', { sessionId: `p-${i}`, patch: { updatedAt: i } });
      }
      expect(h.client.getReliableSendQueueDepth('dev-b')).toBe(MAX_TRANSPORT_PENDING_MESSAGES);

      peer.sendPhase = 'awaiting-confirm';
      peer.pendingLinkConfirmation = {
        requestId: 'confirm-req',
        minimumAckSeq: 4,
        timer: null,
        resume: false,
        previousSendPhase: 'down',
      };

      expect(() =>
        h.client.sendInvokeResult('dev-b', 'subscribe-reply', { ok: true, result: { ok: true } }),
      ).not.toThrow();

      expect(h.client.hasPendingInvokeResult('dev-b', 'queued-reply')).toBe(true);
      expect(h.client.hasPendingInvokeResult('dev-b', 'subscribe-reply')).toBe(true);

      const firstSent = ws.sent.find((env) => env.dst === 'dev-b' && env.kind === 'push' && parseTransportPayload(env.payload))!;
      const streamId = parseTransportPayload(firstSent.payload)!.meta.streamId;
      ws.push({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'dev-b',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId, ackSeq: 4, linkRequestId: 'confirm-req' },
        },
      });
      await tick();
      expect(peer.sendPhase).toBe('ready');
      expect(ws.sent.some((env) => env.dst === 'dev-b' && env.id === 'subscribe-reply')).toBe(true);
    } finally {
      h.client.stop();
    }
  });

  it('labels built-in protocol push channels in stalled queue warnings instead of push:unknown', async () => {
    const warn = vi.fn();
    const h = makeHarness({
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      timing: { pingIntervalMs: 600_000, transportRetryIntervalMs: 600_000, stalledLinkPendingMaxAgeMs: 60_000 },
    });
    let nowMs = 1_000_000;
    const clock = vi.spyOn(h.client as unknown as { monotonicNow(): number }, 'monotonicNow')
      .mockImplementation(() => nowMs);
    h.client.start();
    try {
      await tick();
      const ws = h.current();
      ws.ack();
      await establishInboundReliableLink(h, 'label-stream', 1, 'dev-b');
      const internals = h.client as unknown as { peerTransport: Map<string, { sendPhase: string }> };
      internals.peerTransport.get('dev-b')!.sendPhase = 'down';
      h.client.sendPush('dev-b', MAKER_EVENT_BATCH_CHANNEL, { sessionId: 's1', events: [] });
      nowMs += 60_001;
      h.client.sendPush('dev-b', MAKER_EVENT_BATCH_CHANNEL, { sessionId: 's1', events: [] });
      const warnings = warn.mock.calls.map(([line]) => String(line)).join('\n');
      expect(warnings).toContain(`trigger=push:${MAKER_EVENT_BATCH_CHANNEL} sendPhase=down`);
      expect(warnings).toContain(`push:${MAKER_EVENT_BATCH_CHANNEL}=1`);
    } finally {
      h.client.stop();
      clock.mockRestore();
    }
  });

  it('preserves stalled-window bypass delivery after reclaiming unwritten pushes behind a stalled head', async () => {
    vi.useFakeTimers();
    const relay = new MemoryRelay();
    const sockets = vi.spyOn(relay, 'makeWebSocket');
    const host = makeRelayClient(relay, 'desktop', { transportRetryIntervalMs: 2_000 });
    const viewer = makeRelayClient(relay, 'viewer-a');
    const pump = () => relay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
    const route = relay.route.bind(relay);
    const routing = vi.spyOn(relay, 'route').mockImplementation((sender, ws, env) => {
      if (sender === 'desktop' && env.dst === 'viewer-a' && parseTransportPayload(env.payload)) return;
      route(sender, ws, env);
    });
    const requests: Envelope[] = [];
    host.onFrame((env) => {
      if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      if (env.kind === 'invoke') requests.push(env);
    });
    try {
      for (const client of [host, viewer]) client.start();
      await pump();
      const opening = viewer.openLink('desktop', { controllerName: 'Viewer', protocolVersion: 1, appVersion: '1' });
      await pump();
      await opening;

      host.sendInvokeResult('viewer-a', 'stalled-head', { ok: true, result: 'head' });
      for (let i = 0; i < MAX_TRANSPORT_PENDING_MESSAGES - 1; i++) {
        host.sendPush('viewer-a', 'local-db:sessions:patched', { sessionId: `s-${i}`, patch: { updatedAt: i } });
      }
      expect(host.getReliableSendQueueDepth('viewer-a')).toBe(MAX_TRANSPORT_PENDING_MESSAGES);

      await vi.advanceTimersByTimeAsync(2_001);
      await pump();

      const pending = viewer.invoke('desktop', { channel: 'local-db:sessions:list', args: [] });
      void pending.catch(() => {});
      await pump();
      const req = requests[0];
      expect(req).toBeDefined();

      expect(() => host.sendInvokeResult(req.src!, req.id!, { ok: true, result: ['recovered'] })).not.toThrow();
      await pump();
      await expect(pending).resolves.toEqual({ ok: true, result: ['recovered'] });
      expect(host.getReliableSendQueueDepth('viewer-a')).toBe(MAX_TRANSPORT_REASSEMBLIES);

      const secondPending = viewer.invoke('desktop', { channel: 'local-db:messages:view', args: ['s1'] });
      void secondPending.catch(() => {});
      await pump();
      const secondReq = requests[1];
      expect(secondReq).toBeDefined();
      expect(() => host.sendInvokeResult(secondReq.src!, secondReq.id!, { ok: true, result: ['second'] })).not.toThrow();
      await pump();
      await expect(secondPending).resolves.toEqual({ ok: true, result: ['second'] });
      expect(host.getReliableSendQueueDepth('viewer-a')).toBe(MAX_TRANSPORT_REASSEMBLIES);

      const hostSocket = sockets.mock.results.find((entry) => entry.value.ownerId === 'desktop')!.value;
      expect(hostSocket.sent.find((env: Envelope) => env.id === req.id)?.payload).toEqual({
        ok: true,
        result: ['recovered'],
      });
      expect(hostSocket.sent.find((env: Envelope) => env.id === secondReq.id)?.payload).toEqual({
        ok: true,
        result: ['second'],
      });
    } finally {
      routing.mockRestore();
      sockets.mockRestore();
      host.stop();
      viewer.stop();
      vi.useRealTimers();
    }
  });
});
