import { logicalPoolShare, receivedHostPeer } from '../agentNetPoolTarget.js';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { DEVICE_SHARE_CHANNEL, DL_REMOTE_TERMINAL_CHANNEL, DL_VOICE_CALL_CHANNEL, DeviceLinkClient, DeviceLinkError, FILE_PEER_CHANNEL, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, ProviderShareScopeChangedError, SSH_TUNNEL_CHANNEL, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, isWebTunnelLinkInvoke, WEB_TUNNEL_CHANNEL, parseProviderSharePeer, providerShareHostPeer, scrubSharedPluginEngineLabel, isDeviceSharePeer, deviceShareHostPeer, DEVICE_SHARE_RELAY_CAPABILITY, resolveRemoteInvokeTimeoutMs, type InvokeResultPayload } from '@cindy/device-link';
import { routeSessionPeers, type AgentNetSessionLinks } from '@cindy/agent-net';
import { ServerApiError } from '../../serverApiClient';
import { ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink, MEMBER_LINK_NOT_OPEN_MESSAGE } from '../linkRecovery';
import { RemoteAgentRunClient, RemoteAgentPoller, remoteAgentInvoker } from '../../remote-agent/controller/runClient';
import { PushTiming } from '../../remote-agent/controller/pushTiming';
import { invalidateProviderMetadataContinuity, invokeProviderMetadataContinuity, isTemporaryProviderMetadataFailure } from '../providerMetadataContinuity';
import { LIVE_SHARE_CATALOG_REQUEST, isLiveShareCatalogRead } from '../../../shared/controlledModelCatalog';
import { isShareAvailabilityRead, projectShareAvailabilityRead } from '../providerShareAvailabilityModels';
import { createOrcaCatalogAuthority } from '../orcaCatalogAuthority.js';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../../shared/pluginEngines';

vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://example.invalid' }));

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const declarations = source.statements.filter((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && ['remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
    'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink', 'onRemoteLinkClosed',
    'notifyRemoteLinkClosed', 'retainGuardedProviderShareInvoke'].includes(node.name?.text ?? ''));
const compiled = ts.transpileModule(declarations.map(node => node.getText(source).replace(/^export /, '')).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

type PeerInvoke = (peer: string, channel: string, args: unknown[]) => Promise<unknown>;

function loadAdapters(overrides: Record<string, unknown>) {
  const epochs = overrides.openLinkCloseEpochs as Map<string, number> ?? new Map<string, number>();
  const dependencies = {
    DeviceLinkError, ServerApiError, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, isWebTunnelLinkInvoke, ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink,
    acceptedHandshakeByPeer: new Map(),
    isDeviceSharePeer, DEVICE_SHARE_RELAY_CAPABILITY, parseProviderSharePeer, providerShareHostPeer, logicalPoolShare, receivedHostPeer, scrubSharedPluginEngineLabel,
    isLiveShareCatalogRead, PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines,
    parseProviderShareAgentDeviceId: (id: string) => id.startsWith('share:') ? id.slice(6) : null,
    findReceivedShare: () => null, canCancelCrossRegionInvokeBeforeWrite: () => false,
    findReceivedShareForExecution: () => null,
    activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
    getRemoteLinkCloseEpoch: (id: string) => epochs.get(id) ?? 0,
    invokeProviderMetadataContinuity: (_target: string, _channel: string, _args: unknown[], read: () => unknown) => read(),
    resolveRemoteAgentTarget: (id: string) => id,
    resolveRemoteAgentTargetWhenReady: async (id: string) => id,
    assertBackgroundLinkAccepted: () => {}, snapshotSubscriptions: () => [],
    getReceivedShares: () => [], isCrossRegionProviderShareTarget: () => false,
    providerShareAccessEpoch: () => 0, isTemporaryProviderMetadataFailure, isShareAvailabilityRead, projectShareAvailabilityRead,
    isProviderShareRefusal: () => false, noteProviderShareAccessFailure: vi.fn(),
    PROVIDER_SHARE_UNAVAILABLE_MESSAGE: 'unavailable',
    assertNotStandby: () => {},
    assertRemoteControlTargetEnabled: () => {},
    openLinkCloseEpochs: epochs,
    daemonOutboundLinks: new Set<string>(),
    getActiveRemoteDaemonBridge: () => null,
    isDelegatedToLiveDaemon: () => false,
    invokeOutboundViaRemoteDaemon: async () => ({ ok: true, result: [] }),
    closeOutboundLinkViaRemoteDaemon: () => {},
    orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
    remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
    openLinkInFlight: new Map(),
    invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
    linkedShareUpgrade: null,
    pendingShareSwitches: new Map<string, Set<symbol>>(),
    transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
    ensureOnlineForRequest: async () => {},
    isScopedPeer: () => false,
    tryPeerInvoke: async () => null,
    resolveRemoteInvokeTimeoutMs: () => undefined,
    canUpgradeLinkedShareBackgroundLink: () => false,
    openRemoteLink: vi.fn(),
    responsivenessTracker: null,
    refreshRemoteStatus: vi.fn(), broadcast: vi.fn(),
    DEVICE_LINK_PUSH,
    ...overrides,
    client: { invoke: vi.fn(), closeLink: vi.fn(), isLinkReady: () => true, needsLinkRecovery: () => false, ...(overrides.client as object) },
  };
  return new Function(...Object.keys(dependencies), compiled + '; return { remoteInvoke, remoteBackgroundInvoke, closeRemoteLink, onRemoteLinkClosed, retainGuardedProviderShareInvoke };')(...Object.values(dependencies));
}

it('reopens a detached inbound link once without resending a member write', async () => {
  const stale = { ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } } as const;
  const invoke = vi.fn().mockResolvedValue(stale);
  const openRemoteLink = vi.fn().mockResolvedValue({});
  const { remoteInvoke } = loadAdapters({
    client: { invoke }, openRemoteLink, acceptedHandshakeByPeer: new Map([['host', {}]]),
  });
  const write = () => remoteInvoke('host', 'maker:worker:update', ['worker']);
  await expect(Promise.all([write(), write()])).resolves.toEqual([stale, stale]);
  expect(openRemoteLink).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(2);
  await expect(write()).resolves.toEqual(stale);
  expect(openRemoteLink).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(3);
});

it.each([
  ['BACKPRESSURE', false],
  ['NOT_CONNECTED', undefined],
  ['DEVICE_OFFLINE', true],
  ['INVOKE_TIMEOUT', true],
] as const)('allows a later member call to recover after a transient handshake failure %s', async (code, inFlight) => {
  const stale = { ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } } as const;
  const failure = new DeviceLinkError(code, 'temporary handshake failure');
  failure.inFlight = inFlight;
  const handshakes = new Map([['host', {}]]);
  const invoke = vi.fn().mockResolvedValue(stale);
  const reopen = vi.fn().mockRejectedValueOnce(failure).mockImplementation(async () => {
    handshakes.set('host', {});
  });
  let now = 10_000;
  const recover: typeof recoverMemberInboundLink = (result, handshake, assertCurrent, open) =>
    recoverMemberInboundLink(result, handshake, assertCurrent, open, () => now);
  const { remoteInvoke } = loadAdapters({
    client: { invoke }, openRemoteLink: reopen, acceptedHandshakeByPeer: handshakes, recoverMemberInboundLink: recover,
  });
  const write = () => remoteInvoke('host', 'maker:worker:update', ['worker']);

  await expect(write()).rejects.toBe(failure);
  expect(reopen).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();

  now += 2_999;
  await expect(Promise.all([write(), write(), write()])).resolves.toEqual([stale, stale, stale]);
  expect(reopen).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(4);

  now += 1;
  await expect(write()).resolves.toEqual(stale);
  expect(reopen).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledTimes(5);

  invoke.mockResolvedValueOnce({ ok: true, result: 'updated' });
  await expect(write()).resolves.toEqual({ ok: true, result: 'updated' });
  expect(reopen).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledTimes(6);
});

it.each([
  ['ACCESS_REVOKED', false],
  ['REMOTE_DISABLED', false],
  ['LINK_NOT_OPEN', false],
  ['BACKPRESSURE', true],
] as const)('does not rearm member recovery after a non-retryable handshake failure %s', async (code, inFlight) => {
  const stale = { ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } } as const;
  const failure = new DeviceLinkError(code, 'handshake refused');
  failure.inFlight = inFlight;
  const invoke = vi.fn().mockResolvedValue(stale);
  const reopen = vi.fn().mockRejectedValue(failure);
  let now = 10_000;
  const recover: typeof recoverMemberInboundLink = (result, handshake, assertCurrent, open) =>
    recoverMemberInboundLink(result, handshake, assertCurrent, open, () => now);
  const { remoteInvoke } = loadAdapters({
    client: { invoke }, openRemoteLink: reopen, acceptedHandshakeByPeer: new Map([['host', {}]]), recoverMemberInboundLink: recover,
  });
  const write = () => remoteInvoke('host', 'maker:worker:update', ['worker']);

  await expect(write()).rejects.toBe(failure);
  expect(invoke).toHaveBeenCalledOnce();
  now += 10_000;
  await expect(Promise.all([write(), write()])).resolves.toEqual([stale, stale]);
  expect(reopen).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(3);
});

it.each(['ACCESS_REVOKED', 'REMOTE_DISABLED', 'LINK_NOT_OPEN'] as const)(
  'does not reopen for a regular member error %s', async code => {
    const denied = { ok: false, error: { code, message: 'control unavailable' } } as const;
    const invoke = vi.fn().mockResolvedValue(denied);
    const openRemoteLink = vi.fn();
    const { remoteInvoke } = loadAdapters({
      client: { invoke }, openRemoteLink, acceptedHandshakeByPeer: new Map([['host', {}]]),
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(remoteInvoke('host', 'maker:worker:project-context', ['lead'])).resolves.toEqual(denied);
    }
    expect(openRemoteLink).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(3);
  },
);

it('ignores a recovery reply that predates the current handshake', async () => {
  const handshakes = new Map([['host', {}]]);
  const stale = { ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } } as const;
  const invoke = vi.fn(async () => {
    handshakes.set('host', {});
    return stale;
  });
  const openRemoteLink = vi.fn();
  const { remoteInvoke } = loadAdapters({ client: { invoke }, openRemoteLink, acceptedHandshakeByPeer: handshakes });
  await expect(remoteInvoke('host', 'maker:worker:project-context', ['lead'])).resolves.toEqual(stale);
  expect(openRemoteLink).not.toHaveBeenCalled();
});

const loadRemoteInvoke = (overrides: Record<string, unknown>) => loadAdapters(overrides).remoteInvoke;
const loadBackgroundInvoke = (overrides: Record<string, unknown>) => loadAdapters(overrides).remoteBackgroundInvoke;

it('carries push timing through the desktop background adapter without sending it on the wire', async () => {
  vi.useFakeTimers();
  const sent: string[] = [];
  const socket = Object.assign(new EventEmitter(), { send: (text: string) => sent.push(text), close() {} });
  const link = new DeviceLinkClient({
    getWsUrl: () => 'ws://fixture.invalid', getToken: async () => 'fixture',
    getHello: () => ({ deviceName: 'fixture', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: () => socket,
  });
  const adapter = loadBackgroundInvoke({ client: { invoke: link.invoke.bind(link) } });
  const client = new RemoteAgentRunClient(randomUUID(), new RemoteAgentPoller(remoteAgentInvoker('host', adapter)), {
    onEvent() {}, onState() {}, onWs() {}, onClosed() {}, onRequest: async () => ({ type: 'callback' }),
  }, randomUUID);
  try {
    link.start();
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('open');
    socket.emit('message', JSON.stringify({ v: 1, kind: 'hello-ack',
      payload: { serverProtocolVersion: 1, deviceId: 'self', userId: 'test' } }));
    const timing = new PushTiming();
    const pending = client.push([{ connId: 'stream', kind: 'close' }], timing);
    await vi.advanceTimersByTimeAsync(600);
    const frames = sent.map(text => JSON.parse(text)).filter(frame => frame.kind === 'invoke');
    expect(frames).toHaveLength(1);
    expect(frames[0].payload.args[0].op).toBe('push');
    expect(JSON.stringify(frames)).not.toContain('onRequestTiming');
    socket.emit('message', JSON.stringify({ v: 1, kind: 'invoke-result', id: frames[0].id, src: 'host',
      payload: { ok: true, result: {} } }));
    await pending;
    expect(timing.snapshot(0)).toMatchObject({ requestSamples: 1, requestOutcome: 'ok', admissionMs: 0,
      requestMs: 600, afterFirstWriteMs: 600, firstWriteToAckMs: null });
  } finally {
    client.abandon('done');
    link.stop();
    vi.useRealTimers();
  }
});

it('negotiates the controller link for worktree archive before sending the request', async () => {
  let ready = false;
  const invoke = vi.fn<DeviceLinkClient['invoke']>(async (_peer, _payload, _timeout, options) => {
    options?.preSend?.();
    return ready ? { ok: true, result: { state: 'abandoned' } } : {
      ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Worker worktree access changed' },
    };
  });
  const openRemoteLink = vi.fn(async (_peer, options) => {
    options.preSend();
    ready = true;
  });
  const remoteInvoke = loadRemoteInvoke({ client: { invoke, isLinkReady: () => ready }, openRemoteLink });
  const request = { action: 'abandon', sessionId: 'original' };
  const preSend = vi.fn();
  await expect(remoteInvoke('peer', ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, [request], { noResultCache: true, preSend }))
    .resolves.toEqual({ ok: true, result: { state: 'abandoned' } });
  expect(openRemoteLink).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('peer', {
    channel: ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, args: [request],
  }, undefined, expect.objectContaining({ preSend: expect.any(Function) }));
  expect(preSend).toHaveBeenCalled();
});

it.each(['direct', 'daemon'] as const)('forwards handoff write receipts through remoteInvoke (%s)', async transport => {
  const written = vi.fn();
  const invoke = vi.fn<DeviceLinkClient['invoke']>(async (_peer, _payload, _timeout, options) => {
    options?.preSend?.();
    options?.onRequestWritten?.();
    throw Object.assign(new DeviceLinkError('LINK_NOT_OPEN', 'lost after write'), { inFlight: true });
  });
  const reopen = vi.fn();
  const remoteInvoke = loadRemoteInvoke({
    client: { invoke }, invokeOutboundViaRemoteDaemon: invoke,
    isDelegatedToLiveDaemon: () => transport === 'daemon', daemonOutboundLinks: new Set(['peer']), openRemoteLink: reopen,
  });
  await expect(remoteInvoke('peer', 'maker:session:handoff', [{}], {
    preSend: () => {}, onRequestWritten: written,
  })).rejects.toMatchObject({ inFlight: true });
  expect(written).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
  expect(reopen).not.toHaveBeenCalled();
});

it.each(['signal', 'stop'] as const)('preserves shared input delivery across %s at the dispatch boundary', async cancel => {
  for (const phase of ['queued', 'sent'] as const) {
    const callId = randomUUID();
    let release!: () => void, reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const delivered: string[] = [];
    const remoteBackgroundInvoke = loadBackgroundInvoke({ client: {
      invoke: vi.fn<DeviceLinkClient['invoke']>(async (_peer, payload, _timeout, options) => {
        const request = payload.args![0] as { callId: string };
        if (request.callId === callId && phase === 'queued') { reached(); await held; }
        options?.preSend?.();
        options?.beforeDispatch?.();
        delivered.push(request.callId);
        if (request.callId === callId && phase === 'sent') { reached(); await held; }
        client.onData(Buffer.from(JSON.stringify({ t: 'result', callId: request.callId, ok: true, value: 'accepted' }) + '\n'), false);
        return { ok: true, result: {} };
      }),
    } });
    const invoke = remoteAgentInvoker(providerShareHostPeer('share', 'host'), remoteBackgroundInvoke);
    const client = new RemoteAgentRunClient(randomUUID(), { invoke, unregister() {} } as unknown as RemoteAgentPoller, {
      onEvent() {}, onState() {}, onWs() {}, onClosed() {}, onRequest: async () => ({ type: 'callback', value: null }),
    }, randomUUID);
    const abort = new AbortController();
    const result = client.callWithId(callId, 'send', ['hello'], abort.signal);
    const observed = result.then(value => ({ value }), error => ({ error }));
    await waiting;
    if (cancel === 'signal') abort.abort();
    else await client.callWithId(randomUUID(), 'abort', []);
    release();
    if (phase === 'queued') expect(await observed).toMatchObject({ error: { name: 'AbortError' } });
    else expect(await observed).toEqual({ value: 'accepted' });
    expect(delivered.filter(id => id === callId)).toHaveLength(phase === 'sent' ? 1 : 0);
    client.abandon('fixture-complete');
  }
});

it('notifies only the explicitly closed peer after invalidating pending startup', () => {
  const epochs = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  const closeLink = vi.fn();
  const broadcast = vi.fn();
  const { closeRemoteLink, onRemoteLinkClosed } = loadAdapters({ openLinkCloseEpochs: epochs,
    remoteLinkCloseListeners: listeners, client: { closeLink }, broadcast });
  const observedEpochs: Array<number | undefined> = [];
  const cancel = vi.fn(() => { observedEpochs.push(epochs.get('owner')); });
  const off = onRemoteLinkClosed('owner', cancel);
  closeRemoteLink('unrelated');
  expect(cancel).not.toHaveBeenCalled();
  expect(broadcast).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'unrelated', closeEpoch: 1 });
  expect(closeRemoteLink('owner', 'win-a:c:1')).toBe(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(observedEpochs).toEqual([1]);
  expect(broadcast).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'owner', closeEpoch: 1, closeToken: 'win-a:c:1' });
  expect(closeLink).toHaveBeenLastCalledWith('owner', 'user');
  off();
  expect(listeners.size).toBe(0);
  expect(closeRemoteLink('owner')).toBe(2);
  expect(cancel).toHaveBeenCalledTimes(1);
});

const sharePeer = providerShareHostPeer('share', 'host');
const receivedShare = { shareId: 'share', hostDeviceId: 'host', status: 'active', hostOnline: true, standbyOnline: true };

it.each(['withdrawn', 'failed'] as const)('refreshes received shares only after a real failure, not when the caller withdraws: %s', async outcome => {
  const noteProviderShareAccessFailure = vi.fn();
  const writing = Promise.withResolvers<void>();
  const wire = vi.fn();
  const remoteBackgroundInvoke = loadBackgroundInvoke({ noteProviderShareAccessFailure, client: {
    invoke: vi.fn(async (_id: string, _payload: unknown, _timeout: unknown, options: { preSend: () => void }) => {
      await writing.promise;
      try { options.preSend(); }
      catch (error) { throw new DeviceLinkError('NOT_CONNECTED', (error as Error).message); }
      wire();
      throw new DeviceLinkError('NOT_CONNECTED', 'offline');
    }),
  } });
  let needed = true;
  const pending = remoteBackgroundInvoke(providerShareHostPeer('share', 'host'), 'maker:remote-agent:v1', [{ op: 'allocate' }], {
    preSend: () => { if (!needed) throw new DOMException('no longer needed', 'AbortError'); },
  }).catch((error: unknown) => error);
  await new Promise(resolve => setImmediate(resolve));
  needed = outcome === 'failed';
  writing.resolve();
  expect(await pending).toBeInstanceOf(DeviceLinkError);
  expect(wire).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0);
  expect(noteProviderShareAccessFailure).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0);
});

it('blocks migration for the exact share without registering a transport request', () => {
  const cancelOnPeer = vi.fn(() => true);
  const deviceLink = new DeviceLinkClient({
    getWsUrl: () => 'ws://fixture.invalid',
    getToken: async () => null,
    getHello: () => ({ deviceName: 'fixture', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
    createWebSocket: () => { throw new Error('The fixture has no sockets'); },
  });
  const onProgress = vi.fn();
  const offProgress = deviceLink.onPeerSendProgress(onProgress);
  const pendingShareSwitches = new Map<string, Set<symbol>>();
  const notePeerDrained = vi.fn();
  const { retainGuardedProviderShareInvoke } = loadAdapters({
    findReceivedShare: () => receivedShare,
    client: Object.assign(deviceLink, { canCancelInvokeBeforeWrite: cancelOnPeer }),
    pendingShareSwitches, linkedShareUpgrade: { notePeerDrained },
  });
  try {
    const first = retainGuardedProviderShareInvoke('share');
    expect(first).toBeTypeOf('function');
    expect(cancelOnPeer).toHaveBeenCalledExactlyOnceWith(sharePeer);
    const second = retainGuardedProviderShareInvoke('share');
    expect([...pendingShareSwitches.keys()]).toEqual([sharePeer]);
    expect(deviceLink.hasPendingRequestsTo(sharePeer)).toBe(false);
    cancelOnPeer.mockReturnValue(false);
    expect(retainGuardedProviderShareInvoke('share')).toBeUndefined();
    first();
    first();
    expect(pendingShareSwitches.has(sharePeer)).toBe(true);
    expect(notePeerDrained).not.toHaveBeenCalled();
    second();
    expect(pendingShareSwitches.has(sharePeer)).toBe(false);
    expect(notePeerDrained).toHaveBeenCalledExactlyOnceWith(sharePeer);
    expect(onProgress).not.toHaveBeenCalled();
    expect(deviceLink.hasPendingRequestsTo(sharePeer)).toBe(false);
  } finally {
    offProgress();
  }
});

it('accepts a shared open reply after its write deadline has passed', async () => {
  let expired = false;
  const assertBeforeWrite = vi.fn(() => {
    if (expired) throw new Error('The switch offer has expired');
  });
  const authorityAfterWrite = vi.fn();
  const requireActive = () => { if (expired) authorityAfterWrite(); };
  const invoke = vi.fn<DeviceLinkClient['invoke']>(async (_peer, payload, _timeout, options) => {
    expect(payload.args?.[0]).toMatchObject({ op: 'open' });
    options?.beforeDispatch?.();
    options?.onRequestWritten?.();
    expired = true;
    options?.beforeDispatch?.();
    return { ok: true, result: {} };
  });
  const remoteBackgroundInvoke = loadBackgroundInvoke({ getReceivedShares: () => [receivedShare], client: { invoke } });
  const client = new RemoteAgentRunClient(randomUUID(), {
    invoke: remoteAgentInvoker(sharePeer, remoteBackgroundInvoke),
    register: (run: RemoteAgentRunClient) => run.onData(Buffer.from('{"t":"started","handle":{"id":"replacement"}}\n'), false),
    unregister() {},
  } as unknown as RemoteAgentPoller, {
    onEvent() {}, onState() {}, onWs() {}, onClosed() {}, onRequest: async () => ({ type: 'callback', value: null }),
  }, randomUUID);
  await expect(client.open('claude-code', { sessionId: 'fixture' }, requireActive, undefined, true, {
    signal: new AbortController().signal,
    assertCurrent: assertBeforeWrite,
  })).resolves.toEqual({ id: 'replacement' });
  expect(assertBeforeWrite).toHaveBeenCalledOnce();
  expect(authorityAfterWrite).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
  client.abandon('fixture-complete');
});

const standbyCatalog = { providers: [{ id: 'shared', agents: ['codex'], routing: {}, source: 'user',
  models: { codex: [{ id: 'model', name: 'Model', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high', supportsFastMode: true }] } }] };

it.each([
  { code: 'ACCESS_REVOKED', differentRegion: false, mode: 'result' },
  { code: 'REMOTE_DISABLED', differentRegion: true, mode: 'result' },
  { code: 'IPC_ERROR', differentRegion: false, mode: 'result' },
  { code: 'ACCESS_REVOKED', differentRegion: false, mode: 'throw' },
  { code: 'REMOTE_DISABLED', differentRegion: true, mode: 'throw' },
] as const)('ends a shared run on the translated $code owner refusal ($mode, cross-region=$differentRegion)', async ({ code, differentRegion, mode }) => {
  vi.useFakeTimers();
  const invoke = vi.fn(async () => {
    const message = code === 'IPC_ERROR' ? '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] owner policy denied' : 'owner denied';
    if (mode === 'throw') throw new DeviceLinkError(code, message);
    return { ok: false, error: { code, message } };
  });
  const remoteBackgroundInvoke = loadBackgroundInvoke({
    getReceivedShares: () => [receivedShare], isProviderShareRefusal: () => true,
    PROVIDER_SHARE_UNAVAILABLE_MESSAGE: '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now',
    client: { invoke }, crossRegionInvoke: invoke, isCrossRegionProviderShareTarget: () => differentRegion,
  });
  const run = { runId: randomUUID(), onData: vi.fn(), onLost: vi.fn(), recoverAuthorization: vi.fn(async () => {}) };
  const poller = new RemoteAgentPoller(remoteAgentInvoker(sharePeer, remoteBackgroundInvoke));
  try {
    poller.register(run);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(run.onLost).toHaveBeenCalledExactlyOnceWith('read-failed', expect.objectContaining({
      message: expect.stringContaining('[REMOTE_AGENT_SHARE_UNAVAILABLE]'),
    }));
    expect(invoke).toHaveBeenCalledOnce();
    expect(run.recoverAuthorization).not.toHaveBeenCalled();
    expect(run.onData).not.toHaveBeenCalled();
    expect(poller.size).toBe(0);
    const catalog = remoteBackgroundInvoke(sharePeer, 'maker:get-capabilities', []);
    const message = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';
    if (mode === 'throw') await expect(catalog).rejects.toMatchObject({ code, message });
    else await expect(catalog).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message } });
    const controlled = { emptyPluginListOnShareRefusal: true };
    await expect(remoteBackgroundInvoke(sharePeer, PLUGIN_ENGINES_INVOKE.LIST, [], controlled))
      .resolves.toEqual({ ok: true, result: [] });
    const ordinary = remoteBackgroundInvoke(sharePeer, PLUGIN_ENGINES_INVOKE.LIST, []);
    if (mode === 'throw') await expect(ordinary).rejects.toMatchObject({ code, message });
    else await expect(ordinary).resolves.toEqual({ ok: false, error: { code: 'IPC_ERROR', message } });
  } finally {
    poller.unregister(run.runId);
    vi.useRealTimers();
  }
});

it.each(['result', 'throw', 'cross-region'])(
  'reads the authorized standby catalog after an online owner transport failure (%s)', async mode => {
    const failure = new DeviceLinkError('DEVICE_OFFLINE', 'unreachable');
    const invoke = vi.fn(async () => {
      if (mode !== 'result') throw failure;
      return { ok: false, error: { code: failure.code, message: failure.message } };
    });
    const read = vi.fn(async () => standbyCatalog);
    const remoteBackgroundInvoke = loadBackgroundInvoke({
      getReceivedShares: () => [receivedShare], readShareAvailabilityCatalog: read,
      client: { invoke }, crossRegionInvoke: invoke, isCrossRegionProviderShareTarget: () => mode === 'cross-region',
    });
    await expect(remoteBackgroundInvoke(sharePeer, 'maker:provider:list', [])).resolves.toEqual({ ok: true, result: standbyCatalog });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledExactlyOnceWith('share');
  },
);

it.each(['same-region', 'cross-region'])('reaches the standby instead of a warm owner snapshot (%s)', async region => {
  invalidateProviderMetadataContinuity();
  const marked = { ...standbyCatalog, providerContinuity: { stale: false, remainingMs: 60_000 } };
  const offline = new DeviceLinkError('DEVICE_OFFLINE', 'owner unreachable');
  const owner = vi.fn<(args: unknown[]) => Promise<InvokeResultPayload>>()
    .mockResolvedValueOnce({ ok: true, result: marked })
    .mockRejectedValue(offline);
  const standby = vi.fn(async () => standbyCatalog);
  const send = vi.fn((_peer: string, { args }: { args: unknown[] }) => owner(args));
  const crossRegionInvoke = (peer: string, channel: string, args: unknown[], _timeout: number,
    options?: { liveProviderMetadata?: true }) => options?.liveProviderMetadata
    ? owner(args)
    : invokeProviderMetadataContinuity(peer, channel, args, () => owner(args));
  const read = loadBackgroundInvoke({
    getReceivedShares: () => [receivedShare], invokeProviderMetadataContinuity, readShareAvailabilityCatalog: standby,
    client: { invoke: send }, crossRegionInvoke, isCrossRegionProviderShareTarget: () => region === 'cross-region',
  });
  try {
    await expect(read(sharePeer, 'maker:provider:list', [])).resolves.toMatchObject({ result: { providerContinuity: { stale: false } } });
    await expect(read(sharePeer, 'maker:agent:status', ['codex'])).rejects.toBe(offline);
    await expect(read(sharePeer, 'maker:provider:list', [])).resolves.toMatchObject({ result: { providerContinuity: { stale: false } } });
    expect(standby).not.toHaveBeenCalled();
    await expect(read(sharePeer, 'maker:provider:list', [LIVE_SHARE_CATALOG_REQUEST])).resolves.toEqual({ ok: true, result: standbyCatalog });
    expect(owner.mock.calls).toEqual([[[]], [['codex']], [[]]]);
    expect(standby).toHaveBeenCalledExactlyOnceWith('share');
  } finally {
    invalidateProviderMetadataContinuity();
  }
});

it.each(['maker:get-capabilities', 'maker:list-available-agents'])(
  'keeps the picker usable after its companion read fails (%s)', async channel => {
    const remoteBackgroundInvoke = loadBackgroundInvoke({
      getReceivedShares: () => [receivedShare], readShareAvailabilityCatalog: async () => standbyCatalog,
      client: { invoke: vi.fn(async () => { throw new DeviceLinkError('DEVICE_OFFLINE', 'unreachable'); }) },
    });
    const result = await remoteBackgroundInvoke(sharePeer, channel, channel === 'maker:get-capabilities' ? ['codex'] : []);
    if (channel === 'maker:list-available-agents') expect(result).toEqual({ ok: true, result: ['codex'] });
    else {
      expect(result).toMatchObject({ ok: true, result: {
        availableModels: [{ id: 'model', displayName: 'Model', efforts: ['high'], defaultEffort: 'high' }],
        permissionModes: [], hasFastMode: false,
      } });
      expect(result.result).not.toHaveProperty('supportsSessionAgentSwitch');
      expect(result.result).not.toHaveProperty('binaryReady');
      expect(result.result.availableModels[0].supportsFastMode).toBe(false);
    }
  },
);

it.each(['direct success', 'denied', 'unsupported standby', 'other channel', 'live probe', 'invalid agent', 'both fail'])(
  'preserves the direct outcome without manufacturing a catalog (%s)', async mode => {
    const result = mode === 'direct success' ? { ok: true, result: { providers: [] } }
      : { ok: false, error: { code: mode === 'denied' ? 'FORBIDDEN' : 'DEVICE_OFFLINE', message: 'unavailable' } };
    const read = vi.fn(async () => { throw new ServerApiError('NETWORK_ERROR', 0, 'standby unavailable'); });
    const remoteBackgroundInvoke = loadBackgroundInvoke({
      getReceivedShares: () => [{ ...receivedShare, standbyOnline: mode === 'unsupported standby' ? undefined : true }],
      readShareAvailabilityCatalog: read, client: { invoke: vi.fn(async () => result) },
    });
    await expect(remoteBackgroundInvoke(sharePeer,
      mode === 'other channel' ? 'maker:agent:status' : mode === 'invalid agent' ? 'maker:get-capabilities' : 'maker:provider:list',
      mode === 'invalid agent' ? ['unknown'] : [], mode === 'live probe' ? { liveProviderMetadata: true } : undefined))
      .resolves.toEqual(result);
    expect(read).toHaveBeenCalledTimes(mode === 'both fail' ? 1 : 0);
  },
);

it.each(['result', 'throw', 'offline'])(
  'preserves terminal standby errors and retires only denied access (%s)', async mode => {
    for (const [failure, denied] of [
      [new ServerApiError('UNAUTHORIZED', 401, 'unauthorized'), true],
      [new ServerApiError('HTTP_403', 403, 'forbidden'), true],
      [Object.assign(new Error('[PERMISSION_DENIED] Provider share request rejected'), { code: 'PERMISSION_DENIED' }), true],
      [new ServerApiError('NOT_FOUND', 404, 'no standby policy'), false],
      [new ProviderShareScopeChangedError(), false],
      [new Error('Invalid shared catalog'), false],
    ] as const) {
      const note = vi.fn();
      const read = vi.fn(async () => { throw failure; });
      const invoke = vi.fn(async () => {
        if (mode === 'throw') throw new DeviceLinkError('DEVICE_OFFLINE', 'unreachable');
        return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'unreachable' } };
      });
      const remoteBackgroundInvoke = loadBackgroundInvoke({
        getReceivedShares: () => [{ ...receivedShare, hostOnline: mode !== 'offline' }],
        readShareAvailabilityCatalog: read, noteProviderShareAccessFailure: note, client: { invoke },
      });
      await expect(remoteBackgroundInvoke(sharePeer, 'maker:provider:list', [])).rejects.toBe(failure);
      expect(read).toHaveBeenCalledExactlyOnceWith('share');
      expect(note.mock.calls).toEqual(denied ? [['share']] : []);
      expect(invoke).toHaveBeenCalledTimes(mode === 'offline' ? 0 : 1);
    }
  },
);

it.each(['account', 'late denial', 'permission', 'closed', 'cancelled', 'disabled'])(
  'rejects a late standby catalog after %s changes', async change => {
    let changed = false;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const read = vi.fn(async () => {
      await waiting;
      if (change === 'late denial') throw new ServerApiError('HTTP_403', 403, 'forbidden');
      return standbyCatalog;
    });
    const note = vi.fn();
    const remoteBackgroundInvoke = loadBackgroundInvoke({
      getReceivedShares: () => [receivedShare], readShareAvailabilityCatalog: read,
      client: { invoke: vi.fn(async () => { throw new DeviceLinkError('DEVICE_OFFLINE', 'unreachable'); }) },
      activeOwnerScopeKey: () => changed && (change === 'account' || change === 'late denial') ? 'other' : 'owner',
      noteProviderShareAccessFailure: note,
      providerShareAccessEpoch: () => Number(changed && change === 'permission'),
      getRemoteLinkCloseEpoch: () => Number(changed && change === 'closed'),
      assertRemoteControlTargetEnabled: () => { if (changed && change === 'disabled') throw new Error('disabled'); },
    });
    const pending = remoteBackgroundInvoke(sharePeer, 'maker:provider:list', [], {
      preSend: () => { if (changed && change === 'cancelled') throw new Error('cancelled'); },
    }).then((result: unknown) => result, (error: unknown) => error);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    changed = true;
    release();
    expect(await pending).toBeInstanceOf(Error);
    expect(note).not.toHaveBeenCalled();
  },
);

it.each(['host', providerShareHostPeer('share', 'host')])('sends a live recovery probe to %s without recursion or cached metadata', async target => {
  const invoke = vi.fn(async () => ({ ok: true, result: { providers: [] } }));
  const metadata = vi.fn(() => { throw new Error('live probe used metadata snapshot'); });
  const { remoteBackgroundInvoke } = loadAdapters({ client: { invoke }, invokeProviderMetadataContinuity: metadata });
  await expect(remoteBackgroundInvoke(target, 'maker:provider:list', [], { liveProviderMetadata: true }))
    .resolves.toMatchObject({ ok: true, result: { providers: [] } });
  expect(invoke).toHaveBeenCalledTimes(1); expect(metadata).not.toHaveBeenCalled();
});

it.each(['target resolution', 'link opening', 'online wait', 'reliable link recovery'])(
  'does not send an old account’s background request after account changes during %s', async (stage) => {
    let current = true;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const reached = vi.fn();
    const pause = async () => { reached(); await waiting; };
    const invoke = vi.fn<DeviceLinkClient['invoke']>(async (_peer, _payload, _timeout, options) => {
      options?.preSend?.();
      return { ok: true, result: null };
    });
    const remoteBackgroundInvoke = loadBackgroundInvoke({
      client: { invoke, isLinkReady: () => stage !== 'link opening', needsLinkRecovery: () => stage === 'reliable link recovery' },
      openRemoteLink: pause,
      ensureOnlineForRequest: stage === 'online wait' ? pause : async () => {},
      resolveRemoteAgentTargetWhenReady: async (id: string) => {
        if (stage === 'target resolution') await pause();
        return id;
      },
    });
    const changed = new Error('account changed');
    const pending = remoteBackgroundInvoke('host', 'provider-group:remote', [{ action: 'usage-part' }], {
      preSend: () => { if (!current) throw changed; },
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(reached).toHaveBeenCalledTimes(1));
    current = false;
    release();
    expect(await pending).toBe(changed);
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each(['caller cancelled', 'target disabled', 'link closed', 'still valid'])(
  'revalidates %s after the client queue and never reopens an explicitly closed link', async (change) => {
    let enabled = true;
    let current = true;
    const epochs = new Map<string, number>();
    const send = vi.fn();
    const reopen = vi.fn();
    let dispatch!: () => void;
    const invoke = vi.fn<DeviceLinkClient['invoke']>((_peer, _payload, _timeout, options) => new Promise((resolve, reject) => {
      dispatch = () => {
        try { options?.preSend?.(); send(); resolve({ ok: true, result: null }); }
        catch (error) { reject(error); }
      };
    }));
    const remoteInvoke = loadRemoteInvoke({
      assertRemoteControlTargetEnabled: () => { if (!enabled) throw new DeviceLinkError('REMOTE_DISABLED', 'disabled'); },
      openLinkCloseEpochs: epochs,
      client: { needsLinkRecovery: () => false, invoke },
      openRemoteLink: reopen,
    });
    const cancelled = new Error('caller cancelled');
    const pending = remoteInvoke('host', 'maker:send', [], {
      preSend: () => { if (!current) throw cancelled; },
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    if (change === 'caller cancelled') current = false;
    if (change === 'target disabled') enabled = false;
    if (change === 'link closed') epochs.set('host', 1);
    dispatch();
    const result = await pending;
    if (change === 'caller cancelled') expect(result).toBe(cancelled);
    if (change === 'target disabled') expect(result).toMatchObject({ code: 'REMOTE_DISABLED' });
    if (change === 'link closed') expect(result).toMatchObject({ code: 'LINK_NOT_OPEN' });
    if (change === 'still valid') expect(result).toEqual({ ok: true, result: null });
    expect(send).toHaveBeenCalledTimes(change === 'still valid' ? 1 : 0);
    expect(reopen).not.toHaveBeenCalled();
  },
);

it.each([false, true])('never reopens a link for late file cleanup (ready=%s)', async (ready) => {
  const online = vi.fn();
  const reopen = vi.fn();
  const invoke = vi.fn().mockRejectedValue(new DeviceLinkError('LINK_NOT_OPEN', 'closed'));
  const remoteInvoke = loadRemoteInvoke({
    ensureOnlineForRequest: online,
    client: { isLinkReady: () => ready, invoke },
    openRemoteLink: reopen,
  });
  await expect(remoteInvoke('host', FILE_PEER_CHANNEL, [{ action: 'close', connection: 'old' }]))
    .rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(invoke).toHaveBeenCalledTimes(ready ? 1 : 0);
  expect(online).not.toHaveBeenCalled();
  expect(reopen).not.toHaveBeenCalled();
});

it('rejects instead of throwing when a stored direct-connection invoke outlives its caller', async () => {
  let current = true;
  let stored!: PeerInvoke;
  const remoteInvoke = loadRemoteInvoke({
    client: {
      needsLinkRecovery: () => false,
      invoke: vi.fn<DeviceLinkClient['invoke']>(async (_peer, _payload, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: null };
      }),
    },
    tryPeerInvoke: async (_device: string, _channel: string, _args: unknown[], invoke: PeerInvoke) => {
      stored = invoke;
      return null;
    },
  });
  const stopped = new Error('DESKTOP_STOPPED');
  await remoteInvoke('host', 'remote-desktop', [], {
    preSend: () => { if (!current) throw stopped; },
  });
  current = false;
  let closing: Promise<unknown> | undefined;
  expect(() => { closing = stored('host', 'file-peer', [{ action: 'close' }]); }).not.toThrow();
  await expect(closing).rejects.toBe(stopped);
});

it.each(['ready', 'recover', 'cancel', 'close', 'disabled'])('handles relay recovery before sending new work: %s', async mode => {
  const epochs = new Map<string, number>();
  let current = true, enabled = true;
  const invoke = vi.fn(async () => ({ ok: true, result: null }));
  const reopen = vi.fn(async () => {
    if (mode === 'cancel') current = false;
    if (mode === 'close') epochs.set('host', 1);
    if (mode === 'disabled') enabled = false;
  });
  const remoteInvoke = loadRemoteInvoke({
    client: { invoke, needsLinkRecovery: () => mode !== 'ready' },
    openRemoteLink: reopen, openLinkCloseEpochs: epochs,
    assertRemoteControlTargetEnabled: () => { if (!enabled) throw new DeviceLinkError('REMOTE_DISABLED', 'disabled'); },
  });
  const pending = remoteInvoke('host', 'maker:send', [], { preSend: () => { if (!current) throw new Error('cancelled'); } });
  if (['ready', 'recover'].includes(mode)) {
    await expect(pending).resolves.toEqual({ ok: true, result: null });
    expect(invoke).toHaveBeenCalledOnce();
  } else {
    await expect(pending).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  }
  expect(reopen).toHaveBeenCalledTimes(mode === 'ready' ? 0 : 1);
});

it.each(['first-listing', 'recovery', 'unsubscribed', 'closed', 'closed and disabled'])('replays only a still-owned listing subscription: %s', async mode => {
  const declaration = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'remoteSubscribe')!;
  const code = ts.transpileModule(declaration.getText(source).replace(/^export /, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let topics = ['sessions'];
  const epochs = new Map<string, number>();
  const invoke = vi.fn(async () => ({ ok: true, result: null }));
  const reopen = vi.fn(async () => {
    if (mode === 'unsubscribed') topics = [];
    if (mode.startsWith('closed')) epochs.set('host', 1);
  });
  const teardown = vi.fn();
  const deps = {
    DeviceLinkError, sharedTaskTopics: (_id: string, topics: string[]) => topics,
    activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
    isScopedPeer: () => false, acceptedHandshakeByPeer: new Map(), revokedByRemote: new Set<string>(),
    assertNotStandby: () => {}, assertRemoteControlTargetEnabled: () => {},
    assertRemoteControlTargetEnabledAfterReopen: () => {
      if (mode !== 'closed and disabled') return;
      teardown();
      throw new DeviceLinkError('REMOTE_DISABLED', 'disabled');
    },
    client: { invoke, isLinkReady: () => false, needsLinkRecovery: () => mode !== 'first-listing' },
    snapshotSubscriptions: () => [{ deviceId: 'host', topics }],
    openLinkCloseEpochs: epochs, ensureOnlineForRequest: async () => {},
    daemonOutboundLinks: new Set<string>(),
    getActiveRemoteDaemonBridge: () => null,
    isDelegatedToLiveDaemon: () => false,
    invokeOutboundViaRemoteDaemon: async () => ({ ok: true, result: null }),
    requiresSessionLink: () => false, openRemoteLink: reopen,
    responsivenessTracker: null, DL_SUBSCRIBE_CHANNEL: 'device-link:subscribe',
    deviceName: () => 'test', CONTROLLER_CAPABILITIES: [],
  };
  const subscribe = new Function(...Object.keys(deps), code + '; return remoteSubscribe;')(...Object.values(deps));
  const pending = subscribe('host', ['sessions']);
  if (mode.startsWith('closed')) await expect(pending).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  else await expect(pending).resolves.toEqual({ ok: true, result: null });
  expect(invoke).toHaveBeenCalledTimes(['first-listing', 'recovery'].includes(mode) ? 1 : 0);
  expect(reopen).toHaveBeenCalledTimes(mode === 'first-listing' ? 0 : 1);
  expect(teardown).not.toHaveBeenCalled();
});


it.each(['closed', 'ready', 'delegated'] as const)('only retries on an existing embedded link (%s)', async state => {
  const wait = vi.fn();
  const open = vi.fn();
  const invoke = vi.fn(async () => ({ ok: true, result: 'sent' }));
  const daemonInvoke = vi.fn();
  const run = loadBackgroundInvoke({
    ensureOnlineForRequest: wait, openRemoteLink: open,
    isDelegatedToLiveDaemon: () => state === 'delegated',
    invokeOutboundViaRemoteDaemon: daemonInvoke,
    client: { invoke, isLinkReady: () => state !== 'closed', needsLinkRecovery: () => state === 'closed' },
  });
  const signal = new AbortController().signal;
  const result = run('host', 'maker:remote-agent:v1', [{ op: 'call', method: 'setModel' }], { cancelBeforeWrite: signal });
  if (state === 'ready') {
    await expect(result).resolves.toMatchObject({ result: 'sent' });
    expect(invoke).toHaveBeenCalledWith('host', expect.anything(), undefined, expect.objectContaining({ cancelBeforeWrite: signal }));
  } else {
    await expect(result).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(invoke).not.toHaveBeenCalled();
  }
  expect(daemonInvoke).not.toHaveBeenCalled();
  expect(wait).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it.each([
  ['initial', true],
  ['initial', false],
  ['recovery', true],
  ['recovery', false],
] as const)(
  'rechecks preSend inside openRemoteLink after online wait (%s, revoked=%s)',
  async (phase, revoked) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink', 'notifyRemoteLinkClosed',
      ].includes(node.name?.text ?? ''));
    const withOpenLinkCode = ts.transpileModule(
      withOpenLinkDecls.map(node => node.getText(source).replace(/^export /, '')).join('\n'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;

    let authorized = true;
    let firstInvoke = true;
    const enteredOpenWait = Promise.withResolvers<void>();
    const releaseOpenWait = Promise.withResolvers<void>();
    const openLink = vi.fn(async () => ({ ok: true }));
    const invoke = vi.fn(async (_peer: string, _payload: unknown, _timeout: unknown, options?: { preSend?: () => void }) => {
      options?.preSend?.();
      if (phase === 'recovery' && firstInvoke) {
        firstInvoke = false;
        throw new DeviceLinkError('LINK_NOT_OPEN', 'closed');
      }
      return { ok: true, result: { providers: [] } };
    });

    const epochs = new Map<string, number>();
    let onlineWaitCount = 0;
    const dependencies = {
      DeviceLinkError, ServerApiError, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, isWebTunnelLinkInvoke, ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink,
      parseProviderSharePeer, providerShareHostPeer, logicalPoolShare, receivedHostPeer,
      parseProviderShareAgentDeviceId: () => null,
      findReceivedShareForExecution: () => null,
      activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
      getRemoteLinkCloseEpoch: (id: string) => epochs.get(id) ?? 0,
      invokeProviderMetadataContinuity: (_target: string, _channel: string, _args: unknown[], read: () => unknown) => read(),
      resolveRemoteAgentTargetWhenReady: async (id: string) => id,
      assertBackgroundLinkAccepted: () => {}, snapshotSubscriptions: () => [],
      getReceivedShares: () => [], isCrossRegionProviderShareTarget: () => false,
      providerShareAccessEpoch: () => 0, isTemporaryProviderMetadataFailure, isShareAvailabilityRead, projectShareAvailabilityRead,
      isProviderShareRefusal: () => false, noteProviderShareAccessFailure: vi.fn(),
      PROVIDER_SHARE_UNAVAILABLE_MESSAGE: 'unavailable',
      assertNotStandby: () => {},
      assertRemoteControlTargetEnabled: () => {},
      openLinkCloseEpochs: epochs,
      daemonOutboundLinks: new Set<string>(),
      isDelegatedToLiveDaemon: () => false,
      invokeOutboundViaRemoteDaemon: async () => ({ ok: true, result: [] }),
      openOutboundLinkViaRemoteDaemon: async () => ({ appVersion: '1', allowlistHash: 'h' }),
      closeOutboundLinkViaRemoteDaemon: () => {},
      isDeviceSharePeer, DEVICE_SHARE_RELAY_CAPABILITY,
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      acceptedHandshakeByPeer: new Map(), revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
      refreshRemoteStatus: vi.fn(), broadcast: vi.fn(), DEVICE_LINK_PUSH,
      ensureOnlineForRequest: async () => {
        onlineWaitCount += 1;
        const isOpenLinkWait = phase === 'initial' ? onlineWaitCount === 1 : onlineWaitCount === 2;
        if (isOpenLinkWait) {
          enteredOpenWait.resolve();
          await releaseOpenWait.promise;
        }
      },
      isScopedPeer: () => false,
      tryPeerInvoke: async () => null,
      resolveRemoteInvokeTimeoutMs: () => undefined,
      canUpgradeLinkedShareBackgroundLink: () => false,
      linkOpenCapabilities: () => [],
      deviceName: () => 'test',
      app: { getVersion: () => '1.0.0' },
      CONTROLLER_CAPABILITIES: [],
      OPEN_LINK_OBSERVATION_CHANNEL: 'open-link',
      responsivenessTracker: null,
      client: {
        openLink,
        invoke,
        closeLink: vi.fn(),
        isLinkReady: () => phase !== 'initial',
        needsLinkRecovery: () => false,
      },
    };
    const { remoteBackgroundInvoke } = new Function(
      ...Object.keys(dependencies),
      withOpenLinkCode + '; return { remoteBackgroundInvoke };',
    )(...Object.values(dependencies)) as {
      remoteBackgroundInvoke: (
        deviceId: string,
        channel: string,
        args: unknown[],
        options?: { preSend?: () => void },
      ) => Promise<unknown>;
    };

    const pending = remoteBackgroundInvoke('peer-b', 'maker:provider:list', [], {
      preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
    });

    await enteredOpenWait.promise;
    if (revoked) authorized = false;
    releaseOpenWait.resolve();

    if (revoked) {
      await expect(pending).rejects.toThrow('PLUGIN_REVOKED');
      expect(openLink).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledTimes(phase === 'initial' ? 0 : 1);
    } else {
      await expect(pending).resolves.toEqual({ ok: true, result: { providers: [] } });
      expect(openLink).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledTimes(phase === 'initial' ? 1 : 2);
    }
  },
);

it.each(['revoked', 'closed', 'valid'] as const)(
  'enforces preSend and closeEpoch across real routeSessionPeers sessionWait (%s)',
  async (outcome) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink', 'notifyRemoteLinkClosed',
      ].includes(node.name?.text ?? ''));
    const withOpenLinkCode = ts.transpileModule(
      withOpenLinkDecls.map(node => node.getText(source).replace(/^export /, '')).join('\n'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;

    const enteredSessionWait = Promise.withResolvers<void>();
    const releaseSessionWait = Promise.withResolvers<void>();
    let linkReady = false;
    const targetOpenLink = vi.fn(async (_dst: string, _payload: unknown, _timeout?: number, opts?: { preSend?: () => void }) => {
      opts?.preSend?.();
      linkReady = true;
      return { appVersion: '1', allowlistHash: 'h' };
    });
    const targetInvoke = vi.fn(async (_dst: string, _payload: unknown, _timeout?: number, opts?: { preSend?: () => void }) => {
      opts?.preSend?.();
      return { ok: true as const, result: { providers: [] } };
    });
    const sessionOpenLink = vi.fn(async (_dst: string, _payload: unknown, _timeout?: number, opts?: { preSend?: () => void }) => {
      opts?.preSend?.();
      linkReady = true;
      return { appVersion: '1', allowlistHash: 'h' };
    });

    const fakeTarget = {
      openLink: targetOpenLink,
      closeLink: vi.fn(),
      invoke: targetInvoke,
      isLinkReady: () => linkReady,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: () => false,
      isOutboundExplicitlyClosed: () => false,
      getPeerLinkGeneration: () => 1,
      getReliableSendQueueDepth: () => 0,
      hasReliableSendProgress: () => true,
      canSendPush: () => false,
      sendLinkAccept: vi.fn(),
      sendInvokeResult: vi.fn(),
      sendPush: vi.fn(),
      onFrame: () => () => {},
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: () => () => {},
      onPresenceChanged: () => () => {},
      noteRemoteControlDisabled: vi.fn(),
      noteRemoteControlEnabled: vi.fn(),
      getPeerLinkSnapshots: () => [],
      start: vi.fn(),
      stop: vi.fn(),
      connectionFor: () => fakeTarget,
      crossAccountConnection: () => fakeTarget,
    } as unknown as DeviceLinkClient;

    const fakeLinks = {
      ownsOutbound: () => false,
      ownsInbound: () => false,
      knowsOutbound: () => false,
      ownsGeneration: () => false,
      ownsLinkOpen: () => false,
      ownsRequest: () => false,
      available: () => false,
      involves: () => true,
      sessionStreamId: () => undefined,
      sessionWait: () => {
        enteredSessionWait.resolve();
        return releaseSessionWait.promise;
      },
      openLink: sessionOpenLink,
      closeLink: vi.fn(),
      invoke: vi.fn(),
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: () => false,
      isOutboundExplicitlyClosed: () => false,
      getPeerLinkGeneration: () => 0,
      getReliableSendQueueDepth: () => 0,
      hasReliableSendProgress: () => true,
      canSendPush: () => false,
      sendLinkAccept: vi.fn(),
      sendInvokeResult: vi.fn(),
      sendPush: vi.fn(),
      noteDeviceLinkLink: vi.fn(),
      noteRemoteControlDisabled: vi.fn(),
      noteRemoteControlEnabled: vi.fn(),
      getPeerLinkSnapshots: () => [],
      onFrame: () => () => {},
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: () => () => {},
      stop: vi.fn(),
    } as unknown as AgentNetSessionLinks;

    const routed = routeSessionPeers(fakeTarget, fakeLinks);
    const epochs = new Map<string, number>();
    let authorized = true;
    const dependencies = {
      DeviceLinkError, ServerApiError, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, isWebTunnelLinkInvoke, ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink,
      parseProviderSharePeer, providerShareHostPeer, logicalPoolShare, receivedHostPeer,
      parseProviderShareAgentDeviceId: () => null,
      findReceivedShareForExecution: () => null,
      activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
      getRemoteLinkCloseEpoch: (id: string) => epochs.get(id) ?? 0,
      invokeProviderMetadataContinuity: (_target: string, _channel: string, _args: unknown[], read: () => unknown) => read(),
      resolveRemoteAgentTargetWhenReady: async (id: string) => id,
      assertBackgroundLinkAccepted: () => {}, snapshotSubscriptions: () => [],
      getReceivedShares: () => [], isCrossRegionProviderShareTarget: () => false,
      providerShareAccessEpoch: () => 0, isTemporaryProviderMetadataFailure, isShareAvailabilityRead, projectShareAvailabilityRead,
      isProviderShareRefusal: () => false, noteProviderShareAccessFailure: vi.fn(),
      PROVIDER_SHARE_UNAVAILABLE_MESSAGE: 'unavailable',
      assertNotStandby: () => {},
      assertRemoteControlTargetEnabled: () => {},
      openLinkCloseEpochs: epochs,
      daemonOutboundLinks: new Set<string>(),
      isDelegatedToLiveDaemon: () => false,
      invokeOutboundViaRemoteDaemon: async () => ({ ok: true, result: [] }),
      openOutboundLinkViaRemoteDaemon: async () => ({ appVersion: '1', allowlistHash: 'h' }),
      closeOutboundLinkViaRemoteDaemon: () => {},
      isDeviceSharePeer, DEVICE_SHARE_RELAY_CAPABILITY,
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      acceptedHandshakeByPeer: new Map(), revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
      refreshRemoteStatus: vi.fn(), broadcast: vi.fn(), DEVICE_LINK_PUSH,
      ensureOnlineForRequest: async () => {},
      isScopedPeer: () => false,
      tryPeerInvoke: async () => null,
      resolveRemoteInvokeTimeoutMs: () => undefined,
      canUpgradeLinkedShareBackgroundLink: () => false,
      linkOpenCapabilities: () => [],
      deviceName: () => 'test',
      app: { getVersion: () => '1.0.0' },
      CONTROLLER_CAPABILITIES: [],
      OPEN_LINK_OBSERVATION_CHANNEL: 'open-link',
      responsivenessTracker: null,
      client: routed,
    };

    const { remoteBackgroundInvoke, closeRemoteLink } = new Function(
      ...Object.keys(dependencies),
      withOpenLinkCode + '; return { remoteBackgroundInvoke, closeRemoteLink };',
    )(...Object.values(dependencies)) as {
      remoteBackgroundInvoke: (
        deviceId: string,
        channel: string,
        args: unknown[],
        options?: { preSend?: () => void },
      ) => Promise<unknown>;
      closeRemoteLink: (deviceId: string) => void;
    };

    const pending = remoteBackgroundInvoke('peer-b', 'maker:provider:list', [], {
      preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
    });

    await enteredSessionWait.promise;
    if (outcome === 'revoked') authorized = false;
    if (outcome === 'closed') closeRemoteLink('peer-b');
    releaseSessionWait.resolve();

    if (outcome === 'valid') {
      await expect(pending).resolves.toEqual({ ok: true, result: { providers: [] } });
      expect(targetOpenLink).toHaveBeenCalledTimes(1);
      expect(targetInvoke).toHaveBeenCalledTimes(1);
    } else {
      await expect(pending).rejects.toThrow(outcome === 'revoked' ? 'PLUGIN_REVOKED' : 'link closed');
      expect(sessionOpenLink).not.toHaveBeenCalled();
      expect(targetOpenLink).not.toHaveBeenCalled();
      expect(targetInvoke).not.toHaveBeenCalled();
    }
  },
);

it.each(['both-valid', 'first-revoked', 'both-revoked'] as const)(
  'shares one in-flight handshake across parallel cold-link directory reads (%s)',
  async (scenario) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink', 'notifyRemoteLinkClosed',
      ].includes(node.name?.text ?? ''));
    const withOpenLinkCode = ts.transpileModule(
      withOpenLinkDecls.map(node => node.getText(source).replace(/^export /, '')).join('\n'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;

    const enteredOnlineWait = Promise.withResolvers<void>();
    const releaseOnlineWait = Promise.withResolvers<void>();
    let linkReady = false;
    const openLink = vi.fn(async (_dst: string, _payload: unknown, _timeout?: number, opts?: { preSend?: () => void }) => {
      opts?.preSend?.();
      linkReady = true;
      return { appVersion: '1', allowlistHash: 'h' };
    });
    const invokedChannels: string[] = [];
    const invoke = vi.fn(async (_dst: string, payload: { channel: string }, _timeout?: number, opts?: { preSend?: () => void }) => {
      opts?.preSend?.();
      invokedChannels.push(payload.channel);
      return { ok: true as const, result: { channel: payload.channel } };
    });

    const epochs = new Map<string, number>();
    let waitCalls = 0;
    const dependencies = {
      DeviceLinkError, ServerApiError, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, isWebTunnelLinkInvoke, ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink,
      parseProviderSharePeer, providerShareHostPeer, logicalPoolShare, receivedHostPeer,
      parseProviderShareAgentDeviceId: () => null,
      findReceivedShareForExecution: () => null,
      activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
      getRemoteLinkCloseEpoch: (id: string) => epochs.get(id) ?? 0,
      invokeProviderMetadataContinuity: (_target: string, _channel: string, _args: unknown[], read: () => unknown) => read(),
      resolveRemoteAgentTargetWhenReady: async (id: string) => id,
      assertBackgroundLinkAccepted: () => {}, snapshotSubscriptions: () => [],
      getReceivedShares: () => [], isCrossRegionProviderShareTarget: () => false,
      providerShareAccessEpoch: () => 0, isTemporaryProviderMetadataFailure, isShareAvailabilityRead, projectShareAvailabilityRead,
      isProviderShareRefusal: () => false, noteProviderShareAccessFailure: vi.fn(),
      PROVIDER_SHARE_UNAVAILABLE_MESSAGE: 'unavailable',
      assertNotStandby: () => {},
      assertRemoteControlTargetEnabled: () => {},
      openLinkCloseEpochs: epochs,
      daemonOutboundLinks: new Set<string>(),
      isDelegatedToLiveDaemon: () => false,
      invokeOutboundViaRemoteDaemon: async () => ({ ok: true, result: [] }),
      openOutboundLinkViaRemoteDaemon: async () => ({ appVersion: '1', allowlistHash: 'h' }),
      closeOutboundLinkViaRemoteDaemon: () => {},
      isDeviceSharePeer, DEVICE_SHARE_RELAY_CAPABILITY,
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      acceptedHandshakeByPeer: new Map(), revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
      refreshRemoteStatus: vi.fn(), broadcast: vi.fn(), DEVICE_LINK_PUSH,
      ensureOnlineForRequest: async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          enteredOnlineWait.resolve();
          await releaseOnlineWait.promise;
        }
      },
      isScopedPeer: () => false,
      tryPeerInvoke: async () => null,
      resolveRemoteInvokeTimeoutMs: () => undefined,
      canUpgradeLinkedShareBackgroundLink: () => false,
      linkOpenCapabilities: () => [],
      deviceName: () => 'test',
      app: { getVersion: () => '1.0.0' },
      CONTROLLER_CAPABILITIES: [],
      OPEN_LINK_OBSERVATION_CHANNEL: 'open-link',
      responsivenessTracker: null,
      client: {
        openLink,
        invoke,
        closeLink: vi.fn(),
        isLinkReady: () => linkReady,
        needsLinkRecovery: () => false,
      },
    };

    const { remoteBackgroundInvoke } = new Function(
      ...Object.keys(dependencies),
      withOpenLinkCode + '; return { remoteBackgroundInvoke };',
    )(...Object.values(dependencies)) as {
      remoteBackgroundInvoke: (
        deviceId: string,
        channel: string,
        args: unknown[],
        options?: { preSend?: () => void },
      ) => Promise<unknown>;
    };

    let auth1 = true;
    let auth2 = true;
    const call1 = remoteBackgroundInvoke('peer-b', 'maker:provider:list', [], {
      preSend: () => { if (!auth1) throw new Error('CALLER_1_REVOKED'); },
    });
    const call2 = remoteBackgroundInvoke('peer-b', 'maker:plugin-engines:list', [], {
      preSend: () => { if (!auth2) throw new Error('CALLER_2_REVOKED'); },
    });

    await enteredOnlineWait.promise;
    if (scenario === 'first-revoked') auth1 = false;
    if (scenario === 'both-revoked') {
      auth1 = false;
      auth2 = false;
    }
    releaseOnlineWait.resolve();

    if (scenario === 'both-valid') {
      await expect(Promise.all([call1, call2])).resolves.toEqual([
        { ok: true, result: { channel: 'maker:provider:list' } },
        { ok: true, result: { channel: 'maker:plugin-engines:list' } },
      ]);
      expect(openLink).toHaveBeenCalledTimes(1);
      expect(invokedChannels.sort()).toEqual(['maker:plugin-engines:list', 'maker:provider:list']);
    } else if (scenario === 'first-revoked') {
      const [res1, res2] = await Promise.allSettled([call1, call2]);
      expect(res1.status).toBe('rejected');
      expect((res1 as PromiseRejectedResult).reason).toMatchObject({ message: 'CALLER_1_REVOKED' });
      expect(res2).toEqual({ status: 'fulfilled', value: { ok: true, result: { channel: 'maker:plugin-engines:list' } } });
      expect(openLink).toHaveBeenCalledTimes(1);
      expect(invokedChannels).toEqual(['maker:plugin-engines:list']);
    } else {
      const [res1, res2] = await Promise.allSettled([call1, call2]);
      expect(res1.status).toBe('rejected');
      expect(res2.status).toBe('rejected');
      expect(openLink).not.toHaveBeenCalled();
      expect(invokedChannels).toEqual([]);
    }
  },
);

it.each(['open-revoked', 'invoke-revoked', 'valid'] as const)(
  'forwards preSend through delegated remote-daemon openOutboundLink and invokeOutbound (%s)',
  async (scenario) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink', 'notifyRemoteLinkClosed',
      ].includes(node.name?.text ?? ''));
    const withOpenLinkCode = ts.transpileModule(
      withOpenLinkDecls.map(node => node.getText(source).replace(/^export /, '')).join('\n'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;

    let authorized = true;
    const daemonOpenLink = vi.fn(async (_dst: string, _payload: unknown, _timeout?: number, opts?: { preSend?: () => void }) => {
      expect(typeof opts?.preSend).toBe('function');
      if (scenario === 'open-revoked') authorized = false;
      opts?.preSend?.();
      return { appVersion: '1', allowlistHash: 'h' };
    });
    const daemonInvoke = vi.fn(async (_dst: string, _payload: unknown, _timeout?: number, opts?: { preSend?: () => void }) => {
      expect(typeof opts?.preSend).toBe('function');
      if (scenario === 'invoke-revoked') authorized = false;
      opts?.preSend?.();
      return { ok: true as const, result: { providers: [] } };
    });

    const epochs = new Map<string, number>();
    const dependencies = {
      DeviceLinkError, ServerApiError, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, isBestEffortTeardownInvoke, isSshTunnelOpenInvoke, isWebTunnelLinkInvoke, ensureInvokeLinkReady, invokeWithClosedLinkRecovery, isCompanionLiveRead, isMemberLinkInvoke, recoverCompanionRead, recoverMemberInboundLink,
      parseProviderSharePeer, providerShareHostPeer, logicalPoolShare, receivedHostPeer,
      parseProviderShareAgentDeviceId: () => null,
      findReceivedShareForExecution: () => null,
      activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
      getRemoteLinkCloseEpoch: (id: string) => epochs.get(id) ?? 0,
      invokeProviderMetadataContinuity: (_target: string, _channel: string, _args: unknown[], read: () => unknown) => read(),
      resolveRemoteAgentTargetWhenReady: async (id: string) => id,
      assertBackgroundLinkAccepted: () => {}, snapshotSubscriptions: () => [],
      getReceivedShares: () => [], isCrossRegionProviderShareTarget: () => false,
      providerShareAccessEpoch: () => 0, isTemporaryProviderMetadataFailure, isShareAvailabilityRead, projectShareAvailabilityRead,
      isProviderShareRefusal: () => false, noteProviderShareAccessFailure: vi.fn(),
      PROVIDER_SHARE_UNAVAILABLE_MESSAGE: 'unavailable',
      assertNotStandby: () => {},
      assertRemoteControlTargetEnabled: () => {},
      openLinkCloseEpochs: epochs,
      daemonOutboundLinks: new Set<string>(),
      isDelegatedToLiveDaemon: () => true,
      getActiveRemoteDaemonBridge: () => null,
      openOutboundLinkViaRemoteDaemon: daemonOpenLink,
      invokeOutboundViaRemoteDaemon: daemonInvoke,
      closeOutboundLinkViaRemoteDaemon: () => {},
      isDeviceSharePeer, DEVICE_SHARE_RELAY_CAPABILITY,
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      acceptedHandshakeByPeer: new Map(), revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
      refreshRemoteStatus: vi.fn(), broadcast: vi.fn(), DEVICE_LINK_PUSH,
      ensureOnlineForRequest: async () => {},
      isScopedPeer: () => false,
      tryPeerInvoke: async () => null,
      resolveRemoteInvokeTimeoutMs: () => undefined,
      canUpgradeLinkedShareBackgroundLink: () => false,
      linkOpenCapabilities: () => [],
      deviceName: () => 'test',
      app: { getVersion: () => '1.0.0' },
      CONTROLLER_CAPABILITIES: [],
      OPEN_LINK_OBSERVATION_CHANNEL: 'open-link',
      responsivenessTracker: null,
      client: null,
    };

    const { remoteBackgroundInvoke } = new Function(
      ...Object.keys(dependencies),
      withOpenLinkCode + '; return { remoteBackgroundInvoke };',
    )(...Object.values(dependencies)) as {
      remoteBackgroundInvoke: (
        deviceId: string,
        channel: string,
        args: unknown[],
        options?: { preSend?: () => void },
      ) => Promise<unknown>;
    };

    const call = remoteBackgroundInvoke('peer-daemon', 'maker:provider:list', [], {
      preSend: () => { if (!authorized) throw new Error('PLUGIN_REVOKED'); },
    });

    if (scenario === 'valid') {
      await expect(call).resolves.toEqual({ ok: true, result: { providers: [] } });
      expect(daemonOpenLink).toHaveBeenCalledTimes(1);
      expect(daemonInvoke).toHaveBeenCalledTimes(1);
    } else if (scenario === 'open-revoked') {
      await expect(call).rejects.toThrow('PLUGIN_REVOKED');
      expect(daemonOpenLink).toHaveBeenCalledTimes(1);
      expect(daemonInvoke).not.toHaveBeenCalled();
    } else {
      await expect(call).rejects.toThrow('PLUGIN_REVOKED');
      expect(daemonOpenLink).toHaveBeenCalledTimes(1);
      expect(daemonInvoke).toHaveBeenCalledTimes(1);
    }
  },
);

it('refuses to reopen a closed link for remote voice call end cleanup', async () => {
  const openRemoteLink = vi.fn();
  const invoke = vi.fn();
  const remoteInvoke = loadRemoteInvoke({
    openRemoteLink,
    client: {
      isLinkReady: () => false,
      needsLinkRecovery: () => true,
      invoke,
    },
  });

  await expect(
    remoteInvoke('peer-voice', DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId: 'call-1' }]),
  ).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(openRemoteLink).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  { label: 'direct not ready', delegated: false, daemonLinked: false, ready: false, needsRecovery: false, invokes: 0 },
  { label: 'direct needs recovery', delegated: false, daemonLinked: false, ready: true, needsRecovery: true, invokes: 0 },
  { label: 'direct ready link closes mid-send', delegated: false, daemonLinked: false, ready: true, needsRecovery: false, invokes: 1 },
  { label: 'daemon not linked', delegated: true, daemonLinked: false, ready: false, needsRecovery: false, invokes: 0 },
  { label: 'daemon linked closes mid-send', delegated: true, daemonLinked: true, ready: false, needsRecovery: false, invokes: 1 },
])('never reopens a closed link for SSH tunnel close cleanup ($label)', async ({ delegated, daemonLinked, ready, needsRecovery, invokes }) => {
  const online = vi.fn();
  const reopen = vi.fn();
  const directInvoke = vi.fn().mockRejectedValue(new DeviceLinkError('LINK_NOT_OPEN', 'closed'));
  const daemonInvoke = vi.fn().mockRejectedValue(new DeviceLinkError('LINK_NOT_OPEN', 'closed'));
  const remoteInvoke = loadRemoteInvoke({
    ensureOnlineForRequest: online,
    openRemoteLink: reopen,
    isDelegatedToLiveDaemon: () => delegated,
    daemonOutboundLinks: daemonLinked ? new Set(['host']) : new Set<string>(),
    invokeOutboundViaRemoteDaemon: daemonInvoke,
    client: {
      isLinkReady: () => ready,
      needsLinkRecovery: () => needsRecovery,
      invoke: directInvoke,
    },
  });

  await expect(
    remoteInvoke('host', SSH_TUNNEL_CHANNEL, [{ action: 'close', tunnelId: 'tunnel_0123456789abcdef' }], { noResultCache: true }),
  ).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(online).not.toHaveBeenCalled();
  expect(reopen).not.toHaveBeenCalled();
  expect(delegated ? daemonInvoke : directInvoke).toHaveBeenCalledTimes(invokes);
  expect(delegated ? directInvoke : daemonInvoke).not.toHaveBeenCalled();
});

it('still rejects late remote-terminal close without reopening when link needs recovery', async () => {
  const reopen = vi.fn();
  const invoke = vi.fn();
  const remoteInvoke = loadRemoteInvoke({
    openRemoteLink: reopen,
    client: { isLinkReady: () => true, needsLinkRecovery: () => true, invoke },
  });

  await expect(
    remoteInvoke('host', DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'close', sessionId: 'term-1' }]),
  ).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(reopen).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it.each(['unlinked', 'ready', 'no listing', 'scoped', 'other invoke', 'closed during open'])(
  'prepares the sessions push path before a manual unread mark: %s',
  async mode => {
    const epochs = new Map<string, number>();
    let ready = mode === 'ready';
    const openRemoteLink = vi.fn(async () => {
      await Promise.resolve();
      if (mode === 'closed during open') epochs.set('host', 1);
      ready = true;
    });
    const readyAtSend: boolean[] = [];
    const invoke = async () => {
      readyAtSend.push(ready);
      return { ok: true, result: null };
    };
    const subscriptions = [
      { deviceId: 'host', topics: mode === 'no listing' ? ['session:s1'] : ['sessions'] },
      { deviceId: 'other', topics: ['sessions'] },
    ];
    const remoteInvoke = loadRemoteInvoke({
      openRemoteLink, openLinkCloseEpochs: epochs,
      isScopedPeer: () => mode === 'scoped',
      snapshotSubscriptions: (peer?: string) => subscriptions.filter(ref => !peer || ref.deviceId === peer),
      client: { isLinkReady: () => ready, invoke },
    });
    const channel = mode === 'other invoke' ? 'maker:send' : 'notification:mark-session-unread';
    const pending = remoteInvoke('host', channel, ['s1']);
    if (mode === 'closed during open') {
      await expect(pending).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      expect(readyAtSend).toEqual([]);
      return;
    }
    await expect(pending).resolves.toEqual({ ok: true, result: null });
    expect(readyAtSend).toEqual([mode === 'unlinked' || mode === 'ready']);
    expect(openRemoteLink).toHaveBeenCalledTimes(mode === 'unlinked' ? 1 : 0);
  },
);

it('opens a control link before a web page is authorized', async () => {
  let ready = false;
  const openRemoteLink = vi.fn(async () => { ready = true; });
  const reply = { ok: true as const, result: { grantId: 'grant_0123456789abcdef0' } };
  const remoteInvoke = loadRemoteInvoke({
    openRemoteLink,
    client: { isLinkReady: () => ready, needsLinkRecovery: () => false, invoke: vi.fn(async () => reply) },
  });
  await expect(
    remoteInvoke('host', WEB_TUNNEL_CHANNEL, [{ action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 5173 }], { noResultCache: true }),
  ).resolves.toEqual(reply);
  expect(openRemoteLink).toHaveBeenCalledTimes(1);
});
it('opens a control link before SSH tunnel open on an unowned session so subsequent tunnel close succeeds', async () => {
  let ready = false;
  const openRemoteLink = vi.fn(async () => { ready = true; });
  const invoke = vi.fn(async (_peer: string, payload: { args?: unknown[] }) => {
    const action = (payload.args?.[0] as { action?: string } | undefined)?.action;
    if (action === 'open') return { ok: true as const, result: { tunnelId: 'tunnel_0123456789abcdef' } };
    return { ok: true as const, result: { closed: true } };
  });
  const remoteInvoke = loadRemoteInvoke({
    openRemoteLink,
    client: {
      isLinkReady: () => ready,
      needsLinkRecovery: () => false,
      invoke,
    },
  });

  await expect(
    remoteInvoke('host', SSH_TUNNEL_CHANNEL, [{ action: 'open', tunnelId: 'tunnel_0123456789abcdef' }], { noResultCache: true }),
  ).resolves.toEqual({ ok: true, result: { tunnelId: 'tunnel_0123456789abcdef' } });
  expect(openRemoteLink).toHaveBeenCalledTimes(1);
  expect(ready).toBe(true);

  await expect(
    remoteInvoke('host', SSH_TUNNEL_CHANNEL, [{ action: 'close', tunnelId: 'tunnel_0123456789abcdef' }], { noResultCache: true }),
  ).resolves.toEqual({ ok: true, result: { closed: true } });
  expect(openRemoteLink).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('scrubs shared plugin engine labels and strips reportsUsage in remoteBackgroundInvoke without altering own-device reads', async () => {
  const rawEngine = {
    key: 'demo:eng~abcd1234',
    providerId: 'acp-plugin:demo:eng~abcd1234',
    ghostId: 'demo',
    harnessId: 'eng',
    name: 'Demo Engine · /home/alice smith/key',
    availability: { state: 'available' },
    models: [],
    permissionModes: [],
    defaultPermissionMode: 'default',
    reportsUsage: true,
    accountProviderOf: 'demo:eng',
    remoteUse: { supported: true, enabled: true, shareSupported: true },
  };
  const remoteBackgroundInvoke = loadBackgroundInvoke({
    getReceivedShares: () => [receivedShare],
    client: { invoke: async () => ({ ok: true, result: [rawEngine] }) },
  });
  const shared = await remoteBackgroundInvoke(sharePeer, PLUGIN_ENGINES_INVOKE.LIST, []);
  expect(shared).toMatchObject({
    ok: true,
    result: [{ providerId: 'acp-plugin:demo:eng~abcd1234', name: 'Demo Engine' }],
  });
  expect((shared.ok ? (shared.result as Array<Record<string, unknown>>)[0] : undefined)?.reportsUsage).toBeUndefined();

  const own = await remoteBackgroundInvoke('host', PLUGIN_ENGINES_INVOKE.LIST, []);
  expect(own).toMatchObject({
    ok: true,
    result: [{ name: 'Demo Engine · /home/alice smith/key', reportsUsage: true }],
  });
});

it.each(['direct', 'daemon'] as const)('forwards device-share and explicit requestTimeoutMs timeouts on the normal %s path', async (mode) => {
  const peer = deviceShareHostPeer('share-1', 'host-1');
  const directInvoke = vi.fn(async () => ({ ok: true as const, result: { ok: true } }));
  const daemonInvoke = vi.fn(async () => ({ ok: true as const, result: { ok: true } }));
  const remoteInvoke = loadRemoteInvoke({
    resolveRemoteInvokeTimeoutMs,
    isScopedPeer: (id: string) => isDeviceSharePeer(id),
    isDelegatedToLiveDaemon: () => mode === 'daemon',
    daemonOutboundLinks: new Set([peer, 'host-plain']),
    invokeOutboundViaRemoteDaemon: daemonInvoke,
    client: { isLinkReady: () => true, needsLinkRecovery: () => false, invoke: directInvoke },
  });
  const target = mode === 'daemon' ? daemonInvoke : directInvoke;

  await remoteInvoke(peer, DEVICE_SHARE_CHANNEL, [{ op: 'execute' }], { noResultCache: true });
  expect(target).toHaveBeenLastCalledWith(peer, { channel: DEVICE_SHARE_CHANNEL, args: [{ op: 'execute' }] }, 16 * 60_000, expect.any(Object));

  await remoteInvoke(peer, DEVICE_SHARE_CHANNEL, [{ op: 'prepare' }], { noResultCache: true });
  expect(target).toHaveBeenLastCalledWith(peer, { channel: DEVICE_SHARE_CHANNEL, args: [{ op: 'prepare' }] }, 120_000, expect.any(Object));

  await remoteInvoke(peer, DEVICE_SHARE_CHANNEL, [{ op: 'describe' }], { noResultCache: true });
  expect(target).toHaveBeenLastCalledWith(peer, { channel: DEVICE_SHARE_CHANNEL, args: [{ op: 'describe' }] }, 120_000, expect.any(Object));

  await remoteInvoke('host-plain', 'maker:list-active', [], { noResultCache: true, requestTimeoutMs: 42_000 });
  expect(target).toHaveBeenLastCalledWith('host-plain', { channel: 'maker:list-active', args: [] }, 42_000, expect.any(Object));

  await remoteInvoke('host-plain', 'maker:list-active', [], { noResultCache: true });
  expect(target).toHaveBeenLastCalledWith('host-plain', { channel: 'maker:list-active', args: [] }, undefined, expect.any(Object));

  await remoteInvoke('host-plain', 'maker:compact-session', ['s1'], { noResultCache: true });
  expect(target).toHaveBeenLastCalledWith('host-plain', { channel: 'maker:compact-session', args: ['s1'] }, 11 * 60_000, expect.any(Object));
});
