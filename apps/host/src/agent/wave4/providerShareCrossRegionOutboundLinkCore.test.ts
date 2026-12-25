import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeviceLinkError,
  REMOTE_AGENT_CHANNEL,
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
  createCrossRegionShareGuestOutboundLink,
  type CrossRegionShareGuestOutboundSendOptions,
} from './providerShareCrossRegionOutboundLinkCore.ts';

const SECRET_A = 'A'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';
const HOST_PEER = providerShareHostPeer('s1', 'host-s1');

function makeShare(id: string, overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: id,
    memberId: `member-${id}`,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: `host-${id}`,
    deviceName: `Host ${id}`,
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

class ControllableClient implements HostCrossRegionLinkClient {
  status = 'online';
  connEpoch = 1;
  linkReady = true;
  needsRecovery = false;
  explicitlyClosed = false;
  peerLinkGen = 1;
  openCalls = 0;
  invokeCalls: Array<{
    dst: string;
    channel: string;
    args: unknown[];
    options?: {
      preSend?: () => void;
      beforeDispatch?: () => void;
      onRequestWritten?: () => void;
      cancelBeforeWrite?: AbortSignal;
      cancelWait?: AbortSignal;
    };
  }> = [];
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
  private readonly statusListeners = new Set<(status: string) => void>();
  private readonly frameListeners = new Set<(frame: Envelope) => void>();

  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void { this.status = 'online'; }
  stop(): void { this.status = 'stopped'; this.linkReady = false; }
  getStatus(): string { return this.status; }
  getConnectionEpoch(): number { return this.connEpoch; }
  getPeerLinkGeneration(): number { return this.peerLinkGen; }
  isOutboundExplicitlyClosed(): boolean { return this.explicitlyClosed; }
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
  isLinkReady(): boolean { return this.linkReady; }
  needsLinkRecovery(): boolean { return this.needsRecovery; }
  hasOfflineDirectPath(): boolean { return false; }
  async waitUntilOnline(): Promise<void> {}
  async openLink(_dst: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }): Promise<unknown> {
    options?.preSend?.();
    this.openCalls += 1;
    this.linkReady = true;
    this.needsRecovery = false;
    this.explicitlyClosed = false;
    this.peerLinkGen += 1;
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
    this.invokeCalls.push({ dst, channel: payload.channel, args: payload.args, options });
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
    return { ok: true, result: { accepted: true } };
  }
}

async function createUnitHarness(opts: {
  wrapContinuityCalls?: string[];
  clientMutator?: (client: ControllableClient) => void;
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
    shares: [makeShare('s1')] as ProviderShareReceived[],
  };
  const invalidationListeners = new Set<() => void>();
  const extraListeners = new Set<() => void>();
  const clients: ControllableClient[] = [];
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
    identityCard: async (_purpose, _nonce, beforeDispatch) => { beforeDispatch(); return 'card-1'; },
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
      const client = new ControllableClient(config);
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

  const link = createCrossRegionShareGuestOutboundLink({
    session: live,
    invokePorts,
    current: () => state.current,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    ownerScopeKey: () => state.owner,
    holdGeneration: () => state.hold,
    isSameRegionShare: () => state.sameRegion,
    extraChanges: [listener => { extraListeners.add(listener); return () => extraListeners.delete(listener); }],
  });

  return {
    state,
    live,
    link,
    clients,
    client: () => clients.at(-1)!,
    invalidate() { for (const fn of [...invalidationListeners]) fn(); },
    notifyExtra() { for (const fn of [...extraListeners]) fn(); },
    stop() { live.guestCrossRegion.stop(); },
  };
}

function sendOptions(overrides: Partial<CrossRegionShareGuestOutboundSendOptions> = {}) {
  const ac = new AbortController();
  const counters = { beforeDispatch: 0, preSend: 0, written: 0 };
  const options: CrossRegionShareGuestOutboundSendOptions = {
    beforeDispatch() { counters.beforeDispatch += 1; },
    preSend() { counters.preSend += 1; },
    cancelBeforeWrite: ac.signal,
    onRequestWritten() { counters.written += 1; },
    ...overrides,
  };
  return { ac, counters, options };
}

test('missing any optional client method returns null stamp and refuses send without substituting constants', async () => {
  for (const missing of ['getConnectionEpoch', 'getPeerLinkGeneration', 'isOutboundExplicitlyClosed', 'onStatusChange'] as const) {
    const h = await createUnitHarness({
      clientMutator: client => {
        Object.defineProperty(client, missing, { value: undefined, configurable: true });
      },
    });
    assert.equal(h.link.connectionStamp(HOST_PEER), null, `${missing}: stamp must be null`);
    const { options } = sendOptions();
    await assert.rejects(
      h.link.send(HOST_PEER, [{ op: 'open', runId: 'r1' }], options),
      { code: 'PERMISSION_DENIED' },
    );
    h.stop();
  }
});

test('connectionStamp returns null when offline/held/unwritable/same-region and changes across WS epoch, peer link generation, client swap, and ABA permission flip', async () => {
  const h = await createUnitHarness();
  const s1 = h.link.connectionStamp(HOST_PEER);
  assert.ok(s1);

  h.client().connEpoch = 2;
  const s2 = h.link.connectionStamp(HOST_PEER);
  assert.ok(s2 && s2 !== s1);

  h.client().peerLinkGen = 2;
  const s3 = h.link.connectionStamp(HOST_PEER);
  assert.ok(s3 && s3 !== s2);

  h.state.shares = [makeShare('s1', { providerId: 'openai' })];
  await h.live.refresh('cn');
  const s4 = h.link.connectionStamp(HOST_PEER);
  assert.ok(s4 && s4 !== s3);

  h.state.shares = [makeShare('s1', { providerId: 'anthropic' })];
  await h.live.refresh('cn');
  const s5 = h.link.connectionStamp(HOST_PEER);
  assert.ok(s5 && s5 !== s4 && s5 !== s3);

  h.client().setStatus('connecting');
  assert.equal(h.link.connectionStamp(HOST_PEER), null);
  h.client().setStatus('online');
  assert.ok(h.link.connectionStamp(HOST_PEER));

  h.client().explicitlyClosed = true;
  assert.equal(h.link.connectionStamp(HOST_PEER), null);
  h.client().explicitlyClosed = false;

  h.state.writable = false;
  assert.equal(h.link.connectionStamp(HOST_PEER), null);
  h.state.writable = true;

  h.state.sameRegion = true;
  assert.equal(h.link.connectionStamp(HOST_PEER), null);
  h.state.sameRegion = false;

  h.state.current = false;
  assert.equal(h.link.connectionStamp(HOST_PEER), null);
  h.state.current = true;

  const beforeRestart = h.link.connectionStamp(HOST_PEER);
  h.state.epoch = 'epoch-2';
  h.invalidate();
  assert.equal(h.link.connectionStamp(HOST_PEER), null);
  h.live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: '/profile' });
  await h.live.guestCrossRegion.waitForReceived();
  const afterRestart = h.link.connectionStamp(HOST_PEER);
  assert.ok(afterRestart && afterRestart !== beforeRestart);
  h.stop();
});

test('enforces target and op allowlist, only open establishes link, and bypasses wrapContinuity', async () => {
  const continuityCalls: string[] = [];
  const h = await createUnitHarness({ wrapContinuityCalls: continuityCalls });
  const { options } = sendOptions();

  for (const badPeer of ['plain-device', providerShareGuestPeer('s1', 'm1', 'd1'), providerShareHostPeer('other', 'host-other')]) {
    await assert.rejects(h.link.send(badPeer, [{ op: 'open', runId: 'r1' }], options), { code: 'PERMISSION_DENIED' });
  }
  for (const badArgs of [[], [{ op: 'open', runId: 'r1' }, 'extra'], [{ op: 'exec', runId: 'r1' }], [{ op: 'open' }], [{ op: 'poll', runs: 'bad' }]]) {
    await assert.rejects(h.link.send(HOST_PEER, badArgs, options), { code: 'PERMISSION_DENIED' });
  }

  h.client().linkReady = false;
  for (const op of ['call', 'poll', 'push', 'reply', 'close'] as const) {
    const req = op === 'poll' ? { op, runs: [] } : { op, runId: 'r1' };
    await assert.rejects(h.link.send(HOST_PEER, [req], options), { code: 'PERMISSION_DENIED' });
  }
  assert.equal(h.client().openCalls, 0);
  assert.equal(h.client().invokeCalls.length, 0);

  const reply = await h.link.send(HOST_PEER, [{ op: 'open', runId: 'r1' }], options);
  assert.equal(reply.ok, true);
  assert.equal(h.client().openCalls, 1);
  assert.equal(h.client().invokeCalls.length, 1);
  assert.equal(h.client().invokeCalls[0]!.channel, REMOTE_AGENT_CHANNEL);

  const uploadReply = await h.link.send(HOST_PEER, [{
    op: 'upload',
    uploadId: 'u-1',
    index: 0,
    data: Buffer.from('hello-chunk').toString('base64'),
  }], sendOptions().options);
  assert.equal(uploadReply.ok, true);
  await assert.rejects(
    h.link.send(HOST_PEER, [{ op: 'upload', uploadId: 'u-1', index: -1, data: 'AA==' }], sendOptions().options),
    { code: 'PERMISSION_DENIED' },
  );
  await assert.rejects(
    h.link.send(HOST_PEER, [{ op: 'upload', uploadId: 'u-1', index: 0, data: 'not-base64!!!' }], sendOptions().options),
    { code: 'PERMISSION_DENIED' },
  );
  await assert.rejects(
    h.link.send(HOST_PEER, [{ op: 'upload', uploadId: 'u-1', index: 0, data: Buffer.alloc(512 * 1024 + 1).toString('base64') }], sendOptions().options),
    { code: 'PERMISSION_DENIED' },
  );
  assert.deepEqual(continuityCalls, []);
  h.stop();
});

test('forwards preSend on every pre-write check, calls beforeDispatch once, refuses post-write preSend, and aborts both cancelBeforeWrite and cancelWait on invalidation', async () => {
  const h = await createUnitHarness();
  let allowSecondPreSend = true;
  const { counters, options } = sendOptions({
    preSend() {
      counters.preSend += 1;
      if (counters.preSend === 2 && !allowSecondPreSend) throw createIpcError('PERMISSION_DENIED', 'denied on second preSend');
    },
  });

  h.client().nextInvoke = async (_dst, _payload, opts) => {
    opts?.preSend?.();
    opts?.preSend?.();
    opts?.beforeDispatch?.();
    opts?.onRequestWritten?.();
    assert.throws(() => opts?.preSend?.(), { code: 'PERMISSION_DENIED' });
    return { ok: true, result: { ok: 1 } };
  };
  await h.link.send(HOST_PEER, [{ op: 'call', runId: 'r1' }], options);
  assert.equal(counters.preSend, 3);
  assert.equal(counters.beforeDispatch, 1);
  assert.equal(counters.written, 1);

  allowSecondPreSend = false;
  counters.preSend = 0;
  counters.beforeDispatch = 0;
  counters.written = 0;
  h.client().nextInvoke = async (_dst, _payload, opts) => {
    opts?.preSend?.();
    opts?.onRequestWritten?.();
    return { ok: true, result: {} };
  };
  await assert.rejects(h.link.send(HOST_PEER, [{ op: 'call', runId: 'r1' }], options), { code: 'PERMISSION_DENIED' });
  assert.equal(counters.preSend, 2);
  assert.equal(counters.beforeDispatch, 1);
  assert.equal(counters.written, 0);

  let capturedCancelBeforeWrite: AbortSignal | undefined;
  let capturedCancelWait: AbortSignal | undefined;
  const gate = Promise.withResolvers<InvokeResultPayload>();
  h.client().nextInvoke = async (_dst, _payload, opts) => {
    capturedCancelBeforeWrite = opts?.cancelBeforeWrite;
    capturedCancelWait = opts?.cancelWait;
    return gate.promise;
  };
  const pending = h.link.send(HOST_PEER, [{ op: 'call', runId: 'r2' }], sendOptions().options);
  assert.ok(capturedCancelBeforeWrite && capturedCancelWait);
  assert.equal(capturedCancelBeforeWrite.aborted, false);
  assert.equal(capturedCancelWait.aborted, false);

  h.state.sameRegion = true;
  h.notifyExtra();
  await assert.rejects(pending, { code: 'PERMISSION_DENIED' });
  assert.equal(capturedCancelBeforeWrite.aborted, true);
  assert.equal(capturedCancelWait.aborted, true);
  gate.resolve({ ok: true, result: { late: true } });

  const nonOpenLinkLost = await createUnitHarness();
  nonOpenLinkLost.client().nextInvoke = async () => {
    throw new DeviceLinkError('LINK_NOT_OPEN', 'dropped');
  };
  await assert.rejects(
    nonOpenLinkLost.link.send(HOST_PEER, [{ op: 'call', runId: 'r3' }], sendOptions().options),
    err => err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN',
  );
  assert.equal(nonOpenLinkLost.client().openCalls, 0);
  nonOpenLinkLost.stop();

  const dupWrite = await createUnitHarness();
  const dupOpts = sendOptions();
  dupWrite.client().nextInvoke = async (_dst, _payload, opts) => {
    opts?.preSend?.();
    opts?.onRequestWritten?.();
    opts?.onRequestWritten?.();
    return { ok: true, result: { dup: true } };
  };
  await assert.rejects(
    dupWrite.link.send(HOST_PEER, [{ op: 'call', runId: 'r4' }], dupOpts.options),
    { code: 'PERMISSION_DENIED' },
  );
  assert.equal(dupOpts.counters.written, 2);
  dupWrite.stop();
  h.stop();
});
