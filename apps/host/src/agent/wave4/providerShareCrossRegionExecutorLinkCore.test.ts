import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
  providerShareGuestPeer,
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import type { CrossRegion, CrossRegionMarkerFs } from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.ts';
import { createHostCrossRegionInvokePorts } from './providerShareCrossRegionInvokeCore.ts';
import {
  createHostCrossRegionLiveCore,
  type HostCrossRegionClientConfig,
  type HostCrossRegionLinkClient,
} from './providerShareCrossRegionLiveCore.ts';
import {
  createCrossRegionShareExecutorLink,
} from './providerShareCrossRegionExecutorLinkCore.ts';
import type {
  ShareExecutorGrant,
  ShareLinkAccess,
  ShareLinkTarget,
} from './providerShareExecutorLinkContract.ts';
import type { ShareOutboundSendOptions } from './providerShareGuestOutboundCore.ts';

const SECRET_A = 'A'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';
const SHARE_ID = 's1';
const OWNER_DEVICE = 'host-owner-1';
const EXEC_DEVICE = 'host-exec-2';
const OWNER_PEER = providerShareHostPeer(SHARE_ID, OWNER_DEVICE);
const EXEC_PEER = providerShareHostPeer(SHARE_ID, EXEC_DEVICE);

function makeShare(overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: SHARE_ID,
    memberId: 'member-s1',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: OWNER_DEVICE,
    deviceName: 'Owner CN Desk',
    hostOnline: true,
    hostCapable: true,
    status: 'active',
    ...overrides,
  };
}

function memoryMarkerFs(): CrossRegionMarkerFs {
  const files = new Map<string, string>();
  return {
    readText: file => files.get(file) ?? null,
    mkdirp: async () => {},
    writeFile: async (file, text) => { files.set(file, text); },
    rename: async (from, to) => {
      const value = files.get(from);
      if (value !== undefined) files.set(to, value);
      files.delete(from);
    },
    remove: async file => { files.delete(file); },
  };
}

class MultiPeerClient implements HostCrossRegionLinkClient {
  status = 'online';
  connEpoch = 1;
  readonly readyPeers = new Set<string>();
  readonly recoveryPeers = new Set<string>();
  readonly closedPeers = new Set<string>();
  readonly linkGens = new Map<string, number>();
  openCalls: string[] = [];
  invokeCalls: Array<{ dst: string; channel: string; args: unknown[] }> = [];
  nextInvoke?: (
    dst: string,
    payload: { channel: string; args: unknown[] },
    options?: {
      preSend?: () => void;
      beforeDispatch?: () => void;
      onRequestWritten?: () => void;
      cancelBeforeWrite?: AbortSignal;
      cancelWait?: AbortSignal;
    },
  ) => Promise<InvokeResultPayload>;
  nextOpen?: (dst: string, options?: { preSend?: () => void }) => Promise<unknown>;
  private readonly statusListeners = new Set<(status: string) => void>();
  private readonly frameListeners = new Set<(frame: Envelope) => void>();

  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void { this.status = 'online'; }
  stop(): void { this.status = 'stopped'; this.readyPeers.clear(); }
  getStatus(): string { return this.status; }
  getConnectionEpoch(): number { return this.connEpoch; }
  getPeerLinkGeneration(dst: string): number { return this.linkGens.get(dst) ?? 0; }
  isOutboundExplicitlyClosed(dst: string): boolean { return this.closedPeers.has(dst); }
  onStatusChange(cb: (status: string) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }
  setStatus(status: string): void {
    this.status = status;
    for (const cb of [...this.statusListeners]) cb(status);
  }
  onFrame(cb: (frame: Envelope) => void): () => void {
    this.frameListeners.add(cb);
    return () => this.frameListeners.delete(cb);
  }
  emitFrame(frame: Envelope): void {
    for (const cb of [...this.frameListeners]) cb(frame);
  }
  onPeerStreamAccepted(): () => void { return () => {}; }
  isLinkReady(dst: string): boolean { return this.readyPeers.has(dst); }
  needsLinkRecovery(dst: string): boolean { return this.recoveryPeers.has(dst); }
  hasOfflineDirectPath(): boolean { return false; }
  async waitUntilOnline(): Promise<void> {}
  async openLink(dst: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }): Promise<unknown> {
    if (this.nextOpen) {
      const fn = this.nextOpen;
      this.nextOpen = undefined;
      return fn(dst, options);
    }
    options?.preSend?.();
    this.openCalls.push(dst);
    this.readyPeers.add(dst);
    this.recoveryPeers.delete(dst);
    this.closedPeers.delete(dst);
    this.linkGens.set(dst, (this.linkGens.get(dst) ?? 0) + 1);
    return { accepted: true };
  }
  async invoke(
    dst: string,
    payload: { channel: string; args: unknown[] },
    _timeoutMs?: number,
    options?: {
      preSend?: () => void;
      beforeDispatch?: () => void;
      onRequestWritten?: () => void;
      cancelBeforeWrite?: AbortSignal;
      cancelWait?: AbortSignal;
    },
  ): Promise<InvokeResultPayload> {
    this.invokeCalls.push({ dst, channel: payload.channel, args: payload.args });
    if (this.nextInvoke) {
      const fn = this.nextInvoke;
      this.nextInvoke = undefined;
      return fn(dst, payload, options);
    }
    options?.preSend?.();
    options?.beforeDispatch?.();
    options?.cancelBeforeWrite?.throwIfAborted();
    options?.cancelWait?.throwIfAborted();
    options?.onRequestWritten?.();
    return { ok: true, result: { dst, op: (payload.args[0] as { op?: string })?.op } };
  }
}

async function createUnitHarness(opts: {
  wrapContinuityCalls?: string[];
  clientMutator?: (client: MultiPeerClient) => void;
} = {}) {
  const state = {
    account: 'a'.repeat(64) as string | null,
    epoch: 'epoch-1' as string | null,
    peerRegion: 'cn' as CrossRegion,
    writable: true,
    current: true,
    owner: 'owner-1',
    hold: 1,
    sameRegion: false,
    shares: [makeShare()] as ProviderShareReceived[],
    accessValid: true,
    grantValid: true,
  };
  const invalidationListeners = new Set<() => void>();
  const extraListeners = new Set<() => void>();
  const clients: MultiPeerClient[] = [];
  const live = createHostCrossRegionLiveCore({
    account: () => state.account,
    epoch: () => state.epoch,
    peerRegion: () => state.peerRegion,
    isWritable: () => state.writable,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    onInvalidated: listener => {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    peerBase: async () => PEER_BASE,
    identityCard: async (_p, _n, before) => { before(); return 'card-1'; },
    peerRequest: async (_base, reqPath, _body, init) => {
      init.beforeDispatch();
      if (reqPath === '/directory') return { shares: state.shares };
      return {
        shares: state.shares,
        credential: state.shares.length > 0 ? SECRET_A : null,
        expiresAt: new Date(Date.now() + 12 * 60 * 60_000).toISOString(),
        directoryReadSupported: true,
      };
    },
    device: () => ({ id: 'guest-dev', name: 'Guest', platform: 'darwin' }),
    appVersion: () => '1.0.0',
    sha256Hex: value => `sha:${value}`,
    markerFile: dir => (dir ? `${dir}/remote-agent/provider-share-regions.json` : null),
    markerFs: memoryMarkerFs(),
    createClient: config => {
      const client = new MultiPeerClient(config);
      opts.clientMutator?.(client);
      clients.push(client);
      return client;
    },
  });

  live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: '/profile' });
  await live.guestCrossRegion.waitForReceived();

  const invokePorts = createHostCrossRegionInvokePorts(
    live,
    opts.wrapContinuityCalls
      ? async (peerKey, channel, _args, invokeLive) => {
          opts.wrapContinuityCalls!.push(`${peerKey}:${channel}`);
          return invokeLive();
        }
      : undefined,
  );

  const link = createCrossRegionShareExecutorLink({
    session: live,
    invokePorts,
    current: () => state.current,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    ownerScopeKey: () => state.owner,
    holdGeneration: () => state.hold,
    isSameRegionShare: () => state.sameRegion,
    extraChanges: [listener => { extraListeners.add(listener); return () => extraListeners.delete(listener); }],
  });

  const access: ShareLinkAccess = {
    shareId: SHARE_ID,
    memberId: 'member-s1',
    hostDeviceId: OWNER_DEVICE,
    accessEpoch: 1,
    assertCurrent() { if (!state.accessValid) throw createIpcError('PERMISSION_DENIED', 'access expired'); },
  };
  const ownerTarget = (overrides: Partial<Extract<ShareLinkTarget, { role: 'owner' }>> = {}): ShareLinkTarget => ({
    role: 'owner',
    shareId: SHARE_ID,
    wirePeer: OWNER_PEER,
    access,
    ...overrides,
  });
  const executorTarget = (
    phase: 'pending' | 'granted',
    executorDeviceId = EXEC_DEVICE,
    grantOverrides: Partial<ShareExecutorGrant> = {},
  ): ShareLinkTarget => {
    const wirePeer = providerShareHostPeer(SHARE_ID, executorDeviceId);
    const grant: ShareExecutorGrant = {
      shareId: SHARE_ID,
      sessionId: 'sess-1',
      memberKey: 'mk-1',
      hostDeviceId: OWNER_DEVICE,
      executorDeviceId,
      executorPeer: wirePeer,
      generation: 'gen-1',
      expiresAt: Date.now() + 60_000,
      phase,
      assertCurrent() { if (!state.grantValid) throw createIpcError('PERMISSION_DENIED', 'grant expired'); },
      ...grantOverrides,
    };
    return { role: 'executor', shareId: SHARE_ID, wirePeer, grant };
  };

  return {
    state,
    live,
    link,
    clients,
    client: () => clients.at(-1)!,
    ownerTarget,
    executorTarget,
    invalidate() { for (const fn of [...invalidationListeners]) fn(); },
    notifyExtra() { for (const fn of [...extraListeners]) fn(); },
    stop() { live.guestCrossRegion.stop(); },
  };
}

function sendOptions(overrides: Partial<ShareOutboundSendOptions> = {}) {
  const ac = new AbortController();
  const counters = { beforeDispatch: 0, preSend: 0, written: 0 };
  const options: ShareOutboundSendOptions = {
    beforeDispatch() { counters.beforeDispatch += 1; },
    preSend() { counters.preSend += 1; },
    cancelBeforeWrite: ac.signal,
    onRequestWritten() { counters.written += 1; },
    ...overrides,
  };
  return { ac, counters, options };
}

test('missing any optional client method returns null stamp and refuses connect and send', async () => {
  for (const missing of ['getConnectionEpoch', 'getPeerLinkGeneration', 'isOutboundExplicitlyClosed', 'onStatusChange'] as const) {
    const h = await createUnitHarness({
      clientMutator: client => {
        client.readyPeers.add(OWNER_PEER);
        client.linkGens.set(OWNER_PEER, 1);
        Object.defineProperty(client, missing, { value: undefined, configurable: true });
      },
    });
    assert.equal(h.link.connectionStamp(OWNER_PEER), null, `${missing}: stamp must be null`);
    await assert.rejects(h.link.connect(h.ownerTarget(), new AbortController().signal), { code: 'PERMISSION_DENIED' });
    await assert.rejects(h.link.send(h.ownerTarget(), [{ op: 'caps' }], sendOptions().options), { code: 'PERMISSION_DENIED' });
    h.stop();
  }
});

test('enforces role/phase allowlist, upload chunk limits, target verification, and bypasses wrapContinuity', async () => {
  const continuity: string[] = [];
  const h = await createUnitHarness({ wrapContinuityCalls: continuity });
  const sig = new AbortController().signal;

  const ownerStamp = await h.link.connect(h.ownerTarget(), sig);
  const execStamp = await h.link.connect(h.executorTarget('pending'), sig);
  assert.ok(ownerStamp && execStamp && ownerStamp !== execStamp);
  assert.ok(ownerStamp.includes('cross-region-executor'));
  assert.ok(execStamp.includes('cross-region-executor'));

  const runId = randomUUID();
  const validRequests = {
    caps: { op: 'caps' },
    allocate: { op: 'allocate', sessionId: 's1', agentKind: 'claude-code', model: 'claude-opus' },
    release: { op: 'direct-release', sessionId: 's1', generation: randomUUID() },
    open: { op: 'open', runId, agentKind: 'claude-code', payload: { json: { ok: true } } },
    call: { op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [] } },
    poll: { op: 'poll', runs: [{ runId, cursor: 0 }] },
    push: { op: 'push', runId, seq: 0, frames: [{ connId: 'c1', kind: 'message', data: 'x' }] },
    reply: { op: 'reply', runId, requestId: randomUUID(), payload: { json: null } },
    close: { op: 'close', runId, mode: 'close', reason: 'navigation' },
    upload: { op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('chunk-ok').toString('base64') },
  };

  assert.equal((await h.link.send(h.ownerTarget(), [validRequests.caps], sendOptions().options)).ok, true);
  assert.equal((await h.link.send(h.ownerTarget(), [validRequests.allocate], sendOptions().options)).ok, true);
  assert.equal((await h.link.send(h.ownerTarget(), [validRequests.release], sendOptions().options)).ok, true);
  for (const forbidden of [
    [validRequests.open],
    [validRequests.upload],
    [{ op: 'images', sessionId: 's1', action: 'list', offset: 0 }],
    [{ op: 'allocate', sessionId: '', agentKind: 'claude-code', model: 'm' }],
    [{ op: 'direct-release', sessionId: 's1', generation: '' }],
  ]) {
    await assert.rejects(h.link.send(h.ownerTarget(), forbidden, sendOptions().options), { code: 'PERMISSION_DENIED' });
  }

  assert.equal((await h.link.send(h.executorTarget('pending'), [validRequests.caps], sendOptions().options)).ok, true);
  for (const forbidden of [
    [validRequests.open],
    [validRequests.call],
    [validRequests.upload],
    [validRequests.allocate],
  ]) {
    await assert.rejects(h.link.send(h.executorTarget('pending'), forbidden, sendOptions().options), { code: 'PERMISSION_DENIED' });
  }

  for (const allowed of [
    [validRequests.caps],
    [validRequests.open],
    [validRequests.call],
    [validRequests.poll],
    [validRequests.push],
    [validRequests.reply],
    [validRequests.close],
    [validRequests.upload],
  ]) {
    assert.equal((await h.link.send(h.executorTarget('granted'), allowed, sendOptions().options)).ok, true);
  }
  for (const forbidden of [
    [validRequests.allocate],
    [validRequests.release],
    [{ op: 'images', sessionId: 's1', action: 'list', offset: 0 }],
    [{ op: 'upload', uploadId: randomUUID(), index: 0, data: '!!!bad-base64!!!' }],
    [{ op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.alloc(REMOTE_AGENT_UPLOAD_CHUNK_BYTES + 2).toString('base64') }],
  ]) {
    await assert.rejects(h.link.send(h.executorTarget('granted'), forbidden, sendOptions().options), { code: 'PERMISSION_DENIED' });
  }

  await assert.rejects(
    h.link.connect({ ...h.ownerTarget(), wirePeer: EXEC_PEER }, sig),
    { code: 'PERMISSION_DENIED' },
  );
  await assert.rejects(
    h.link.connect({ ...h.executorTarget('pending'), wirePeer: providerShareGuestPeer(SHARE_ID, 'm1', 'd1') }, sig),
    { code: 'PERMISSION_DENIED' },
  );
  await assert.rejects(
    h.link.connect(h.executorTarget('pending', EXEC_DEVICE, { hostDeviceId: 'wrong-owner' }), sig),
    { code: 'PERMISSION_DENIED' },
  );

  h.state.grantValid = false;
  await assert.rejects(h.link.connect(h.executorTarget('granted'), sig), { code: 'PERMISSION_DENIED' });
  await assert.rejects(h.link.send(h.executorTarget('granted'), [{ op: 'caps' }], sendOptions().options), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(continuity, []);
  assert.ok(h.client().invokeCalls.every(call => call.channel === REMOTE_AGENT_CHANNEL));
  h.stop();
});

test('in-place renewal keeps stamp without openLink; link rebuild changes stamp; connect aborts immediately on signal', async () => {
  const h = await createUnitHarness();
  const sig = new AbortController().signal;

  const sOwner1 = await h.link.connect(h.ownerTarget(), sig);
  const sExec1 = await h.link.connect(h.executorTarget('pending'), sig);
  assert.deepEqual(h.client().openCalls, [OWNER_PEER, EXEC_PEER]);

  const sOwner2 = await h.link.connect(h.ownerTarget(), sig);
  const sExec2 = await h.link.connect(h.executorTarget('granted'), sig);
  assert.equal(sOwner2, sOwner1);
  assert.equal(sExec2, sExec1);
  assert.deepEqual(h.client().openCalls, [OWNER_PEER, EXEC_PEER]);

  h.client().readyPeers.delete(EXEC_PEER);
  assert.equal(h.link.connectionStamp(EXEC_PEER), null);
  assert.equal(h.link.connectionStamp(OWNER_PEER), sOwner1);
  await assert.rejects(
    h.link.send(h.executorTarget('granted'), [{ op: 'open', runId: randomUUID(), agentKind: 'claude-code', payload: { json: {} } }], sendOptions().options),
    { code: 'PERMISSION_DENIED' },
  );
  assert.deepEqual(h.client().openCalls, [OWNER_PEER, EXEC_PEER]);

  const sExec3 = await h.link.connect(h.executorTarget('granted'), sig);
  assert.notEqual(sExec3, sExec1);
  assert.deepEqual(h.client().openCalls, [OWNER_PEER, EXEC_PEER, EXEC_PEER]);

  h.client().readyPeers.delete(OWNER_PEER);
  const openGate = Promise.withResolvers<unknown>();
  h.client().nextOpen = () => openGate.promise;
  const ac = new AbortController();
  const pendingConnect = h.link.connect(h.ownerTarget(), ac.signal);
  ac.abort(new DOMException('cancelled', 'AbortError'));
  await assert.rejects(pendingConnect, err => err instanceof Error && err.name === 'AbortError');
  openGate.resolve({ accepted: true });

  h.stop();
});

test('forwards preSend/onRequestWritten, aborts cancelBeforeWrite+cancelWait, drops late replies, and emits onPeerClosed', async () => {
  const h = await createUnitHarness();
  const sig = new AbortController().signal;
  await h.link.connect(h.executorTarget('granted'), sig);

  const closedEvents: Array<string | null> = [];
  const offThrow = h.link.onPeerClosed(() => { throw new Error('boom'); });
  const offRecord = h.link.onPeerClosed(peer => closedEvents.push(peer));

  const runId = randomUUID();
  const { counters, options } = sendOptions();
  h.client().nextInvoke = async (_dst, _payload, opts) => {
    opts?.preSend?.();
    opts?.preSend?.();
    opts?.beforeDispatch?.();
    opts?.onRequestWritten?.();
    assert.throws(() => opts?.preSend?.(), { code: 'PERMISSION_DENIED' });
    return { ok: true, result: { ok: 1 } };
  };
  await h.link.send(h.executorTarget('granted'), [{ op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [] } }], options);
  assert.equal(counters.preSend, 3);
  assert.equal(counters.beforeDispatch, 1);
  assert.equal(counters.written, 1);

  const dupOpts = sendOptions();
  h.client().nextInvoke = async (_dst, _payload, opts) => {
    opts?.preSend?.();
    opts?.onRequestWritten?.();
    opts?.onRequestWritten?.();
    return { ok: true, result: {} };
  };
  await assert.rejects(
    h.link.send(h.executorTarget('granted'), [{ op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [] } }], dupOpts.options),
    { code: 'PERMISSION_DENIED' },
  );
  assert.equal(dupOpts.counters.written, 2);

  let capCancelBeforeWrite: AbortSignal | undefined;
  let capCancelWait: AbortSignal | undefined;
  const gate = Promise.withResolvers<InvokeResultPayload>();
  h.client().nextInvoke = async (_dst, _payload, opts) => {
    capCancelBeforeWrite = opts?.cancelBeforeWrite;
    capCancelWait = opts?.cancelWait;
    return gate.promise;
  };
  const pending = h.link.send(h.executorTarget('granted'), [{ op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [] } }], sendOptions().options);
  assert.ok(capCancelBeforeWrite && capCancelWait);
  assert.equal(capCancelBeforeWrite.aborted, false);
  assert.equal(capCancelWait.aborted, false);

  h.client().closedPeers.add(EXEC_PEER);
  h.client().emitFrame({ v: 1, kind: 'link-close', src: EXEC_PEER, payload: { reason: 'peer-closed' } });
  await assert.rejects(pending, { code: 'PERMISSION_DENIED' });
  assert.equal(capCancelBeforeWrite.aborted, true);
  assert.equal(capCancelWait.aborted, true);
  gate.resolve({ ok: true, result: { late: true } });

  h.client().setStatus('connecting');
  assert.deepEqual(closedEvents, [EXEC_PEER, null]);

  offThrow();
  offRecord();
  h.stop();
});
