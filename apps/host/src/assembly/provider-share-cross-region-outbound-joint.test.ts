import assert from 'node:assert/strict';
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
import { createHostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import { shareOutboundOwner, waitFor, type OutboundOp } from '../test-support/share-guest-outbound-owner.ts';
import { createHostCrossRegionShareGuestOutboundLink } from './provider-share-cross-region-outbound-link.ts';
import { createHostShareGuestOutbound } from './provider-share-guest-outbound.ts';

const SECRET_A = 'A'.repeat(43);
const SECRET_B = 'B'.repeat(43);
const SECRET_C = 'C'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';
const SHARE_ID = 'a';
const HOST_DEVICE_ID = 'desk-cn';
const GUEST_DEVICE_ID = 'guest-dev';
const WIRE = providerShareHostPeer(SHARE_ID, HOST_DEVICE_ID);
const CONTROLLER = providerShareGuestPeer(SHARE_ID, 'member-a', GUEST_DEVICE_ID);
const message = (content: string) => [{ type: 'user', content }];
const refused = /PROVIDER_SHARE_OUTBOUND_UNAVAILABLE|REMOTE_AGENT_UNAVAILABLE|PERMISSION_DENIED|PRECONDITION_FAILED|not open|changed|stopped|revoked|closed|unavailable|Aborted/i;

function makeShare(overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: SHARE_ID,
    memberId: 'member-a',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: HOST_DEVICE_ID,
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

interface OwnerInvokeRecord {
  readonly frameId: string;
  readonly channel: string;
  readonly request: OutboundOp & { args?: unknown[] };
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

async function createJointHarness(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-xregion-outbound-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remote = shareOutboundOwner(t, CONTROLLER);
  const state = {
    account: 'a'.repeat(64) as string | null,
    epoch: 'epoch-1' as string | null,
    owner: 'owner-1',
    hold: 1,
    writable: true,
    current: true,
    sameRegion: false,
    shares: [makeShare()] as ProviderShareReceived[],
    activeCredential: SECRET_A as string | null,
    nextCredentials: [SECRET_A, SECRET_B, SECRET_C] as string[],
    sessionRequests: 0,
    linkOpens: 0,
    warnings: [] as Array<{ message: string; meta?: Record<string, unknown> }>,
    ownerInvokes: [] as OwnerInvokeRecord[],
    dropGuestInvokes: false,
    beforeOwnerReply: async (_record: OwnerInvokeRecord) => {},
  };

  const invalidationListeners = new Set<() => void>();
  const extraListeners = new Set<() => void>();
  const guestSockets: RelayWs[] = [];
  let activeGuestWs: RelayWs | null = null;
  let ownerWs: RelayWs | null = null;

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
    if (scope?.shareId === SHARE_ID && scope.target?.role === 'host' && frame.dst === HOST_DEVICE_ID && ownerWs?.isOpen()) {
      if (state.dropGuestInvokes && frame.kind === 'invoke') return;
      ownerWs.deliver({ ...frame, providerShare: undefined, src: GUEST_DEVICE_ID });
    }
  };

  const handleOwnerFrame = (ws: RelayWs, frame: Envelope) => {
    if (frame.kind === 'hello') {
      ws.deliver({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        id: frame.id,
        payload: {
          serverProtocolVersion: PROTOCOL_VERSION,
          deviceId: HOST_DEVICE_ID,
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
        src: HOST_DEVICE_ID,
        dst: GUEST_DEVICE_ID,
        providerShare: replyScope,
      });
    }
  };

  const ownerClient = new DeviceLinkClient({
    getWsUrl: () => 'wss://owner.cn.fixture.invalid/ws',
    getToken: async () => 'synthetic-owner-token',
    getHello: () => ({
      deviceName: 'Owner CN Desk',
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: async (url, headers) => {
      const ws = new RelayWs(0, url, headers, handleOwnerFrame);
      ownerWs = ws;
      setImmediate(() => ws.emitOpen());
      return ws;
    },
  });

  ownerClient.onFrame(frame => {
    if (frame.kind === 'link-open' && frame.src === GUEST_DEVICE_ID && frame.id) {
      state.linkOpens += 1;
      ownerClient.sendLinkAccept(GUEST_DEVICE_ID, frame.id, {
        appVersion: '1.0.0',
        allowlistHash: 'cross-region-hash',
        capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
      return;
    }
    if (frame.kind === 'invoke' && frame.src === GUEST_DEVICE_ID && frame.id) {
      const payload = frame.payload as InvokePayload;
      if (payload.channel !== REMOTE_AGENT_CHANNEL) {
        ownerClient.sendInvokeResult(GUEST_DEVICE_ID, frame.id, {
          ok: false,
          error: { code: 'CHANNEL_NOT_ALLOWED', message: `unexpected channel ${payload.channel}` },
        });
        return;
      }
      const req = (payload.args[0] ?? {}) as OutboundOp & { args?: unknown[] };
      const record: OwnerInvokeRecord = { frameId: frame.id, channel: payload.channel, request: req };
      state.ownerInvokes.push(record);
      const frameId = frame.id;
      void (async () => {
        let reply: InvokeResultPayload;
        try {
          const result = await remote.host.handle(CONTROLLER, req);
          reply = { ok: true, result };
        } catch (error) {
          const msg = (error as Error).message;
          reply = { ok: false, error: { code: 'IPC_ERROR', message: msg } };
        }
        await state.beforeOwnerReply(record);
        ownerClient.sendInvokeResult(GUEST_DEVICE_ID, frameId, reply);
      })();
    }
  });

  t.after(() => ownerClient.stop());
  ownerClient.start();
  await ownerClient.waitUntilOnline(4_000);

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
    identityCard: async (_purpose, _nonce, beforeDispatch) => {
      beforeDispatch();
      return 'synthetic-identity-card';
    },
    peerRequest: async (_base, reqPath, _body, init) => {
      init.beforeDispatch();
      if (reqPath === '/directory') return { shares: state.shares };
      if (reqPath.endsWith('/leave')) return { ok: true };
      state.sessionRequests += 1;
      const issued = state.shares.length > 0 ? (state.nextCredentials.shift() ?? SECRET_C) : null;
      state.activeCredential = issued;
      return {
        shares: state.shares,
        credential: issued,
        expiresAt: new Date(Date.now() + 12 * 60 * 60_000).toISOString(),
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
      setImmediate(() => ws.emitOpen());
      return ws;
    },
    log: {
      warn(msg, meta) { state.warnings.push({ message: msg, meta }); },
    },
  });

  live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: root });
  await live.guestCrossRegion.waitForReceived();
  await waitFor(() => guestSockets.length >= 1, 'initial cross-region websocket');

  const crossRegionLink = createHostCrossRegionShareGuestOutboundLink({
    live,
    current: () => state.current,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'profile held'); },
    ownerScopeKey: () => state.owner,
    holdGeneration: () => state.hold,
    isSameRegionShare: () => state.sameRegion,
    extraChanges: [listener => { extraListeners.add(listener); return () => extraListeners.delete(listener); }],
  });

  const shareDirectory = {
    captureShareGuestAccess(shareId: string) {
      if (!state.writable || !state.current) throw createIpcError('PRECONDITION_FAILED', 'profile held');
      const found = live.guestCrossRegion.received().find(row => row.shareId === shareId);
      if (!found) throw createIpcError('PERMISSION_DENIED', 'share not received');
      const pinnedOwner = state.owner;
      const pinnedHold = state.hold;
      const pinnedMember = found.memberId;
      const pinnedHost = found.hostDeviceId;
      const handle = live.capturePeerHandle(providerShareHostPeer(shareId, found.hostDeviceId));
      const pinnedEpoch = handle.permissionEpoch;
      return {
        shareId: found.shareId,
        memberId: found.memberId,
        hostDeviceId: found.hostDeviceId,
        accessEpoch: pinnedEpoch,
        refusal: 0,
        revocation: {} as never,
        assertCurrent() {
          if (!state.writable || !state.current || state.owner !== pinnedOwner || state.hold !== pinnedHold) {
            throw createIpcError('PRECONDITION_FAILED', 'scope changed');
          }
          const latest = live.guestCrossRegion.received().find(row => row.shareId === shareId);
          if (!latest || latest.memberId !== pinnedMember || latest.hostDeviceId !== pinnedHost) {
            throw createIpcError('PERMISSION_DENIED', 'share revoked');
          }
          handle.assertActive();
          const latestHandle = live.capturePeerHandle(providerShareHostPeer(shareId, latest.hostDeviceId));
          if (latestHandle.permissionEpoch !== pinnedEpoch) {
            throw createIpcError('PERMISSION_DENIED', 'share permission epoch changed');
          }
        },
      };
    },
  };

  const outbound = createHostShareGuestOutbound({
    writable: () => state.writable && state.current,
    shareDirectory: () => shareDirectory,
    link: () => crossRegionLink,
    changes: [...crossRegionLink.changes],
  });

  t.after(() => {
    outbound.dispose();
    live.guestCrossRegion.stop();
  });

  const ownerCount = (op: string, method?: string) =>
    state.ownerInvokes.filter(f => f.request.op === op && f.request.method === method).length;

  return {
    root,
    remote,
    state,
    live,
    crossRegionLink,
    outbound,
    sockets: guestSockets,
    ownerCount,
    emitInvalidation,
    emitExtra,
    async waitOnline(wsIndex: number) {
      await waitFor(() => guestSockets.length > wsIndex, `ws[${wsIndex}] created`);
      await waitFor(() => {
        try { return live.capturePeerHandle(WIRE).client.getStatus() === 'online'; } catch { return false; }
      }, `ws[${wsIndex}] online`);
    },
  };
}

test('real D6 outbound + real cross-region live core starts, continues twice, and stops with exact once-per-request delivery', { timeout: 30_000 }, async t => {
  const h = await createJointHarness(t);
  await h.waitOnline(0);

  const run = await h.outbound.start(h.remote.input(SHARE_ID));
  assert.equal(run.shareId, SHARE_ID);
  assert.equal(h.remote.state.starts, 1);

  await h.outbound.send('guest-session', message('turn-1'), { runId: run.runId });
  await waitFor(() => h.remote.state.sends.length === 1, 'owner turn-1');
  await h.outbound.send('guest-session', message('turn-2'), { runId: run.runId });
  await waitFor(() => h.remote.state.sends.length === 2, 'owner turn-2');

  assert.equal(await h.outbound.stop('guest-session'), 'stopped');
  await waitFor(() => h.remote.state.aborts === 1, 'owner abort');
  await h.outbound.close('guest-session');

  assert.deepEqual(
    [h.ownerCount('open'), h.ownerCount('call', 'send'), h.ownerCount('call', 'abort'), h.ownerCount('close')],
    [1, 2, 1, 1],
  );
  assert.equal(h.state.linkOpens, 1);
  assert.equal(h.outbound.running('guest-session'), false);
});

test('4401 kick while awaiting send reply renews credential, drops late reply, never resends written send, and allows fresh start on renewed socket', { timeout: 30_000 }, async t => {
  const h = await createJointHarness(t);
  await h.waitOnline(0);

  const run = await h.outbound.start(h.remote.input(SHARE_ID));
  const releaseReply = Promise.withResolvers<void>();
  let holdFirstSend = true;
  h.state.beforeOwnerReply = async record => {
    if (record.request.op === 'call' && record.request.method === 'send' && holdFirstSend) {
      holdFirstSend = false;
      await releaseReply.promise;
    }
  };

  const pendingSend = h.outbound.send('guest-session', message('in-flight-during-4401'), { runId: run.runId });
  await waitFor(() => h.ownerCount('call', 'send') === 1, 'first send reached owner');

  const ws0 = h.sockets[0]!;
  h.state.activeCredential = null;
  ws0.serverClose(4401, 'credential superseded');

  await assert.rejects(pendingSend, refused);
  releaseReply.resolve();

  await h.waitOnline(1);
  assert.equal(h.state.sessionRequests, 2);
  assert.equal(h.sockets[1]!.headers.authorization, `ProviderShareGuest ${SECRET_B}`);
  assert.equal(h.ownerCount('call', 'send'), 1);

  await assert.rejects(h.outbound.send('guest-session', message('after-4401-stale-run'), { runId: run.runId }), refused);
  assert.equal(h.outbound.running('guest-session'), false);
  assert.equal(h.ownerCount('call', 'send'), 1);

  if (h.outbound.connectionGeneration(SHARE_ID) === run.generation) {
    await assert.rejects(h.outbound.start(h.remote.input(SHARE_ID, 'guest-session-stale-conn')), refused);
    assert.equal(h.ownerCount('open'), 1);
  }
  assert.equal(h.outbound.connectionGeneration(SHARE_ID), null);

  const run2 = await h.outbound.start(h.remote.input(SHARE_ID, 'guest-session-2'));
  assert.equal(run2.shareId, SHARE_ID);
  assert.ok(run2.generation > run.generation);
  await h.outbound.send('guest-session-2', message('after-4401-fresh'), { runId: run2.runId });
  await waitFor(() => h.remote.state.sends.length === 2, 'fresh turn on renewed socket');
  assert.equal(h.ownerCount('call', 'send'), 2);
  assert.equal(await h.outbound.stop('guest-session-2'), 'stopped');
  await h.outbound.close('guest-session-2');

  const markerText = fs.readFileSync(path.join(h.root, 'remote-agent', 'provider-share-regions.json'), 'utf8');
  assert.ok(h.state.warnings.length > 0);
  const serializedLogs = JSON.stringify(h.state.warnings);
  for (const secret of [SECRET_A, SECRET_B, SECRET_C]) {
    assert.equal(markerText.includes(secret), false);
    assert.equal(serializedLogs.includes(secret), false);
  }
});

test('1006 disconnect/reconnect rejects in-flight send without resend and recovers on new start', { timeout: 30_000 }, async t => {
  const h = await createJointHarness(t);
  await h.waitOnline(0);

  const run = await h.outbound.start(h.remote.input(SHARE_ID));
  const releaseReply = Promise.withResolvers<void>();
  let holdOnce = true;
  h.state.beforeOwnerReply = async record => {
    if (record.request.op === 'call' && record.request.method === 'send' && holdOnce) {
      holdOnce = false;
      await releaseReply.promise;
    }
  };

  const pending = h.outbound.send('guest-session', message('in-flight-1006'), { runId: run.runId });
  await waitFor(() => h.ownerCount('call', 'send') === 1, 'send reached owner before 1006');

  h.sockets[0]!.serverClose(1006, 'network drop');
  await assert.rejects(pending, refused);
  releaseReply.resolve();

  await h.waitOnline(1);
  assert.equal(h.ownerCount('call', 'send'), 1);

  await assert.rejects(h.outbound.send('guest-session', message('stale-after-1006'), { runId: run.runId }), refused);
  assert.equal(h.outbound.running('guest-session'), false);
  assert.equal(h.ownerCount('call', 'send'), 1);

  if (h.outbound.connectionGeneration(SHARE_ID) === run.generation) {
    await assert.rejects(h.outbound.start(h.remote.input(SHARE_ID, 'guest-session-stale-1006')), refused);
    assert.equal(h.ownerCount('open'), 1);
  }
  assert.equal(h.outbound.connectionGeneration(SHARE_ID), null);

  const run2 = await h.outbound.start(h.remote.input(SHARE_ID, 'guest-session-after-1006'));
  assert.ok(run2.generation > run.generation);
  await h.outbound.send('guest-session-after-1006', message('recovered'), { runId: run2.runId });
  await waitFor(() => h.remote.state.sends.length === 2, 'recovered send');
  await h.outbound.close('guest-session-after-1006');
});

test('queued unwritten request is cancelled on invalidation and never sent after reconnect', { timeout: 30_000 }, async t => {
  const h = await createJointHarness(t);
  await h.waitOnline(0);

  const run = await h.outbound.start(h.remote.input(SHARE_ID));
  const releaseBlockers = Promise.withResolvers<void>();
  let holdAll = true;
  h.state.beforeOwnerReply = async record => {
    if (record.request.op === 'call' && record.request.method === 'send' && holdAll) {
      await releaseBlockers.promise;
    }
  };

  const blockers: Array<Promise<unknown>> = [];
  for (let i = 0; i < 14; i += 1) {
    blockers.push(h.outbound.send('guest-session', message(`blocker-${i}`), { runId: run.runId }).catch(() => undefined));
  }
  await waitFor(() => h.ownerCount('call', 'send') === 14, '14 in-flight sends saturated invokeScheduler');

  const queued = h.outbound.send('guest-session', message('queued-unwritten-must-never-send'), { runId: run.runId });
  for (let i = 0; i < 4; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.ownerCount('call', 'send'), 14);

  h.sockets[0]!.serverClose(1006, 'drop while queued');
  await assert.rejects(queued, refused);
  holdAll = false;
  releaseBlockers.resolve();
  await Promise.all(blockers);

  await h.waitOnline(1);
  assert.equal(
    h.state.ownerInvokes.some(f => JSON.stringify(f.request).includes('queued-unwritten-must-never-send')),
    false,
  );
  assert.equal(h.ownerCount('call', 'send'), 14);
});

test('blackholed already-written reliable frame is cancelled via cancelWait on drop and never delivered after reconnect', { timeout: 30_000 }, async t => {
  const h = await createJointHarness(t);
  await h.waitOnline(0);

  const run = await h.outbound.start(h.remote.input(SHARE_ID));
  const ws0 = h.sockets[0]!;
  const sentBefore = ws0.sent.length;
  h.state.dropGuestInvokes = true;

  const pending = h.outbound.send('guest-session', message('blackholed-reliable-must-not-deliver'), { runId: run.runId });
  await waitFor(() => ws0.sent.length > sentBefore, 'reliable frame written to ws0');
  assert.equal(h.ownerCount('call', 'send'), 0);

  ws0.serverClose(1006, 'blackholed connection drop');
  await assert.rejects(pending, refused);

  h.state.dropGuestInvokes = false;
  await h.waitOnline(1);
  if (h.outbound.connectionGeneration(SHARE_ID) === run.generation) {
    await assert.rejects(h.outbound.start(h.remote.input(SHARE_ID, 'evict-old-conn')), refused);
  }
  const run2 = await h.outbound.start(h.remote.input(SHARE_ID, 'fresh-after-blackhole'));
  await h.outbound.send('fresh-after-blackhole', message('fresh-after-blackhole-msg'), { runId: run2.runId });
  await waitFor(() => h.remote.state.sends.length === 1, 'only fresh send delivered');
  assert.equal(
    h.state.ownerInvokes.some(f => JSON.stringify(f.request).includes('blackholed-reliable-must-not-deliver')),
    false,
  );
  assert.equal(h.ownerCount('call', 'send'), 1);
  await h.outbound.close('fresh-after-blackhole');
});

test('revocation, leave, account switch, hold/release, stop, and mid-flight route flip all fail cleanly', { timeout: 60_000 }, async t => {
  await t.test('revocation removes share and rejects further sends with zero frames', async t => {
    const h = await createJointHarness(t);
    await h.waitOnline(0);
    const run = await h.outbound.start(h.remote.input(SHARE_ID));
    h.state.shares = [];
    await h.live.refresh('cn');
    await assert.rejects(h.outbound.send('guest-session', message('after-revoke'), { runId: run.runId }), refused);
    assert.equal(h.ownerCount('call', 'send'), 0);
    assert.equal(h.outbound.running('guest-session'), false);
  });

  await t.test('leaving share stops cross-region access and rejects sends with zero frames', async t => {
    const h = await createJointHarness(t);
    await h.waitOnline(0);
    const run = await h.outbound.start(h.remote.input(SHARE_ID));
    let leftCalled = 0;
    h.state.shares = [];
    const left = await h.live.leave('member-a', () => { leftCalled += 1; }, () => {});
    assert.equal(left, true);
    assert.equal(leftCalled, 1);
    await assert.rejects(h.outbound.send('guest-session', message('after-leave'), { runId: run.runId }), refused);
    assert.equal(h.ownerCount('call', 'send'), 0);
    assert.equal(h.outbound.running('guest-session'), false);
  });

  await t.test('account switch invalidates session and rejects sends with zero frames', async t => {
    const h = await createJointHarness(t);
    await h.waitOnline(0);
    const run = await h.outbound.start(h.remote.input(SHARE_ID));
    h.state.account = 'b'.repeat(64);
    h.state.owner = 'owner-2';
    h.state.epoch = 'epoch-2';
    h.emitInvalidation();
    h.emitExtra();
    await assert.rejects(h.outbound.send('guest-session', message('after-account-switch'), { runId: run.runId }), refused);
    assert.equal(h.ownerCount('call', 'send'), 0);
    assert.equal(h.outbound.running('guest-session'), false);
  });

  await t.test('hold blocks active and new conversations, and release allows fresh conversation', async t => {
    const h = await createJointHarness(t);
    await h.waitOnline(0);
    const run = await h.outbound.start(h.remote.input(SHARE_ID));
    h.state.writable = false;
    h.state.hold += 1;
    h.emitInvalidation();
    h.emitExtra();
    assert.equal(h.crossRegionLink.connectionStamp(WIRE), null);
    await assert.rejects(h.outbound.send('guest-session', message('during-hold'), { runId: run.runId }), refused);
    await assert.rejects(h.outbound.start(h.remote.input(SHARE_ID, 'blocked-during-hold')), refused);
    assert.equal(h.ownerCount('call', 'send'), 0);
    assert.equal(h.ownerCount('open'), 1);

    h.state.writable = true;
    h.state.hold += 1;
    h.state.nextCredentials.push(SECRET_B);
    h.live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: h.root });
    await h.live.guestCrossRegion.waitForReceived();
    await h.waitOnline(1);

    const run2 = await h.outbound.start(h.remote.input(SHARE_ID, 'after-hold-release'));
    await h.outbound.send('after-hold-release', message('post-hold'), { runId: run2.runId });
    await waitFor(() => h.remote.state.sends.length === 1, 'post-hold send');
    assert.equal(await h.outbound.stop('after-hold-release'), 'stopped');
    await h.outbound.close('after-hold-release');
  });

  await t.test('stopping live cross-region core sets stamp null and blocks sends with zero frames', async t => {
    const h = await createJointHarness(t);
    await h.waitOnline(0);
    const run = await h.outbound.start(h.remote.input(SHARE_ID));
    h.live.guestCrossRegion.stop();
    assert.equal(h.crossRegionLink.connectionStamp(WIRE), null);
    await assert.rejects(h.outbound.send('guest-session', message('after-stop'), { runId: run.runId }), refused);
    assert.equal(h.ownerCount('call', 'send'), 0);
  });

  await t.test('mid-flight same-region route flip fails without silently switching paths', async t => {
    const h = await createJointHarness(t);
    await h.waitOnline(0);
    const run = await h.outbound.start(h.remote.input(SHARE_ID));
    h.state.sameRegion = true;
    h.emitExtra();
    assert.equal(h.crossRegionLink.connectionStamp(WIRE), null);
    await assert.rejects(h.outbound.send('guest-session', message('after-route-flip'), { runId: run.runId }), refused);
    assert.equal(h.ownerCount('call', 'send'), 0);
    assert.equal(h.outbound.running('guest-session'), false);
  });
});
