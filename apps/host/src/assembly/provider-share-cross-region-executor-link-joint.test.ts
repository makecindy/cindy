import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
  providerShareGuestPeer,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type ProviderShareReceived,
  type WsLike,
} from '@cindy/device-link';
import type { CrossRegion, CrossRegionMarkerFs } from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { createHostCrossRegionInvokePorts } from '../agent/wave4/providerShareCrossRegionInvokeCore.ts';
import { createHostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import type {
  HostShareExecutorLink,
  ShareExecutorGrant,
  ShareLinkAccess,
  ShareLinkTarget,
} from '../agent/wave4/providerShareExecutorLinkContract.ts';
import type { ShareOutboundSendOptions } from '../agent/wave4/providerShareGuestOutboundCore.ts';
import { shareOutboundOwner, waitFor, type OutboundOp } from '../test-support/share-guest-outbound-owner.ts';
import { createHostCrossRegionShareExecutorLink } from './provider-share-cross-region-executor-link.ts';

const SECRET_A = 'A'.repeat(43);
const SECRET_B = 'B'.repeat(43);
const SECRET_C = 'C'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';
const SHARE_ID = 'a';
const OWNER_DEVICE_ID = 'desk-owner-cn';
const EXEC_DEVICE_ID = 'desk-exec-cn';
const GUEST_DEVICE_ID = 'guest-dev';
const OWNER_PEER = providerShareHostPeer(SHARE_ID, OWNER_DEVICE_ID);
const EXEC_PEER = providerShareHostPeer(SHARE_ID, EXEC_DEVICE_ID);
const CONTROLLER = providerShareGuestPeer(SHARE_ID, 'member-a', GUEST_DEVICE_ID);
const refused = /PERMISSION_DENIED|PRECONDITION_FAILED|ACCESS_REVOKED|NOT_CONNECTED|unavailable|not open|changed|stopped|revoked|Aborted|missing crossRegion link/i;

function makeShare(overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: SHARE_ID,
    memberId: 'member-a',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: OWNER_DEVICE_ID,
    deviceName: 'Owner CN Desk',
    hostOnline: true,
    hostCapable: true,
    status: 'active',
    ...overrides,
  };
}

function diskMarkerFs(): CrossRegionMarkerFs {
  return {
    readText: file => {
      try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
    },
    mkdirp: async dir => { await fsPromises.mkdir(dir, { recursive: true }); },
    writeFile: async (file, text) => { await fsPromises.writeFile(file, text, 'utf8'); },
    rename: async (from, to) => { await fsPromises.rename(from, to); },
    remove: async file => { await fsPromises.rm(file, { force: true }); },
  };
}

interface PeerInvokeRecord {
  readonly peerDeviceId: string;
  readonly frameId: string;
  readonly channel: string;
  readonly request: OutboundOp & Record<string, unknown>;
}

class RelayWs implements WsLike {
  readonly sent: string[] = [];
  private closed = false;
  private readonly openHandlers = new Set<() => void>();
  private readonly messageHandlers = new Set<(data: { toString(): string }) => void>();
  private readonly closeHandlers = new Set<(code: number, reason?: unknown) => void>();
  private readonly errorHandlers = new Set<(err: Error) => void>();

  constructor(
    readonly index: number,
    readonly url: string,
    readonly headers: Record<string, string>,
    private readonly onClientFrame: (ws: RelayWs, frame: Envelope) => void,
  ) {}

  send(data: string): void {
    if (this.closed) return;
    this.sent.push(data);
    const frame = JSON.parse(data) as Envelope;
    setImmediate(() => {
      if (!this.closed) this.onClientFrame(this, frame);
    });
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    setImmediate(() => {
      for (const cb of [...this.closeHandlers]) cb(code ?? 1000, reason ?? '');
    });
  }

  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: { toString(): string }) => void): void;
  on(event: 'close', cb: (code: number, reason?: unknown) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: string, cb: (...args: never[]) => void): void {
    if (event === 'open') this.openHandlers.add(cb as () => void);
    else if (event === 'message') this.messageHandlers.add(cb as (data: { toString(): string }) => void);
    else if (event === 'close') this.closeHandlers.add(cb as (code: number, reason?: unknown) => void);
    else if (event === 'error') this.errorHandlers.add(cb as (err: Error) => void);
  }

  emitOpen(): void {
    if (this.closed) return;
    for (const cb of [...this.openHandlers]) cb();
  }

  deliver(frame: Envelope): void {
    if (this.closed) return;
    const raw = JSON.stringify(frame);
    for (const cb of [...this.messageHandlers]) cb(raw);
  }

  serverClose(code: number, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of [...this.closeHandlers]) cb(code, reason);
  }

  isOpen(): boolean {
    return !this.closed;
  }
}

function makeSendOpts(onBeforeDispatch?: () => void, onPreSend?: () => void) {
  const ac = new AbortController();
  const counters = { beforeDispatch: 0, preSend: 0, written: 0 };
  const options: ShareOutboundSendOptions = {
    beforeDispatch() { counters.beforeDispatch += 1; onBeforeDispatch?.(); },
    preSend() { counters.preSend += 1; onPreSend?.(); },
    cancelBeforeWrite: ac.signal,
    onRequestWritten() { counters.written += 1; },
  };
  return { ac, counters, options };
}

async function createThreePartyHarness(t: TestContext, options?: { holdGuestWsOpen?: boolean }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-xregion-exec-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const ownerRunHost = shareOutboundOwner(t, CONTROLLER);
  const execRunHost = shareOutboundOwner(t, CONTROLLER);

  const state = {
    account: 'a'.repeat(64) as string | null,
    epoch: 'epoch-1' as string | null,
    owner: 'owner-1',
    hold: 1,
    writable: true,
    current: true,
    sameRegion: false,
    holdGuestWsOpen: options?.holdGuestWsOpen ?? false,
    shares: [makeShare()] as ProviderShareReceived[],
    activeCredential: SECRET_A as string | null,
    nextCredentials: [SECRET_A, SECRET_B, SECRET_C] as string[],
    nowWall: Date.now(),
    nowMono: 0,
    sessionRequests: 0,
    beforeSessionReply: async () => {},
    assignedExecutorDeviceId: EXEC_DEVICE_ID,
    allocations: new Map<string, { executorDeviceId: string; generation: string }>(),
    generationSeq: 0,
    ownerLinkOpens: 0,
    execLinkOpens: 0,
    warnings: [] as Array<{ message: string; meta?: Record<string, unknown> }>,
    ownerInvokes: [] as PeerInvokeRecord[],
    execInvokes: [] as PeerInvokeRecord[],
    dropGuestInvokes: false,
    beforePeerReply: async (_record: PeerInvokeRecord) => {},
  };

  const invalidationListeners = new Set<() => void>();
  const extraListeners = new Set<() => void>();
  const guestSockets: RelayWs[] = [];
  let activeGuestWs: RelayWs | null = null;
  const hostSockets = new Map<string, RelayWs>();

  const emitInvalidation = () => { for (const fn of [...invalidationListeners]) fn(); };
  const emitExtra = () => { for (const fn of [...extraListeners]) fn(); };

  const replyScope = {
    shareId: SHARE_ID,
    source: { role: 'host' as const },
    target: { role: 'guest' as const, memberId: 'member-a' },
  };

  const handleGuestFrame = (ws: RelayWs, frame: Envelope) => {
    if (frame.kind === 'hello') {
      ws.deliver({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        id: frame.id,
        payload: {
          serverProtocolVersion: PROTOCOL_VERSION,
          deviceId: GUEST_DEVICE_ID,
          userId: 'guest-user',
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
        },
      });
      return;
    }
    if (frame.kind === 'ping') {
      ws.deliver({ v: PROTOCOL_VERSION, kind: 'pong' });
      return;
    }
    const scope = frame.providerShare as { shareId?: string; target?: { role?: string } } | undefined;
    if (scope?.shareId === SHARE_ID && scope.target?.role === 'host' && typeof frame.dst === 'string') {
      if (state.dropGuestInvokes && frame.kind === 'invoke') return;
      const targetWs = hostSockets.get(frame.dst);
      if (targetWs?.isOpen()) {
        targetWs.deliver({ ...frame, providerShare: undefined, src: GUEST_DEVICE_ID });
      }
    }
  };

  const createHostPeerClient = async (deviceId: string, deviceName: string, isOwner: boolean) => {
    const handleHostFrame = (ws: RelayWs, frame: Envelope) => {
      if (frame.kind === 'hello') {
        ws.deliver({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          id: frame.id,
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId,
            userId: 'owner-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        });
        return;
      }
      if (frame.kind === 'ping') {
        ws.deliver({ v: PROTOCOL_VERSION, kind: 'pong' });
        return;
      }
      if (frame.dst === GUEST_DEVICE_ID && activeGuestWs?.isOpen()) {
        activeGuestWs.deliver({
          ...frame,
          src: deviceId,
          dst: GUEST_DEVICE_ID,
          providerShare: replyScope,
        });
      }
    };

    const client = new DeviceLinkClient({
      getWsUrl: () => `wss://${deviceId}.cn.fixture.invalid/ws`,
      getToken: async () => `synthetic-token-${deviceId}`,
      getHello: () => ({
        deviceName,
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: async (url, headers) => {
        const ws = new RelayWs(0, url, headers, handleHostFrame);
        hostSockets.set(deviceId, ws);
        setImmediate(() => ws.emitOpen());
        return ws;
      },
    });

    client.onFrame(frame => {
      if (frame.kind === 'link-open' && frame.src === GUEST_DEVICE_ID && frame.id) {
        if (isOwner) state.ownerLinkOpens += 1;
        else state.execLinkOpens += 1;
        client.sendLinkAccept(GUEST_DEVICE_ID, frame.id, {
          appVersion: '1.0.0',
          allowlistHash: 'cross-region-exec-hash',
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
        });
        return;
      }
      if (frame.kind === 'invoke' && frame.src === GUEST_DEVICE_ID && frame.id) {
        const payload = frame.payload as InvokePayload;
        if (payload.channel !== REMOTE_AGENT_CHANNEL) {
          client.sendInvokeResult(GUEST_DEVICE_ID, frame.id, {
            ok: false,
            error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unexpected channel' },
          });
          return;
        }
        const req = (payload.args[0] ?? {}) as OutboundOp & Record<string, unknown>;
        const record: PeerInvokeRecord = { peerDeviceId: deviceId, frameId: frame.id, channel: payload.channel, request: req };
        if (isOwner) state.ownerInvokes.push(record);
        else state.execInvokes.push(record);
        const frameId = frame.id;
        void (async () => {
          let reply: InvokeResultPayload;
          try {
            if (req.op === 'caps') {
              reply = { ok: true, result: { deviceId, agents: ['claude-code'] } };
            } else if (req.op === 'allocate') {
              if (!isOwner) throw new Error('allocate only allowed on owner');
              const sessionId = String(req.sessionId);
              const preferred = typeof req.preferredExecutorDeviceId === 'string' ? req.preferredExecutorDeviceId : undefined;
              const executorDeviceId = preferred ?? state.assignedExecutorDeviceId;
              const generation = randomUUID();
              state.allocations.set(sessionId, { executorDeviceId, generation });
              reply = { ok: true, result: { deviceId: executorDeviceId, generation, leaseMs: 60_000 } };
            } else if (req.op === 'direct-release') {
              if (!isOwner) throw new Error('direct-release only allowed on owner');
              state.allocations.delete(String(req.sessionId));
              reply = { ok: true, result: { released: true } };
            } else {
              const targetHost = isOwner ? ownerRunHost.host : execRunHost.host;
              const result = await targetHost.handle(CONTROLLER, req);
              reply = { ok: true, result };
            }
          } catch (error) {
            reply = { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } };
          }
          await state.beforePeerReply(record);
          client.sendInvokeResult(GUEST_DEVICE_ID, frameId, reply);
        })();
      }
    });

    t.after(() => client.stop());
    client.start();
    await client.waitUntilOnline(4_000);
    return client;
  };

  const ownerClient = await createHostPeerClient(OWNER_DEVICE_ID, 'Owner CN Desk', true);
  const execClient = await createHostPeerClient(EXEC_DEVICE_ID, 'Executor CN Desk', false);

  const live = createHostCrossRegionLiveCore({
    account: () => state.account,
    epoch: () => state.epoch,
    peerRegion: (): CrossRegion => 'cn',
    isWritable: () => state.writable,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'profile held'); },
    onInvalidated: listener => {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    peerBase: async () => PEER_BASE,
    identityCard: async (_p, _n, before) => { before(); return 'synthetic-card'; },
    peerRequest: async (_base, reqPath, _body, init) => {
      init.beforeDispatch();
      if (reqPath === '/directory') return { shares: state.shares };
      state.sessionRequests += 1;
      await state.beforeSessionReply();
      const issued = state.shares.length > 0 ? (state.nextCredentials.shift() ?? SECRET_C) : null;
      state.activeCredential = issued;
      return {
        shares: state.shares,
        credential: issued,
        expiresAt: new Date(state.nowWall + 12 * 60 * 60_000).toISOString(),
        directoryReadSupported: true,
      };
    },
    device: () => ({ id: GUEST_DEVICE_ID, name: 'Guest Mac', platform: 'darwin' }),
    appVersion: () => '1.0.0',
    sha256Hex: value => `sha:${value}`,
    markerFile: dir => (dir ? path.join(dir, 'remote-agent', 'provider-share-regions.json') : null),
    markerFs: diskMarkerFs(),
    createWebSocket: async (url, headers) => {
      const expected = state.activeCredential ? `ProviderShareGuest ${state.activeCredential}` : null;
      if (!expected || headers.authorization !== expected) {
        throw Object.assign(new Error('Unexpected server response: 401'), { statusCode: 401 });
      }
      const ws = new RelayWs(guestSockets.length, url, headers, handleGuestFrame);
      guestSockets.push(ws);
      activeGuestWs = ws;
      if (!state.holdGuestWsOpen) setImmediate(() => ws.emitOpen());
      return ws;
    },
    log: {
      warn(msg, meta) { state.warnings.push({ message: msg, meta }); },
    },
    clock: { wall: () => state.nowWall, mono: () => state.nowMono },
  });

  live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: root });
  await live.guestCrossRegion.waitForReceived();
  await waitFor(() => guestSockets.length >= 1, 'initial cross-region guest ws');

  const assembled = createHostCrossRegionShareExecutorLink({
    live,
    current: () => state.current,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'profile held'); },
    ownerScopeKey: () => state.owner,
    holdGeneration: () => state.hold,
    isSameRegionShare: () => state.sameRegion,
    extraChanges: [listener => { extraListeners.add(listener); return () => extraListeners.delete(listener); }],
  });

  const getLink = (): HostShareExecutorLink => {
    const currentLink = assembled.crossRegion();
    if (!currentLink) throw new Error('crossRegion link unavailable');
    return currentLink;
  };

  t.after(() => { live.guestCrossRegion.stop(); });

  const makeOwnerTarget = (): ShareLinkTarget => {
    const pinnedOwner = state.owner;
    const pinnedHold = state.hold;
    const access: ShareLinkAccess = {
      shareId: SHARE_ID,
      memberId: 'member-a',
      hostDeviceId: OWNER_DEVICE_ID,
      accessEpoch: 1,
      assertCurrent() {
        if (!state.writable || !state.current || state.owner !== pinnedOwner || state.hold !== pinnedHold) {
          throw createIpcError('PERMISSION_DENIED', 'owner access changed');
        }
        if (!live.guestCrossRegion.received().some(r => r.shareId === SHARE_ID)) {
          throw createIpcError('PERMISSION_DENIED', 'share revoked');
        }
      },
    };
    return { role: 'owner', shareId: SHARE_ID, wirePeer: OWNER_PEER, access };
  };

  const makeExecutorTarget = (
    phase: 'pending' | 'granted',
    executorDeviceId: string,
    generation: string,
    pinnedOwnerStamp: string,
    pinnedExecStamp: () => string | null,
    isEnded = () => false,
  ): ShareLinkTarget => {
    const wirePeer = providerShareHostPeer(SHARE_ID, executorDeviceId);
    const grant: ShareExecutorGrant = {
      shareId: SHARE_ID,
      sessionId: 'sess-1',
      memberKey: 'mk-1',
      hostDeviceId: OWNER_DEVICE_ID,
      executorDeviceId,
      executorPeer: wirePeer,
      generation,
      expiresAt: Date.now() + 60_000,
      phase,
      assertCurrent() {
        if (isEnded() || !state.writable || !state.current) throw createIpcError('PERMISSION_DENIED', 'grant ended');
        const link = assembled.crossRegion();
        if (!link || link.connectionStamp(OWNER_PEER) !== pinnedOwnerStamp) {
          throw createIpcError('PERMISSION_DENIED', 'owner stamp changed');
        }
        const expectedExec = pinnedExecStamp();
        if (expectedExec !== null && link.connectionStamp(wirePeer) !== expectedExec) {
          throw createIpcError('PERMISSION_DENIED', 'executor stamp changed');
        }
      },
    };
    return { role: 'executor', shareId: SHARE_ID, wirePeer, grant };
  };

  const countOn = (records: PeerInvokeRecord[], op: string, method?: string) =>
    records.filter(r => r.request.op === op && r.request.method === method).length;

  const invokePorts = createHostCrossRegionInvokePorts(live);

  const close = () => {
    live.guestCrossRegion.stop();
    ownerClient.stop();
    execClient.stop();
    for (const ws of guestSockets) {
      if (ws.isOpen()) ws.serverClose(1000, 'test-cleanup');
    }
    for (const ws of hostSockets.values()) {
      if (ws.isOpen()) ws.serverClose(1000, 'test-cleanup');
    }
  };

  return {
    root,
    state,
    live,
    invokePorts,
    assembled,
    close,
    getLink,
    ownerClient,
    execClient,
    ownerRunHost,
    execRunHost,
    guestSockets,
    hostSockets,
    makeOwnerTarget,
    makeExecutorTarget,
    countOn,
    emitInvalidation,
    emitExtra,
    injectLinkClose(fromDeviceId: string, reason = 'peer-closed') {
      activeGuestWs?.deliver({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: fromDeviceId,
        dst: GUEST_DEVICE_ID,
        providerShare: replyScope,
        payload: { reason },
      });
    },
    async waitOnline(wsIndex: number) {
      await waitFor(() => guestSockets.length > wsIndex, `guest ws[${wsIndex}]`);
      await waitFor(() => {
        try { return live.inspectExecutorPeer(OWNER_PEER)?.client.getStatus() === 'online'; } catch { return false; }
      }, `guest ws[${wsIndex}] online`);
    },
  };
}

test('three-party cross-region (guest, owner, separate executor) runs allocate, open, continue, upload, stop, close, and release', { timeout: 30_000 }, async t => {
  const h = await createThreePartyHarness(t);
  await h.waitOnline(0);
  const link = h.getLink();
  const sig = new AbortController().signal;

  const ownerTarget = h.makeOwnerTarget();
  const ownerStamp = await link.connect(ownerTarget, sig);
  assert.equal(link.connectionStamp(OWNER_PEER), ownerStamp);
  assert.equal(link.connectionStamp(EXEC_PEER), null);

  assert.equal((await link.send(ownerTarget, [{ op: 'caps' }], makeSendOpts().options)).ok, true);
  const alloc = await link.send(ownerTarget, [{
    op: 'allocate', sessionId: 'sess-1', agentKind: 'claude-code', model: 'claude-opus',
  }], makeSendOpts().options);
  assert.equal(alloc.ok, true);
  const allocResult = alloc.result as { deviceId: string; generation: string };
  assert.equal(allocResult.deviceId, EXEC_DEVICE_ID);

  let execStampPinned: string | null = null;
  const pendingTarget = h.makeExecutorTarget('pending', EXEC_DEVICE_ID, allocResult.generation, ownerStamp, () => execStampPinned);
  const execStamp = await link.connect(pendingTarget, sig);
  execStampPinned = execStamp;
  assert.notEqual(execStamp, ownerStamp);
  assert.equal((await link.send(pendingTarget, [{ op: 'caps' }], makeSendOpts().options)).ok, true);

  const runId = randomUUID();
  const grantedTarget = h.makeExecutorTarget('granted', EXEC_DEVICE_ID, allocResult.generation, ownerStamp, () => execStampPinned);
  const openReply = await link.send(grantedTarget, [{
    op: 'open',
    runId,
    agentKind: 'claude-code',
    payload: { json: h.execRunHost.input(SHARE_ID).payload },
  }], makeSendOpts().options);
  assert.equal(openReply.ok, true);

  const bigChunk = Buffer.alloc(70 * 1024, 0x41).toString('base64');
  assert.equal((await link.send(grantedTarget, [{
    op: 'upload', uploadId: randomUUID(), index: 0, data: bigChunk,
  }], makeSendOpts().options)).ok, true);

  assert.equal((await link.send(grantedTarget, [{
    op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'turn-1' }]] },
  }], makeSendOpts().options)).ok, true);
  assert.equal((await link.send(grantedTarget, [{
    op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'turn-2' }]] },
  }], makeSendOpts().options)).ok, true);
  assert.equal((await link.send(grantedTarget, [{
    op: 'call', runId, callId: randomUUID(), method: 'abort', payload: { json: [] },
  }], makeSendOpts().options)).ok, true);
  assert.equal((await link.send(grantedTarget, [{
    op: 'close', runId, mode: 'close', reason: 'navigation',
  }], makeSendOpts().options)).ok, true);

  assert.equal((await link.send(ownerTarget, [{
    op: 'direct-release', sessionId: 'sess-1', generation: allocResult.generation,
  }], makeSendOpts().options)).ok, true);

  assert.equal(h.countOn(h.state.ownerInvokes, 'caps'), 1);
  assert.equal(h.countOn(h.state.ownerInvokes, 'allocate'), 1);
  assert.equal(h.countOn(h.state.ownerInvokes, 'direct-release'), 1);
  assert.equal(h.countOn(h.state.ownerInvokes, 'open'), 0);
  assert.equal(h.countOn(h.state.execInvokes, 'caps'), 1);
  assert.equal(h.countOn(h.state.execInvokes, 'open'), 1);
  assert.equal(h.countOn(h.state.execInvokes, 'upload'), 1);
  assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 2);
  assert.equal(h.countOn(h.state.execInvokes, 'call', 'abort'), 1);
  assert.equal(h.countOn(h.state.execInvokes, 'close'), 1);
  assert.equal(h.state.ownerLinkOpens, 1);
  assert.equal(h.state.execLinkOpens, 1);
});

test('owner acting as executor reuses the same peer stamp without extra link-open', { timeout: 30_000 }, async t => {
  const h = await createThreePartyHarness(t);
  h.state.assignedExecutorDeviceId = OWNER_DEVICE_ID;
  await h.waitOnline(0);
  const link = h.getLink();
  const sig = new AbortController().signal;

  const ownerTarget = h.makeOwnerTarget();
  const ownerStamp = await link.connect(ownerTarget, sig);
  const alloc = await link.send(ownerTarget, [{
    op: 'allocate', sessionId: 'sess-self', agentKind: 'claude-code', model: 'claude-opus',
  }], makeSendOpts().options);
  const { deviceId, generation } = alloc.result as { deviceId: string; generation: string };
  assert.equal(deviceId, OWNER_DEVICE_ID);

  let pinnedExec: string | null = null;
  const pending = h.makeExecutorTarget('pending', OWNER_DEVICE_ID, generation, ownerStamp, () => pinnedExec);
  const execStamp = await link.connect(pending, sig);
  pinnedExec = execStamp;
  assert.equal(execStamp, ownerStamp);
  assert.equal(h.state.ownerLinkOpens, 1);

  const runId = randomUUID();
  const granted = h.makeExecutorTarget('granted', OWNER_DEVICE_ID, generation, ownerStamp, () => pinnedExec);
  assert.equal((await link.send(granted, [{
    op: 'open', runId, agentKind: 'claude-code', payload: { json: h.ownerRunHost.input(SHARE_ID).payload },
  }], makeSendOpts().options)).ok, true);
  assert.equal((await link.send(granted, [{
    op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'hi' }]] },
  }], makeSendOpts().options)).ok, true);
  assert.equal((await link.send(granted, [{ op: 'close', runId, mode: 'close', reason: 'navigation' }], makeSendOpts().options)).ok, true);
  assert.equal((await link.send(ownerTarget, [{ op: 'direct-release', sessionId: 'sess-self', generation }], makeSendOpts().options)).ok, true);
  assert.equal(h.state.ownerLinkOpens, 1);
  assert.equal(h.state.execLinkOpens, 0);
});

test('renewal keeps stamps when links stay intact and switches stamp without resending when executor link rebuilds', { timeout: 30_000 }, async t => {
  const h = await createThreePartyHarness(t);
  await h.waitOnline(0);
  const link = h.getLink();
  const sig = new AbortController().signal;

  const ownerTarget = h.makeOwnerTarget();
  const ownerStamp1 = await link.connect(ownerTarget, sig);
  const alloc1 = (await link.send(ownerTarget, [{
    op: 'allocate', sessionId: 'sess-r', agentKind: 'claude-code', model: 'claude-opus',
  }], makeSendOpts().options)).result as { deviceId: string; generation: string };

  let pinnedExec: string | null = null;
  const pending1 = h.makeExecutorTarget('pending', EXEC_DEVICE_ID, alloc1.generation, ownerStamp1, () => pinnedExec);
  const execStamp1 = await link.connect(pending1, sig);
  pinnedExec = execStamp1;
  const granted1 = h.makeExecutorTarget('granted', EXEC_DEVICE_ID, alloc1.generation, ownerStamp1, () => pinnedExec);

  const runId = randomUUID();
  assert.equal((await link.send(granted1, [{
    op: 'open', runId, agentKind: 'claude-code', payload: { json: h.execRunHost.input(SHARE_ID).payload },
  }], makeSendOpts().options)).ok, true);

  const releaseInPlace = Promise.withResolvers<void>();
  let holdInPlace = true;
  h.state.beforePeerReply = async rec => {
    if (rec.peerDeviceId === EXEC_DEVICE_ID && rec.request.op === 'call' && holdInPlace) {
      holdInPlace = false;
      await releaseInPlace.promise;
    }
  };
  const inFlightSend = link.send(granted1, [{
    op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'in-place' }]] },
  }], makeSendOpts().options);
  await waitFor(() => h.countOn(h.state.execInvokes, 'call', 'send') === 1, 'in-place send arrived');

  const ownerStampRenewed = await link.connect(ownerTarget, sig);
  assert.equal(ownerStampRenewed, ownerStamp1);
  const alloc2 = (await link.send(ownerTarget, [{
    op: 'allocate', sessionId: 'sess-r', agentKind: 'claude-code', model: 'claude-opus', preferredExecutorDeviceId: EXEC_DEVICE_ID,
  }], makeSendOpts().options)).result as { deviceId: string; generation: string };
  assert.equal(alloc2.deviceId, EXEC_DEVICE_ID);
  const execStampRenewed = await link.connect(granted1, sig);
  assert.equal(execStampRenewed, execStamp1);
  assert.equal(h.state.ownerLinkOpens, 1);
  assert.equal(h.state.execLinkOpens, 1);

  releaseInPlace.resolve();
  assert.equal((await inFlightSend).ok, true);

  const closedEvents: Array<string | null> = [];
  const offClosed = link.onPeerClosed(peer => closedEvents.push(peer));
  t.after(offClosed);

  const releaseRebuilt = Promise.withResolvers<void>();
  let holdRebuilt = true;
  h.state.beforePeerReply = async rec => {
    if (rec.peerDeviceId === EXEC_DEVICE_ID && rec.request.op === 'call' && holdRebuilt) {
      holdRebuilt = false;
      await releaseRebuilt.promise;
    }
  };
  const interrupted = link.send(granted1, [{
    op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'rebuilt' }]] },
  }], makeSendOpts().options);
  await waitFor(() => h.countOn(h.state.execInvokes, 'call', 'send') === 2, 'second send arrived');

  h.injectLinkClose(EXEC_DEVICE_ID, 'exec-restart');
  await assert.rejects(interrupted, refused);
  releaseRebuilt.resolve();
  assert.ok(closedEvents.includes(EXEC_PEER));
  assert.equal(link.connectionStamp(EXEC_PEER), null);
  assert.equal(link.connectionStamp(OWNER_PEER), ownerStamp1);

  const pendingRebuilt = h.makeExecutorTarget('pending', EXEC_DEVICE_ID, 'gen-rebuilt', ownerStamp1, () => null);
  const execStampRebuilt = await link.connect(pendingRebuilt, sig);
  assert.notEqual(execStampRebuilt, execStamp1);
  assert.equal(h.state.execLinkOpens, 2);
  assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 2);
});

test('in-flight revocation, account switch, hold, 4401 credential renewal fence, and 1006 disconnect never accept late results or resend', { timeout: 60_000 }, async t => {
  await t.test('4401 credential revocation blocks requests on old-credential socket during renewal and never resends after renewal', async t => {
    const h = await createThreePartyHarness(t);
    await h.waitOnline(0);
    const link = h.getLink();
    const sig = new AbortController().signal;

    const ownerTarget = h.makeOwnerTarget();
    const ownerStamp1 = await link.connect(ownerTarget, sig);
    let pinnedExec: string | null = null;
    const execTarget = h.makeExecutorTarget('granted', EXEC_DEVICE_ID, 'gen-1', ownerStamp1, () => pinnedExec);
    const execStamp1 = await link.connect(execTarget, sig);
    pinnedExec = execStamp1;

    const runId = randomUUID();
    assert.equal((await link.send(execTarget, [{
      op: 'open', runId, agentKind: 'claude-code', payload: { json: h.execRunHost.input(SHARE_ID).payload },
    }], makeSendOpts().options)).ok, true);

    const closedEvents: Array<string | null> = [];
    const offClosed = link.onPeerClosed(p => closedEvents.push(p));
    t.after(offClosed);

    const releaseReply = Promise.withResolvers<void>();
    let holdSend = true;
    h.state.beforePeerReply = async rec => {
      if (rec.peerDeviceId === EXEC_DEVICE_ID && rec.request.op === 'call' && holdSend) {
        holdSend = false;
        await releaseReply.promise;
      }
    };
    const pendingSend = link.send(execTarget, [{
      op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'during-4401' }]] },
    }], makeSendOpts().options);
    await waitFor(() => h.countOn(h.state.execInvokes, 'call', 'send') === 1, 'send reached executor');

    const renewGate = Promise.withResolvers<void>();
    h.state.beforeSessionReply = () => renewGate.promise;
    h.state.activeCredential = null;
    h.guestSockets[0]!.serverClose(4401, 'credential superseded');

    await assert.rejects(pendingSend, refused);
    releaseReply.resolve();
    assert.ok(closedEvents.includes(null));
    assert.equal(link.connectionStamp(OWNER_PEER), null);
    assert.equal(link.connectionStamp(EXEC_PEER), null);

    await assert.rejects(link.connect(ownerTarget, sig), refused);
    await assert.rejects(link.send(execTarget, [{
      op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'blocked' }]] },
    }], makeSendOpts().options), refused);

    renewGate.resolve();
    h.state.beforeSessionReply = async () => {};
    await h.waitOnline(1);
    assert.equal(h.guestSockets[1]!.headers.authorization, `ProviderShareGuest ${SECRET_B}`);
    assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 1);

    const ownerStamp2 = await link.connect(ownerTarget, sig);
    assert.notEqual(ownerStamp2, ownerStamp1);
    const execTarget2 = h.makeExecutorTarget('pending', EXEC_DEVICE_ID, 'gen-2', ownerStamp2, () => null);
    const execStamp2 = await link.connect(execTarget2, sig);
    assert.notEqual(execStamp2, execStamp1);
    assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 1);

    assert.ok(h.state.warnings.length > 0);
    const markerText = fs.readFileSync(path.join(h.root, 'remote-agent', 'provider-share-regions.json'), 'utf8');
    const logsText = JSON.stringify(h.state.warnings);
    for (const secret of [SECRET_A, SECRET_B, SECRET_C]) {
      assert.equal(markerText.includes(secret), false);
      assert.equal(logsText.includes(secret), false);
    }
  });

  await t.test('in-flight revocation, account switch, hold, and 1006 disconnect drop late replies without resending', async t => {
    for (const kind of ['revocation', 'account-switch', 'hold', 'disconnect-1006'] as const) {
      const h = await createThreePartyHarness(t);
      await h.waitOnline(0);
      const link = h.getLink();
      const sig = new AbortController().signal;

      const ownerTarget = h.makeOwnerTarget();
      const ownerStamp = await link.connect(ownerTarget, sig);
      let pinnedExec: string | null = null;
      const execTarget = h.makeExecutorTarget('granted', EXEC_DEVICE_ID, 'gen-1', ownerStamp, () => pinnedExec);
      pinnedExec = await link.connect(execTarget, sig);

      const runId = randomUUID();
      assert.equal((await link.send(execTarget, [{
        op: 'open', runId, agentKind: 'claude-code', payload: { json: h.execRunHost.input(SHARE_ID).payload },
      }], makeSendOpts().options)).ok, true);

      const closedEvents: Array<string | null> = [];
      const offClosed = link.onPeerClosed(p => closedEvents.push(p));
      t.after(offClosed);

      const releaseReply = Promise.withResolvers<void>();
      let holdOnce = true;
      h.state.beforePeerReply = async rec => {
        if (rec.peerDeviceId === EXEC_DEVICE_ID && rec.request.op === 'call' && holdOnce) {
          holdOnce = false;
          await releaseReply.promise;
        }
      };
      const pending = link.send(execTarget, [{
        op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: kind }]] },
      }], makeSendOpts().options);
      const pendingSettled = pending.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );
      await waitFor(() => h.countOn(h.state.execInvokes, 'call', 'send') === 1, `${kind}: send reached executor`);

      if (kind === 'revocation') {
        h.state.shares = [];
        await h.live.refresh('cn');
      } else if (kind === 'account-switch') {
        h.state.account = 'b'.repeat(64);
        h.state.owner = 'owner-2';
        h.state.epoch = 'epoch-2';
        h.emitInvalidation();
        h.emitExtra();
      } else if (kind === 'hold') {
        h.state.writable = false;
        h.state.hold += 1;
        h.emitInvalidation();
        h.emitExtra();
        assert.equal(h.assembled.crossRegion(), null);
        await assert.rejects(link.send(ownerTarget, [{
          op: 'direct-release', sessionId: 'sess-1', generation: randomUUID(),
        }], makeSendOpts().options), refused);
        assert.equal(h.countOn(h.state.ownerInvokes, 'direct-release'), 0);
      } else {
        h.guestSockets[0]!.serverClose(1006, 'ws drop');
      }

      const outcome = await pendingSettled;
      assert.equal(outcome.ok, false, `${kind}: in-flight send must reject`);
      assert.match(String(outcome.error instanceof Error ? outcome.error.message : outcome.error), refused);
      releaseReply.resolve();
      assert.equal(link.connectionStamp(EXEC_PEER), null);
      if (kind !== 'revocation') assert.ok(closedEvents.includes(null));
      if (kind === 'disconnect-1006') {
        await h.waitOnline(1);
        assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 1);
      }
      assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 1);
    }
  });

  await t.test('proactive /session credential rotation while online rotates socket, aborts in-flight send, and recovers cleanly with new stamp', async t => {
    const h = await createThreePartyHarness(t);
    await h.waitOnline(0);
    const link = h.getLink();
    const sig = new AbortController().signal;

    const ownerTarget = h.makeOwnerTarget();
    const ownerStamp1 = await link.connect(ownerTarget, sig);
    let pinnedExec: string | null = null;
    const execTarget = h.makeExecutorTarget('granted', EXEC_DEVICE_ID, 'gen-1', ownerStamp1, () => pinnedExec);
    const execStamp1 = await link.connect(execTarget, sig);
    pinnedExec = execStamp1;

    const runId = randomUUID();
    assert.equal((await link.send(execTarget, [{
      op: 'open', runId, agentKind: 'claude-code', payload: { json: h.execRunHost.input(SHARE_ID).payload },
    }], makeSendOpts().options)).ok, true);

    const closedEvents: Array<string | null> = [];
    const offClosed = link.onPeerClosed(p => closedEvents.push(p));
    t.after(offClosed);

    const releaseReply = Promise.withResolvers<void>();
    let holdSend = true;
    h.state.beforePeerReply = async rec => {
      if (rec.peerDeviceId === EXEC_DEVICE_ID && rec.request.op === 'call' && holdSend) {
        holdSend = false;
        await releaseReply.promise;
      }
    };
    const pending = link.send(execTarget, [{
      op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'proactive-rotate' }]] },
    }], makeSendOpts().options);
    const pendingSettled = pending.then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.countOn(h.state.execInvokes, 'call', 'send') === 1, 'send reached executor before proactive rotation');

    h.state.nowWall += 12 * 60 * 60_000;
    h.state.nowMono += 12 * 60 * 60_000;
    await h.live.refresh('cn');

    const outcome = await pendingSettled;
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.error instanceof Error ? outcome.error.message : outcome.error), refused);
    releaseReply.resolve();
    assert.ok(closedEvents.includes(null));

    await h.waitOnline(1);
    assert.equal(h.guestSockets[1]!.headers.authorization, `ProviderShareGuest ${SECRET_B}`);
    assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 1);

    const ownerStamp2 = await link.connect(ownerTarget, sig);
    assert.notEqual(ownerStamp2, ownerStamp1);
    let pinnedExec2: string | null = null;
    const execTarget2 = h.makeExecutorTarget('granted', EXEC_DEVICE_ID, 'gen-2', ownerStamp2, () => pinnedExec2);
    const execStamp2 = await link.connect(execTarget2, sig);
    pinnedExec2 = execStamp2;
    assert.notEqual(execStamp2, execStamp1);

    assert.equal((await link.send(execTarget2, [{
      op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [[{ type: 'user', content: 'after-rotate' }]] },
    }], makeSendOpts().options)).ok, true);
    assert.equal(h.countOn(h.state.execInvokes, 'call', 'send'), 2);
  });

  await t.test('connect and renew wait in waitUntilOnline during pending startup and transient 1006 reconnect while keeping send and stamp gated', { timeout: 10_000 }, async t => {
    const h = await createThreePartyHarness(t, { holdGuestWsOpen: true });
    const track = <T>(promise: Promise<T>) => {
      const box = { settled: false };
      const settled = promise.then(
        value => { box.settled = true; return { ok: true as const, value }; },
        error => { box.settled = true; return { ok: false as const, error }; },
      );
      return { box, settled };
    };
    try {
      const link = h.getLink();
      const ownerTarget = h.makeOwnerTarget();

      assert.equal(link.connectionStamp(OWNER_PEER), null, 'stamp must stay null before socket opens');
      await assert.rejects(
        link.send(ownerTarget, [{ op: 'caps' }], makeSendOpts().options),
        refused,
        'send must stay rejected before socket opens',
      );
      assert.equal(h.state.ownerInvokes.length, 0);

      const connectTracked = track(link.connect(ownerTarget, new AbortController().signal));
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(connectTracked.box.settled, false, 'connect must wait for pending socket instead of failing early with ACCESS_REVOKED');
      assert.equal(h.state.ownerLinkOpens, 0);

      h.guestSockets[0]!.emitOpen();
      const connectResult = await connectTracked.settled;
      assert.equal(connectResult.ok, true, connectResult.ok ? '' : String(connectResult.error));
      const stamp1 = connectResult.value;
      assert.ok(stamp1.length > 0);
      assert.equal(h.state.ownerLinkOpens, 1);
      assert.equal(link.connectionStamp(OWNER_PEER), stamp1);
      assert.equal((await link.send(ownerTarget, [{ op: 'caps' }], makeSendOpts().options)).ok, true);

      h.state.holdGuestWsOpen = true;
      h.guestSockets[0]!.serverClose(1006, 'transient ws drop');
      await waitFor(() => h.guestSockets.length >= 2, 'reconnect ws created');
      assert.equal(link.connectionStamp(OWNER_PEER), null, 'stamp must stay null while reconnecting socket is pending');

      const renewTracked = track(h.invokePorts.renewCrossRegionProviderShareLink(OWNER_PEER, {
        expectedHostDeviceId: OWNER_DEVICE_ID,
        requireCredential: true,
        signal: new AbortController().signal,
      }));
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(renewTracked.box.settled, false, 'renew must wait for reconnecting socket instead of failing early with ACCESS_REVOKED');
      assert.equal(h.state.ownerLinkOpens, 1);

      h.guestSockets[1]!.emitOpen();
      const renewResult = await renewTracked.settled;
      assert.equal(renewResult.ok, true, renewResult.ok ? '' : String(renewResult.error));
      assert.equal(h.state.ownerLinkOpens, 2);
      const stamp2 = link.connectionStamp(OWNER_PEER);
      assert.ok(stamp2 && stamp2 !== stamp1, 'reconnected link receives a fresh connection stamp');
    } finally {
      h.close();
    }
  });

  await t.test('pending-socket connect and renew reject immediately with zero writes on mid-wait 4401, rotation, hold, revocation, account switch, or abort', { timeout: 15_000 }, async t => {
    const track = <T>(promise: Promise<T>) => {
      const box = { settled: false };
      const settled = promise.then(
        value => { box.settled = true; return { ok: true as const, value }; },
        error => { box.settled = true; return { ok: false as const, error }; },
      );
      return { box, settled };
    };
    for (const kind of ['4401-kick', 'rotation', 'hold', 'revocation', 'account-switch', 'abort'] as const) {
      await t.test(kind, { timeout: 10_000 }, async t => {
        const h = await createThreePartyHarness(t, { holdGuestWsOpen: true });
        const renewGate = Promise.withResolvers<void>();
        try {
          const link = h.getLink();
          const ownerTarget = h.makeOwnerTarget();
          const ac = new AbortController();

          const connectTracked = track(link.connect(ownerTarget, ac.signal));
          const renewTracked = track(h.invokePorts.renewCrossRegionProviderShareLink(OWNER_PEER, {
            expectedHostDeviceId: OWNER_DEVICE_ID,
            requireCredential: true,
            signal: ac.signal,
          }));
          await new Promise(resolve => setImmediate(resolve));
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(connectTracked.box.settled, false, `${kind}: connect must stay waiting before invalidation`);
          assert.equal(renewTracked.box.settled, false, `${kind}: renew must stay waiting before invalidation`);

          if (kind === '4401-kick') {
            h.state.beforeSessionReply = () => renewGate.promise;
            h.guestSockets[0]!.serverClose(4401, 'kicked before open');
          } else if (kind === 'rotation') {
            h.state.nowWall += 12 * 60 * 60_000;
            h.state.nowMono += 12 * 60 * 60_000;
            await h.live.refresh('cn');
          } else if (kind === 'hold') {
            h.state.hold += 1;
            h.state.writable = false;
            h.emitInvalidation();
            h.emitExtra();
          } else if (kind === 'revocation') {
            h.state.shares = [];
            await h.live.refresh('cn');
          } else if (kind === 'account-switch') {
            h.state.account = 'b'.repeat(64);
            h.state.owner = 'owner-2';
            h.emitInvalidation();
            h.emitExtra();
          } else {
            ac.abort(new Error('caller aborted during wait'));
          }

          const connectRes = await connectTracked.settled;
          const renewRes = await renewTracked.settled;
          assert.equal(connectRes.ok, false, `${kind}: connect must reject immediately`);
          assert.match(String(connectRes.error instanceof Error ? connectRes.error.message : connectRes.error), refused);
          assert.equal(renewRes.ok, false, `${kind}: direct renew must reject immediately`);
          assert.match(String(renewRes.error instanceof Error ? renewRes.error.message : renewRes.error), refused);

          h.guestSockets[0]?.emitOpen();
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(h.state.ownerLinkOpens, 0, `${kind}: must never open link after mid-wait invalidation`);
          assert.equal(h.state.ownerInvokes.length, 0, `${kind}: must never write invoke after mid-wait invalidation`);

          if (kind === '4401-kick') {
            await assert.rejects(
              link.connect(ownerTarget, new AbortController().signal),
              refused,
              '4401-kick: new connect while credential is null must reject immediately',
            );
            await assert.rejects(
              h.invokePorts.renewCrossRegionProviderShareLink(OWNER_PEER, {
                expectedHostDeviceId: OWNER_DEVICE_ID,
                requireCredential: true,
                signal: new AbortController().signal,
              }),
              refused,
              '4401-kick: direct renew while credential is null must reject immediately',
            );
          }
        } finally {
          renewGate.resolve();
          h.close();
        }
      });
    }
  });
});
