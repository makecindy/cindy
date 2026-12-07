/** Production runtime registration -> real attachment entry. Known V2 offline
 * errors must prevent plaintext, while V1 sharing stays usable. The media-player
 * suite mocks agentNetRuntime and manually installed a backend, so it could not
 * catch the production callback swallowing errors. This suite loads the real
 * runtime once; native/notification/transport boundaries are inert memory fakes.
 * Unit tier: one scoped offline destination and one V1-only route, no I/O/waits.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { AppState } from 'react-native';
import { DeviceLinkRegistrationRemovedError, RoutedDeviceLinkClient, sharedTaskHostPeer } from '@cindy/device-link';
import { createPrivateNetwork, generateIdentity, verifyCertificate } from '../../../../packages/agent-net-relay/src/index.js';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { parseAttachmentOssRef } from '@/session/attachmentOssRef';

const fake = vi.hoisted(() => ({ target: vi.fn(), open: vi.fn(), identity: vi.fn(), enabled: false, agentNetOnly: false,
  presentation: {} as Record<string, unknown>,
  onlyEncrypted: false, createTransport: vi.fn(), rawFetch: vi.fn(), verifyCertificate: vi.fn(), readDirectory: vi.fn(),
  routeGeneration: 0, preferencesGeneration: 0, preferencesReady: true, readPreferences: vi.fn(async () => {}),
  routeListeners: new Set<() => void>(), preferenceListeners: new Set<() => void>(),
  setPreferences: vi.fn(async (_patch: unknown) => undefined),
  nativeLocalIps: null as null | (() => Promise<string[] | null>),
  nativeResolveHost: null as null | ((host: string) => Promise<string | null>),
  modeIdentity: null as null | { seed: string; context: string; deviceId: string } }));
vi.mock('@cindy/agent-net/portable', async original => ({ ...await original<typeof import('@cindy/agent-net/portable')>(),
  AgentNetSocket: { openWithBindings: fake.open }, NativeTransport: { create: fake.createTransport } }));
vi.mock('@/api/client', async original => ({
  ...await original<typeof import('@/api/client')>(), apiFetchRaw: fake.rawFetch,
}));
vi.mock('expo-network', () => ({ getIpAddressAsync: vi.fn() }));
vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: vi.fn(() => ({ remove: vi.fn() })) } }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => fake.presentation }));
vi.mock('@/config/env', () => ({ DEVICE_LINK_API_BASE_URL: 'https://relay.example.test',
  getOfficialDeviceLinkApiBaseUrl: () => 'https://relay.example.test', getOfficialAgentNetApiBaseUrl: () => 'https://agent-net.example.test' }));
vi.mock('@/device-link/agentNetNative', () => ({
  MobileAgentNetEngine: {
    available: () => true,
    supportsLocalIpAddresses: () => fake.nativeLocalIps !== null,
    localIpAddresses: () => fake.nativeLocalIps ? fake.nativeLocalIps() : Promise.resolve(null),
    supportsResolveHost: () => fake.nativeResolveHost !== null,
    resolveHost: (host: string) => fake.nativeResolveHost ? fake.nativeResolveHost(host) : Promise.resolve(null),
  },
}));
vi.mock('@/device-link/agentNetIdentity', () => ({ ensureMobileAgentNetIdentity: fake.identity, clearMobileAgentNetIdentity: vi.fn(), currentMobileAgentNetIdentity: () => null,
  currentMobileAgentNetModeIdentity: () => fake.modeIdentity }));
// The real signed statement (agentNetMode.ts) is loaded with vi.importActual below; its signer imports expo-crypto.
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => fake.agentNetOnly ? { signing: { agentNet: { certificate: {} } } } : null,
  getSelfHostedRelayRouteGeneration: () => fake.routeGeneration, isAgentNetOnlyRoute: () => fake.agentNetOnly,
  subscribeSelfHostedRelayRoute: (listener: () => void) => { fake.routeListeners.add(listener); return () => fake.routeListeners.delete(listener); },
  deviceLinkMediaApiBaseUrl: () => 'https://relay.example.test' }));
vi.mock('@/device-link/agentNetPreferences', () => ({ getMobileAgentNetPreferences: () => ({ ready: fake.preferencesReady, enabled: fake.enabled, onlyEncrypted: fake.onlyEncrypted, generation: fake.preferencesGeneration }),
  mobileAgentNetRequiresEncryption: () => fake.onlyEncrypted,
  subscribeMobileAgentNetPreferences: (listener: () => void) => { fake.preferenceListeners.add(listener); return () => fake.preferenceListeners.delete(listener); },
  setMobileAgentNetPreferences: fake.setPreferences, waitForMobileAgentNetPreferences: fake.readPreferences }));
vi.mock('@/device-link/agentNetNotifications', () => ({ clearMobileAgentNetNotifications: vi.fn(),
  clearMobileAgentNetNotificationDelivery: vi.fn(), refreshMobileAgentNetNotificationPreferences: vi.fn(),
  mobileAgentNetNotificationScope: vi.fn(), mutateMobileAgentNetNotificationRegistration: vi.fn(),
  updateMobileAgentNetNotificationTrust: vi.fn(), sendMobileAgentNetNotification: vi.fn() }));
vi.mock('@/device-link/agentNetLan', () => ({ mobileAgentNetDiscovery: vi.fn() }));
vi.mock('@/device-link/agentNetProtocol', () => ({ verifyMobileAgentNetCertificate: fake.verifyCertificate, verifyMobileAgentNetDelegation: vi.fn() }));
vi.mock('@/device-link/agentNetDirectoryCache', () => ({ readMobileAgentNetDirectory: fake.readDirectory, writeMobileAgentNetDirectory: vi.fn(async () => undefined) }));
vi.mock('@/device-link/agentNetMode', () => ({ verifyMobileAgentNetModeProof: vi.fn() }));
vi.mock('@/device-link/agentNetSharing', () => ({ mobileAgentNetSharingMediaTarget: fake.target, setMobileAgentNetPrivateSharingSupport: vi.fn() }));

import type { PortableSocketOptions } from '@cindy/agent-net/portable';
import * as Network from 'expo-network';
import { clearMobileAgentNetIdentityRefusal, openMobileAgentNetSocket, isMobileAgentNetActive, mobileAgentNetIdentityRefused,
  mobileAgentNetShouldUseLegacyPeer, mobileAgentNetShouldProbeLegacyPeer,
  isMobileAgentNetDirectoryPending, mobileAgentNetPeerConnectedAt, notifyMobileAgentNetNetworkChanged,
  stopMobileAgentNetRuntime, subscribeMobileAgentNetDirectory, verifyMobileAgentNetTransportProof } from '@/device-link/agentNetRuntime';
import { uploadMobileAttachment, uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { canUploadEncryptedMobileMedia, prepareMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
beforeEach(() => {
  for (const key of Object.keys(fake.presentation)) delete fake.presentation[key];
  fake.routeGeneration = 0; fake.preferencesGeneration = 0; fake.preferencesReady = true;
  fake.modeIdentity = null;
  fake.nativeLocalIps = null;
  fake.nativeResolveHost = null;
  fake.target.mockReset(); fake.open.mockReset(); fake.identity.mockReset(); fake.enabled = false; fake.agentNetOnly = false; fake.onlyEncrypted = false;
  fake.readDirectory.mockReset().mockResolvedValue(null);
  fake.rawFetch.mockReset().mockResolvedValue({ devices: [] });
  fake.createTransport.mockReset(); fake.verifyCertificate.mockReset().mockImplementation(verifyCertificate);
  fake.setPreferences.mockClear();
  setMobileAuthOwner('unit-media-owner');
});
afterEach(() => setMobileAuthOwner(null));
const deviceId = sharedTaskHostPeer('unit-shared-task', 'host');
const candidate = { name: 'note.txt', size: 1, mimeType: 'text/plain' };

it.each([false, true])('publishes only a live directory, including when it arrives during socket open (%s)', async duringOpen => {
  fake.enabled = true;
  const socket = Object.assign(new EventEmitter(), { restrictPeers: vi.fn(), close: vi.fn() });
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  let publishDirectory: PortableSocketOptions['onDirectory'];
  fake.open.mockImplementation(async (options: PortableSocketOptions) => {
    publishDirectory = options.onDirectory;
    if (duringOpen) publishDirectory?.([]);
    return socket;
  });
  const listener = vi.fn(() => isMobileAgentNetDirectoryPending());
  const unsubscribe = subscribeMobileAgentNetDirectory(listener);
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    if (!duringOpen) {
      expect(isMobileAgentNetDirectoryPending()).toBe(true);
      expect(listener).not.toHaveBeenCalled();
      publishDirectory?.([]);
    }
    expect(listener.mock.results.map(result => result.value)).toEqual([false]);
    expect(isMobileAgentNetDirectoryPending()).toBe(false);
  } finally {
    unsubscribe();
  }
});

// Unit: the actual attachment gate used to select OSS while the native socket or relay hello
// was still opening. One cached peer can send while a second waits; a cancelled or stale
// upload must settle even if native startup never answers.
it.each(['ready', 'abort', 'account', 'route', 'disabled', 'refused', 'offline', 'timeout', 'preferences'] as const)('prepares a cold encrypted attachment through %s', async mode => {
  vi.useFakeTimers();
  fake.enabled = true;
  fake.onlyEncrypted = mode === 'timeout';
  let finishOpen!: () => void, failOpen!: () => void, finishHello!: () => void, finishPreferences!: () => void;
  const hello = new Promise<void>(resolve => { finishHello = resolve; });
  let liveDirectory = false;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers() {}, close(this: EventEmitter) { this.emit('close', 1000); },
    certificateFor: (peer: string) => (peer === 'cached' || liveDirectory) ? {} : undefined,
    knowsPeer: (peer: string) => peer === 'cached' || liveDirectory,
    whenInitialRelaySettled: () => hello,
  });
  fake.open.mockImplementation(() => new Promise((resolve, reject) => {
    finishOpen = () => resolve(socket); failOpen = () => reject(new Error('OFFLINE'));
  }));
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  const open = () => openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null }).catch(error => error);
  fake.preferencesReady = mode !== 'preferences';
  if (!fake.preferencesReady) fake.readPreferences.mockImplementationOnce(() => new Promise(resolve => { finishPreferences = resolve; }));
  let opening = fake.preferencesReady ? open() : Promise.resolve();
  const controller = new AbortController(), legacy = vi.fn();
  let settled = false;
  const waiting = prepareMobileAgentNetMedia({ deviceId: 'fresh', signal: controller.signal }).then(
    () => { settled = true; return canUploadEncryptedMobileMedia('fresh'); },
    error => { settled = true; return error; });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    if (mode === 'preferences') {
      fake.preferencesReady = true; fake.preferencesGeneration++;
      for (const notify of fake.preferenceListeners) notify();
      opening = open();
      finishPreferences();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
    }
    if (mode === 'ready' || mode === 'preferences') {
      finishOpen(); await opening;
      await prepareMobileAgentNetMedia({ deviceId: 'cached' });
      expect(canUploadEncryptedMobileMedia('cached')).toBe(true);
      expect(settled).toBe(false);
      liveDirectory = true; finishHello();
      expect(await waiting).toBe(true);
    } else if (mode === 'timeout') {
      const upload = uploadMobileAttachment(candidate, Uint8Array.of(1).buffer,
        { token: 'unit', deviceId: 'fresh', deps: { apiFetch: legacy, fetch: legacy } }).catch(error => error);
      await vi.advanceTimersByTimeAsync(4000);
      expect(await waiting).toBe(false);
      expect(await upload).toMatchObject({ message: 'AGENT_NET_ENCRYPTED_MEDIA_REQUIRED' });
      expect(legacy).not.toHaveBeenCalled();
    } else if (mode === 'offline') {
      const presign = vi.fn(async () => ({ putUrl: 'https://oss.example.test/put', key: 'legacy-note' }));
      const put = vi.fn(async () => new Response(null, { status: 200 }));
      const upload = uploadMobileAttachment(candidate, Uint8Array.of(1).buffer,
        { token: 'unit', deviceId: 'fresh', deps: { apiFetch: presign as any, fetch: put } });
      failOpen();
      expect(await waiting).toBe(false);
      expect(parseAttachmentOssRef((await upload).path)?.ossKey).toBe('legacy-note');
      expect(presign).toHaveBeenCalledOnce(); expect(put).toHaveBeenCalledOnce();
    } else {
      if (mode === 'abort') controller.abort();
      if (mode === 'account') setMobileAuthOwner('different-owner');
      if (mode === 'route') { fake.routeGeneration++; for (const notify of fake.routeListeners) notify(); }
      if (mode === 'disabled') { fake.enabled = false; fake.preferencesGeneration++; for (const notify of fake.preferenceListeners) notify(); }
      if (mode === 'refused') fake.open.mock.calls[0][0].onIdentityRefused('AGENT_NET_UPGRADE_403');
      const reason = mode === 'abort' ? 'MEDIA_CANCELLED' : mode === 'refused' ? 'AGENT_NET_IDENTITY_REFUSED' : 'AGENT_NET_OWNER_CHANGED';
      expect(await waiting).toMatchObject({ message: reason });
    }
  } finally {
    finishOpen?.(); finishHello(); await opening; vi.useRealTimers();
  }
});

// Unit: one foreground directory refresh serves both peers. An older socket closing during the next open
// must not release an upload waiting on that replacement's directory.
it('uses a cached peer during foreground refresh and keeps a replacement open independent of the old socket', async () => {
  vi.useFakeTimers();
  fake.enabled = true;
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  const known = new Set(['cached']);
  let finishRefresh!: () => void;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers() {}, close(this: EventEmitter) { this.emit('close', 1000); },
    certificateFor: (peer: string) => known.has(peer) ? {} : undefined,
    refreshDirectory: vi.fn(() => new Promise<void>(resolve => { finishRefresh = resolve; })),
  });
  const options = { deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null };
  fake.open.mockResolvedValueOnce(socket);
  try {
    await openMobileAgentNetSocket(options);
    const foreground = vi.mocked(AppState.addEventListener).mock.lastCall![1];
    foreground('active');
    const first = prepareMobileAgentNetMedia({ deviceId: 'fresh' });
    await prepareMobileAgentNetMedia({ deviceId: 'cached' });
    expect(canUploadEncryptedMobileMedia('cached')).toBe(true);
    expect(socket.refreshDirectory).toHaveBeenCalledOnce();
    known.add('fresh'); finishRefresh(); await first;
    expect(canUploadEncryptedMobileMedia('fresh')).toBe(true);

    let finishOpen!: () => void;
    const replacement = Object.assign(new EventEmitter(), { close(this: EventEmitter) { this.emit('close', 1000); },
      restrictPeers() {}, certificateFor: (id: string) => id === 'replacement-peer' ? {} : undefined });
    fake.open.mockImplementationOnce(() => new Promise(resolve => { finishOpen = () => resolve(replacement); }));
    const oldPathChanged = fake.open.mock.lastCall![0].onPathChanged;
    oldPathChanged('cached', 'relay');
    expect(mobileAgentNetPeerConnectedAt('cached')).toBeTypeOf('number');
    const opening = openMobileAgentNetSocket(options);
    oldPathChanged('cached', 'direct');
    expect(mobileAgentNetPeerConnectedAt('cached')).toBeNull();
    let available: boolean | undefined;
    const waiting = prepareMobileAgentNetMedia({ deviceId: 'replacement-peer' }).then(() => { available = canUploadEncryptedMobileMedia('replacement-peer'); });
    socket.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(available).toBeUndefined();
    finishOpen(); await opening; await waiting;
    expect(available).toBe(true);
  } finally { stopMobileAgentNetRuntime(); vi.useRealTimers(); }
});

// Unit: the legacy grant can return after the account, relay or encryption policy changes.
// Both attachment entry points must reject that grant before handing file bytes to storage.
it.each(['body', 'file'] as const)('discards a legacy grant received after a scope change for a %s attachment', async entry => {
  const apiFetch = vi.fn(async () => {
    if (entry === 'body') { fake.onlyEncrypted = true; fake.preferencesGeneration++; for (const notify of fake.preferenceListeners) notify(); }
    else { fake.routeGeneration++; for (const notify of fake.routeListeners) notify(); }
    return { putUrl: 'https://oss.example.test/old', key: 'old-object' };
  });
  const put = vi.fn(), options = { token: 'unit', deviceId: 'legacy',
    deps: { apiFetch: apiFetch as any, fetch: put, uploadFile: put, readFileChunk: async () => 'AQ==' } };
  const sending = entry === 'body' ? uploadMobileAttachment(candidate, Uint8Array.of(1).buffer, options)
    : uploadMobileAttachmentFromFile(candidate, 'file:///upload', options);
  await expect(sending).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  expect(apiFetch).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
});

it('keeps the installed backend from presigning or PUTing plaintext when a known V2 peer is unavailable', async () => {
  fake.target.mockImplementation(() => { throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE'); });
  const legacy = vi.fn();
  await expect(uploadMobileAttachment(candidate, new Uint8Array([1]).buffer, { token: 'unit-unused-token',
    deviceId, sharedTaskId: 'unit-shared-task', deps: { apiFetch: legacy, fetch: legacy } })).rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
  expect(legacy).not.toHaveBeenCalled();
});

it('keeps the actual legacy upload path for a scoped peer with no V2 route', async () => {
  const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example.test/put', key: 'legacy-note' }));
  const put = vi.fn(async () => new Response(null, { status: 200 }));
  const attachment = await uploadMobileAttachment(candidate, new Uint8Array([1]).buffer, { token: 'unit-unused-token',
    deviceId, sharedTaskId: 'unit-shared-task', deps: { apiFetch: apiFetch as any, fetch: put } });
  expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('legacy-note');
  expect(apiFetch).toHaveBeenCalledOnce(); expect(put).toHaveBeenCalledOnce();
});

// A retained V2 identity survives directory removal. Absence of its current
// certificate is not evidence that this ordinary peer can safely use plaintext.
it.each([false, true])('handles an ordinary peer missing a certificate without downgrading known V2 (known=%s)', async known => {
  fake.enabled = true;
  const socket = new EventEmitter() as any;
  socket.close = () => socket.emit('close', 1000);
  socket.knowsPeer = () => known; socket.certificateFor = () => undefined; socket.restrictPeers = () => undefined;
  fake.open.mockResolvedValue(socket);
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 48 * 60 * 60_000 } },
    signer: {}, newTransportEngine: async () => ({ destroy: vi.fn() }) });
  await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
  const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example.test/put', key: 'legacy-note' }));
  const put = vi.fn(async () => new Response(null, { status: 200 }));
  const work = uploadMobileAttachment(candidate, new Uint8Array([1]).buffer, { token: 'unit-unused-token',
    deviceId: 'computer', deps: { apiFetch: apiFetch as any, fetch: put } });
  if (known) {
    await expect(work).rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    expect(apiFetch).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
  } else {
    expect(parseAttachmentOssRef((await work).path)?.ossKey).toBe('legacy-note');
    expect(apiFetch).toHaveBeenCalledOnce(); expect(put).toHaveBeenCalledOnce();
  }
});

/** Production Mobile startup + real PortableSocket/RoutedDeviceLinkClient.
 * Agent-Net's V1 parity rule: a relay outage with no directory must not disable
 * a healthy legacy link. Earlier media tests stubbed socket startup; Portable
 * recovery tests supplied a cached remote peer. Minimal input: our valid local
 * certificate, no cache, and one failed V2 connection. Unit: signed certificates
 * and real routing, only native transport and WebSocket I/O are in-memory fakes.
 */
it('opens a legacy link with no cached directory while the V2 relay is offline, without admitting unknown V2 peers', async () => {
  fake.enabled = true;
  const identity = generateIdentity('phone'), { bootstrap } = createPrivateNetwork('Offline mobile', identity);
  const { AgentNetSocket } = await vi.importActual<typeof import('@cindy/agent-net/portable')>('@cindy/agent-net/portable');
  fake.open.mockImplementation(AgentNetSocket.openWithBindings.bind(AgentNetSocket));
  fake.identity.mockResolvedValue({ api: { base: 'https://agent-net.example.test', rootPublicKey: bootstrap.rootPublicKey,
    identity, certificate: bootstrap.ownerCertificate, connect: async () => { throw new Error('offline'); } },
    signer: {}, newTransportEngine: async () => ({ destroy: vi.fn() }) });
  const connect = vi.fn();
  fake.createTransport.mockResolvedValue({ id: 'phone', dial: {}, connect, supports: () => false, close: async () => undefined });
  const socket = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
  expect(socket).not.toBeNull();
  await expect(socket!.dial('unknown')).rejects.toThrow('UNAUTHORIZED_PEER');
  expect(connect).not.toHaveBeenCalled();
  const frames: any[] = [];
  const legacy = Object.assign(new EventEmitter(), { bufferedAmount: 0,
    send: (text: string) => { frames.push(JSON.parse(text)); }, close: () => legacy.emit('close', 1000) });
  const options = { getWsUrl: () => 'wss://legacy.example.test', getToken: async () => 'unit-marker',
    getHello: () => ({ deviceName: 'Phone', platform: 'test', appVersion: '1', remoteControlEnabled: false, busy: false }),
    logger: { debug() {}, info() {}, warn() {}, error() {} } };
  const client = new RoutedDeviceLinkClient({ ...options, createWebSocket: () => socket! }, undefined, {
    active: () => true, useForPeer: mobileAgentNetShouldUseLegacyPeer, probeForPeer: mobileAgentNetShouldProbeLegacyPeer,
    options: { ...options, createWebSocket: () => legacy },
  });
  try {
    client.start();
    await vi.waitFor(() => expect(legacy.listenerCount('open')).toBeGreaterThan(0), { interval: 1 });
    legacy.emit('open');
    legacy.emit('message', JSON.stringify({ v: 1, kind: 'hello-ack', payload: { serverProtocolVersion: 1,
      deviceId: 'phone', userId: 'unit-media-owner', capabilities: [] } }));
    const opened = client.openLink('legacy-desktop', {}, 1000);
    await vi.waitFor(() => expect(frames.find(frame => frame.kind === 'link-open')).toBeDefined(), { interval: 1 });
    const request = frames.find(frame => frame.kind === 'link-open');
    legacy.emit('message', JSON.stringify({ v: 1, kind: 'link-accept', id: request.id, src: 'legacy-desktop',
      payload: { appVersion: '1', allowlistHash: 'unit' } }));
    await expect(opened).resolves.toMatchObject({ appVersion: '1', allowlistHash: 'unit' });
    expect(client.connectionFor('legacy-desktop')).not.toBe(client);
  } finally { client.stop(); socket?.close(); }
});

it('fences the original account while the selected media module loads asynchronously', async () => {
  let started!: () => void, release!: () => void;
  const importing = new Promise<void>(resolve => { started = resolve; });
  const ready = new Promise<void>(resolve => { release = resolve; });
  const upload = vi.fn(async () => ({ key: 'agent-net-v3/unit-selected', sha256: 'a'.repeat(64) }));
  vi.doMock('@/device-link/agentNetMedia', async () => { started(); await ready; return { uploadMobileAgentNetMedia: upload }; });
  fake.target.mockReturnValue({});
  const legacy = vi.fn();
  const outcome = uploadMobileAttachment(candidate, new Uint8Array([1]).buffer, { token: 'unit-unused-token',
    deviceId, sharedTaskId: 'unit-shared-task', deps: { apiFetch: legacy, fetch: legacy } }).catch(error => error);
  await importing; setMobileAuthOwner('other-owner'); release();
  expect(await outcome).toMatchObject({ message: 'AGENT_NET_OWNER_CHANGED' });
  expect(upload).not.toHaveBeenCalled(); expect(legacy).not.toHaveBeenCalled();
});

// Production socket startup must use the original V2 transport with the toggle
// off. With opt-in, even a never-answering UDP lookup cannot delay startup.
// Unit tier: one forced route, in-memory relay and native boundaries.
it.each([false, true])('keeps forced V2 startup independent of UDP discovery (enabled=%s)', async enabled => {
  fake.agentNetOnly = true;
  fake.enabled = enabled;
  const socket = new EventEmitter() as any;
  socket.close = () => socket.emit('close', 1000);
  const configureUdpServer = vi.fn();
  fake.createTransport.mockResolvedValue({ supports: () => true, configureUdpServer });
  fake.open.mockImplementation(async options => {
    await options.bindings.createTransport({});
    return socket;
  });
  const engine = { destroy: vi.fn() };
  const createEngine = vi.fn(async () => engine);
  fake.identity.mockResolvedValue({ api: { base: 'https://private.example.test',
    identity: { deviceId: 'phone' }, certificate: { networkId: 'private:test', expiresAt: Date.now() + 48 * 60 * 60_000 } },
    signer: {}, newTransportEngine: createEngine });
  let finishLookup!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>(resolve => { finishLookup = resolve; }));
  vi.stubGlobal('fetch', fetch);
  try {
    await expect(openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null })).resolves.toBe(socket);
    expect(fetch).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(configureUdpServer).not.toHaveBeenCalled();
    expect(fake.rawFetch).not.toHaveBeenCalled();
    expect(createEngine).toHaveBeenCalledWith(expect.any(Function), enabled);
    expect(fake.createTransport).toHaveBeenCalledWith(engine, { onLog: expect.any(Function) }, expect.any(Function), enabled);
  } finally {
    finishLookup?.(new Response(null, { status: 503 }));
    socket.close();
    vi.unstubAllGlobals();
  }
});

// The admission rule must exclude a still-certified peer missing from the
// official Device Link response, even on the first socket open. V2 directory
// display tests cannot exercise this startup boundary. Unit with raw HTTP fake.
it('applies the raw official Device Link list before opening the Agent-Net socket', async () => {
  fake.enabled = true;
  const events = new EventEmitter();
  const socket = Object.assign(events, { restrictPeers: vi.fn(), close: () => events.emit('close', 1000) });
  fake.open.mockResolvedValue(socket);
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }] });
  fake.readDirectory.mockResolvedValue({ devices: [{ certificate: { deviceId: 'removed-desktop' } }] });
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 48 * 60 * 60_000 } },
    signer: {}, newTransportEngine: async () => ({ destroy: vi.fn() }) });
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' });
    expect(fake.rawFetch).toHaveBeenCalledExactlyOnceWith('/api/device-link/devices',
      expect.objectContaining({ baseUrl: 'https://relay.example.test' }));
    expect(fake.open).toHaveBeenCalledWith(expect.objectContaining({ peerRule: { allowed: ['phone'], refused: [] } }));
  } finally { socket.close(); }
});

/** 测试价值
 * - 生产入口与可观察结果：手机 `openMobileAgentNetSocket`（DeviceLinkProvider 主连接的 createWebSocket 原样调用）：被移除过的手机
 *   不打开 Agent-Net 连接，开关被关掉并记下「被移除」（设置里提示重新打开即可重新加入），这次运行走 Device Link。
 * - 依据：2026-11-26 现场与用户定「被删后默认关掉，再打开就重新加入」：被删后重新登录的手机 Device Link 照常，但账号设备列表里
 *   没有它，同账号的电脑在 Agent-Net 上都拦它，开着 Agent-Net 的手机一台电脑都连不上、干等十几秒；身份被撤销时同样。
 * - 现有覆盖缺口：上一条只验证列表变成准入规则，没看列表里缺的是自己；撤销只在「仅使用加密连接」时走「已移除」。
 * - 最小失败输入：设备列表里只有别的电脑；身份准备回 DEVICE_REVOKED；列表读不到；开着「仅使用加密连接」。tier：unit，内存桩。 */
it('turns Agent-Net off as removed when the account list no longer has this phone or its identity was revoked', async () => {
  fake.enabled = true;
  const events = new EventEmitter();
  const socket = Object.assign(events, { restrictPeers: vi.fn(), close: () => events.emit('close', 1000) });
  fake.open.mockResolvedValue(socket);
  const destroy = vi.fn(async () => undefined);
  const identity = { api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 48 * 60 * 60_000 } },
    signer: {}, newTransportEngine: async () => ({ destroy }) };
  const open = () => openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' });
  const revoked = Object.assign(new Error('DEVICE_REVOKED'), { status: 403, code: 'DEVICE_REVOKED' });
  for (const [name, list, identityAnswer, removed] of [
    ['not on the account list', { devices: [{ deviceId: 'desktop' }] }, identity, true],
    ['identity revoked', { devices: [{ deviceId: 'phone' }] }, revoked, true],
    // Not a removal: the list cannot be read now, or this phone is on it.
    ['list unreadable', new Error('AGENT_NET_NETWORK_ERROR'), identity, false],
    ['on the list', { devices: [{ deviceId: 'phone' }, { deviceId: 'desktop' }] }, identity, false],
  ] as const) {
    stopMobileAgentNetRuntime(); fake.setPreferences.mockClear(); fake.open.mockClear();
    if (list instanceof Error) fake.rawFetch.mockRejectedValue(list); else fake.rawFetch.mockResolvedValue(list);
    if (identityAnswer instanceof Error) fake.identity.mockRejectedValue(identityAnswer); else fake.identity.mockResolvedValue(identityAnswer);
    if (removed) {
      await expect(open(), name).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
      expect(fake.open, name).not.toHaveBeenCalled();
      expect(fake.setPreferences, name).toHaveBeenCalledExactlyOnceWith({ enabled: false, removed: true });
      expect(mobileAgentNetIdentityRefused(), name).toBe(true); // The retry of this connection goes to Device Link.
    } else {
      await expect(open(), name).resolves.toBe(socket);
      expect(fake.setPreferences, name).not.toHaveBeenCalled();
      socket.close();
    }
  }
  // Live 4410 from the official relay also turns the switch off as removed (and stays off-hands under 「仅使用加密连接」).
  stopMobileAgentNetRuntime(); fake.onlyEncrypted = false; fake.setPreferences.mockClear(); fake.open.mockClear();
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }] }); fake.identity.mockResolvedValue(identity);
  await expect(open()).resolves.toBe(socket);
  const liveOptions = fake.open.mock.calls.at(-1)?.[0] as PortableSocketOptions;
  expect(liveOptions.onIdentityRefused?.('AGENT_NET_CLOSED_4410')).toBe(true);
  expect(fake.setPreferences).toHaveBeenCalledExactlyOnceWith({ enabled: false, removed: true });
  socket.close();

  // 「仅使用加密连接」: never turned off (that would fall back to unencrypted Device Link); "removed", with 「重新加入」, instead.
  // After 「重新加入」 clears the refusal, membership resets so the next connect re-reads the list instead of looping on the old one.
  stopMobileAgentNetRuntime(); fake.onlyEncrypted = true; fake.setPreferences.mockClear(); fake.open.mockClear();
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'desktop' }] }); fake.identity.mockResolvedValue(identity);
  await expect(open()).rejects.toBeInstanceOf(DeviceLinkRegistrationRemovedError);
  expect(fake.open).not.toHaveBeenCalled();
  expect(fake.setPreferences).not.toHaveBeenCalled();
  clearMobileAgentNetIdentityRefusal();
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'desktop' }, { deviceId: 'phone' }] });
  await expect(open()).resolves.toBe(socket);
  const encryptedOptions = fake.open.mock.calls.at(-1)?.[0] as PortableSocketOptions;
  expect(encryptedOptions.onIdentityRefused?.('AGENT_NET_CLOSED_4410')).toBe(false);
  expect(fake.setPreferences).not.toHaveBeenCalled();
  socket.close();
  stopMobileAgentNetRuntime();
});

/** 测试价值
 * - 生产入口与可观察结果：手机 `openMobileAgentNetSocket` 与 `notifyMobileAgentNetNetworkChanged`。
 *   ① 官方设备列表请求与身份准备并行启动（不等 Keystore 准备完才发 HTTP），且在打开 socket 前收口准入规则；
 *   ② 同账号同局域网 IP 后台重开时传入上次已验证的直连 UDP 候选与 `deferRelay: true`；
 *   ③ 本机局域网 IP 变化或收到 `routeChanged: true` 物理切网通知后，立即清空旧私网直连候选，不再向新网络重拨旧内网地址。
 * - Bug／规则依据：2026-11-21 真机（Redmi K40）冷启动串行瀑布多耗约 440 ms，后台 20s 回前台因丢弃上次验证过的直连地址每次重走中转握手多耗约 400 ms；
 *   同时故障半径要求私网记忆地址仅限本进程同本地 IP，切网或退登立即失效。
 * - 现有覆盖缺口：已有测试只验证 `peerRule` 结果，未验证并行启动顺序、同 IP 直连地址复用及切网失效边界。
 * - 最小失败输入：1 台同账号桌面设备、两次同 IP 打开、一次换 IP 打开与一次 `routeChanged` 打开。tier：unit，内存桩，无计时器等待。 */
it('starts the official device-list check in parallel with identity setup and scopes remembered direct addresses to the same local route', async () => {
  fake.enabled = true;
  const phone = generateIdentity('phone'), desktop = generateIdentity('desktop-lan');
  const { root, bootstrap } = createPrivateNetwork('Fast resume', phone);
  const desktopCert = { ...bootstrap.ownerCertificate, deviceId: desktop.deviceId, signingKey: desktop.signingKey, transportKey: desktop.transportKey };
  void root;
  vi.mocked(Network.getIpAddressAsync).mockResolvedValue('192.168.1.50');
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }, { deviceId: 'desktop-lan' }] });
  fake.readDirectory.mockResolvedValue({
    devices: [{ certificate: desktopCert, name: 'Desktop', online: false, remoteControlEnabled: true, capabilities: [] }],
    expiresAt: Date.now() + 60_000,
  });
  let sawParallelDeviceFetch = false;
  fake.identity.mockImplementation(async () => {
    await Promise.resolve();
    sawParallelDeviceFetch = fake.rawFetch.mock.calls.length === 1;
    return {
      api: { identity: phone, certificate: bootstrap.ownerCertificate },
      signer: {},
      newTransportEngine: async () => ({ destroy: vi.fn() }),
    };
  });
  const makeSocket = () => {
    const events = new EventEmitter();
    return Object.assign(events, { restrictPeers: vi.fn(), close: () => events.emit('close', 1000) });
  };
  const openedOptions: PortableSocketOptions[] = [];
  fake.open.mockImplementation(async (options) => {
    openedOptions.push(options);
    return makeSocket();
  });
  try {
    const first = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'token-1' });
    expect(sawParallelDeviceFetch).toBe(true);
    expect(openedOptions[0]?.deferRelay).toBeUndefined();
    expect(openedOptions[0]?.peerRule).toEqual({ allowed: ['phone', 'desktop-lan'], refused: [] });
    openedOptions[0]?.onDirectAddress?.('desktop-lan', { address: '192.168.1.10', port: 41000 });
    first?.close();

    const second = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'token-1' });
    expect(openedOptions[1]?.deferRelay).toBe(true);
    expect(openedOptions[1]?.initialCandidates?.get('desktop-lan')).toEqual({ address: '192.168.1.10', port: 41000 });
    // Public direct candidates remembered on Wi-Fi must also clear when the local route IP changes (e.g. Wi-Fi -> 5G).
    openedOptions[1]?.onDirectAddress?.('desktop-lan', { address: '203.0.113.10', port: 41000 });
    second?.close();

    vi.mocked(Network.getIpAddressAsync).mockResolvedValue('192.168.2.88');
    const third = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'token-1' });
    expect(openedOptions[2]?.deferRelay).toBeUndefined();
    expect(openedOptions[2]?.initialCandidates).toBeUndefined();
    openedOptions[2]?.onDirectAddress?.('desktop-lan', { address: '192.168.2.10', port: 41000 });
    third?.close();

    notifyMobileAgentNetNetworkChanged({ routeChanged: true });
    const fourth = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'token-1' });
    expect(openedOptions[3]?.deferRelay).toBeUndefined();
    expect(openedOptions[3]?.initialCandidates).toBeUndefined();
    fourth?.close();
  } finally {
    stopMobileAgentNetRuntime();
  }
});

/** 测试价值
 * - 生产入口与可观察结果：手机 `openMobileAgentNetSocket` 与 `isMobileAgentNetActive` 在身份被 Agent-Net 永久撤销时的回退。
 *   当 WebSocket 握手被服务端直接断开（`AGENT_NET_SOCKET_ERROR`）、进程因本地目录缓存仍打开离线 `AgentNetSocket` 时，
 *   一次 `/directory` 探针确认 403 后立即记录 `mobileAgentNetIdentityRefused` 并以 `1006` 关闭该虚活连接，使主连接回退到
 *   Device Link（未重登时暴露真实 `4410` 已移除提示，已重登时恢复正常连接）；纯离线（`status: 0`）不误标被拒。
 * - Bug／规则依据：2026-11-21 Redmi K40 真机被从设备列表删除后，服务端 `server.ts` 对已撤销身份执行 `socket.destroy()`，
 *   手机因 `cachedDirectory` 保持虚活显示「Relay 已连接」，掩盖 `4410` 且重登后仍卡死；对齐桌面端 `agent-net-device-removal.md`。
 * - 现有覆盖缺口：已有离线用例没有 `api.directory` 403 与 0 状态码对照，未覆盖手机身份被拒后的回退。
 * - 最小失败输入：1 次离线（`status: 0`）保持 Agent-Net 开启 + 1 次被拒（`status: 403`）关闭虚活连接并切回 Device Link。
 * - tier：unit，真实 `AgentNetSocket.openWithBindings`，内存传输，无计时器等待；约 15 毫秒。
 *
 * 2026-11-30 补：被拒后手机签给电脑的「开没开 Agent-Net」声明（真实 `mobileAgentNetTransportProof`，Device Link 建链时带上）
 * 必须说「没开」，并在手机诊断日志里记下服务的回答。现场：开关开着时被拒，手机仍签「开着」，Lizi 与 XDMacS 对它的每个 Device
 * Link 请求都回 92 字节的「Encrypted transport required」，XDMBP 丢掉它的建链（15 秒超时）；手机日志里没有任何被拒的记录。
 * 修复前被拒两行的声明为 true、日志里没有原因。 */
it.each([
  ['keeps offline cache mode when the directory check fails transiently', 'socket-error-0', false, null],
  ['closes the cached socket and falls back to Device Link when the identity is revoked (403)', 'socket-error-403', true, 'DEVICE_REVOKED'],
  ['shows removal when the encrypted-only phone cold starts with a revoked credential', 'encrypted-revoked', true, null],
  ['converts a deferred-relay explicit 403 upgrade rejection into 1006 Device Link fallback instead of terminal 4410', 'deferred-403', true, 'AGENT_NET_UPGRADE_403'],
] as const)('verifies a failed initial relay handshake once via directory: %s', async (_label, mode, shouldRefuse, loggedReason) => {
  fake.enabled = true;
  const logged: { level: string; args: unknown[] }[] = [];
  setMobileDebugSink((level, _scope, args) => { logged.push({ level, args }); });
  fake.modeIdentity = { seed: Buffer.alloc(32, 7).toString('base64url'), context: 'unit-slot', deviceId: 'phone' };
  const { mobileAgentNetTransportProof } = await vi.importActual<typeof import('@/device-link/agentNetMode')>('@/device-link/agentNetMode');
  const saysOn = () => (mobileAgentNetTransportProof('desktop-lan', 'unit-request') as { enabled?: unknown } | undefined)?.enabled;
  fake.onlyEncrypted = mode === 'encrypted-revoked';
  const identity = generateIdentity('phone'), desktop = generateIdentity('desktop-lan');
  const { bootstrap } = createPrivateNetwork('Revoked mobile', identity);
  const desktopCert = { ...bootstrap.ownerCertificate, deviceId: desktop.deviceId, signingKey: desktop.signingKey, transportKey: desktop.transportKey };
  const { AgentNetSocket: RealSocket } = await vi.importActual<typeof import('@cindy/agent-net/portable')>('@cindy/agent-net/portable');
  fake.open.mockImplementation(RealSocket.openWithBindings.bind(RealSocket));
  fake.createTransport.mockResolvedValue({ id: 'phone', dial: {}, connect: vi.fn(async () => new Promise(() => {})), supports: () => false, close: async () => undefined });
  vi.mocked(Network.getIpAddressAsync).mockResolvedValue('192.168.1.50');
  if (mode === 'deferred-403') {
    fake.readDirectory.mockResolvedValue({
      devices: [{ certificate: desktopCert, name: 'Desktop', online: false, remoteControlEnabled: true, capabilities: [] }],
      expiresAt: Date.now() + 60_000,
    });
  }
  let rejectDeferred!: (error: Error) => void;
  let useDeferred = false;
  const directory = vi.fn(async () => {
    const status = mode === 'socket-error-403' || mode === 'encrypted-revoked' ? 403 : 0;
    const code = status === 403 ? 'DEVICE_REVOKED' : 'AGENT_NET_NETWORK_ERROR';
    throw Object.assign(new Error(code), { status, code });
  });
  fake.identity.mockResolvedValue({
    api: {
      base: 'https://agent-net.example.test', rootPublicKey: bootstrap.rootPublicKey,
      identity, certificate: bootstrap.ownerCertificate,
      connect: async () => {
        if (useDeferred) return new Promise((_resolve, reject) => { rejectDeferred = reject; });
        throw new Error('AGENT_NET_SOCKET_ERROR');
      },
      directory,
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn() }),
  });
  try {
    if (mode === 'deferred-403') {
      const seed = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
      // Seed a remembered direct LAN candidate on the same IP so the next open uses `deferRelay: true`.
      fake.open.mock.calls.at(-1)![0].onDirectAddress?.('desktop-lan', { address: '192.168.1.10', port: 41000 });
      seed?.close();
      directory.mockClear();
      useDeferred = true;
    }
    const socket = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    expect(socket).not.toBeNull();
    if (mode === 'deferred-403') expect(fake.open.mock.calls.at(-1)![0].deferRelay).toBe(true);
    const closedCode = new Promise<number>(resolve => socket!.once('close', code => resolve(code)));
    if (mode === 'deferred-403') rejectDeferred(new Error('AGENT_NET_UPGRADE_403'));
    if (shouldRefuse) {
      await expect(closedCode).resolves.toBe(fake.onlyEncrypted ? 4410 : 1006);
      expect(mobileAgentNetIdentityRefused()).toBe(!fake.onlyEncrypted);
      expect(isMobileAgentNetActive()).toBe(fake.onlyEncrypted);
      if (mode === 'deferred-403') expect(directory).not.toHaveBeenCalled();
    } else {
      await Promise.resolve();
      await Promise.resolve();
      expect(mobileAgentNetIdentityRefused()).toBe(false);
      expect(isMobileAgentNetActive()).toBe(true);
      socket?.close();
    }
    // Running on Device Link after a refusal it says "off"; 「仅使用加密连接」 has no Device Link and keeps "on".
    expect(saysOn()).toBe(!(shouldRefuse && !fake.onlyEncrypted));
    const refusals = logged.filter(entry => entry.args[0] === 'agent-net refused this phone; running on Device Link');
    expect(refusals).toEqual(loggedReason ? [{ level: 'warn', args: [expect.any(String), { reason: loggedReason }] }] : []);
  } finally {
    setMobileDebugSink(undefined);
    stopMobileAgentNetRuntime();
  }
});

/**
 * 测试价值
 * - 生产入口与可观察结果：手机 `openMobileAgentNetSocket` 在官方网络下补充对向官方区域 STUN（经 `configureStunServers`），
 *   保持 `configureUdpServer` 仅指向主中转；不阻塞建链。
 * - Bug／规则依据：双区官方 STUN 探测在手机端同样生效且不破坏既有自建中转隔离。
 * - 现有覆盖缺口：已有 mobile 测试仅覆盖 `private.example.test` 自建路由，未验证官方双区 STUN 路径。
 * - 最小失败输入：官方 `https://agent-net.cindy.com.cn` 建链，双区 `/api/agent-net/info` 均返回 STUN。
 * - tier：unit（内存桩与 mock fetch，无真实网络或等待）。
 */
it('supplements peer official region STUN on mobile official network without changing relayUdpServer', async () => {
  fake.enabled = true;
  fake.agentNetOnly = false;
  const socket = Object.assign(new EventEmitter(), { restrictPeers: vi.fn(), close: vi.fn(), replaceRelayConnection: vi.fn() });
  const suspend = vi.fn();
  Object.assign(fake.presentation, { rtcOffer: vi.fn(), rtcAnswer: vi.fn(), rtcSend: vi.fn(), rtcClose: vi.fn(),
    rtcSuspend: suspend, addListener: () => ({ remove() {} }) });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const configureUdpServer = vi.fn(async () => undefined);
  const configureStunServers = vi.fn(async () => undefined);
  fake.createTransport.mockResolvedValue({ supports: () => true, configureUdpServer, configureStunServers });
  fake.open.mockImplementation(async options => {
    await options.bindings.createTransport({});
    return socket;
  });
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }] });
  fake.identity.mockResolvedValue({
    api: {
      base: 'https://agent-net.cindy.com.cn',
      identity: { deviceId: 'phone' },
      certificate: { networkId: 'account:mobile', expiresAt: Date.now() + 48 * 60 * 60_000 },
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn() }),
  });
  const fetchMock = vi.fn(async (url: string) => {
    if (url === 'https://agent-net.cindy.com.cn/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.com.cn', features: [] });
    }
    if (url === 'https://agent-net.cindy.app/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.app', features: [] });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    await expect(openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' })).resolves.toBe(socket);
    await vi.waitFor(() => {
      expect(configureUdpServer).toHaveBeenCalledWith('agent-net-stun.cindy.com.cn:3479');
      expect(configureStunServers).toHaveBeenCalledWith([
        'agent-net-stun.cindy.com.cn:3479',
        'agent-net-stun.cindy.app:3479',
      ]);
    });
    const transportOptions = fake.createTransport.mock.calls[0][1];
    expect(transportOptions.webrtcRole).toBe('initiator');
    const closed = vi.fn();
    transportOptions.webrtcRuntime.create('old-route', { closed });
    notifyMobileAgentNetNetworkChanged({ routeChanged: true });
    expect(closed).toHaveBeenCalledOnce();
    expect(socket.replaceRelayConnection).toHaveBeenCalledOnce();
    transportOptions.webrtcRuntime.create('new-route', { closed });
    stopMobileAgentNetRuntime();
    expect(closed).toHaveBeenCalledTimes(2);
    expect(suspend).toHaveBeenCalledTimes(2);
  } finally {
    stopMobileAgentNetRuntime();
    vi.unstubAllGlobals();
  }
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`openMobileAgentNetSocket` 优先经原生 `localIpAddresses` 采集全网卡 IPv4/IPv6（含蜂窝与 Tailscale），
 *   旧二进制缺失时无缝回退 `expo-network`；并在原生支持 `resolveHost` 时把 Fake-IP 避让解析器交给 `NativeTransport.create`。
 * - Bug／规则依据：`expo-network` 在 iOS 上写死只读 `AF_INET && en*`，丢掉蜂窝/VPN/IPv6；移动端原未传 `resolveUdpServer`，
 *   透明代理 Fake-IP `198.18.0.0/15` 会污染 STUN 与中转 UDP。
 * - 现有覆盖缺口：既有测试仅验证单 IP 记忆与日志，未验证全网卡候选清洗、OTA 回退及 Fake-IP DoH 避让。
 * - 最小失败输入：原生返回混合多网卡地址与 Fake-IP 解析结果，随后在无原生能力时回退 `expo-network`。
 * - tier：unit（内存桩与 mock fetch，无真实网络或等待）。
 */
it('enumerates multi-interface local candidates with OTA fallback and wires Fake-IP DoH bypass into NativeTransport', async () => {
  fake.enabled = true;
  fake.agentNetOnly = false;
  const socket = Object.assign(new EventEmitter(), { restrictPeers: vi.fn(), close: vi.fn() });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  let captured: { options?: Record<string, unknown>; readAddresses?: () => Promise<string[]> } = {};
  fake.createTransport.mockImplementation(async (_engine, options, readAddresses) => {
    captured = { options, readAddresses };
    return { supports: () => false };
  });
  fake.open.mockImplementation(async options => {
    await options.bindings.createTransport({});
    return socket;
  });
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }] });
  fake.identity.mockResolvedValue({
    api: {
      base: 'https://agent-net.example.test',
      identity: { deviceId: 'phone' },
      certificate: { networkId: 'account:mobile', expiresAt: Date.now() + 48 * 60 * 60_000 },
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn() }),
  });

  // 1) Native multi-interface IPv4 + IPv6 + Fake-IP DoH bypass
  fake.nativeLocalIps = async () => [
    '192.168.68.59',
    '100.64.0.12',
    '2406:e000:1234::5',
    'fe80::1%en0',
    '127.0.0.1',
    '169.254.1.1',
    '0.0.0.0',
    '100.64.0.12',
  ];
  fake.nativeResolveHost = async (host) => (host === 'fake.example.test' ? '198.18.0.42' : '203.0.113.55');
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('https://1.1.1.1/')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '198.51.100.88' }] }), { status: 200 });
    }
    return new Response('err', { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    await expect(openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' })).resolves.toBe(socket);
    expect(await captured.readAddresses?.()).toEqual(['192.168.68.59', '100.64.0.12', '2406:e000:1234::5']);
    const resolveUdpServer = captured.options?.resolveUdpServer as ((server: string) => Promise<string>) | undefined;
    expect(typeof resolveUdpServer).toBe('function');
    expect(await resolveUdpServer?.('normal.example.test:3478')).toBe('203.0.113.55:3478');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await resolveUdpServer?.('fake.example.test:3478')).toBe('198.51.100.88:3478');
    expect(fetchMock).toHaveBeenCalled();
  } finally {
    stopMobileAgentNetRuntime();
    vi.unstubAllGlobals();
  }

  // 2) Older OTA binary without localIpAddresses / resolveHost falls back to expo-network cleanly
  fake.nativeLocalIps = null;
  fake.nativeResolveHost = null;
  vi.mocked(Network.getIpAddressAsync).mockResolvedValue('192.168.1.77');
  captured = {};
  try {
    await expect(openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' })).resolves.toBe(socket);
    expect(await captured.readAddresses?.()).toEqual(['192.168.1.77']);
    expect(captured.options?.resolveUdpServer).toBeUndefined();
    expect(captured.options?.webrtcRuntime).toBeUndefined();
  } finally {
    stopMobileAgentNetRuntime();
  }
});

// Regression: slow /api/device-link/devices must not stall Agent-Net socket open for 3 full seconds;
// bounding pre-open wait to 1s still enforces peer restrictions and mid-open self-removal if the list arrives later.
it('bounds pre-open device-list wait to 1s while still enforcing a late removal response', async () => {
  vi.useFakeTimers();
  fake.enabled = true;
  fake.onlyEncrypted = true;
  const mockIdentity = {
    api: {
      base: 'https://agent-net.example.test',
      identity: { deviceId: 'phone' },
      certificate: { deviceId: 'phone', networkId: 'account:mobile', expiresAt: Date.now() + 48 * 60 * 60_000 },
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn() }),
  };
  fake.identity.mockResolvedValue(mockIdentity);

  // Case 1: device list arrives AFTER socket finishes opening -> 1s bound triggers open, late list restricts peers.
  let resolveDevices!: (value: { devices: { deviceId: string }[] }) => void;
  fake.rawFetch.mockImplementationOnce(() => new Promise<{ devices: { deviceId: string }[] }>((resolve) => {
    resolveDevices = resolve;
  }));
  const socket1 = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    useSessions: vi.fn(),
    restrictPeers: vi.fn(),
    knowsPeer: () => false,
    supports: () => false,
  });
  fake.open.mockResolvedValueOnce(socket1);
  try {
    const opening = openMobileAgentNetSocket({
      deviceId: 'phone',
      deviceName: 'Phone',
      getAccessToken: async () => 'unit-only',
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(fake.open).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(opening).resolves.toBe(socket1);
    expect(fake.open).toHaveBeenCalledTimes(1);

    resolveDevices({ devices: [{ deviceId: 'phone' }, { deviceId: 'mac-studio' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket1.restrictPeers).toHaveBeenLastCalledWith(expect.objectContaining({
      allowed: ['phone', 'mac-studio'],
    }));
  } finally {
    stopMobileAgentNetRuntime();
  }

  // Case 2: device list arrives WHILE openWithBindings is in flight and omits this phone -> post-open check closes with 4410.
  let resolveDevices2!: (value: { devices: { deviceId: string }[] }) => void;
  let resolveOpen2!: (value: unknown) => void;
  fake.rawFetch.mockImplementationOnce(() => new Promise<{ devices: { deviceId: string }[] }>((resolve) => {
    resolveDevices2 = resolve;
  }));
  const socket2 = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    useSessions: vi.fn(),
    restrictPeers: vi.fn(),
    knowsPeer: () => false,
    supports: () => false,
  });
  fake.open.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen2 = resolve; }));
  try {
    const opening2 = openMobileAgentNetSocket({
      deviceId: 'phone',
      deviceName: 'Phone',
      getAccessToken: async () => 'unit-only',
    });
    const outcome2 = opening2.catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.open).toHaveBeenCalledTimes(2);
    resolveDevices2({ devices: [{ deviceId: 'mac-studio' }] });
    await vi.advanceTimersByTimeAsync(0);
    resolveOpen2(socket2);
    expect(await outcome2).toBeInstanceOf(DeviceLinkRegistrationRemovedError);
    expect(socket2.close).toHaveBeenCalledWith(4410);
  } finally {
    stopMobileAgentNetRuntime();
    vi.useRealTimers();
  }
});

// 测试价值（弱网优化 PR-5：移动端中转建连失败节流日志与恢复日志）
// - 生产入口与可观察结果：`openMobileAgentNetSocket` 向 `AgentNetSocket.openWithBindings` 注册的 `onRelayConnectFailed` /
//   `onRelayConnected` 回调将中转建连失败（仅脱敏错误码、尝试次数与退避时长）节流写入 `mobileDebugLog`（第 1、3、10、20... 次），
//   恢复连接时写一条 `agent-net relay connected`，解决弱网全程 0 日志的盲区且避免日志风暴。
// - Bug／规则依据：2026-12-07 航班弱网 iPhone 3 小时 0 条 agent-net 日志。
// - 现有覆盖缺口：已有测试未覆盖中转建连失败节流与恢复连接诊断上报。
// - 最小失败输入：连续触发 10 次 `onRelayConnectFailed` 与 1 次 `onRelayConnected`。tier：unit。
it('logs throttled agent-net relay connect failures and recovery via mobileDebugLog', async () => {
  fake.enabled = true;
  fake.rawFetch.mockResolvedValueOnce({ devices: [{ deviceId: 'phone' }] });
  const mockIdentity = {
    api: {
      base: 'https://agent-net.example.test',
      identity: { deviceId: 'phone' },
      certificate: { deviceId: 'phone', networkId: 'account:mobile', expiresAt: Date.now() + 48 * 60 * 60_000 },
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn(async () => undefined) }),
  };
  fake.identity.mockResolvedValue(mockIdentity);
  let capturedOptions: PortableSocketOptions | undefined;
  const socket = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    useSessions: vi.fn(),
    restrictPeers: vi.fn(),
    knowsPeer: () => false,
    supports: () => false,
    relayRoute: () => ({ via: 'websocket' as const, rttMs: null }),
  });
  fake.open.mockImplementationOnce(async (opts: PortableSocketOptions) => {
    capturedOptions = opts;
    return socket;
  });
  const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => {
    logs.push({ level, scope, args });
  });
  try {
    await expect(openMobileAgentNetSocket({
      deviceId: 'phone',
      deviceName: 'Phone',
      getAccessToken: async () => 'unit-only',
    })).resolves.toBe(socket);

    for (let attempt = 1; attempt <= 10; attempt++) {
      capturedOptions?.onRelayConnectFailed?.('AGENT_NET_HANDSHAKE_TIMEOUT', attempt, attempt * 500);
    }
    capturedOptions?.onRelayConnected?.(11);

    const failureLogs = logs.filter((entry) => entry.args[0] === 'agent-net relay connect failed');
    expect(failureLogs.map((entry) => entry.args[1])).toEqual([
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 1, retryMs: 500 },
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 3, retryMs: 1_500 },
      { reason: 'AGENT_NET_HANDSHAKE_TIMEOUT', attempt: 10, retryMs: 5_000 },
    ]);
    const connectedLogs = logs.filter((entry) => entry.args[0] === 'agent-net relay connected');
    expect(connectedLogs).toEqual([
      {
        level: 'info',
        scope: 'device-link',
        args: ['agent-net relay connected', { attempt: 11, via: 'websocket' }],
      },
    ]);
  } finally {
    setMobileDebugSink(undefined);
    stopMobileAgentNetRuntime();
  }
});

it('logs structured rate-limited warnings when verifyMobileAgentNetTransportProof rejects a known peer', async () => {
  fake.enabled = true;
  fake.agentNetOnly = false;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers: vi.fn(),
    close: vi.fn(),
    knowsPeer: (peer: string) => peer === 'mac-peer',
    certificateFor: () => ({
      deviceId: 'mac-peer',
      identity: { signingKey: 'invalid-signing-key', transportKey: 'invalid-transport-key' },
    }),
  });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  fake.open.mockResolvedValue(socket);
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }, { deviceId: 'mac-peer' }] });
  fake.identity.mockResolvedValue({
    api: {
      base: 'https://agent-net.example.test',
      identity: { deviceId: 'phone' },
      certificate: { networkId: 'account:mobile', expiresAt: Date.now() + 48 * 60 * 60_000 },
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn() }),
  });

  const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => {
    logs.push({ level, scope, args });
  });
  try {
    await openMobileAgentNetSocket({
      deviceId: 'phone',
      deviceName: 'Phone',
      getAccessToken: async () => 'unit-only',
    });
    expect(verifyMobileAgentNetTransportProof('mac-peer', 'req-1', undefined)).toBe(false);
    // Repeated failure within 30s is rate-limited.
    expect(verifyMobileAgentNetTransportProof('mac-peer', 'req-2', undefined)).toBe(false);
    const warns = logs.filter((entry) => entry.args[0] === 'agent-net transport attestation rejected');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      level: 'warn',
      scope: 'device-link',
      args: ['agent-net transport attestation rejected', expect.objectContaining({
        reason: 'missing-proof',
        hasCert: true,
        hasProof: false,
      })],
    });
  } finally {
    setMobileDebugSink(undefined);
    stopMobileAgentNetRuntime();
  }
});
