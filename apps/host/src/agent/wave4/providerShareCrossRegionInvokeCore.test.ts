import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkError,
  PROVIDER_SHARE_RELAY_CAPABILITY,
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

const SECRET_A = 'A'.repeat(43);
const PEER_BASE = 'https://link.cn.fixture.invalid/';

function makeShare(id: string, overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId: id,
    memberId: `member-${id}`,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: `host-${id}`,
    deviceName: `Host ${id}`,
    hostOnline: false,
    hostCapable: false,
    status: 'active',
    ...overrides,
  };
}

class ScriptedClient implements HostCrossRegionLinkClient {
  status = 'online';
  linkReady = false;
  needsRecovery = false;
  offlineDirect = false;
  waitCalls = 0;
  openCalls: Array<{ dst: string; payload: unknown }> = [];
  invokeCalls: Array<{ dst: string; channel: string; args: unknown[]; timeoutMs?: number }> = [];
  invokeHandlers: Array<(
    dst: string,
    payload: { channel: string; args: unknown[] },
    timeoutMs: number | undefined,
    options?: {
      preSend?: () => void;
      beforeDispatch?: () => void;
      onRequestWritten?: () => void;
      cancelBeforeWrite?: AbortSignal;
    },
  ) => Promise<InvokeResultPayload>> = [];
  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void { this.status = 'online'; }
  stop(): void { this.status = 'stopped'; this.linkReady = false; }
  getStatus(): string { return this.status; }
  onFrame(_cb: (frame: Envelope) => void): () => void { return () => {}; }
  onPeerStreamAccepted(_cb: (peer: string, streamId: string) => void): () => void { return () => {}; }
  isLinkReady(): boolean { return this.linkReady; }
  needsLinkRecovery(): boolean { return this.needsRecovery; }
  hasOfflineDirectPath(): boolean { return this.offlineDirect; }
  async waitUntilOnline(): Promise<void> { this.waitCalls += 1; }
  async openLink(dst: string, payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }): Promise<unknown> {
    options?.preSend?.();
    this.openCalls.push({ dst, payload });
    this.linkReady = true;
    return { accepted: true };
  }
  async invoke(
    dst: string,
    payload: { channel: string; args: unknown[] },
    timeoutMs?: number,
    options?: {
      preSend?: () => void;
      beforeDispatch?: () => void;
      onRequestWritten?: () => void;
      cancelBeforeWrite?: AbortSignal;
    },
  ): Promise<InvokeResultPayload> {
    options?.preSend?.();
    options?.cancelBeforeWrite?.throwIfAborted();
    this.invokeCalls.push({ dst, channel: payload.channel, args: payload.args, timeoutMs });
    const handler = this.invokeHandlers.shift();
    if (handler) return handler(dst, payload, timeoutMs, options);
    options?.onRequestWritten?.();
    return { ok: true, result: { ok: 1 } };
  }
}

function memoryMarkerFs(): CrossRegionMarkerFs {
  const files = new Map<string, string>();
  return {
    readText: file => files.get(file) ?? null,
    mkdirp: async () => {},
    writeFile: async (file, text) => { files.set(file, text); },
    rename: async (from, to) => { const v = files.get(from); if (v !== undefined) files.set(to, v); files.delete(from); },
    remove: async file => { files.delete(file); },
  };
}

async function createInvokeHarness() {
  let wall = 1_700_000_000_000;
  let mono = 10_000;
  const state = {
    account: 'a'.repeat(64) as string | null,
    epoch: 'epoch-1' as string | null,
    peerRegion: 'cn' as CrossRegion,
    writable: true,
    shares: [makeShare('s1')] as ProviderShareReceived[],
    credential: SECRET_A as string | null,
  };
  const clients: ScriptedClient[] = [];
  const availabilityRequests: Array<{ path: string; body: unknown; credential?: string; expectedErrors?: readonly { status: number }[] }> = [];
  const availabilityQueue: Array<(req: { path: string; body: unknown }) => Promise<Record<string, unknown>>> = [];
  const invalidations = new Set<() => void>();

  const core = createHostCrossRegionLiveCore({
    account: () => state.account,
    epoch: () => state.epoch,
    peerRegion: () => state.peerRegion,
    isWritable: () => state.writable,
    assertWritable: () => { if (!state.writable) throw createIpcError('PRECONDITION_FAILED', 'unwritable'); },
    onInvalidated: fn => { invalidations.add(fn); return () => invalidations.delete(fn); },
    peerBase: async () => PEER_BASE,
    identityCard: async (_p, _n, before) => { before(); return 'card'; },
    peerRequest: async (_base, reqPath, body, init) => {
      init.beforeDispatch();
      if (reqPath.startsWith('/availability/')) {
        availabilityRequests.push({ path: reqPath, body, credential: init.credential, expectedErrors: init.expectedErrors });
        const scripted = availabilityQueue.shift();
        if (scripted) return scripted({ path: reqPath, body });
        return { accepted: true };
      }
      if (reqPath === '/directory') return { shares: state.shares };
      return {
        shares: state.shares,
        credential: state.credential,
        expiresAt: new Date(wall + 12 * 60 * 60_000).toISOString(),
        directoryReadSupported: true,
      };
    },
    device: () => ({ id: 'dev-1', name: 'Desk', platform: 'darwin' }),
    appVersion: () => '2.0.0',
    sha256Hex: v => v,
    markerFile: () => '/profile/remote-agent/provider-share-regions.json',
    markerFs: memoryMarkerFs(),
    createClient: cfg => {
      const client = new ScriptedClient(cfg);
      clients.push(client);
      return client;
    },
    clock: { wall: () => wall, mono: () => mono },
    timers: { setTimeout: () => 1, clearTimeout: () => {} },
  });

  core.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: '/profile' });
  await core.guestCrossRegion.waitForReceived();

  const ports = createHostCrossRegionInvokePorts(core);
  const hostPeer = providerShareHostPeer('s1', 'host-s1');

  return {
    core,
    ports,
    state,
    clients,
    client: clients[0],
    hostPeer,
    availabilityRequests,
    availabilityQueue,
    advance(ms: number) { wall += ms; mono += ms; },
    invalidate() { for (const fn of [...invalidations]) fn(); },
  };
}

test('distinguishes confirmed-not-sent LINK_NOT_OPEN (retries once) from possibly-delivered post-write LINK_NOT_OPEN (never retries)', async () => {
  const h = await createInvokeHarness();
  h.client.linkReady = true;

  h.client.invokeHandlers.push(async () => {
    throw new DeviceLinkError('LINK_NOT_OPEN', 'stale link before write');
  });
  h.client.invokeHandlers.push(async (_dst, _payload, _timeout, opts) => {
    opts?.onRequestWritten?.();
    return { ok: true, result: { turn: 1 } };
  });

  let writtenCount = 0;
  const first = await h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'start' }], 5_000, {
    onRequestWritten: () => { writtenCount += 1; },
  });
  assert.deepEqual(first, { ok: true, result: { turn: 1 } });
  assert.equal(h.client.openCalls.length, 1);
  assert.equal(h.client.invokeCalls.length, 2);
  assert.equal(writtenCount, 1);
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, true);

  h.client.invokeHandlers.push(async (_dst, _payload, _timeout, opts) => {
    opts?.onRequestWritten?.();
    throw new DeviceLinkError('LINK_NOT_OPEN', 'dropped after frame written');
  });

  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'start', id: '2' }], 5_000, {
      onRequestWritten: () => { writtenCount += 1; },
    }),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN',
  );
  assert.equal(h.client.openCalls.length, 1);
  assert.equal(h.client.invokeCalls.length, 3);
  assert.equal(writtenCount, 2);

  h.client.invokeHandlers.push(async (_dst, _payload, _timeout, opts) => {
    opts?.onRequestWritten?.();
    throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out waiting for response');
  });
  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'start', id: '3' }], 5_000),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'INVOKE_TIMEOUT',
  );
  assert.equal(h.client.invokeCalls.length, 4);
  assert.equal(h.client.openCalls.length, 1);
});

test('cancelBeforeWrite requires an existing ready link, never auto-opens or retries, and reflects canCancelCrossRegionInvokeBeforeWrite', async () => {
  const h = await createInvokeHarness();
  assert.equal(h.ports.isCrossRegionShare('s1'), true);
  assert.equal(h.ports.isCrossRegionProviderShareTarget(h.hostPeer), true);
  assert.equal(h.ports.isCrossRegionProviderShareTarget('other-device'), false);
  assert.equal(h.ports.canCancelCrossRegionInvokeBeforeWrite(h.hostPeer), false);

  const ac = new AbortController();
  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'poll' }], 5_000, { cancelBeforeWrite: ac.signal }),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN',
  );
  assert.equal(h.client.openCalls.length, 0);
  assert.equal(h.client.invokeCalls.length, 0);

  h.client.linkReady = true;
  h.client.needsRecovery = true;
  assert.equal(h.ports.canCancelCrossRegionInvokeBeforeWrite(h.hostPeer), false);
  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'poll' }], 5_000, { cancelBeforeWrite: ac.signal }),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN',
  );

  h.client.needsRecovery = false;
  assert.equal(h.ports.canCancelCrossRegionInvokeBeforeWrite(h.hostPeer), true);
  h.client.invokeHandlers.push(async () => {
    throw new DeviceLinkError('LINK_NOT_OPEN', 'closed');
  });
  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'poll' }], 5_000, { cancelBeforeWrite: ac.signal }),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN',
  );
  assert.equal(h.client.openCalls.length, 0);
  assert.equal(h.client.invokeCalls.length, 1);

  ac.abort(new Error('cancelled'));
  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'poll' }], 5_000, { cancelBeforeWrite: ac.signal }),
    /cancelled/,
  );
});

test('renewCrossRegionProviderShareLink checks active share and capabilities, and invoke updates hostOnline on DEVICE_OFFLINE and fences paused/revoked shares', async () => {
  const h = await createInvokeHarness();
  await h.ports.renewCrossRegionProviderShareLink(h.hostPeer);
  assert.equal(h.client.waitCalls, 1);
  assert.equal(h.client.openCalls.length, 1);
  assert.deepEqual(
    (h.client.openCalls[0].payload as { capabilities: string[] }).capabilities,
    [PROVIDER_SHARE_RELAY_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  );

  h.client.invokeHandlers.push(async () => ({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } }));
  const offlineReply = await h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'caps' }]);
  assert.equal(offlineReply.ok, false);
  assert.equal(h.core.guestCrossRegion.received()[0].hostOnline, false);

  h.state.shares = [makeShare('s1', { status: 'paused' })];
  await h.core.refresh('cn');
  await assert.rejects(
    h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'caps' }]),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'ACCESS_REVOKED',
  );
  await assert.rejects(
    h.ports.renewCrossRegionProviderShareLink(h.hostPeer),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'ACCESS_REVOKED',
  );
});

test('crossRegionAvailabilityRequest sends memory credential without retry, forwards expectedErrors, and rejects expired or changed sessions', async () => {
  const h = await createInvokeHarness();
  const result = await h.ports.crossRegionAvailabilityRequest('s1', 'allocate', { sessionId: 'sess-1' }, {
    expectedErrors: [{ status: 409 }],
  });
  assert.deepEqual(result, { accepted: true });
  assert.equal(h.availabilityRequests.length, 1);
  assert.equal(h.availabilityRequests[0].path, '/availability/s1/allocate');
  assert.equal(h.availabilityRequests[0].credential, SECRET_A);
  assert.deepEqual(h.availabilityRequests[0].expectedErrors, [{ status: 409 }]);

  await assert.rejects(
    h.ports.crossRegionAvailabilityRequest('s1', '../evil', {}),
    (err: { code?: string }) => err.code === 'INVALID_PARAMS',
  );

  const gate = Promise.withResolvers<Record<string, unknown>>();
  h.availabilityQueue.push(async () => gate.promise);
  const inFlight = h.ports.crossRegionAvailabilityRequest('s1', 'lookup', { sessionId: 'sess-2' });
  h.state.writable = false;
  h.invalidate();
  gate.resolve({ assignment: null });
  await assert.rejects(inFlight, /Provider share session changed|aborted|AbortError/);
  assert.equal(h.availabilityRequests.length, 2);

  h.state.writable = true;
  h.state.epoch = 'epoch-2';
  h.core.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: '/profile' });
  await h.core.guestCrossRegion.waitForReceived();
  h.advance(13 * 60 * 60_000);
  await assert.rejects(
    h.ports.crossRegionAvailabilityRequest('s1', 'catalog', {}),
    /Provider share session unavailable/,
  );
});

test('wrapContinuity hook is bypassed when liveProviderMetadata is set and receives canUse guard otherwise', async () => {
  const h = await createInvokeHarness();
  h.client.linkReady = true;
  const wrappedCalls: string[] = [];
  const wrappedPorts = createHostCrossRegionInvokePorts(h.core, async (peerKey, channel, _args, liveInvoke, canUse) => {
    wrappedCalls.push(`${peerKey}:${channel}:${canUse()}`);
    return liveInvoke();
  });

  await wrappedPorts.crossRegionInvoke(h.hostPeer, 'maker:provider:list', [{ capabilities: [] }]);
  await wrappedPorts.crossRegionInvoke(h.hostPeer, 'maker:provider:list', [{ capabilities: [] }], undefined, { liveProviderMetadata: true });
  assert.deepEqual(wrappedCalls, [`${h.hostPeer}:maker:provider:list:true`]);
  assert.equal(h.client.invokeCalls.length, 2);
});

test('omitting optional cancelWait and renew options preserves exact wire options; providing them forwards cancelWait and aborts renew immediately', async () => {
  const h = await createInvokeHarness();
  h.client.linkReady = true;
  let capturedWireOptions: Record<string, unknown> | undefined;
  h.client.invokeHandlers.push(async (_dst, _payload, _timeoutMs, opts) => {
    capturedWireOptions = opts as Record<string, unknown>;
    return { ok: true, result: { ok: true } };
  });
  await h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'caps' }]);
  assert.deepEqual(Object.keys(capturedWireOptions ?? {}).sort(), ['onRequestWritten', 'preSend']);

  const cancelBeforeWrite = new AbortController();
  const cancelWait = new AbortController();
  h.client.invokeHandlers.push(async (_dst, _payload, _timeoutMs, opts) => {
    capturedWireOptions = opts as Record<string, unknown>;
    return { ok: true, result: { ok: true } };
  });
  await h.ports.crossRegionInvoke(h.hostPeer, 'remote-agent', [{ op: 'poll' }], 5_000, {
    cancelBeforeWrite: cancelBeforeWrite.signal,
    cancelWait: cancelWait.signal,
  });
  assert.equal(capturedWireOptions?.cancelBeforeWrite, cancelBeforeWrite.signal);
  assert.equal(capturedWireOptions?.cancelWait, cancelWait.signal);

  const defaultHandle = h.core.capturePeerHandle(h.hostPeer);
  let capturedOpenPreSend: (() => void) | undefined;
  const origOpen = h.client.openLink.bind(h.client);
  h.client.openLink = async (dst, payload, timeoutMs, opts) => {
    capturedOpenPreSend = opts?.preSend;
    return origOpen(dst, payload, timeoutMs, opts);
  };
  await h.ports.renewCrossRegionProviderShareLink(h.hostPeer);
  assert.equal(typeof capturedOpenPreSend, 'function');
  assert.equal(typeof defaultHandle.permissionEpoch, 'number');

  let renewPreSendCalls = 0;
  let blockPreSend = true;
  await assert.rejects(
    h.ports.renewCrossRegionProviderShareLink(h.hostPeer, {
      preSend() {
        renewPreSendCalls += 1;
        if (blockPreSend) throw new Error('blocked before online');
      },
    }),
    /blocked before online/,
  );
  assert.equal(renewPreSendCalls, 1);
  blockPreSend = false;

  const waitGate = Promise.withResolvers<void>();
  const origWait = h.client.waitUntilOnline.bind(h.client);
  h.client.waitUntilOnline = () => waitGate.promise;
  const abortOnline = new AbortController();
  const pendingOnline = h.ports.renewCrossRegionProviderShareLink(h.hostPeer, { signal: abortOnline.signal });
  abortOnline.abort(new Error('aborted during waitUntilOnline'));
  await assert.rejects(pendingOnline, /aborted during waitUntilOnline/);
  waitGate.resolve();
  h.client.waitUntilOnline = origWait;

  const openGate = Promise.withResolvers<unknown>();
  h.client.openLink = async () => openGate.promise;
  const abortOpen = new AbortController();
  const pendingOpen = h.ports.renewCrossRegionProviderShareLink(h.hostPeer, { signal: abortOpen.signal });
  abortOpen.abort(new Error('aborted during openLink'));
  await assert.rejects(pendingOpen, /aborted during openLink/);
  openGate.resolve({ accepted: true });
});
