import { constants as fsConstants, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { DL_REMOTE_TERMINAL_CHANNEL, DeviceLinkError, FILE_PEER_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, ProviderShareScopeChangedError, parseProviderSharePeer, providerShareHostPeer, type DeviceLinkClient, type ResumableFileTransferRequest } from '@cindy/device-link';
import { routeSessionPeers, type AgentNetSessionLinks } from '@cindy/agent-net';
import { ServerApiError } from '../../serverApiClient';
import { ensureInvokeLinkReady, invokeWithClosedLinkRecovery } from '../linkRecovery';
import { RemoteAgentRunClient, RemoteAgentPoller, remoteAgentInvoker } from '../../remote-agent/controller/runClient';
import { isTemporaryProviderMetadataFailure } from '../providerMetadataContinuity';
import { isShareAvailabilityRead, projectShareAvailabilityRead } from '../providerShareAvailabilityModels';
import { createOrcaCatalogAuthority } from '../orcaCatalogAuthority.js';
import { createResumableFileTransferHost, createResumableFileTransferManager } from '../resumableFileTransferCore';

vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://example.invalid' }));

// Run the production adapter with only its host dependencies injected, without
// importing Electron startup. The shared-client tests cover actual queue admission.
const source = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const declarations = source.statements.filter((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && ['remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
    'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink', 'onRemoteLinkClosed'].includes(node.name?.text ?? ''));
const compiled = ts.transpileModule(declarations.map(node => node.getText(source).replace(/^export /, '')).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

type PeerInvoke = (peer: string, channel: string, args: unknown[]) => Promise<unknown>;

function loadAdapters(overrides: Record<string, unknown>) {
  const epochs = overrides.openLinkCloseEpochs as Map<string, number> ?? new Map<string, number>();
  const dependencies = {
    DeviceLinkError, ServerApiError, DL_REMOTE_TERMINAL_CHANNEL, FILE_PEER_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, ensureInvokeLinkReady, invokeWithClosedLinkRecovery,
    parseProviderSharePeer, providerShareHostPeer,
    parseProviderShareAgentDeviceId: (id: string) => id.startsWith('share:') ? id.slice(6) : null,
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
    isDelegatedToLiveDaemon: () => false,
    invokeOutboundViaRemoteDaemon: async () => ({ ok: true, result: [] }),
    closeOutboundLinkViaRemoteDaemon: () => {},
    orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
    remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
    openLinkInFlight: new Map(),
    invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
    linkedShareUpgrade: null,
    transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
    ensureOnlineForRequest: async () => {},
    isScopedPeer: () => false,
    tryPeerInvoke: async () => null,
    resolveRemoteInvokeTimeoutMs: () => undefined,
    canUpgradeLinkedShareBackgroundLink: () => false,
    openRemoteLink: vi.fn(),
    responsivenessTracker: null,
    ...overrides,
    client: { invoke: vi.fn(), closeLink: vi.fn(), isLinkReady: () => true, needsLinkRecovery: () => false, ...(overrides.client as object) },
  };
  return new Function(...Object.keys(dependencies), compiled + '; return { remoteInvoke, remoteBackgroundInvoke, closeRemoteLink, onRemoteLinkClosed };')(...Object.values(dependencies));
}

const loadRemoteInvoke = (overrides: Record<string, unknown>) => loadAdapters(overrides).remoteInvoke;
const loadBackgroundInvoke = (overrides: Record<string, unknown>) => loadAdapters(overrides).remoteBackgroundInvoke;

// Unit regression #11345: a shared target rechecks ownership after its RPC result.
// The real RunClient + background adapter must cancel an unsent input, but retain
// an accepted result after Stop/signal. Earlier queue tests missed this post-RPC
// adapter boundary. Only client admission and its acknowledgement are deferred.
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

// PR #10895 / unit: real closeRemoteLink must wake a hung startup after changing
// its epoch, without notifying other peers or retaining disposed subscriptions.
it('notifies only the explicitly closed peer after invalidating pending startup', () => {
  const epochs = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  const closeLink = vi.fn();
  const { closeRemoteLink, onRemoteLinkClosed } = loadAdapters({ openLinkCloseEpochs: epochs,
    remoteLinkCloseListeners: listeners, client: { closeLink } });
  const observedEpochs: Array<number | undefined> = [];
  const cancel = vi.fn(() => { observedEpochs.push(epochs.get('owner')); });
  const off = onRemoteLinkClosed('owner', cancel);
  closeRemoteLink('unrelated');
  expect(cancel).not.toHaveBeenCalled();
  closeRemoteLink('owner');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(observedEpochs).toEqual([1]);
  expect(closeLink).toHaveBeenLastCalledWith('owner', 'user');
  off();
  expect(listeners.size).toBe(0);
  closeRemoteLink('owner');
  expect(cancel).toHaveBeenCalledTimes(1);
});

// #10826, unit: the production background adapter must recover the model directory
// when presence says online but the owner's data link fails. The availability tests
// cover projection only and mock this adapter; they cannot catch this routing gap.
const sharePeer = providerShareHostPeer('share', 'host');
const receivedShare = { shareId: 'share', hostDeviceId: 'host', status: 'active', hostOnline: true, standbyOnline: true };
const standbyCatalog = { providers: [{ id: 'shared', agents: ['codex'], routing: {}, source: 'user',
  models: { codex: [{ id: 'model', name: 'Model', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high', supportsFastMode: true }] } }] };

// #12686 / unit: raw-code poller tests missed the production adapter translating
// authoritative owner refusals into IPC_ERROR + SHARE_UNAVAILABLE. Execute that
// adapter and the real invoker/poller: a denial must stop, not start read retries.
// Recognition is injected here; providerShareRuntime.test.ts covers its real three cases.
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

// PR #10895 review: unlike the existing transport-failure case, a terminal HTTPS
// catalog failure must reach the caller and only a real denial retires the share.
// Unit, production remoteBackgroundInvoke: minimal input is an unreachable owner
// followed by a rejected catalog, including the offline-owner shortcut.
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

// Unit: compile all production adapters together, not just the former public body.
// Minimal regression: a live recovery probe must reach RPC exactly once and bypass metadata snapshots.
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

// Test value (engineering-conventions §3.2)
// - Basis: PR #15382 review — cancelling or clearing a failed resumable transfer must never reopen a user-closed device link.
// - Coverage gap: the existing-link cleanup test only exercised FILE_PEER_CHANNEL close in embedded mode, not RESUMABLE_FILE_TRANSFER_CHANNEL cancel across embedded and daemon modes.
// - Minimal failing input: disconnecting a peer with closeRemoteLink and sending RESUMABLE_FILE_TRANSFER_CHANNEL { action: 'cancel' } previously fell through to openRemoteLink.
// - Tier: unit (real production remoteInvoke + closeRemoteLink adapter, no IO).
it.each(['embedded', 'daemon'] as const)(
  'uses existing link for resumable transfer cancel and never reopens after close (%s mode)',
  async (mode) => {
    const online = vi.fn();
    const reopen = vi.fn();
    let embeddedReady = mode === 'embedded';
    const daemonLinks = new Set<string>(mode === 'daemon' ? ['host'] : []);
    const embeddedInvoke = vi.fn(async () => ({ ok: true, result: { ok: true, state: 'cancelled' } }));
    const daemonInvoke = vi.fn(async () => ({ ok: true, result: { ok: true, state: 'cancelled' } }));
    const daemonClose = vi.fn();
    const { remoteInvoke, closeRemoteLink } = loadAdapters({
      ensureOnlineForRequest: online,
      openRemoteLink: reopen,
      isDelegatedToLiveDaemon: () => mode === 'daemon',
      daemonOutboundLinks: daemonLinks,
      invokeOutboundViaRemoteDaemon: daemonInvoke,
      closeOutboundLinkViaRemoteDaemon: daemonClose,
      client: {
        isLinkReady: () => embeddedReady,
        invoke: embeddedInvoke,
        closeLink: vi.fn(() => { embeddedReady = false; }),
      },
    });

    // Existing link is open: cancel succeeds directly over the existing link without reopening.
    await expect(
      remoteInvoke('host', RESUMABLE_FILE_TRANSFER_CHANNEL, [{ action: 'cancel', transferId: 'tx-open' }]),
    ).resolves.toEqual({ ok: true, result: { ok: true, state: 'cancelled' } });
    expect(embeddedInvoke).toHaveBeenCalledTimes(mode === 'embedded' ? 1 : 0);
    expect(daemonInvoke).toHaveBeenCalledTimes(mode === 'daemon' ? 1 : 0);
    expect(online).not.toHaveBeenCalled();
    expect(reopen).not.toHaveBeenCalled();

    // User closes the link: subsequent cancel / clearFinished cleanup rejects with LINK_NOT_OPEN and never reopens.
    closeRemoteLink('host');
    if (mode === 'daemon') expect(daemonClose).toHaveBeenCalledWith('host', 'user');
    await expect(
      remoteInvoke('host', RESUMABLE_FILE_TRANSFER_CHANNEL, [{ action: 'cancel', transferId: 'tx-closed' }]),
    ).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(embeddedInvoke).toHaveBeenCalledTimes(mode === 'embedded' ? 1 : 0);
    expect(daemonInvoke).toHaveBeenCalledTimes(mode === 'daemon' ? 1 : 0);
    expect(online).not.toHaveBeenCalled();
    expect(reopen).not.toHaveBeenCalled();
  },
);

// Test value (engineering-conventions §3.2)
// - Basis: PR #15382 review — an in-flight Desktop upload or download paused in local chunk I/O must not
//   send further chunks, resume, or reopen the peer link after explicit closeRemoteLink, while an ordinary
//   network drop (unchanged close epoch) must still resume automatically.
// - Coverage gap: prior remoteInvoke tests only checked single-RPC close epochs, not multi-chunk transfer
//   runs whose next RPC starts after local fs.read / fs.write completes post-closeRemoteLink.
// - Minimal failing input: pausing upload handle.read or download handle.write, calling closeRemoteLink,
//   and releasing I/O previously caused the next chunk RPC to snapshot the post-close epoch and call openRemoteLink.
// - Tier: integration (real transfer manager + real transfer host + real production remoteInvoke/closeRemoteLink, temp files).
it('stops in-flight Desktop upload and download after closeRemoteLink during local chunk I/O without reopening, while preserving ordinary network-drop resume', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-close-epoch-transfer-')),
  );
  const remoteWorkdir = path.join(root, 'remote-workdir');
  const remoteStaging = path.join(root, 'remote-staging');
  const remoteReceive = path.join(root, 'remote-receive');
  const localStaging = path.join(root, 'local-staging');
  const localReceive = path.join(root, 'local-receive');
  const localSrcPath = path.join(root, 'upload-source.bin');
  const remoteSrcPath = path.join(remoteWorkdir, 'download-source.bin');
  await Promise.all([
    fs.mkdir(remoteWorkdir, { recursive: true }),
    fs.mkdir(remoteStaging, { recursive: true }),
    fs.mkdir(remoteReceive, { recursive: true }),
    fs.mkdir(localStaging, { recursive: true }),
    fs.mkdir(localReceive, { recursive: true }),
  ]);
  const chunkSize = 16 * 1024;
  // 2 chunks for upload (pause on chunk 2 read), 6 chunks for download (batch 1 = 4 chunks, pause on chunk 1 write so batch 2 would follow).
  const uploadBytes = Buffer.alloc(chunkSize * 2, 0x61);
  const downloadBytes = Buffer.alloc(chunkSize * 6, 0x62);
  await fs.writeFile(localSrcPath, uploadBytes);
  await fs.writeFile(remoteSrcPath, downloadBytes);

  const remoteHost = createResumableFileTransferHost({
    captureOwner: () => ({
      ownerKey: 'owner',
      stagingRoot: remoteStaging,
      receiveRoot: remoteReceive,
      current: () => true,
    }),
    validateWorkdir: async (dir) => ({ ok: true, canonicalDir: dir }),
  });

  const makeHarness = () => {
    const epochs = new Map<string, number>();
    let linkReady = true;
    const sentActions: string[] = [];
    let dropNextChunkOnce = false;
    const reopen = vi.fn(async () => {
      linkReady = true;
    });
    const clientInvoke = vi.fn(
      async (
        _peer: string,
        payload: { channel: string; args: unknown[] },
        _timeout: unknown,
        options?: { preSend?: () => void },
      ) => {
        options?.preSend?.();
        const req = payload.args[0] as ResumableFileTransferRequest;
        sentActions.push(req.action);
        if (dropNextChunkOnce && req.action === 'chunk') {
          dropNextChunkOnce = false;
          linkReady = false;
          throw new DeviceLinkError('LINK_NOT_OPEN', 'transient network drop');
        }
        const result = await remoteHost.handle('desktop-controller', req);
        return { ok: true, result };
      },
    );
    const { remoteInvoke, closeRemoteLink } = loadAdapters({
      openLinkCloseEpochs: epochs,
      openRemoteLink: reopen,
      client: {
        isLinkReady: () => linkReady,
        needsLinkRecovery: () => !linkReady,
        invoke: clientInvoke,
        closeLink: vi.fn(() => {
          linkReady = false;
        }),
      },
    });
    const manager = createResumableFileTransferManager({
      captureOwner: () => ({
        ownerKey: 'owner',
        stagingRoot: localStaging,
        receiveRoot: localReceive,
        current: () => true,
      }),
      getCloseEpoch: (id) => epochs.get(id) ?? 0,
      invokePeer: async (peerDeviceId, request, options) => {
        const res = await remoteInvoke(peerDeviceId, RESUMABLE_FILE_TRANSFER_CHANNEL, [request], {
          preSend: options?.preSend,
        });
        if (!res.ok) {
          throw new Error(res.error?.message || res.error?.code || 'FILE_TRANSFER_UNAVAILABLE');
        }
        return res.result;
      },
    });
    return {
      manager,
      closeRemoteLink,
      reopen,
      sentActions,
      triggerTransientChunkDrop: () => {
        dropNextChunkOnce = true;
      },
    };
  };

  try {
    // 1. Upload paused in local chunk read -> closeRemoteLink -> release read -> no next chunk, resume, or reopen.
    {
      const h = makeHarness();
      let enteredRead!: () => void;
      const readPaused = new Promise<void>((r) => {
        enteredRead = r;
      });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((r) => {
        releaseRead = r;
      });
      const realOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (String(args[0]) === localSrcPath) {
          const realRead = handle.read.bind(handle);
          handle.read = (async (buf, offset, length, position) => {
            if (position === chunkSize) {
              enteredRead();
              await readGate;
            }
            return realRead(buf as Buffer, offset as number, length as number, position as number);
          }) as typeof handle.read;
        }
        return handle;
      });
      try {
        const uploadPromise = h.manager.sendFile({
          peerDeviceId: 'host',
          localFilePath: localSrcPath,
          target: { kind: 'workdir', workdir: remoteWorkdir },
          chunkSize,
        });
        await readPaused;
        const actionsBeforeClose = h.sentActions.length;
        expect(h.sentActions).toEqual(['init', 'chunk']);
        h.closeRemoteLink('host');
        releaseRead();
        await expect(uploadPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(h.sentActions.length).toBe(actionsBeforeClose);
        expect(h.reopen).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
    }

    // 2. Download paused in local chunk write -> closeRemoteLink -> release write -> no next batch chunk, resume, finalize, or reopen.
    {
      const h = makeHarness();
      let enteredWrite!: () => void;
      const writePaused = new Promise<void>((r) => {
        enteredWrite = r;
      });
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>((r) => {
        releaseWrite = r;
      });
      let pausedOnce = false;
      const realOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (String(args[0]).endsWith('.part') && String(args[0]).startsWith(localStaging)) {
          const realWrite = handle.write.bind(handle);
          handle.write = (async (buf, offset, length, position) => {
            if (!pausedOnce && position === 0) {
              pausedOnce = true;
              enteredWrite();
              await writeGate;
            }
            return realWrite(buf as Buffer, offset as number, length as number, position as number);
          }) as typeof handle.write;
        }
        return handle;
      });
      try {
        const downloadPromise = h.manager.receiveFile({
          peerDeviceId: 'host',
          source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'download-source.bin' },
          localDestDir: localReceive,
          chunkSize,
        });
        await writePaused;
        const actionsBeforeClose = h.sentActions.length;
        // Batch 1 issued init + 4 pipelined chunks; batch 2 (chunks 5-6) and finalize must never be sent.
        expect(actionsBeforeClose).toBe(5);
        h.closeRemoteLink('host');
        releaseWrite();
        await expect(downloadPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(h.sentActions.length).toBe(actionsBeforeClose);
        expect(h.sentActions).not.toContain('resume');
        expect(h.sentActions).not.toContain('finalize');
        expect(h.reopen).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
    }

    // 3. Ordinary network drop (without closeRemoteLink) keeps the same close epoch and resumes automatically.
    {
      const h = makeHarness();
      h.triggerTransientChunkDrop();
      const uploaded = await h.manager.sendFile({
        peerDeviceId: 'host',
        localFilePath: localSrcPath,
        target: { kind: 'workdir', workdir: remoteWorkdir },
        chunkSize,
      });
      expect(uploaded.state).toBe('completed');
      expect(h.reopen).toHaveBeenCalled();

      h.triggerTransientChunkDrop();
      const downloaded = await h.manager.receiveFile({
        peerDeviceId: 'host',
        source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'download-source.bin' },
        localDestDir: localReceive,
        chunkSize,
      });
      expect(downloaded.state).toBe('completed');
      expect(downloaded.savedPath).toBeTruthy();
      expect(await fs.readFile(downloaded.savedPath!)).toEqual(downloadBytes);
    }

    // 4. Upload disconnects during pre-hash (computeFileSha256): rejects cleanly, no pending entry stuck, no RPC/reopen.
    {
      const h = makeHarness();
      let enteredPreHash!: () => void;
      const preHashPaused = new Promise<void>((r) => {
        enteredPreHash = r;
      });
      let releasePreHash!: () => void;
      const preHashGate = new Promise<void>((r) => {
        releasePreHash = r;
      });
      let pausedOnce = false;
      const realOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (!pausedOnce && String(args[0]) === localSrcPath) {
          pausedOnce = true;
          const realRead = handle.read.bind(handle);
          handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
            enteredPreHash();
            await preHashGate;
            return realRead(...readArgs);
          }) as typeof handle.read;
        }
        return handle;
      });
      try {
        const uploadPromise = h.manager.sendFile({
          peerDeviceId: 'host',
          localFilePath: localSrcPath,
          target: { kind: 'workdir', workdir: remoteWorkdir },
          chunkSize,
        });
        await preHashPaused;
        h.closeRemoteLink('host');
        releasePreHash();
        await expect(uploadPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(pausedOnce).toBe(true);
        expect(h.manager.list()).toEqual([]);
        expect(h.sentActions).toEqual([]);
        expect(h.reopen).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
    }

    // 5. Download disconnects during staging directory preparation: rejects cleanly, no pending entry stuck, no RPC/reopen.
    {
      const h = makeHarness();
      let enteredDirPrep!: () => void;
      const dirPrepPaused = new Promise<void>((r) => {
        enteredDirPrep = r;
      });
      let releaseDirPrep!: () => void;
      const dirPrepGate = new Promise<void>((r) => {
        releaseDirPrep = r;
      });
      let pausedOnce = false;
      const realMkdir = fs.mkdir.bind(fs);
      const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
        if (!pausedOnce && String(args[0]) === localStaging) {
          pausedOnce = true;
          enteredDirPrep();
          await dirPrepGate;
        }
        return realMkdir(...args);
      });
      try {
        const downloadPromise = h.manager.receiveFile({
          peerDeviceId: 'host',
          source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'download-source.bin' },
          localDestDir: localReceive,
          chunkSize,
        });
        await dirPrepPaused;
        h.closeRemoteLink('host');
        releaseDirPrep();
        await expect(downloadPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(pausedOnce).toBe(true);
        expect(h.manager.list()).toEqual([]);
        expect(h.sentActions).toEqual([]);
        expect(h.reopen).not.toHaveBeenCalled();
      } finally {
        mkdirSpy.mockRestore();
      }
    }

    // 6. Download paused during `verifying` (computeFileSha256 on dl-*.part) -> explicit closeRemoteLink ->
    //    must reject without overwriting existing target file, without marking completed, and without finalize/reopen.
    {
      const existingTarget = path.join(localReceive, 'download-source.bin');
      await fs.writeFile(existingTarget, 'ORIGINAL-BEFORE-VERIFY-CLOSE', 'utf8');
      const h = makeHarness();
      let enteredVerifyRead!: () => void;
      const verifyReadPaused = new Promise<void>((r) => {
        enteredVerifyRead = r;
      });
      let releaseVerifyRead!: () => void;
      const verifyReadGate = new Promise<void>((r) => {
        releaseVerifyRead = r;
      });
      let verifyReadHits = 0;
      const realOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const target = String(args[0]);
        const flags = args[1];
        const isReadOnlyOpen = typeof flags === 'number' && (flags & fsConstants.O_RDWR) === 0;
        if (target.startsWith(localStaging) && target.endsWith('.part') && isReadOnlyOpen) {
          const realRead = handle.read.bind(handle);
          handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
            if (verifyReadHits === 0) {
              verifyReadHits += 1;
              enteredVerifyRead();
              await verifyReadGate;
            }
            return realRead(...readArgs);
          }) as typeof handle.read;
        }
        return handle;
      });
      try {
        const downloadPromise = h.manager.receiveFile({
          peerDeviceId: 'host',
          source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'download-source.bin' },
          localDestDir: localReceive,
          conflictPolicy: 'overwrite',
          chunkSize,
        });
        await verifyReadPaused;
        h.closeRemoteLink('host');
        releaseVerifyRead();
        await expect(downloadPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(verifyReadHits).toBe(1);
        expect(await fs.readFile(existingTarget, 'utf8')).toBe('ORIGINAL-BEFORE-VERIFY-CLOSE');
        expect(h.manager.list()[0]?.state).toBe('failed');
        expect(h.sentActions).not.toContain('finalize');
        expect(h.reopen).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
    }
  } finally {
    await remoteHost.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

// The direct connection keeps this invoke and calls it later from timers (idle close),
// where `void invoke(...).catch(() => {})` only absorbs rejections. A synchronous throw
// there escaped as an uncaughtException and shut the app down.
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
  // As in production: control turned off during the reopen tears the link down again and throws.
  const teardown = vi.fn();
  const deps = {
    DeviceLinkError, sharedTaskTopics: (_id: string, topics: string[]) => topics,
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
  // A subscription the user's close already superseded fails as closed and never tears the link down again.
  expect(teardown).not.toHaveBeenCalled();
});


// #15631: a guarded retry must fail rather than wait for or recreate a link.
it.each(['closed', 'ready'] as const)('only retries on an existing link (%s)', async state => {
  const wait = vi.fn();
  const open = vi.fn();
  const invoke = vi.fn(async () => ({ ok: true, result: 'sent' }));
  const run = loadBackgroundInvoke({
    ensureOnlineForRequest: wait, openRemoteLink: open,
    client: { invoke, isLinkReady: () => state === 'ready', needsLinkRecovery: () => state === 'closed' },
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
  expect(wait).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

// 依据：PR #14634 第八轮复审 P2 回归（首次后台建链与断链恢复在 openRemoteLink 等待上线期间若调用授权失效，必须在发送 openLink 控制帧前拦住）。
// 覆盖缺口：此前 openRemoteLink 未接收 preSend，等待 ensureOnlineForRequest 期间撤权仍会发出 client.openLink 控制帧。
// 最小失败输入（unit）：真实编译 openRemoteLink + backgroundInvokeDeviceLive + remoteInvokeLive，在延迟上线期间撤销 preSend，断言 client.openLink 为 0 次。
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
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink',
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
      DeviceLinkError, ServerApiError, DL_REMOTE_TERMINAL_CHANNEL, FILE_PEER_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, ensureInvokeLinkReady, invokeWithClosedLinkRecovery,
      parseProviderSharePeer, providerShareHostPeer,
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
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
      ensureOnlineForRequest: async () => {
        onlineWaitCount += 1;
        // For 'initial', the 1st wait is inside openRemoteLink; for 'recovery', the 1st wait is inside remoteInvokeLive
        // (before the LINK_NOT_OPEN failure) and the 2nd wait is inside recovery's openRemoteLink.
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

// 依据：PR #14634 第九轮复审回归（经过真实 routeSessionPeers 选路层等待 sessionWait 期间撤权或显式关链，须阻断最终会话/Device Link 握手）。
// 覆盖缺口：此前 client.openLink 仅在 mock 上立即返回，未验证 routeSessionPeers.openLink 的 sessionWait 之后复验 preSend 与 closeEpoch。
// 最小失败输入（unit）：真实编译 openRemoteLink + 真实 routeSessionPeers，在 sessionWait 延迟期间触发撤权或 closeRemoteLink，断言会话和 Device Link 握手均为 0。
it.each(['revoked', 'closed', 'valid'] as const)(
  'enforces preSend and closeEpoch across real routeSessionPeers sessionWait (%s)',
  async (outcome) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink',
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
      DeviceLinkError, ServerApiError, DL_REMOTE_TERMINAL_CHANNEL, FILE_PEER_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, ensureInvokeLinkReady, invokeWithClosedLinkRecovery,
      parseProviderSharePeer, providerShareHostPeer,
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
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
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

// 依据：PR #14634 第九轮复审回归（冷链路上并行读取内置与 ACP 目录必须共用单次在途握手，且其中一路撤权不影响另一路仍获授权的调用完成）。
// 覆盖缺口：此前带 preSend 的调用跳过 openLinkInFlight，导致同设备并行目录读取触发两次底层建链。
// 最小失败输入（unit）：冷链路上并行发起两路带独立 preSend 的 remoteBackgroundInvoke，分别验证双路有效、首路撤权二路有效、双路撤权三种交错。
it.each(['both-valid', 'first-revoked', 'both-revoked'] as const)(
  'shares one in-flight handshake across parallel cold-link directory reads (%s)',
  async (scenario) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink',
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
      DeviceLinkError, ServerApiError, DL_REMOTE_TERMINAL_CHANNEL, FILE_PEER_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, ensureInvokeLinkReady, invokeWithClosedLinkRecovery,
      parseProviderSharePeer, providerShareHostPeer,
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
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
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

// 测试价值
// - 生产入口与可观察结果：真实编译 device-link/index.ts 的 openRemoteLink + remoteInvokeLive + remoteBackgroundInvoke，
//   在 isDelegatedToLiveDaemon() === true 时验证冷链路建链与目录调用都把 preSend 透传给独立守护进程桥接。
// - 规则/Bug 依据：Review #14634 (6193109919) P2：桌面交接给独立守护进程时此前未透传 preSend，导致守护进程无法复核授权。
// - 现有覆盖缺口：本文件所有测试此前固定 isDelegatedToLiveDaemon: () => false，从未覆盖独立守护进程委派路径。
// - 最小失败输入：isDelegatedToLiveDaemon() 返回 true，带 preSend 调 remoteBackgroundInvoke，断言 open/invoke 桥接均收到
//   options.preSend 并在守护进程侧复验失败时中止派发。
// - tier：unit（真实编译生产函数 + 守护进程桥接桩）。
it.each(['open-revoked', 'invoke-revoked', 'valid'] as const)(
  'forwards preSend through delegated remote-daemon openOutboundLink and invokeOutbound (%s)',
  async (scenario) => {
    const withOpenLinkDecls = source.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && [
        'openRemoteLink', 'remoteInvoke', 'remoteInvokeLive', 'remoteBackgroundInvoke',
        'backgroundInvokeDevice', 'backgroundInvokeDeviceLive', 'closeRemoteLink',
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
      DeviceLinkError, ServerApiError, DL_REMOTE_TERMINAL_CHANNEL, FILE_PEER_CHANNEL, RESUMABLE_FILE_TRANSFER_CHANNEL, ensureInvokeLinkReady, invokeWithClosedLinkRecovery,
      parseProviderSharePeer, providerShareHostPeer,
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
      openOutboundLinkViaRemoteDaemon: daemonOpenLink,
      invokeOutboundViaRemoteDaemon: daemonInvoke,
      closeOutboundLinkViaRemoteDaemon: () => {},
      isProviderSharePeer: () => false,
      replayActiveSubscriptions: () => {},
      shortDeviceRef: (id: string) => id,
      orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
      remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
      openLinkInFlight: new Map(),
      revokedByRemote: new Set<string>(),
      invalidateProviderMetadataContinuity: () => {}, stopFilePeers: () => {}, invalidatePluginOauth: () => {},
      linkedShareUpgrade: null,
      transportTimeoutReopen: { cancel() {} }, cancelSubscriptionReplay: () => {},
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
