import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
  providerShareHostPeer,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type ProviderShareReceived,
  type WsLike,
} from '@cindy/device-link';
import type { CrossRegion, CrossRegionMarkerFs } from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { createHostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import type {
  HostShareExecutorLink,
  ShareExecutorGrant,
  ShareLinkAccess,
  ShareLinkTarget,
} from '../agent/wave4/providerShareExecutorLinkContract.ts';
import type { ShareOutboundSendOptions } from '../agent/wave4/providerShareGuestOutboundCore.ts';
import { waitFor } from '../test-support/share-guest-outbound-owner.ts';
import { createHostCrossRegionShareExecutorLink } from './provider-share-cross-region-executor-link.ts';
import { createHostCrossRegionShareGuestOutboundLink } from './provider-share-cross-region-outbound-link.ts';

const SECRET_A = 'A'.repeat(43);
const SECRET_B = 'B'.repeat(43);
const SECRET_C = 'C'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';
const SHARE_ID = 's-joint';
const OWNER_DEVICE_ID = 'desk-owner-cn';
const EXEC_DEVICE_ID = 'desk-exec-cn';
const GUEST_DEVICE_ID = 'guest-dev-joint';
const OWNER_PEER = providerShareHostPeer(SHARE_ID, OWNER_DEVICE_ID);
const EXEC_PEER = providerShareHostPeer(SHARE_ID, EXEC_DEVICE_ID);
const REFUSED = /PERMISSION_DENIED|PRECONDITION_FAILED|ACCESS_REVOKED|NOT_CONNECTED|unavailable|not open|changed|stopped|revoked|Aborted|cancelled/i;

function makeShare(overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: SHARE_ID,
    memberId: 'member-joint',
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

class ControlledRelayWs implements WsLike {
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
    private readonly onClientFrame: (ws: ControlledRelayWs, frame: Envelope) => void,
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

function makeLargeUploadChunks(byteLen = 150_000): { uploadId: string; chunks: Array<Record<string, unknown>>; bytes: number } {
  const gz = gzipSync(Buffer.from(JSON.stringify({ pad: randomBytes(byteLen).toString('base64') }), 'utf8'));
  assert.ok(gz.length > 64 * 1024);
  const chunkSize = 64 * 1024;
  const count = Math.ceil(gz.length / chunkSize);
  const uploadId = randomUUID();
  const chunks = Array.from({ length: count }, (_, index) => ({
    op: 'upload',
    uploadId,
    index,
    data: gz.subarray(index * chunkSize, (index + 1) * chunkSize).toString('base64'),
  }));
  return { uploadId, chunks, bytes: gz.length };
}

function makeSendOpts(signal?: AbortSignal) {
  const ac = new AbortController();
  const counters = { beforeDispatch: 0, preSend: 0, written: 0 };
  const options: ShareOutboundSendOptions = {
    beforeDispatch() { counters.beforeDispatch += 1; },
    preSend() { counters.preSend += 1; },
    cancelBeforeWrite: signal ?? ac.signal,
    onRequestWritten() { counters.written += 1; },
  };
  return { ac, counters, options };
}

async function createCrossRegionJointHarness(t: TestContext, options?: { holdGuestWsOpen?: boolean; onlineWaitMs?: number }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-xr-cold-joint-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const state = {
    account: 'a'.repeat(64) as string | null,
    epoch: 'epoch-1' as string | null,
    writable: true,
    current: true,
    owner: 'owner-1',
    hold: 1,
    sameRegion: false,
    shares: [makeShare()] as ProviderShareReceived[],
    secretQueue: [SECRET_A, SECRET_B, SECRET_C] as string[],
    activeSecret: null as string | null,
    holdGuestWsOpen: options?.holdGuestWsOpen ?? false,
    holdLinkAccept: false,
    holdNextInvoke: 0,
    nowWall: Date.now(),
    nowMono: 0,
  };

  const sockets: ControlledRelayWs[] = [];
  let activeGuestWs: ControlledRelayWs | null = null;
  const hostSockets = new Map<string, ControlledRelayWs>();
  const linkOpens: Array<{ dst: string; id: string; wsIndex: number }> = [];
  const heldAccepts: Array<{ dst: string; id: string; release: () => void }> = [];
  const heldInvokes: Array<{ dst: string; id: string; request: Record<string, unknown>; release: () => void }> = [];
  const deliveredInvokes: Array<{ dst: string; id: string; wsIndex: number; request: Record<string, unknown> }> = [];
  const invalidationListeners = new Set<() => void>();
  const extraListeners = new Set<() => void>();

  const replyScope = {
    shareId: SHARE_ID,
    source: { role: 'host' as const },
    target: { role: 'guest' as const, memberId: 'member-joint' },
  };

  const onGuestFrame = (ws: ControlledRelayWs, frame: Envelope) => {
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
      const targetWs = hostSockets.get(frame.dst);
      if (targetWs?.isOpen()) {
        targetWs.deliver({ ...frame, providerShare: undefined, src: GUEST_DEVICE_ID });
      }
    }
  };

  const peerClients: DeviceLinkClient[] = [];
  const createHostPeer = async (deviceId: string, deviceName: string) => {
    const wirePeer = providerShareHostPeer(SHARE_ID, deviceId);
    const onHostFrame = (ws: ControlledRelayWs, frame: Envelope) => {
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
        const ws = new ControlledRelayWs(0, url, headers, onHostFrame);
        hostSockets.set(deviceId, ws);
        setImmediate(() => ws.emitOpen());
        return ws;
      },
    });

    client.onFrame(frame => {
      if (frame.kind === 'link-open' && frame.src === GUEST_DEVICE_ID && frame.id) {
        const frameId = frame.id;
        linkOpens.push({ dst: wirePeer, id: frameId, wsIndex: activeGuestWs?.index ?? 0 });
        const accept = () => {
          client.sendLinkAccept(GUEST_DEVICE_ID, frameId, {
            appVersion: '1.0.0',
            allowlistHash: 'cross-region-joint-hash',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          });
        };
        if (state.holdLinkAccept) {
          heldAccepts.push({ dst: wirePeer, id: frameId, release: accept });
          return;
        }
        accept();
        return;
      }
      if (frame.kind === 'invoke' && frame.src === GUEST_DEVICE_ID && frame.id) {
        const payload = frame.payload as InvokePayload;
        const frameId = frame.id;
        if (payload.channel !== REMOTE_AGENT_CHANNEL) {
          client.sendInvokeResult(GUEST_DEVICE_ID, frameId, {
            ok: false,
            error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unexpected channel' },
          });
          return;
        }
        const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
        const wsIndex = activeGuestWs?.index ?? 0;
        deliveredInvokes.push({ dst: wirePeer, id: frameId, wsIndex, request: req });
        const reply: InvokeResultPayload = {
          ok: true,
          result: { echo: req.op, uploadId: req.uploadId ?? null, index: req.index ?? null, runId: req.runId ?? null },
        };
        const respond = () => client.sendInvokeResult(GUEST_DEVICE_ID, frameId, reply);
        if (state.holdNextInvoke > 0) {
          state.holdNextInvoke -= 1;
          heldInvokes.push({ dst: wirePeer, id: frameId, request: req, release: respond });
          return;
        }
        respond();
      }
    });

    peerClients.push(client);
    client.start();
    await client.waitUntilOnline(4_000);
    return client;
  };

  await createHostPeer(OWNER_DEVICE_ID, 'Owner CN Desk');
  await createHostPeer(EXEC_DEVICE_ID, 'Executor CN Desk');

  const live = createHostCrossRegionLiveCore({
    account: () => state.account,
    epoch: () => state.epoch,
    peerRegion: (): CrossRegion => 'cn',
    isWritable: () => state.writable,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    onInvalidated: listener => {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    peerBase: async () => PEER_BASE,
    identityCard: async (_purpose, _nonce, beforeDispatch) => { beforeDispatch(); return 'card-joint'; },
    peerRequest: async (_base, reqPath, _body, init) => {
      init.beforeDispatch();
      if (reqPath === '/directory') return { shares: state.shares };
      const nextSecret = state.secretQueue.shift() ?? SECRET_C;
      state.activeSecret = nextSecret;
      return {
        shares: state.shares,
        credential: state.shares.length > 0 ? nextSecret : null,
        expiresAt: new Date(state.nowWall + 12 * 60 * 60_000).toISOString(),
        directoryReadSupported: true,
      };
    },
    device: () => ({ id: GUEST_DEVICE_ID, name: 'Guest Joint', platform: 'darwin' }),
    appVersion: () => '1.0.0',
    sha256Hex: value => `sha:${value}`,
    markerFile: dir => (dir ? path.join(dir, 'remote-agent', 'provider-share-regions.json') : null),
    markerFs: diskMarkerFs(),
    createWebSocket: async (url, headers) => {
      const expected = state.activeSecret ? `ProviderShareGuest ${state.activeSecret}` : null;
      if (!expected || headers.authorization !== expected) {
        throw Object.assign(new Error('Unexpected server response: 401'), { statusCode: 401 });
      }
      const ws = new ControlledRelayWs(sockets.length + 1, url, headers, onGuestFrame);
      sockets.push(ws);
      activeGuestWs = ws;
      if (!state.holdGuestWsOpen) setImmediate(() => ws.emitOpen());
      return ws;
    },
    clock: { wall: () => state.nowWall, mono: () => state.nowMono },
    timings: {
      onlineWaitMs: options?.onlineWaitMs ?? 4_000,
      failureBackoffBaseMs: 25,
      failureBackoffMaxMs: 100,
    },
  });

  const assembledExec = createHostCrossRegionShareExecutorLink({
    live,
    current: () => state.current,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    ownerScopeKey: () => state.owner,
    holdGeneration: () => state.hold,
    isSameRegionShare: () => state.sameRegion,
    timeoutMs: 3_000,
    extraChanges: [listener => { extraListeners.add(listener); return () => extraListeners.delete(listener); }],
  });
  const executorLink = (): HostShareExecutorLink => {
    const link = assembledExec.crossRegion();
    if (!link) throw new Error('crossRegion executor link unavailable');
    return link;
  };
  const outboundLink = createHostCrossRegionShareGuestOutboundLink({
    live,
    current: () => state.current,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    ownerScopeKey: () => state.owner,
    holdGeneration: () => state.hold,
    isSameRegionShare: () => state.sameRegion,
    timeoutMs: 3_000,
    extraChanges: [listener => { extraListeners.add(listener); return () => extraListeners.delete(listener); }],
  });

  const makeExecTarget = (opts: { valid: () => boolean; generation?: string; peer?: string }): ShareLinkTarget => {
    const wirePeer = opts.peer ?? EXEC_PEER;
    const grant: ShareExecutorGrant = {
      shareId: SHARE_ID,
      sessionId: `sess-${randomUUID()}`,
      memberKey: 'member-joint',
      hostDeviceId: OWNER_DEVICE_ID,
      executorDeviceId: wirePeer === OWNER_PEER ? OWNER_DEVICE_ID : EXEC_DEVICE_ID,
      executorPeer: wirePeer,
      generation: opts.generation ?? randomUUID(),
      expiresAt: Date.now() + 60_000,
      phase: 'granted',
      assertCurrent() {
        if (!opts.valid()) throw createIpcError('PERMISSION_DENIED', 'executor grant revoked');
      },
    };
    return { role: 'executor', shareId: SHARE_ID, wirePeer, grant };
  };

  const makeOwnerTarget = (valid: () => boolean): ShareLinkTarget => {
    const access: ShareLinkAccess = {
      shareId: SHARE_ID,
      memberId: 'member-joint',
      hostDeviceId: OWNER_DEVICE_ID,
      accessEpoch: 1,
      assertCurrent() {
        if (!valid()) throw createIpcError('PERMISSION_DENIED', 'owner access revoked');
      },
    };
    return { role: 'owner', shareId: SHARE_ID, wirePeer: OWNER_PEER, access };
  };

  const start = async () => {
    live.guestCrossRegion.start(
      { changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} },
      { userDataDir: tmpDir },
    );
    await live.guestCrossRegion.waitForReceived();
    await waitFor(() => sockets.length >= 1, 'initial cross-region ws');
  };

  const stop = () => {
    for (const h of heldAccepts.splice(0)) { try { h.release(); } catch { } }
    for (const h of heldInvokes.splice(0)) { try { h.release(); } catch { } }
    for (const ws of sockets) { if (ws.isOpen()) ws.close(1000, 'test-stop'); }
    live.guestCrossRegion.stop();
    for (const client of peerClients) client.stop();
  };

  t.after(() => stop());

  return {
    state,
    sockets,
    linkOpens,
    heldAccepts,
    heldInvokes,
    deliveredInvokes,
    live,
    executorLink,
    outboundLink,
    makeExecTarget,
    makeOwnerTarget,
    start,
    stop,
  };
}

test('cross-region executor concurrent connect deduplicates link-open and isolates waiter cancel or revocation in both directions', { timeout: 20_000 }, async t => {
  const h = await createCrossRegionJointHarness(t);
  try {
    await h.start();
    await waitFor(() => h.live.inspectExecutorPeer(EXEC_PEER)?.credentialUsable === true, 'initial ws usable');

    const execLink = h.executorLink();
    h.state.holdLinkAccept = true;
    let grant1Valid = true;
    const t1 = h.makeExecTarget({ valid: () => grant1Valid });
    const t2 = h.makeExecTarget({ valid: () => true });
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = execLink.connect(t1, ac1.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const p2 = execLink.connect(t2, ac2.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.heldAccepts.length >= 1, 'exec link-open held');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.linkOpens.filter(x => x.dst === EXEC_PEER).length, 1, 'concurrent executor connects share one link-open frame');

    ac1.abort(new Error('first executor waiter cancelled'));
    const r1 = await p1;
    assert.ok(!r1.ok);
    assert.match(String(r1.error), REFUSED);

    h.heldAccepts.shift()!.release();
    const r2 = await p2;
    assert.equal(r2.ok, true, `second valid executor waiter succeeds: ${r2.ok ? '' : String(r2.error)}`);
    assert.equal(h.linkOpens.filter(x => x.dst === EXEC_PEER).length, 1);

    const send2 = await execLink.send(t2, [{ op: 'open', runId: randomUUID(), agentKind: 'claude-code', payload: { json: {} } }], makeSendOpts().options);
    assert.equal(send2.ok, true);
    grant1Valid = false;
    await assert.rejects(
      execLink.send(t1, [{ op: 'open', runId: randomUUID(), agentKind: 'claude-code', payload: { json: {} } }], makeSendOpts().options),
      REFUSED,
    );
    assert.equal(h.deliveredInvokes.filter(x => x.dst === EXEC_PEER).length, 1, 'revoked first waiter never borrows second waiter link to write');

    let owner1Valid = true;
    let owner2Valid = true;
    const o1 = h.makeOwnerTarget(() => owner1Valid);
    const o2 = h.makeOwnerTarget(() => owner2Valid);
    const oAc1 = new AbortController();
    const oAc2 = new AbortController();
    const po1 = execLink.connect(o1, oAc1.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const po2 = execLink.connect(o2, oAc2.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.heldAccepts.length >= 1, 'owner link-open held');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.linkOpens.filter(x => x.dst === OWNER_PEER).length, 1, 'concurrent owner connects share one link-open');

    owner2Valid = false;
    oAc2.abort(new Error('second owner waiter cancelled'));
    h.heldAccepts.shift()!.release();
    const [ro1, ro2] = await Promise.all([po1, po2]);
    assert.equal(ro1.ok, true, `valid first waiter succeeds: ${ro1.ok ? '' : String(ro1.error)}`);
    assert.equal(ro2.ok, false, 'cancelled/revoked second waiter cannot borrow first waiter open');

    const alloc = await execLink.send(o1, [{ op: 'allocate', sessionId: randomUUID(), agentKind: 'claude-code', model: 'sonnet' }], makeSendOpts().options);
    assert.equal(alloc.ok, true);
    await assert.rejects(
      execLink.send(o2, [{ op: 'allocate', sessionId: randomUUID(), agentKind: 'claude-code', model: 'sonnet' }], makeSendOpts().options),
      REFUSED,
    );
    assert.equal(h.deliveredInvokes.filter(x => x.dst === OWNER_PEER).length, 1);
  } finally {
    h.stop();
  }
});

test('cross-region executor cold-start races 4401 credential renewal and handles disconnect-reconnect large chunked uploads without replay or cross-grant leak', { timeout: 25_000 }, async t => {
  const h = await createCrossRegionJointHarness(t, { holdGuestWsOpen: true });
  try {
    await h.start();
    const ws1 = h.sockets[0]!;
    assert.equal(h.live.inspectExecutorPeer(EXEC_PEER)?.credentialUsable, false);

    const execLink = h.executorLink();
    let gen1GrantValid = true;
    const gen1Target = h.makeExecTarget({ valid: () => gen1GrantValid });
    const pGen1 = execLink.connect(gen1Target, new AbortController().signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));

    ws1.emitOpen();
    ws1.serverClose(4401, 'kicked-on-cold-start');
    const rGen1 = await pGen1;
    assert.ok(!rGen1.ok, 'cold-start connect started under revoked SECRET_A must fail on 4401');
    assert.match(String(rGen1.error), REFUSED);
    assert.equal(h.linkOpens.length, 0, 'revoked gen-1 connect sends zero link-open frames');

    await waitFor(() => h.sockets.length >= 2, 'ws2 after 4401');
    const ws2 = h.sockets[1]!;
    const gen2Target = h.makeExecTarget({ valid: () => true });
    const pGen2 = execLink.connect(gen2Target, new AbortController().signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    ws2.emitOpen();
    const rGen2 = await pGen2;
    assert.ok(rGen2.ok, `gen-2 connect succeeds once SECRET_B socket opens: ${rGen2.ok ? '' : String(rGen2.error)}`);
    const gen2Stamp = rGen2.value;
    assert.equal(h.linkOpens.length, 1);

    const large1 = makeLargeUploadChunks(150_000);
    h.state.holdNextInvoke = 1;
    const c0Opts = makeSendOpts();
    const pChunk0 = execLink.send(gen2Target, [large1.chunks[0]!], c0Opts.options).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.heldInvokes.length === 1 && c0Opts.counters.written === 1, 'chunk0 written and held');

    h.state.nowMono += 120_000;
    ws2.serverClose(4401, 'mid-upload-kick');
    const rChunk0 = await pChunk0;
    assert.equal(rChunk0.ok, false, 'in-flight written chunk rejects on mid-upload 4401 disconnect');
    h.heldInvokes.shift()!.release();

    await waitFor(() => h.sockets.length >= 3, 'ws3 after mid-upload 4401');
    const ws3 = h.sockets[2]!;
    ws3.emitOpen();
    await waitFor(() => h.live.inspectExecutorPeer(EXEC_PEER)?.credentialUsable === true, 'ws3 usable');

    gen1GrantValid = false;
    await assert.rejects(
      execLink.send(gen1Target, [large1.chunks[1]!], makeSendOpts().options),
      REFUSED,
    );
    assert.equal(h.deliveredInvokes.filter(x => x.wsIndex === 3).length, 0, 'written chunk 0 never replays and revoked target writes nothing on ws3');

    const gen3Target = h.makeExecTarget({ valid: () => true });
    const stamp3 = await execLink.connect(gen3Target, new AbortController().signal);
    assert.notEqual(stamp3, gen2Stamp, 'post-4401 reconnect issues fresh connectionStamp');

    const large2 = makeLargeUploadChunks(150_000);
    for (const chunk of large2.chunks) {
      const res = await execLink.send(gen3Target, [chunk], makeSendOpts().options);
      assert.equal(res.ok, true);
    }
    const openRes = await execLink.send(gen3Target, [{
      op: 'open',
      runId: randomUUID(),
      agentKind: 'claude-code',
      payload: { uploadId: large2.uploadId, chunks: large2.chunks.length, bytes: large2.bytes },
    }], makeSendOpts().options);
    assert.equal(openRes.ok, true);

    const ws3Invokes = h.deliveredInvokes.filter(x => x.wsIndex === 3);
    assert.equal(ws3Invokes.length, large2.chunks.length + 1, 'each post-reconnect upload chunk and open delivered exactly once');
    assert.equal(ws3Invokes.some(x => x.request.uploadId === large1.uploadId), false, 'old interrupted upload never leaks onto reconnected ws3');
  } finally {
    h.stop();
  }
});

test('cross-region outbound link cold-starts large uploads, isolates shared ensureLink waiters, blocks 4401 credential riding, and never replays written chunks', { timeout: 25_000 }, async t => {
  const h = await createCrossRegionJointHarness(t);
  try {
    await h.start();
    await waitFor(() => h.live.inspectExecutorPeer(OWNER_PEER)?.credentialUsable === true, 'outbound ws usable');

    for (const op of ['call', 'poll', 'push', 'reply', 'close'] as const) {
      const req = op === 'poll' ? { op, runs: [] } : { op, runId: randomUUID() };
      await assert.rejects(h.outboundLink.send(OWNER_PEER, [req], makeSendOpts().options), REFUSED);
    }
    assert.equal(h.linkOpens.length, 0, 'non-open/non-upload ops never open cold cross-region link');

    h.state.holdLinkAccept = true;
    const large1 = makeLargeUploadChunks(150_000);
    const ac1 = new AbortController();
    const pUpload1 = h.outboundLink.send(OWNER_PEER, [large1.chunks[0]!], makeSendOpts(ac1.signal).options).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const pUpload2 = h.outboundLink.send(OWNER_PEER, [large1.chunks[1]!], makeSendOpts().options).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.heldAccepts.length === 1, 'outbound upload link-open held');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.linkOpens.length, 1, 'concurrent cold cross-region upload chunks share one link-open');

    ac1.abort(new Error('first upload waiter cancelled'));
    const rUpload1 = await pUpload1;
    assert.equal(rUpload1.ok, false);

    h.heldAccepts.shift()!.release();
    const rUpload2 = await pUpload2;
    assert.equal(rUpload2.ok, true, `second valid upload chunk succeeds: ${rUpload2.ok ? '' : String(rUpload2.error)}`);
    assert.equal(h.linkOpens.length, 1);
    assert.equal(h.deliveredInvokes.length, 1, 'cancelled first chunk is never written');
    assert.equal(h.deliveredInvokes[0]!.request.index, 1);

    h.state.holdLinkAccept = false;
    h.state.holdNextInvoke = 1;
    const writtenOpts = makeSendOpts();
    const pHeld = h.outboundLink.send(OWNER_PEER, [large1.chunks[2]!], writtenOpts.options).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.heldInvokes.length === 1 && writtenOpts.counters.written === 1, 'outbound chunk2 held');

    h.state.nowMono += 120_000;
    h.state.holdGuestWsOpen = true;
    h.sockets[0]!.serverClose(4401, 'outbound-mid-upload-4401');
    const rHeld = await pHeld;
    assert.equal(rHeld.ok, false, 'written chunk rejects on 4401 kick');
    h.heldInvokes.shift()!.release();

    await waitFor(() => h.sockets.length >= 2, 'ws2 after outbound 4401');
    const ws2 = h.sockets[1]!;

    const staleAttempt = h.outboundLink.send(OWNER_PEER, [large1.chunks[0]!], makeSendOpts().options).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    h.state.nowMono += 120_000;
    ws2.emitOpen();
    h.state.nowMono += 120_000;
    ws2.serverClose(4401, 'kick-during-cold-upload-wait');
    const rStale = await staleAttempt;
    assert.equal(rStale.ok, false, 'cold upload started under SECRET_B must reject on 4401 and never ride onto SECRET_C');

    await waitFor(() => h.sockets.length >= 3, 'ws3 after second 4401');
    const ws3 = h.sockets[2]!;
    ws3.emitOpen();
    await waitFor(() => h.live.inspectExecutorPeer(OWNER_PEER)?.credentialUsable === true, 'ws3 outbound usable');

    const large2 = makeLargeUploadChunks(150_000);
    for (const chunk of large2.chunks) {
      const res = await h.outboundLink.send(OWNER_PEER, [chunk], makeSendOpts().options);
      assert.equal(res.ok, true);
    }
    const openRes = await h.outboundLink.send(OWNER_PEER, [{
      op: 'open',
      runId: randomUUID(),
      agentKind: 'claude-code',
      payload: { uploadId: large2.uploadId, chunks: large2.chunks.length, bytes: large2.bytes },
    }], makeSendOpts().options);
    assert.equal(openRes.ok, true);

    const ws3Invokes = h.deliveredInvokes.filter(x => x.wsIndex === 3);
    assert.equal(ws3Invokes.length, large2.chunks.length + 1, 'post-4401 reconnect uploads every chunk and open once');
    assert.equal(ws3Invokes.some(x => x.request.uploadId === large1.uploadId), false, 'pre-4401 chunks never replay on ws3');
  } finally {
    h.stop();
  }
});

test('sole waiter cancellation during pending socket wait or openLink aborts immediately with zero leaked link-open or writes and allows subsequent valid connect', { timeout: 20_000 }, async t => {
  const h = await createCrossRegionJointHarness(t, { holdGuestWsOpen: true });
  try {
    await h.start();
    const ws1 = h.sockets[0]!;
    const execLink = h.executorLink();

    const acWait = new AbortController();
    const waitTarget = h.makeExecTarget({ valid: () => true });
    const pWait = execLink.connect(waitTarget, acWait.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await new Promise(resolve => setImmediate(resolve));
    acWait.abort(new Error('sole waiter cancelled while waiting for socket'));
    const rWait = await pWait;
    assert.equal(rWait.ok, false);
    assert.equal(h.linkOpens.length, 0, 'aborted sole waiter during pending socket sends zero link-open');

    ws1.emitOpen();
    await waitFor(() => h.live.inspectExecutorPeer(EXEC_PEER)?.credentialUsable === true, 'ws1 usable after wait cancel');

    h.state.holdLinkAccept = true;
    const acOpen = new AbortController();
    const openTarget = h.makeExecTarget({ valid: () => true });
    const pOpen = execLink.connect(openTarget, acOpen.signal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitFor(() => h.heldAccepts.length === 1, 'sole open waiter sent link-open');
    acOpen.abort(new Error('sole waiter cancelled while awaiting link-accept'));
    const rOpen = await pOpen;
    assert.equal(rOpen.ok, false);

    h.heldAccepts.shift()!.release();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(execLink.connectionStamp(EXEC_PEER), null, 'abandoned link-accept rejected by preSend leaves link closed');

    h.state.holdLinkAccept = false;
    const freshTarget = h.makeExecTarget({ valid: () => true });
    const stamp = await execLink.connect(freshTarget, new AbortController().signal);
    assert.ok(stamp);
    const sendOk = await execLink.send(freshTarget, [{ op: 'open', runId: randomUUID(), agentKind: 'claude-code', payload: { json: {} } }], makeSendOpts().options);
    assert.equal(sendOk.ok, true);
    assert.equal(h.deliveredInvokes.length, 1);
  } finally {
    h.stop();
  }
});

test('non-guard waitUntilOnline transport timeout rejects once without infinite retry loop on both executor and outbound links', { timeout: 15_000 }, async t => {
  const h = await createCrossRegionJointHarness(t, { holdGuestWsOpen: true, onlineWaitMs: 60 });
  try {
    await h.start();
    const execLink = h.executorLink();
    const execTarget = h.makeExecTarget({ valid: () => true });
    await assert.rejects(
      execLink.connect(execTarget, new AbortController().signal),
      /not online within|NOT_CONNECTED|timed out|offline/i,
    );
    assert.equal(h.linkOpens.length, 0);

    const large = makeLargeUploadChunks(150_000);
    await assert.rejects(
      h.outboundLink.send(OWNER_PEER, [large.chunks[0]!], makeSendOpts().options),
      /not online within|NOT_CONNECTED|timed out|offline/i,
    );
    assert.equal(h.linkOpens.length, 0);
  } finally {
    h.stop();
  }
});
