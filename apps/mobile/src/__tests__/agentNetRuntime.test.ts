import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { AppState } from 'react-native';
import { DeviceLinkRegistrationRemovedError, PROTOCOL_VERSION, RoutedDeviceLinkClient, sharedTaskHostPeer, type Envelope } from '@cindy/device-link';
import {
  AGENT_NET_WEBRTC_CAPABILITY,
  AGENT_NET_WEBRTC_RESPONDER_CAPABILITY,
  AgentNetSessionLinks,
  AgentNetWebRtcOverlay,
  routeSessionPeers,
  type AgentNetIceServer,
} from '@cindy/agent-net/portable';
import { focusRecoverySession } from '@/device-link/foregroundRecovery';
import { ensureOnlineForRequest } from '@/device-link/connectReady';
import { createPrivateNetwork, generateIdentity, verifyCertificate } from '../../../../packages/agent-net-relay/src/index.js';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { parseAttachmentOssRef } from '@/session/attachmentOssRef';
import { observeCrashWork } from '../debug/androidCrashWork';

const fake = vi.hoisted(() => ({ target: vi.fn(), open: vi.fn(), identity: vi.fn(), joined: true, enabled: false, agentNetOnly: false,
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
vi.mock('@/device-link/agentNetIdentity', () => ({ hasStoredMobileOfficialAgentNetIdentity: async () => fake.joined, ensureMobileAgentNetIdentity: fake.identity, clearMobileAgentNetIdentity: vi.fn(), currentMobileAgentNetIdentity: () => null,
  currentMobileAgentNetModeIdentity: () => fake.modeIdentity }));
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

import { subscribePeerDeliveryRecovery } from '@/device-link/peerDeliveryRecovery';
import type { PortableSocketOptions } from '@cindy/agent-net/portable';
import * as Network from 'expo-network';
import { clearMobileAgentNetIdentityRefusal, openMobileAgentNetSocket, isMobileAgentNetActive, mobileAgentNetIdentityRefused,
  mobileAgentNetShouldUseLegacyPeer, mobileAgentNetShouldProbeLegacyPeer,
  isMobileAgentNetDirectoryPending, isMobileAgentNetPeerSlow, mobileAgentNetPeerConnectedAt, notifyMobileAgentNetNetworkChanged,
  stopMobileAgentNetRuntime, subscribeMobileAgentNetDirectory, subscribeMobileAgentNetFailedDial, subscribeMobileAgentNetReachability, verifyMobileAgentNetTransportProof } from '@/device-link/agentNetRuntime';
import { uploadMobileAttachment, uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { canUploadEncryptedMobileMedia, prepareMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { AGENT_NET_MEDIA_DIRECTORY_WAIT_MS, DEVICE_LINK_DEVICE_LIST_TIMEOUT_MS } from '@/device-link/networkWaitBudgets';
beforeEach(() => {
  for (const key of Object.keys(fake.presentation)) delete fake.presentation[key];
  fake.routeGeneration = 0; fake.preferencesGeneration = 0; fake.preferencesReady = true;
  fake.modeIdentity = null; fake.joined = true;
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

it('signals pending sends once per restored relay only for enabled online relay peers', async () => {
  fake.enabled = true;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers: vi.fn(), close: vi.fn(), relayConnected: () => true,
    pathTo: (id: string) => id === 'direct' ? 'direct' : 'relay',
  });
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  fake.open.mockResolvedValue(socket);
  const listener = vi.fn();
  const off = subscribePeerDeliveryRecovery(listener);
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    const options: PortableSocketOptions = fake.open.mock.lastCall![0];
    const directory = ['pc', 'direct', 'disabled', 'offline'].map(deviceId => ({
      certificate: { deviceId }, online: deviceId !== 'offline', remoteControlEnabled: deviceId !== 'disabled',
    })) as Parameters<NonNullable<PortableSocketOptions['onDirectory']>>[0];
    options.onDirectory?.(directory);
    expect(listener).not.toHaveBeenCalled();
    options.onRelayClosed?.(1012);
    options.onRelayConnected?.(2);
    options.onDirectory?.(directory);
    options.onDirectory?.(directory);
    expect(listener.mock.calls).toEqual([['pc']]);
    options.onDirectory?.(directory.map(view => ({ ...view, online: true })));
    expect(listener.mock.calls).toEqual([['pc'], ['offline']]);
    stopMobileAgentNetRuntime();
    options.onRelayClosed?.(1012);
    options.onDirectory?.(directory);
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    off();
    stopMobileAgentNetRuntime();
  }
});

it('records every computer dial with its wait and reason, and announces only failures of computers listed online', async () => {
  fake.enabled = true;
  const socket = Object.assign(new EventEmitter(), { restrictPeers: vi.fn(), close: vi.fn(), checkControllerOpen: vi.fn() });
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  fake.open.mockResolvedValue(socket);
  const logged: Array<{ level: string; args: unknown[] }> = [];
  setMobileDebugSink((level, _scope, args) => { logged.push({ level, args }); });
  const failed = vi.fn(), changed = vi.fn();
  const offs = [subscribeMobileAgentNetFailedDial(failed), subscribeMobileAgentNetReachability(changed)];
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    const options: PortableSocketOptions = fake.open.mock.lastCall![0];
    changed.mockClear();
    const release = focusRecoverySession('studio', 'active-session');
    try {
      expect(socket.checkControllerOpen).toHaveBeenCalledWith('studio');
      expect(options.shouldProbeControllerOpen?.('studio')).toBe(true);
      expect(options.shouldProbeControllerOpen?.('another-device')).toBe(false);
      options.onControllerProbe?.('started', 4000);
      expect(logged.find(entry => entry.args[0] === 'agent-net controller probe')?.args[1]).toEqual({ outcome: 'started', elapsedMs: 4000 });
    } finally { release(); }
    expect(options.shouldProbeControllerOpen?.('studio')).toBe(false);
    const report = { outcome: 'failed', route: 'relay', attempt: 2, reason: 'NATIVE_CONNECT_TIMEOUT', elapsedMs: 30_010, timeoutMs: 30_000,
      timeoutBasis: 'relay-rtt', rttMs: 26_500, lanTried: false, listedOnline: true, relayConnected: true } as const;
    options.onPeerDial?.('studio', report);
    options.onPeerDial?.('studio', { ...report, listedOnline: false });
    options.onPeerDial?.('studio', { ...report, outcome: 'connected', attempt: null, reason: null });
    expect(failed.mock.calls).toEqual([['studio']]);
    options.onPeerDialSlow?.('studio');
    expect(changed).toHaveBeenCalledTimes(4);
    const dials = logged.filter(entry => entry.args[0] === 'agent-net dial');
    expect(dials.map(entry => entry.level)).toEqual(['warn', 'warn', 'info']);
    expect(dials[0]!.args[1]).toEqual({ peer: 'studio', outcome: 'failed', attempt: 2, reason: 'NATIVE_CONNECT_TIMEOUT', waitedMs: 30_010,
      limitMs: 30_000, limitBasis: 'relay-rtt', rttMs: 26_500, route: 'relay', lanTried: false, listedOnline: true, relayConnected: true });
    stopMobileAgentNetRuntime();
    changed.mockClear();
    options.onPeerDial?.('studio', report);
    options.onPeerDialSlow?.('studio');
    expect(failed).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
  } finally {
    offs.forEach(off => off());
    setMobileDebugSink(undefined);
    stopMobileAgentNetRuntime();
  }
});

it('calls a computer slow while it is being retried or the relay cannot be reached, never once it is connected or confirmed offline', async () => {
  fake.enabled = true;
  let path: string | null = null, retrying = false, relay = true, listed = true;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers: vi.fn(), close: vi.fn(), relayConnected: () => relay, knowsPeer: (id: string) => id === 'studio',
    pathTo: () => path, isRetryingPeer: () => retrying, supports: () => listed,
  });
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  fake.open.mockResolvedValue(socket);
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    const options: PortableSocketOptions = fake.open.mock.lastCall![0];
    expect(isMobileAgentNetPeerSlow('studio')).toBe(false);
    retrying = true;
    expect(isMobileAgentNetPeerSlow('studio')).toBe(true);
    expect(isMobileAgentNetPeerSlow('unknown')).toBe(false);
    path = 'relay';
    expect(isMobileAgentNetPeerSlow('studio')).toBe(false);
    path = null; retrying = false; relay = false;
    options.onRelayConnectFailed?.('AGENT_NET_HANDSHAKE_TIMEOUT', 1, 1_000);
    expect(isMobileAgentNetPeerSlow('studio')).toBe(true);
    options.onDirectory?.([]);
    expect(isMobileAgentNetPeerSlow('studio')).toBe(true);
    listed = false;
    expect(isMobileAgentNetPeerSlow('studio')).toBe(false);
    listed = true; relay = true;
    options.onRelayConnected?.(2);
    expect(isMobileAgentNetPeerSlow('studio')).toBe(false);
  } finally { stopMobileAgentNetRuntime(); }
});

it('wakes reused sessions after silent relay replacement, late path selection and direct recovery', async () => {
  fake.enabled = true;
  const paths = new Map<string, 'relay' | 'direct'>([['pc', 'relay'], ['disabled', 'relay'], ['offline', 'relay']]);
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers: vi.fn(), close: vi.fn(), relayConnected: () => true,
    pathTo: (id: string) => paths.get(id) ?? null,
  });
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  fake.open.mockResolvedValue(socket);
  const listener = vi.fn();
  const off = subscribePeerDeliveryRecovery(listener);
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    const options: PortableSocketOptions = fake.open.mock.lastCall![0];
    const directory = ['pc', 'late', 'disabled', 'offline'].map(deviceId => ({
      certificate: { deviceId }, online: deviceId !== 'offline', remoteControlEnabled: deviceId !== 'disabled',
    })) as Parameters<NonNullable<PortableSocketOptions['onDirectory']>>[0];
    options.onDirectory?.(directory);
    options.onRelayConnected?.(1);
    expect(listener).not.toHaveBeenCalled();
    options.onDirectory?.(directory);
    options.onDirectory?.(directory);
    expect(listener.mock.calls).toEqual([['pc']]);
    paths.set('late', 'relay');
    options.onPathChanged?.('late', 'relay');
    options.onPathChanged?.('late', 'relay');
    options.onPathChanged?.('disabled', 'relay');
    options.onPathChanged?.('offline', 'relay');
    options.onPathChanged?.('unknown', 'direct');
    options.onDirectory?.(directory);
    expect(listener.mock.calls).toEqual([['pc'], ['late']]);
    paths.set('pc', 'direct');
    options.onPathChanged?.('pc', 'direct');
    options.onPathChanged?.('pc', 'direct');
    options.onDirectory?.(directory);
    expect(listener.mock.calls).toEqual([['pc'], ['late'], ['pc']]);
    options.onRelayClosed?.(1012);
    options.onPathChanged?.('pc', 'relay');
    expect(listener).toHaveBeenCalledTimes(3);
    options.onPathChanged?.('pc', 'direct');
    expect(listener.mock.calls.at(-1)).toEqual(['pc']);
    expect(listener).toHaveBeenCalledTimes(4);
    options.onRelayConnected?.(1);
    options.onDirectory?.(directory);
    expect(listener.mock.calls.slice(4)).toEqual([['late']]);
    setMobileAuthOwner('different-account');
    options.onPathChanged?.('late', 'direct');
    options.onRelayConnected?.(1);
    options.onDirectory?.(directory);
    expect(listener).toHaveBeenCalledTimes(5);
  } finally {
    off();
    stopMobileAgentNetRuntime();
  }
});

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
      await vi.advanceTimersByTimeAsync(AGENT_NET_MEDIA_DIRECTORY_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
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

it('sends the first handshake once on the ready primary when the live directory recognizes the target', async () => {
  vi.useFakeTimers();
  fake.enabled = true;
  const known = new Set<string>();
  const socket = () => Object.assign(new EventEmitter(), {
    send: vi.fn((_text: string) => {}), close: vi.fn(), bufferedAmount: 0,
  });
  const primary = Object.assign(socket(), {
    knowsPeer: (id: string) => known.has(id), supports: (id: string) => known.has(id),
    restrictPeers: vi.fn(), pathTo: () => null,
  });
  const legacy = socket();
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 172800000 } },
    newTransportEngine: async () => ({ destroy: vi.fn() }) });
  fake.open.mockResolvedValue(primary);
  const options = {
    getWsUrl: () => 'wss://relay.example.test', getToken: async () => 'unit-marker',
    getHello: () => ({ deviceName: 'Phone', platform: 'ios', appVersion: '1', remoteControlEnabled: false, busy: false }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const routed = new RoutedDeviceLinkClient({ ...options, createWebSocket: () => primary }, undefined, {
    active: () => true, useForPeer: mobileAgentNetShouldUseLegacyPeer, probeForPeer: mobileAgentNetShouldProbeLegacyPeer,
    options: { ...options, createWebSocket: () => legacy },
  });
  const client = routeSessionPeers(routed, new AgentNetSessionLinks({
    session: () => null, connectionEpoch: peer => routed.connectionFor(peer).getConnectionEpoch(),
    selfDeviceId: () => routed.getSelfDeviceId(), log: options.logger,
  }));
  const ack = (connection: typeof legacy) => {
    connection.emit('open');
    connection.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
      payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'phone', userId: 'unit-media-owner', capabilities: [] } }));
  };
  const opens = (connection: typeof legacy) => connection.send.mock.calls
    .map(([text]) => JSON.parse(text) as Envelope).filter(frame => frame.kind === 'link-open');
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    const directory: PortableSocketOptions = fake.open.mock.lastCall![0];
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    ack(primary);
    expect(client.connectionFor('pc')).toBe(routed.legacyConnection());
    const opened = ensureOnlineForRequest(client, 'pc').then(() => client.openLink('pc', {}));
    const publish = (deviceId: string) => {
      known.add(deviceId);
      directory.onDirectory?.([...known].map(id => ({
        certificate: { deviceId: id }, online: true, remoteControlEnabled: true,
      })) as Parameters<NonNullable<PortableSocketOptions['onDirectory']>>[0]);
    };
    publish('other');
    await vi.advanceTimersByTimeAsync(100);
    expect(opens(primary)).toHaveLength(0);
    publish('pc');
    expect(client.connectionFor('pc')).toBe(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(opens(primary)).toHaveLength(1);
    primary.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, kind: 'link-accept', id: opens(primary)[0].id,
      src: 'pc', payload: { appVersion: '1', allowlistHash: 'unit' } }));
    await expect(opened).resolves.toMatchObject({ allowlistHash: 'unit' });
    ack(legacy);
    publish('pc');
    await vi.advanceTimersByTimeAsync(0);
    expect(opens(primary)).toHaveLength(1);
    expect(opens(legacy)).toHaveLength(0);
  } finally {
    client.stop();
    stopMobileAgentNetRuntime();
    vi.useRealTimers();
  }
});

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
      expect.objectContaining({ baseUrl: 'https://relay.example.test', timeoutMs: DEVICE_LINK_DEVICE_LIST_TIMEOUT_MS }));
    expect(fake.open).toHaveBeenCalledWith(expect.objectContaining({ peerRule: { allowed: ['phone'], refused: [] } }));
  } finally { socket.close(); }
});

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
      expect(mobileAgentNetIdentityRefused(), name).toBe(true);
    } else {
      await expect(open(), name).resolves.toBe(socket);
      expect(fake.setPreferences, name).not.toHaveBeenCalled();
      socket.close();
    }
  }
  stopMobileAgentNetRuntime(); fake.onlyEncrypted = false; fake.setPreferences.mockClear(); fake.open.mockClear();
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'phone' }] }); fake.identity.mockResolvedValue(identity);
  await expect(open()).resolves.toBe(socket);
  const liveOptions = fake.open.mock.calls.at(-1)?.[0] as PortableSocketOptions;
  expect(liveOptions.onIdentityRefused?.('AGENT_NET_CLOSED_4410')).toBe(true);
  expect(fake.setPreferences).toHaveBeenCalledExactlyOnceWith({ enabled: false, removed: true });
  socket.close();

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

it('waits for a newly signed-in phone to reach the account list instead of enrolling it or turning Agent-Net off as removed', async () => {
  fake.enabled = true; fake.joined = false;
  const events = new EventEmitter();
  const socket = Object.assign(events, { restrictPeers: vi.fn(), close: () => events.emit('close', 1000) });
  fake.open.mockResolvedValue(socket);
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 48 * 60 * 60_000 } },
    signer: {}, newTransportEngine: async () => ({ destroy: vi.fn() }) });
  const open = () => openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' });
  fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'desktop' }] });
  try {
    await expect(open()).rejects.toThrow('AGENT_NET_DEVICE_REGISTRATION_PENDING');
    expect(fake.identity).not.toHaveBeenCalled();
    expect(fake.setPreferences).not.toHaveBeenCalled();
    expect(mobileAgentNetIdentityRefused()).toBe(false);
    fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'desktop' }, { deviceId: 'phone' }] });
    await expect(open()).resolves.toBe(socket);
    expect(fake.open).toHaveBeenCalledWith(expect.objectContaining({ peerRule: { allowed: ['desktop', 'phone'], refused: [] } }));
    expect(fake.setPreferences).not.toHaveBeenCalled();
  } finally { socket.close(); stopMobileAgentNetRuntime(); }
});

it('does not enroll a newly signed-in phone while the account device list cannot be read', async () => {
  fake.enabled = true; fake.joined = false;
  const events = new EventEmitter();
  const socket = Object.assign(events, { restrictPeers: vi.fn(), close: () => events.emit('close', 1000) });
  fake.open.mockResolvedValue(socket);
  fake.identity.mockResolvedValue({ api: { identity: { deviceId: 'phone' }, certificate: { expiresAt: Date.now() + 48 * 60 * 60_000 } },
    signer: {}, newTransportEngine: async () => ({ destroy: vi.fn() }) });
  const open = () => openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' });
  try {
    fake.rawFetch.mockRejectedValue(new Error('AGENT_NET_NETWORK_ERROR'));
    await expect(open()).rejects.toThrow('AGENT_NET_DEVICE_REGISTRATION_PENDING');
    expect(fake.identity).not.toHaveBeenCalled();
    expect(fake.open).not.toHaveBeenCalled();
    expect(fake.setPreferences).not.toHaveBeenCalled();
    expect(mobileAgentNetIdentityRefused()).toBe(false);
    fake.rawFetch.mockResolvedValue({ devices: [{ deviceId: 'desktop' }, { deviceId: 'phone' }] });
    await expect(open()).resolves.toBe(socket);
  } finally { socket.close(); stopMobileAgentNetRuntime(); }
});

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

it.each([
  ['keeps offline cache mode when the directory check fails transiently', 'socket-error-0', false, null],
  ['keeps the official route after an opaque socket error and a bare directory 401', 'directory-401', false, null],
  ['keeps the official route after an opaque socket error and a bare directory 403', 'directory-403', false, null],
  ['closes the cached socket and falls back to Device Link when the identity is revoked (403)', 'socket-error-403', true, 'DEVICE_REVOKED'],
  ['shows removal when the encrypted-only phone cold starts with a revoked credential', 'encrypted-revoked', true, null],
  ['keeps Agent-Net enabled after a deferred 403 and an unavailable directory', 'deferred-403', false, null],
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
    if (mode === 'directory-401' || mode === 'directory-403') {
      throw Object.assign(new Error('AGENT_NET_REQUEST_FAILED'), { status: mode === 'directory-401' ? 401 : 403 });
    }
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
      fake.open.mock.calls.at(-1)![0].onDirectAddress?.('desktop-lan', { address: '192.168.1.10', port: 41000 });
      seed?.close();
      directory.mockClear();
      useDeferred = true;
    }
    const socket = await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => null });
    expect(socket).not.toBeNull();
    if (mode === 'deferred-403') expect(fake.open.mock.calls.at(-1)![0].deferRelay).toBe(true);
    const closedCode = new Promise<number>(resolve => socket!.once('close', code => resolve(code)));
    if (mode === 'deferred-403') {
      rejectDeferred(new Error('AGENT_NET_UPGRADE_403'));
      await expect(closedCode).resolves.toBe(1006);
      expect(directory).toHaveBeenCalledOnce();
      expect(fake.setPreferences).not.toHaveBeenCalled();
    }
    if (shouldRefuse) {
      await expect(closedCode).resolves.toBe(fake.onlyEncrypted ? 4410 : 1006);
      expect(mobileAgentNetIdentityRefused()).toBe(!fake.onlyEncrypted);
      expect(isMobileAgentNetActive()).toBe(fake.onlyEncrypted);
    } else {
      await Promise.resolve();
      await Promise.resolve();
      expect(mobileAgentNetIdentityRefused()).toBe(false);
      expect(isMobileAgentNetActive()).toBe(true);
      if (mode === 'directory-401' || mode === 'directory-403') {
        expect(directory).toHaveBeenCalledOnce();
        expect(fake.setPreferences).not.toHaveBeenCalled();
      }
      socket?.close();
    }
    expect(saysOn()).toBe(!(shouldRefuse && !fake.onlyEncrypted));
    const refusals = logged.filter(entry => entry.args[0] === 'agent-net refused this phone; running on Device Link');
    expect(refusals).toEqual(loggedReason ? [{ level: 'warn', args: [expect.any(String), { reason: loggedReason }] }] : []);
  } finally {
    setMobileDebugSink(undefined);
    stopMobileAgentNetRuntime();
  }
});

it('supplements peer official region STUN on mobile official network without changing relayUdpServer', async () => {
  fake.enabled = true;
  fake.agentNetOnly = false;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers: vi.fn(), close: vi.fn(), networkChanged: vi.fn(), replaceRelayConnection: vi.fn(),
  });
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
    const retries: Map<string, unknown> = transportOptions.webrtcRetryMemory;
    retries.set('desktop', { failures: 4, negotiationFailures: 4, retryAt: 0 });
    notifyMobileAgentNetNetworkChanged({ routeChanged: false });
    expect(socket.networkChanged).toHaveBeenCalledWith({ resetWebRtcBackoff: false });
    expect(closed).not.toHaveBeenCalled();
    expect(socket.replaceRelayConnection).not.toHaveBeenCalled();
    expect(retries.size).toBe(1);
    notifyMobileAgentNetNetworkChanged({ routeChanged: true });
    expect(retries.size).toBe(0);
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

it('forgets WebRTC retries after stopping the runtime even when the old transport closes later', async () => {
  fake.enabled = true;
  fake.agentNetOnly = false;
  Object.assign(fake.presentation, { rtcOffer: vi.fn(), rtcAnswer: vi.fn(), rtcSend: vi.fn(), rtcClose: vi.fn(),
    rtcSuspend: vi.fn(), addListener: () => ({ remove() {} }) });
  const retryMaps: Map<string, unknown>[] = [];
  fake.createTransport.mockImplementation(async (_engine, options) => {
    const retryMemory = options.webrtcRetryMemory as Map<string, unknown>;
    retryMaps.push(retryMemory);
    return {
      supports: () => false,
      close: async () => {
        await Promise.resolve();
        retryMemory.set('desktop', { failures: 4, negotiationFailures: 4, retryAt: 0 });
      },
    };
  });
  fake.open.mockImplementation(async options => {
    const transport = await options.bindings.createTransport({});
    const socket = Object.assign(new EventEmitter(), { restrictPeers: vi.fn(), close: vi.fn(),
      replaceRelayConnection: vi.fn(), networkChanged: vi.fn() });
    socket.close.mockImplementation(() => {
      void transport.close();
      socket.emit('close', 1000);
    });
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
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  try {
    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' });
    expect(retryMaps).toHaveLength(1);
    stopMobileAgentNetRuntime();
    await Promise.resolve();
    expect(retryMaps[0].size).toBe(1);

    await openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' });
    expect(retryMaps).toHaveLength(2);
    expect(retryMaps[1]).not.toBe(retryMaps[0]);
    expect(retryMaps[1].size).toBe(0);
  } finally {
    stopMobileAgentNetRuntime();
    vi.unstubAllGlobals();
  }
});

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
      return new Response(JSON.stringify({
        Status: 0,
        Answer: [
          { type: 1, data: '198.51.100.88' },
          { type: 1, data: '203.0.113.99' },
        ],
      }), { status: 200 });
    }
    return new Response('err', { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    await expect(openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' })).resolves.toBe(socket);
    expect(await captured.readAddresses?.()).toEqual(['192.168.68.59', '100.64.0.12', '2406:e000:1234::5']);
    const resolveUdpServer = captured.options?.resolveUdpServer as ((server: string) => Promise<string>) | undefined;
    const resolveUdpServerCandidates = captured.options?.resolveUdpServerCandidates as ((server: string) => Promise<readonly string[]>) | undefined;
    expect(typeof resolveUdpServer).toBe('function');
    expect(typeof resolveUdpServerCandidates).toBe('function');
    expect(await resolveUdpServer?.('normal.example.test:3478')).toBe('203.0.113.55:3478');
    expect(await resolveUdpServerCandidates?.('normal.example.test:3478')).toEqual(['203.0.113.55:3478']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await resolveUdpServer?.('fake.example.test:3478')).toBe('198.51.100.88:3478');
    expect(await resolveUdpServerCandidates?.('fake.example.test:3478')).toEqual(['198.51.100.88:3478', '203.0.113.99:3478']);
    expect(fetchMock).toHaveBeenCalled();
  } finally {
    stopMobileAgentNetRuntime();
    vi.unstubAllGlobals();
  }

  fake.nativeLocalIps = null;
  fake.nativeResolveHost = null;
  vi.mocked(Network.getIpAddressAsync).mockResolvedValue('192.168.1.77');
  captured = {};
  try {
    await expect(openMobileAgentNetSocket({ deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-only' })).resolves.toBe(socket);
    expect(await captured.readAddresses?.()).toEqual(['192.168.1.77']);
    expect(captured.options?.resolveUdpServer).toBeUndefined();
    expect(captured.options?.resolveUdpServerCandidates).toBeUndefined();
    expect(captured.options?.webrtcRuntime).toBeUndefined();
  } finally {
    stopMobileAgentNetRuntime();
  }
});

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

it.each([false, true])('logs relay failures and recovery with a failing diagnostic observer: %s', async (observe) => {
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
  const notify = vi.fn(() => { throw new Error('diagnostics unavailable'); });
  if (observe) observeCrashWork(notify);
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
    expect(notify).toHaveBeenCalledTimes(observe ? 10 : 0);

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
    observeCrashWork();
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

it('pivots to relay-tls with TLS TURN and relay policy on the production mobile initiator path after post-Answer connect failure', async () => {
  vi.useFakeTimers();
  fake.enabled = true;
  fake.agentNetOnly = false;
  const socket = Object.assign(new EventEmitter(), {
    restrictPeers: vi.fn(),
    close: vi.fn(),
    replaceRelayConnection: vi.fn(),
    networkChanged: vi.fn(),
  });
  socket.close.mockImplementation(() => socket.emit('close', 1000));
  const nativeListeners = new Set<(event: Record<string, unknown>) => void>();
  const rtcOffer = vi.fn(async (_id: string, _servers: readonly AgentNetIceServer[]) => 'v=0\r\ns=offer-all\r\n');
  const rtcOfferWithPolicy = vi.fn(
    async (_id: string, _servers: readonly AgentNetIceServer[], _policy: string) => 'v=0\r\ns=offer-relay-tls\r\n',
  );
  Object.assign(fake.presentation, {
    rtcOffer,
    rtcOfferWithPolicy,
    rtcAnswer: vi.fn(async () => undefined),
    rtcSend: vi.fn(() => true),
    rtcClose: vi.fn(),
    rtcSuspend: vi.fn(),
    addListener: (_name: string, listener: (event: Record<string, unknown>) => void) => {
      nativeListeners.add(listener);
      return { remove: () => nativeListeners.delete(listener) };
    },
  });
  fake.createTransport.mockResolvedValue({
    supports: () => false,
    configureUdpServer: vi.fn(),
    configureStunServers: vi.fn(),
  });
  fake.open.mockImplementation(async (options) => {
    await options.bindings.createTransport({});
    return socket;
  });
  fake.rawFetch.mockImplementation(async (path: string) => {
    if (path === '/api/device-link/ice-servers') {
      return {
        iceServers: [
          {
            urls: [
              'stun:stun.cloudflare.com:3478',
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turns:turn.cloudflare.com:443?transport=tcp',
            ],
            username: 'u',
            credential: 'p',
          },
        ],
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      };
    }
    return { devices: [{ deviceId: 'phone' }, { deviceId: 'desktop-host' }] };
  });
  fake.identity.mockResolvedValue({
    api: {
      base: 'https://agent-net.cindy.com.cn',
      identity: { deviceId: 'phone' },
      certificate: { networkId: 'account:mobile', expiresAt: Date.now() + 48 * 60 * 60_000 },
    },
    signer: {},
    newTransportEngine: async () => ({ destroy: vi.fn() }),
  });
  const fetchMock = vi.fn(async () => Response.json({
    protocolVersion: 2,
    mode: 'official',
    udpPort: 3479,
    stunHost: 'agent-net-stun.cindy.com.cn',
    features: [],
  }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    await openMobileAgentNetSocket({
      deviceId: 'phone',
      deviceName: 'Phone',
      getAccessToken: async () => 'unit-only',
    });
    const transportOptions = fake.createTransport.mock.calls.at(-1)![1];
    expect(transportOptions.webrtcRole).toBe('initiator');
    expect(transportOptions.webrtcRuntime.supportsIceTransportPolicy).toBe(true);

    let clock = 1_000;
    const sentSignals: Array<{ id: string; iceServers?: AgentNetIceServer[] }> = [];
    const overlay = new AgentNetWebRtcOverlay({
      runtime: transportOptions.webrtcRuntime,
      role: transportOptions.webrtcRole,
      retryMemory: transportOptions.webrtcRetryMemory,
      negotiationTimeoutMs: 5_000,
      retryBaseMs: 5_000,
      offerStaggerMs: 0,
      now: () => clock,
    });
    overlay.attachPeer('desktop-host', {
      sendControl(msg) {
        const sig = msg.rtcSignal as { action?: string; id?: string; iceServers?: AgentNetIceServer[] } | undefined;
        if (sig?.action === 'offer' && sig.id) {
          sentSignals.push({ id: sig.id, iceServers: sig.iceServers });
        }
      },
      deliverDatagram() {},
      relayRttMs: () => 120,
    });
    overlay.onControl('desktop-host', {
      rtc: [AGENT_NET_WEBRTC_CAPABILITY, AGENT_NET_WEBRTC_RESPONDER_CAPABILITY],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(rtcOffer).toHaveBeenCalledTimes(1);
    expect(rtcOfferWithPolicy).not.toHaveBeenCalled();
    expect(sentSignals).toHaveLength(1);

    const firstHandle = rtcOffer.mock.calls[0]![0];
    overlay.onControl('desktop-host', {
      rtcSignal: { v: 1, id: sentSignals[0]!.id, action: 'answer', sdp: 'v=0\r\ns=answer\r\n' },
    });
    await vi.advanceTimersByTimeAsync(0);

    for (const listener of nativeListeners) {
      listener({ id: firstHandle, type: 'closed', reason: 'network-failed' });
    }
    clock += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(rtcOfferWithPolicy).toHaveBeenCalledTimes(1);
    expect(rtcOfferWithPolicy).toHaveBeenCalledWith(
      expect.any(String),
      [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' }],
      'relay',
    );
    expect(sentSignals).toHaveLength(2);
    expect(sentSignals[1]!.iceServers).toEqual([
      { urls: ['stun:stun.cloudflare.com:3478'] },
      { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' },
    ]);
    overlay.close();
  } finally {
    stopMobileAgentNetRuntime();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
