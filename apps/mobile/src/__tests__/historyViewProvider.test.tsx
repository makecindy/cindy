// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1,
  DeviceLinkError,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2,
  InvokeScheduler,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  RemoteListingReadCoalescer,
  SESSION_ACTIVITY_CHANNEL,
  SHARED_TASK_CAPABILITY,
  isScopedPeer,
  sharedTaskHostPeer,
  type DeviceLinkClient,
  type DeviceLinkStatus,
  type DeviceView,
  type LinkAcceptPayload,
  type PresenceSnapshot,
} from '@cindy/device-link';
import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { HISTORY_VIEW_VERSION, isHistoryViewUnavailable, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { BACKGROUND_STOP_GRACE_MS } from '../device-link/backgroundConnection';
import { clearDeviceDirectoryCache, getCachedDeviceDirectory } from '../device-link/deviceDirectoryCache';
import { DeviceLinkContext, DeviceLinkProvider, isLocalIpRouteReplaced, normalizeLocalIpSignature, useDeviceLink, type DeviceLinkContextValue } from '../device-link/DeviceLinkContext';
import { useDeviceLinkPeerDetail, useDeviceLinkSubscriptionIdentity } from '../device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '../device-link/useDeviceLinkActions';
import { createPluginManagementClient, type PluginManagementInvoke } from '../plugins/pluginManagementClient';
import { createPluginManagementController } from '../plugins/pluginManagementController';
import { setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { setMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from '../device-link/agentNetPreferences';
import * as relayRouting from '../device-link/selfHostedRelayRouting';
import type { MobileAgentNetDefaultJoinOptions } from '../device-link/agentNetDefaultJoin';
const directTransport = vi.hoisted(() => ({ enabled: false, owner: '' }));
vi.mock('../device-link/DirectLinkTransport', () => ({ DirectLinkTransport: (props: typeof directTransport) => {
  Object.assign(directTransport, props); return null;
} }));
const peerSession = vi.hoisted(() => ({ current: null as null | {
  closedReason: null; open: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn>;
} }));
const agentNetPrimary = vi.hoisted(() => ({ socket: null as null | object }));
const agentNetSessions = vi.hoisted(() => ({ config: null as null | {
  handlers(peer: string): { onClose?(reason: string): void | Promise<void> };
} }));
const agentNetNetworkChanged = vi.hoisted(() => vi.fn());
const agentNetPeerStates = vi.hoisted(() => new Map<string, 'online' | 'offline'>());
const agentNetDirectoryListeners = vi.hoisted(() => new Set<() => void>());
const agentNetDirectory = vi.hoisted(() => ({ pending: false }));
const agentNetFailedDialListeners = vi.hoisted(() => new Set<(peer: string) => void>());
const agentNetSlowPeers = vi.hoisted(() => new Set<string>());
vi.mock('../device-link/agentNetRuntime', async original => {
  const actual = await original<typeof import('../device-link/agentNetRuntime')>();
  return {
    ...actual,
    useMobileAgentNetSessions: (config: Parameters<typeof actual.useMobileAgentNetSessions>[0]) => {
      agentNetSessions.config = config;
      actual.useMobileAgentNetSessions(config);
    },
    mobileAgentNetPeerState: (peer: string) => agentNetPeerStates.get(peer) ?? actual.mobileAgentNetPeerState(peer),
    isMobileAgentNetDirectoryPending: () => agentNetDirectory.pending,
    subscribeMobileAgentNetDirectory: (listener: () => void) => {
      agentNetDirectoryListeners.add(listener);
      return () => { agentNetDirectoryListeners.delete(listener); };
    },
    subscribeMobileAgentNetFailedDial: (listener: (peer: string) => void) => {
      agentNetFailedDialListeners.add(listener);
      return () => { agentNetFailedDialListeners.delete(listener); };
    },
    isMobileAgentNetPeerSlow: (peer: string) => agentNetSlowPeers.has(peer),
    mobileAgentNetSession: (peer: string) => peer === 'host' ? peerSession.current : null,
    notifyMobileAgentNetNetworkChanged: agentNetNetworkChanged,
    isMobileAgentNetActive: () => agentNetPrimary.socket !== null || actual.isMobileAgentNetActive(),
    openMobileAgentNetSocket: (...args: Parameters<typeof actual.openMobileAgentNetSocket>) =>
      agentNetPrimary.socket ? Promise.resolve(agentNetPrimary.socket) : actual.openMobileAgentNetSocket(...args),
  };
});
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: null }));
const defaultJoin = vi.hoisted(() => vi.fn(async (_options: MobileAgentNetDefaultJoinOptions) => undefined));
vi.mock('../device-link/agentNetDefaultJoin', () => ({ joinMobileAgentNetByDefault: defaultJoin }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: {} }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => undefined }));
vi.mock('@/notifications/backgroundWork', () => ({
  beginExpiringBackgroundWork: async () => ({ granted: false, budgetMs: 0, end: () => {} }),
  supportsExpiringBackgroundWork: () => false,
}));
import { useMobileMakerTransport } from '../device-link/useMobileMakerTransport';
import { MobileAgentNetEngine } from '../device-link/agentNetNative';
import { createMobileMakerTransport, type MobileMakerTransport } from '../device-link/mobileMakerTransport';
import { focusRecoverySession } from '../device-link/foregroundRecovery';
import { mobileDebugLog } from '../debug/mobileDebugLog';
import { mobileRuntimeIdentity } from '../debug/mobileRuntimeIdentity';
import { acquireDeviceSendSlot, resetDeviceResponsivenessTracking, settleDeviceSend, unresponsiveDevicesStore } from '../device-link/unresponsiveDevicesStore';
import { revokedDevicesStore } from '../device-link/revokedDevicesStore';
import { localNetworkStore, type NetworkState } from '../device-link/localNetworkStatus';
import { remoteSessionStore, sessionPendingWrites } from '../session/remoteSessionStore';
import { getRemoteHistoryView, mountRemoteHistoryView } from '../session/remoteHistoryViews';
import { clearSessionScheduleIndexCache, loadSharedSessionScheduleIndex, noteScheduleEventInIndexCache } from '../session/scheduleIndex';
import { normalizeRemoteMessages } from '../session/messageNormalize';
import type { RemoteMessage, RemoteSession } from '../session/types';
import { useDeviceProviders } from '../device-link/useDeviceProviders';
import { evictDeviceProviders, fetchDeviceProvidersFresh, getDeviceFetchEpoch, getDeviceProvidersGen, subscribeDeviceProviders, subscribeDeviceProvidersGen } from '../device-link/deviceProvidersCache';
import { confirmNewSessionAgentAuth } from '../session/agentAuthGate';
import { cachedHostModelGroups, resetHostModelGroupsCacheForTests, useHostModelGroupsState } from '../session/hostModelGroups';
import { useRemoteAgentCatalogs } from '../session/useRemoteAgentCatalogs';
import { useAutomationsData } from '../scheduler/useAutomationsData';
import { buildAgentCapabilitiesCacheKey, getCachedAgentCapabilities, resetAgentCapabilitiesCache } from '../session/agentCapabilitiesCache';
import { subscribeCredentialSwitchOutcome, subscribeSessionCredentialSwitchNotices } from '../session/credentialSwitchOutcome';
import { resolveSessionLinkDeviceId } from '../session/sessionLinks';

const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  deviceId: undefined as string | undefined,
  accountGeneration: 1,
  user: { id: 'test-account' },
  getAccessToken: vi.fn(async () => 'test-token'),
  apiFetch: vi.fn(async (..._args: unknown[]): Promise<{ devices: DeviceView[]; partial?: boolean }> => ({ devices: [] })),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) };
});
const networkEvents = vi.hoisted(() => ({
  state: 'active',
  app: (_next: string) => {},
  network: (_next: { type?: string; isConnected?: boolean; isInternetReachable?: boolean }) => {},
  read: vi.fn<() => Promise<{ type?: string; isConnected?: boolean; isInternetReachable?: boolean }>>(),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    get currentState() { return networkEvents.state; },
    addEventListener: (_event: string, listener: typeof networkEvents.app) => {
      networkEvents.app = listener; return { remove() {} };
    },
  },
}));
vi.mock('expo-network', () => ({ getNetworkStateAsync: networkEvents.read, addNetworkStateListener: (listener: typeof networkEvents.network) => {
  networkEvents.network = listener; return { remove() {} };
} }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => {}), deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('expo-updates', () => ({ updateId: null, runtimeVersion: null, isEmbeddedLaunch: true }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}),
  getAllKeys: vi.fn(async () => []), multiRemove: vi.fn(async () => {}),
} }));
vi.mock('@/device-link/rnWebSocket', () => ({ createRnWebSocket: vi.fn() }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('@/debug/visualMock', () => ({ prepareVisualMockDeviceLinkContext: vi.fn() }));
vi.mock('@cindy/maker-shared/device-responsiveness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-shared/device-responsiveness')>();
  return { ...actual, createDeviceResponsivenessBreaker: (options: Parameters<typeof actual.createDeviceResponsivenessBreaker>[0]) =>
    actual.createDeviceResponsivenessBreaker({ ...options, now: () => Date.now() }) };
});

const transport = vi.hoisted(() => {
  class Client {
    status: DeviceLinkStatus = 'online';
    statusChanged: (status: DeviceLinkStatus) => void = () => {};
    crossAccountStatusChanged: (status: DeviceLinkStatus) => void = () => {};
    presenceChanged: (snapshot: PresenceSnapshot) => void = () => {};
    peerReset: Parameters<DeviceLinkClient['onPeerTransportReset']>[0] = () => {};
    peerPath: Parameters<DeviceLinkClient['onPeerPathChanged']>[0] = () => {};
    frame: Parameters<DeviceLinkClient['onFrame']>[0] = () => {};
    openLink = vi.fn<(deviceId: string) => Promise<LinkAcceptPayload>>();
    noteRemoteControlEnabled = vi.fn();
    noteRemoteControlDisabled = vi.fn();
    invoke = vi.fn<DeviceLinkClient['invoke']>(async (_deviceId, _payload, _timeout, options) => {
      options?.preSend?.();
      return { ok: true, result: 'history page' };
    });
    start = vi.fn();
    stop = vi.fn();
    connectNow = vi.fn();
    restartConnection = vi.fn();
    notifyNetworkChanged = vi.fn();
    getStatus = () => this.status;
    getConnectionIssue = () => null;
    getConnectionEpoch = () => 1;
    getPeerLinkGeneration = (_deviceId: string) => 0;
    getSelfDeviceId = () => 'mobile';
    needsLinkRecovery = (_deviceId: string) => false;
    getReliableSendQueueDepth = () => 0;
    getPeerLinkSnapshots = (): ReturnType<DeviceLinkClient['getPeerLinkSnapshots']> => [];
    onPeerRouteStateChanged = () => () => {};
    onPeerSendProgress = () => () => {};
    onPeerStreamAccepted = () => () => {};
    onInboundPeerReleased = () => () => {};
    hasOnlineConnection = () => this.status === 'online' || this.separate?.status === 'online';
    separate: Client | null = null;
    scopedPeers = new Set<string>();
    connectionFor(deviceId: string) { return this.scopedPeers.has(deviceId) ? this.separate ?? this : this; }
    waitUntilOnline = vi.fn(async () => { throw new DeviceLinkError('NOT_CONNECTED', 'relay is offline'); });
    serverCapabilities: string[] = [];
    hasServerCapability = (capability: string) => this.serverCapabilities.includes(capability);
    isOutboundExplicitlyClosed = vi.fn((_deviceId: string) => false);
    closeLink = vi.fn();
    hasPendingRequestsTo = vi.fn((_deviceId: string) => false);
    onStatusChange(listener: Client['statusChanged']) { this.statusChanged = listener; return () => {}; }
    onPresenceChanged(listener: Client['presenceChanged']) { this.presenceChanged = listener; return () => {}; }
    onPeerTransportReset(listener: Client['peerReset']) { this.peerReset = listener; return () => {}; }
    onPeerPathChanged(listener: Client['peerPath']) { this.peerPath = listener; return () => {}; }
    onConnectionIssue = () => () => {};
    onFrame(listener: Client['frame']) { this.frame = listener; return () => {}; }
    beforeLink: Parameters<DeviceLinkClient['onReliableFrameBeforeLink']>[0] = () => {};
    onReliableFrameBeforeLink(listener: Client['beforeLink']) { this.beforeLink = listener; return () => {}; }
    onSeparateCrossAccountStatus(listener: Client['crossAccountStatusChanged']) { this.crossAccountStatusChanged = listener; return () => {}; }
    onSeparateCrossAccountIssue = () => () => {};
    onScopedConnectionStatus = () => () => {};
    retainedPeers = new Set<string>();
    readyPeers = new Set<string>();
    isLinkReady = (deviceId: string) => this.readyPeers.has(deviceId) || this.retainedPeers.has(deviceId);
    hasOfflineDirectPath = (deviceId: string) => this.retainedPeers.has(deviceId);
    peekOfflineDirectPath = (deviceId: string) => this.retainedPeers.has(deviceId);
    crossAccountConnection() { return this.separate ?? this; }
    connectAllNow(...args: unknown[]) { (this.connectNow as (...input: unknown[]) => void)(...args); }
    restartConnections = vi.fn((reason?: string, _options?: { keepPrimary?: boolean }) => { this.restartConnection(reason); });
    options: unknown;
    crossAccountOptions: unknown;
    legacyOptions: unknown;
  }
  return { Client, clients: [] as Client[] };
});
vi.mock('@cindy/device-link', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/device-link')>(),
  RoutedDeviceLinkClient: class extends transport.Client {
    constructor(options?: unknown, crossAccount?: unknown, legacy?: unknown) {
      super();
      this.options = options;
      this.crossAccountOptions = crossAccount;
      this.legacyOptions = legacy;
      transport.clients.push(this);
    }
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const supported = [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1];
const accepted = (capabilities?: string[]): LinkAcceptPayload => ({ appVersion: 'test', allowlistHash: 'test', capabilities });
const historyChannel = 'local-db:messages:view';
let root: Root;
let context: DeviceLinkContextValue;
let maker: MobileMakerTransport;
let scopedPeer: string | undefined;
let scopedContext: DeviceLinkContextValue;
function Probe() { context = useDeviceLink(); scopedContext = useDeviceLink(scopedPeer); maker = useMobileMakerTransport('host'); return null; }
let catalogEnabled = false;
let catalogRosterVersion = 0;
let catalogShareVersion = 0;
let catalogRows: ReturnType<typeof useRemoteAgentCatalogs> = [];
function CatalogProbe() {
  const link = useDeviceLink();
  catalogRosterVersion = link.rosterVersion;
  catalogShareVersion = link.providerShareCatalogVersions?.['controlled'] ?? 0;
  catalogRows = useRemoteAgentCatalogs({ enabled: catalogEnabled, controlledDeviceId: 'controlled', keepDeviceIds: ['old'], keepOnly: true });
  return null;
}
let automations: ReturnType<typeof useAutomationsData>;
function AutomationsProbe() { automations = useAutomationsData(false); return null; }
function render(extra?: ReturnType<typeof createElement>) {
  root.render(createElement(DeviceLinkProvider, null, createElement(Probe), catalogEnabled ? createElement(CatalogProbe) : null, extra));
}
function deferredAccept() {
  let resolve!: (value: LinkAcceptPayload) => void;
  const promise = new Promise<LinkAcceptPayload>(done => { resolve = done; });
  return { promise, resolve };
}
function deferredRoster() {
  let resolve!: (value: { devices: DeviceView[] }) => void;
  const promise = new Promise<{ devices: DeviceView[] }>(done => { resolve = done; });
  return { promise, resolve };
}
async function readHistory() {
  let result!: Promise<unknown>;
  await act(async () => { result = context.invoke('host', historyChannel).catch(error => error); });
  return { result };
}

beforeEach(async () => {
  await waitForMobileAgentNetPreferences();
  networkEvents.read.mockReset().mockRejectedValue(new Error('native lookup unavailable'));
  networkEvents.state = 'active';
  auth.accountGeneration = 1;
  auth.apiFetch.mockReset();
  auth.apiFetch.mockResolvedValue({ devices: [] });
  transport.clients.length = 0;
  scopedPeer = undefined;
  root = createRoot(document.createElement('div'));
  await act(async () => render());
});
afterEach(async () => { await act(async () => root.unmount()); });

async function attachHistorySession() {
  agentNetPrimary.socket = {};
  await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
  const client = transport.clients.at(-1)!;
  const session = { closedReason: null, open: vi.fn(async () => accepted(supported)),
    request: vi.fn(async () => ({ ok: true, result: { ok: true, result: 'from new session' } })) };
  const ready = async () => { await act(async () => { peerSession.current = session; agentNetSessions.config!.handlers('host'); }); };
  const release = focusRecoverySession('host', 'current');
  const done = async () => {
    release(); peerSession.current = null; agentNetPrimary.socket = null;
    await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
  };
  return { client, session, ready, done };
}
const settleHistory = async () => { for (let i = 0; i < 20; i++) await act(async () => { await Promise.resolve(); }); };
const startHistoryRead = async (id = 'current') => {
  const state: { value?: unknown } = {};
  await act(async () => { void context.invoke('host', historyChannel, [id, { limit: 50 }]).then(v => { state.value = v; }, e => { state.value = e; }); });
  await settleHistory();
  return state;
};
const historyOn = (client: InstanceType<typeof transport.Client>) => client.invoke.mock.calls.filter(([, p]) => p.channel === historyChannel).length;

describe('focused latest history during link recovery', () => {
  it.each(['before', 'during', 'unknown', 'unfocused'] as const)('uses a ready session with a known history capability (%s)', async mode => {
    const { client, session, ready, done } = await attachHistorySession();
    const pending = deferredAccept();
    let recovering = false;
    try {
      client.needsLinkRecovery = id => id === 'host' && recovering;
      client.isLinkReady = id => id === 'host' && !recovering;
      client.getReliableSendQueueDepth = (() => 17) as never;
      client.hasPendingRequestsTo.mockImplementation(id => id === 'host');
      if (mode !== 'unknown') {
        client.openLink.mockResolvedValue(accepted(supported));
        await act(async () => { await context.openLink('host'); });
      }
      recovering = true;
      client.openLink.mockReturnValue(pending.promise);
      if (mode === 'before') await ready();
      const state = await startHistoryRead(mode === 'unfocused' ? 'other' : 'current');
      if (mode !== 'before') await ready();
      await settleHistory();
      if (mode === 'unknown' || mode === 'unfocused') {
        expect(session.request).not.toHaveBeenCalled();
        expect(state.value).toBeUndefined();
      } else {
        expect(session.request).toHaveBeenCalledOnce();
        expect(state.value).toBe('from new session');
        expect(historyOn(client)).toBe(0);
      }
      recovering = false;
      await act(async () => { pending.resolve(accepted(supported)); });
      await settleHistory();
      if (mode === 'before' || mode === 'during') expect(historyOn(client)).toBe(0);
    } finally {
      pending.resolve(accepted(supported));
      await done();
    }
  });

  it.each(['silent', 'retryable', 'revoked', 'restored'] as const)('rechecks access before a recovered read when the session is %s', async mode => {
    const { client, session, ready, done } = await attachHistorySession();
    const pending = deferredAccept();
    vi.useFakeTimers();
    try {
      let recovering = false;
      client.needsLinkRecovery = id => id === 'host' && recovering;
      client.isLinkReady = id => id === 'host' && !recovering;
      client.openLink.mockResolvedValue(accepted(supported));
      await act(async () => { await context.openLink('host'); });
      recovering = true;
      client.getReliableSendQueueDepth = (() => 17) as never;
      client.hasPendingRequestsTo.mockImplementation(id => id === 'host');
      client.openLink.mockReturnValue(pending.promise);
      let reply!: () => void;
      session.request.mockImplementation(() => new Promise(resolve => {
        reply = () => resolve({ ok: true, result: { ok: true, result: 'late' } });
      }));
      if (mode === 'retryable') session.request.mockRejectedValueOnce(new DeviceLinkError('NOT_CONNECTED', 'offline'));
      await ready();
      const state = await startHistoryRead();
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(historyOn(client)).toBe(0);
      if (mode === 'revoked' || mode === 'restored') {
        await act(async () => {
          revokedDevicesStore.markRevoked('host');
          if (mode === 'restored') revokedDevicesStore.clearRevoked('host');
          reply();
        });
        await settleHistory();
        expect(state.value).toMatchObject({ code: 'ACCESS_REVOKED' });
      }
      recovering = false;
      await act(async () => { pending.resolve(accepted(supported)); });
      await settleHistory();
      expect(session.request).toHaveBeenCalledOnce();
      if (mode === 'silent' || mode === 'retryable') {
        expect(state.value).toBe('history page');
        expect(historyOn(client)).toBe(1);
      } else expect(historyOn(client)).toBe(0);
    } finally {
      pending.resolve(accepted(supported));
      vi.useRealTimers();
      revokedDevicesStore.clearAll();
      await done();
    }
  });

  it.each(['healthy', 'reconnected'] as const)('checks the original connection when a session arrives late (%s)', async mode => {
    const { client, session, ready, done } = await attachHistorySession();
    let release!: () => void;
    try {
      client.isLinkReady = id => id === 'host';
      client.openLink.mockResolvedValue(accepted(supported));
      client.invoke.mockImplementation(async (_d, payload, _t, options) => {
        if (payload.channel !== historyChannel) return { ok: true, result: null };
        options?.preSend?.();
        options?.onRequestWritten?.();
        await new Promise<void>(resolve => { release = resolve; });
        return { ok: true, result: 'late' };
      });
      const state = await startHistoryRead();
      expect(historyOn(client)).toBe(1);
      if (mode === 'reconnected') client.getConnectionEpoch = () => 2;
      await ready();
      await settleHistory();
      expect(state.value).toBe(mode === 'healthy' ? undefined : 'from new session');
      await act(async () => { release(); });
      await settleHistory();
      expect(state.value).toBe(mode === 'healthy' ? 'late' : 'from new session');
      expect(session.request).toHaveBeenCalledTimes(mode === 'healthy' ? 0 : 1);
    } finally { release?.(); await done(); }
  });

  it('does not move healthy reads to a silent session just because two calls are pending', async () => {
    const { client, session, ready, done } = await attachHistorySession();
    try {
      client.isLinkReady = id => id === 'host';
      client.getReliableSendQueueDepth = (() => 2) as never;
      client.hasPendingRequestsTo.mockImplementation(id => id === 'host');
      client.openLink.mockResolvedValue(accepted(supported));
      session.request.mockImplementation(() => new Promise(() => {}));
      await ready();
      for (let i = 0; i < 2; i++) expect((await startHistoryRead()).value).toBe('history page');
      expect(session.request).not.toHaveBeenCalled();
      expect(historyOn(client)).toBe(2);
    } finally { await done(); }
  });
});

it('runs a caller preSend at entry and right before the first socket write, and keeps the in-flight mark', async () => {
  const client = transport.clients[0];
  const calls: string[] = [];
  client.invoke.mockImplementationOnce(async (_deviceId, _payload, _timeout, options) => {
    calls.push('client.invoke');
    options?.preSend?.();
    calls.push('write');
    const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no reply after first socket write');
    error.inFlight = true;
    throw error;
  });
  let error: unknown;
  await act(async () => {
    error = await context.invoke('host', REMOTE_RESOURCE_INVOKE_CHANNEL, [{}], { preSend: () => { calls.push('preSend'); } }).catch((e) => e);
  });
  expect(calls[0]).toBe('preSend');
  const send = calls.indexOf('client.invoke');
  expect(send).toBeGreaterThan(0);
  expect(calls.slice(send)).toEqual(['client.invoke', 'preSend', 'write']);
  expect(error).toBeInstanceOf(DeviceLinkError);
  expect((error as DeviceLinkError).inFlight).toBe(true);
  let allow = true;
  client.invoke.mockImplementationOnce(async (_deviceId, _payload, _timeout, options) => { allow = false; options?.preSend?.(); return { ok: true, result: null }; });
  const refusal = new Error('refused by the caller');
  await act(async () => {
    error = await context.invoke('host', REMOTE_RESOURCE_INVOKE_CHANNEL, [{}], { preSend: () => { if (!allow) throw refusal; } }).catch((e) => e);
  });
  expect(error).toBe(refusal);
});

describe('the write receipt of one request through link recovery', () => {
  const lost = (message: string) => { const error = new DeviceLinkError('INVOKE_TIMEOUT', message); error.inFlight = true; return error; };
  it.each([
    ['only the handshake was written, then it timed out', 'handshake', false],
    ['the handshake was accepted, then the last check stopped the request in the queue', 'dequeue', false],
    ['the request was written, then its reply timed out', 'written', true],
  ] as const)('%s', async (_name, end, written) => {
    const client = transport.clients[0];
    client.needsLinkRecovery = () => true;
    client.openLink.mockImplementation(async () => { if (end === 'handshake') throw lost('no link-accept after the handshake was written'); return accepted(); });
    let current = true;
    const sends: string[] = [];
    client.invoke.mockImplementation(async (_deviceId, _payload, _timeout, options) => {
      sends.push('client.invoke');
      if (end === 'dequeue') current = false;
      options?.preSend?.();
      options?.onRequestWritten?.();
      throw lost('no reply after first socket write');
    });
    setMobileAuthOwner('owner');
    const plugins = createPluginManagementClient({ deviceId: 'host', invoke: context.invoke, isCurrent: () => current });
    let error: unknown;
    await act(async () => { error = await plugins.answer('operation-1', 'consent-1', true).catch((e) => e); });
    expect(client.openLink).toHaveBeenCalled();
    expect(sends).toEqual(end === 'handshake' ? [] : ['client.invoke']);
    expect(error).toMatchObject({ outcomeUnknown: written });
  });
});

describe('every exit before the transport writes the request (dispatcher O-3)', () => {
  const managed = { schemaVersion: 3 as const, id: 'demo', name: 'Demo', version: '1', kind: 'chip' };
  const installed = { instanceKey: '_root_demo', namespace: null, manifest: managed, enabled: true,
    approval: { state: 'approved' as const, revision: '12345678-1234-4123-8123-123456789abc' } };
  const facts = { version: 1, ghosts: [installed],
    market: { items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] } };
  const manifest = { protocolVersion: 1, collections: [{ id: 'plugins', actions: [{ id: 'management:snapshot', label: 'Manage' }] }] };
  type Client = InstanceType<typeof transport.Client>;
  type Exit = { setup: (client: Client) => void | (() => void); code: string };
  const exits: Array<[string, Exit]> = [
    ['the computer is shown unavailable (entry check)', { code: 'REMOTE_DISABLED', setup: (client) => {
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
      return () => client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 2 });
    } }],
    ['the send slot refuses an unresponsive computer', { code: 'DEVICE_UNRESPONSIVE', setup: () => {
      for (let i = 0; i < 3; i++) settleDeviceSend('host', acquireDeviceSendSlot('host'), 'timeout');
      return () => resetDeviceResponsivenessTracking();
    } }],
    ['the relay is not connected and does not come back', { code: 'NOT_CONNECTED', setup: (client) => {
      client.status = 'stopped';
      return () => { client.status = 'online'; };
    } }],
    ['link recovery fails (only the handshake was written)', { code: 'INVOKE_TIMEOUT', setup: (client) => {
      client.needsLinkRecovery = () => true;
      client.openLink.mockImplementation(async () => {
        const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no link-accept'); error.inFlight = true; throw error;
      });
      return () => { client.needsLinkRecovery = () => false; client.openLink.mockReset(); };
    } }],
    ...([
      ['Device Link: not connected to relay (before its queue)', 'NOT_CONNECTED', 'not connected to relay'],
      ['Device Link: the computer is offline (before its queue)', 'DEVICE_OFFLINE', 'target device offline'],
      ['Device Link: expired before its first write', 'BACKPRESSURE', 'request expired before socket write'],
      ['Agent-Net: remote control disabled (before a session took it)', 'REMOTE_DISABLED', 'remote control is disabled by the target'],
      ['Agent-Net: no open session (before a session took it)', 'LINK_NOT_OPEN', 'no Agent-Net session with the target'],
      ['Agent-Net: the session never took it (NOT_SENT)', 'LINK_NOT_OPEN', 'not sent'],
    ] as const).map(([name, code, message]): [string, Exit] => [name, { code, setup: (client) => {
      const original = client.invoke.getMockImplementation();
      client.invoke.mockImplementation(async (_d, payload, _t, options) => {
        if ((payload.args?.[0] as { actionId?: string } | undefined)?.actionId === 'management:begin') {
          options?.preSend?.();
          const error = new DeviceLinkError(code, message);
          if (code === 'BACKPRESSURE') error.inFlight = false;
          throw error;
        }
        return original!(_d, payload, _t, options);
      });
      return () => client.invoke.mockImplementation(original!);
    } }]),
  ];
  function hostOn(client: Client) {
    const begins: string[] = [];
    client.invoke.mockImplementation(async (_d, payload, _t, options) => {
      options?.preSend?.();
      options?.onRequestWritten?.();
      if (payload.channel.endsWith(':manifest')) return { ok: true, result: manifest };
      const request = payload.args?.[0] as { actionId: string };
      if (request.actionId === 'management:begin') begins.push('written');
      if (request.actionId === 'management:snapshot') return { ok: true, result: { effects: [], result: facts } };
      return { ok: true, result: { effects: [], result: { operationId: 'operation-1', phase: 'succeeded' } } };
    });
    return begins;
  }
  it.each(exits)('%s', async (_name, exit) => {
    resetDeviceResponsivenessTracking();
    const client = transport.clients[0];
    const begins = hostOn(client);
    const reports: string[] = [];
    let exitArmed = false, restore: void | (() => void);
    const invoke: PluginManagementInvoke = (deviceId, channel, args, options) => {
      if ((args?.[0] as { actionId?: string } | undefined)?.actionId !== 'management:begin') return context.invoke(deviceId, channel, args, options);
      if (exitArmed) { exitArmed = false; restore = exit.setup(client); }
      return context.invoke(deviceId, channel, args, {
        ...options,
        onRequestWritten: () => { reports.push('written'); options?.onRequestWritten?.(); },
        onNotSent: () => { reports.push('not sent'); options?.onNotSent?.(); },
      });
    };
    setMobileAuthOwner('owner');
    const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host', invoke }), { createOperationId: () => 'operation-1' });
    try {
      await act(async () => { await c.refresh(); });
      exitArmed = true;
      await act(async () => { await c.setEnabled(installed, false); });
      expect(reports).toEqual(['not sent']);
      expect(begins).toEqual([]);
      expect(c.getState()).toMatchObject({ busy: false, outcome: 'failed', errorCode: exit.code });
      expect(c.pendingCheck()).toBeNull();
      await act(async () => { restore?.(); });
      reports.length = 0;
      await act(async () => { await c.setEnabled(installed, false); });
      expect(begins).toEqual(['written']);
      expect(reports).toEqual(['written']);
      expect(c.getState()).toMatchObject({ busy: false, outcome: 'succeeded' });
    } finally {
      c.dispose();
      resetDeviceResponsivenessTracking();
    }
  });

  it.each([
    ['the history view capability is missing (negotiated before the request)', 'CHANNEL_NOT_ALLOWED'],
    ['the low-priority read queue is full', 'BACKPRESSURE'],
    ['the Provider is gone (no client)', 'NOT_CONNECTED'],
  ] as const)('%s', async (name, code) => {
    const client = transport.clients[0];
    const reports: string[] = [];
    const report = { onRequestWritten: () => reports.push('written'), onNotSent: () => reports.push('not sent') };
    let error: unknown;
    if (code === 'CHANNEL_NOT_ALLOWED') {
      client.openLink.mockResolvedValue(accepted());
      await act(async () => { error = await context.invoke('host', historyChannel, [], report).catch((e) => e); });
    } else if (code === 'BACKPRESSURE') {
      const held: Array<() => void> = [];
      client.invoke.mockImplementation(() => new Promise((resolve) => { held.push(() => resolve({ ok: true, result: null })); }));
      const queued: Promise<unknown>[] = [];
      await act(async () => {
        for (let i = 0; i < 4 + 256; i++) queued.push(context.invoke('host', 'maker:remote-resources:list', [i]).catch(() => null));
        error = await context.invoke('host', 'maker:remote-resources:list', ['last'], report).catch((e) => e);
      });
      client.invoke.mockResolvedValue({ ok: true, result: null });
      await act(async () => { held.forEach((release) => release()); await Promise.all(queued); });
    } else {
      const gone = context.invoke;
      await act(async () => root.unmount());
      error = await gone('host', REMOTE_RESOURCE_INVOKE_CHANNEL, [{}], report).catch((e) => e);
      root = createRoot(document.createElement('div'));
      await act(async () => render());
    }
    expect(error, name).toMatchObject({ code });
    expect(reports).toEqual(['not sent']);
  });

  it.each([
    ['written, then the reply was lost', 'lost'],
    ['written twice (a resend), then the reply was lost', 'twice'],
    ['the direct path failed after it may have delivered it', 'direct'],
  ] as const)('%s', async (_name, end) => {
    const client = transport.clients[0];
    const reports: string[] = [];
    const { installPeerInvoke } = await import('../device-link/peerFileRegistry');
    const uninstall = end === 'direct' ? installPeerInvoke(async () => { throw new Error('direct path dropped'); }) : () => {};
    client.invoke.mockImplementation(async (_d, _p, _t, options) => {
      options?.preSend?.();
      options?.onRequestWritten?.();
      if (end === 'twice') options?.onRequestWritten?.();
      const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no reply after first socket write'); error.inFlight = true; throw error;
    });
    setMobileAuthOwner('owner');
    const plugins = createPluginManagementClient({ deviceId: 'host', invoke: (d, ch, a, o) => context.invoke(d, ch, a, {
      ...o, onRequestWritten: () => { reports.push('written'); o?.onRequestWritten?.(); }, onNotSent: () => { reports.push('not sent'); o?.onNotSent?.(); } }) });
    let error: unknown;
    try {
      await act(async () => { error = await plugins.answer('operation-1', 'consent-1', true).catch((e) => e); });
    } finally { uninstall(); }
    expect(reports).toEqual(['written']);
    expect(error).toMatchObject({ outcomeUnknown: true });
  });
});

it('keeps the legacy mobile credential alert unless the host confirms the previous settings', async () => {
  let focused = true;
  const show = vi.fn();
  const off = subscribeSessionCredentialSwitchNotices('controlled', 'task', () => focused, show);
  const client = transport.clients[0];
  const push = (reason: string, fields: Record<string, unknown> = {}, src = 'controlled', sessionId = 'task') => act(async () => {
    client.frame({ v: 1, kind: 'push', src, dst: 'mobile', payload: {
      channel: 'maker:session-credential-switch-failed', payload: { sessionId, reason, ...fields },
    } } as Parameters<typeof client.frame>[0]);
  });
  try {
    const retained = { previousSettingsRetained: true };
    await push('apply-failed', retained, 'other-device');
    await push('apply-failed', retained, 'controlled', 'other-task');
    focused = false;
    await push('apply-failed', retained);
    expect(show).not.toHaveBeenCalled();
    focused = true;
    await push('apply-failed', retained);
    await push('apply-failed');
    await push('apply-failed', { previousSettingsRetained: false });
    await push('apply-failed', { previousSettingsRetained: 'true' });
    await push('rollback-failed', retained);
    expect(show.mock.calls).toEqual([
      ['models.switchOutcome.previousSettingsRetained'],
      ...Array.from({ length: 4 }, () => ['models.switchOutcome.failed']),
    ]);
  } finally {
    off();
  }
});

function sourceFunction(path: string, name: string) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration?.body) throw new Error('missing production function ' + name);
  return { source, statements: declaration.body.statements };
}

function productionBindings(path: string, name: string, names: string[]): string {
  const { source, statements } = sourceFunction(path, name);
  return names.map(binding => {
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === binding) return 'const ' + declaration.getText(source) + ';';
      }
    }
    throw new Error('missing production binding ' + name + '.' + binding);
  }).join('\n');
}

const pagePath = 'app/sessions/[sessionId].tsx';
const screen = sourceFunction(pagePath, 'SessionScreenContent');
const effectStatement = screen.statements.find(statement => ts.isExpressionStatement(statement)
  && ts.isCallExpression(statement.expression) && statement.expression.expression.getText(screen.source) === 'useEffect'
  && /subscribe(?:Session)?CredentialSwitch(?:Outcome|Notices)/.test(statement.getText(screen.source))) as ts.ExpressionStatement | undefined;
if (!effectStatement || !ts.isCallExpression(effectStatement.expression)) throw new Error('missing production credential effect');
const callback = effectStatement.expression.arguments[0].getText(screen.source);

const wirePage = new Function(
  'resolvedDeviceId', 'sessionId', 'remoteSessionStore', 'useMobileMakerTransport', 'isScopedPeer',
  productionBindings(pagePath, 'SessionScreenContent', [
    'listedSession', 'deviceId', 'maker', 'credentialNoticeAlias',
  ]) + '\nreturn { deviceId, maker, credentialNoticeAlias };',
);
const wireLayout = new Function(
  'params', 'sessionId', 'remoteSessionStore', 'readRouteParam',
  'resolveSessionLinkDeviceId', 'useRemoteSessionLinkTarget', 'useRemoteSessionDetail',
  'user = null', 'accountGeneration = 0', 'status = "online"', 'connectionEpoch = 1', 'getPresenceAvailability = () => true',
  productionBindings('src/session/SessionTaskLayout.tsx', 'SessionTaskLayout', [
    'currentBotId', 'linkedDeviceId', 'listedSession', 'explicitlyLinked', 'pageLink', 'cachedHome', 'deviceId', 'session',
  ]) + '\nreturn { deviceId, session };',
);
const subscribePage = new Function(
  'deviceId', 'credentialNoticeAlias', 'sessionId', 'navigation', 't', 'Alert',
  'subscribeSessionCredentialSwitchNotices', 'return (' + callback + ')();',
);

const shared = sharedTaskHostPeer('semantic-shared', 'physical-b');
const scenarios = [
  {
    name: 'old link A prefers listed owner B',
    linked: 'old-a', canonical: 'owner-b', display: 'owner-b', frame: 'owner-b', expected: 'owner-b',
  },
  {
    name: 'explicit shared peer keeps the scoped device identity',
    linked: shared, canonical: 'physical-b', display: 'physical-b', frame: shared, expected: shared,
  },
  {
    name: 'same machine uses canonical ID but its authorized frame has the distinct Device Link alias',
    linked: 'old-a', canonical: 'canonical-b', display: 'device-link-b', frame: 'device-link-b', expected: 'canonical-b',
  },
  {
    name: 'the same device also accepts a frame with its canonical ID',
    linked: 'old-a', canonical: 'canonical-b', display: 'device-link-b', frame: 'canonical-b', expected: 'canonical-b',
  },
] as const;

it.each(scenarios)('$name', async info => {
  const taskId = 'credential-notice-task';
  const params = { deviceId: info.linked };
  const row = { id: taskId, canonicalDeviceId: info.canonical, deviceLinkDeviceId: info.display };
  const fixtureStore = { getSessions: () => [row], getSessionDeviceId: () => info.display };
  const show = vi.fn();
  const showOnA = vi.fn();
  let stopWatchingA: (() => void) | undefined;
  let focused = true;
  const doSelect = (deviceId: string) => createMobileMakerTransport({ deviceId, invoke: context.invoke });

  const readRouteParam = (value: string) => value;
  const layout = wireLayout(params, taskId, fixtureStore, readRouteParam, resolveSessionLinkDeviceId,
    () => row, (device: string, id: string) => [device, id]);
  const routed = wirePage(layout.deviceId, taskId, fixtureStore, doSelect, isScopedPeer);
  expect(layout).toEqual({ deviceId: info.expected, session: [info.expected, taskId] });
  expect(routed.deviceId).toBe(info.expected);
  const client = transport.clients[0];
  client.readyPeers.add(info.expected);
  client.openLink.mockResolvedValue(accepted(info.linked === shared ? [SHARED_TASK_CAPABILITY] : undefined));
  const received: Array<{ deviceId: string; sessionId: string }> = [];
  const unsubscribeRecord = subscribeCredentialSwitchOutcome(outcome => { received.push(outcome); });
  const unsubscribe = subscribePage(
    routed.deviceId, routed.credentialNoticeAlias, taskId, { isFocused: () => focused },
    (key: string) => key, { alert: show }, subscribeSessionCredentialSwitchNotices,
  );
  const push = (src: string, id = taskId) => act(async () => {
    client.frame({ v: 1, kind: 'push', src, dst: 'mobile', payload: {
      channel: 'maker:session-credential-switch-applied', payload: { sessionId: id },
    }} as Parameters<typeof client.frame>[0]);
  });
  try {
    await act(async () => { await routed.maker.setModel(taskId, 'fixture-model'); });
    expect(client.invoke.mock.calls.map(call => [call[0], call[1].channel, call[1].args])).toEqual([
      [info.expected, 'maker:set-model', [taskId, 'fixture-model']],
    ]);
    await push('old-a');
    await push('unrelated-device');
    if (info.linked === shared) await push('physical-b');
    await push(info.frame, 'other-task');
    focused = false;
    await push(info.frame);
    expect(show).not.toHaveBeenCalled();
    focused = true;
    stopWatchingA = subscribePage(
      'old-a', undefined, taskId, { isFocused: () => true },
      (key: string) => key, { alert: showOnA }, subscribeSessionCredentialSwitchNotices,
    );
    await push(info.frame);
    expect(showOnA).not.toHaveBeenCalled();
    expect(received.filter(outcome => outcome.deviceId === info.frame && outcome.sessionId === taskId)).toHaveLength(2);
    expect(show.mock.calls).toEqual([['models.switchOutcome.applied']]);
  } finally {
    unsubscribe();
    unsubscribeRecord();
    stopWatchingA?.();
  }
});

it.each([
  { name: 'ordinary message', params: { focusClientId: 'msg' }, listed: 'current', expected: 'current' },
  { name: 'companion message', params: { resourceKind: 'bot', focusClientId: 'msg' }, listed: 'other', expected: 'current' },
  { name: 'thread root session', params: { resourceThreadRootSessionId: 'root' }, listed: 'current', expected: 'current' },
  { name: 'thread root client', params: { resourceThreadRootClientId: 'root' }, listed: 'other', expected: 'current' },
  { name: 'unknown alias', params: { focusClientId: 'msg' }, listed: 'other', expected: 'retired', alias: null },
  { name: 'shared message', params: { focusClientId: 'msg' }, linked: shared, listed: 'other', expected: shared },
  { name: 'MCP execution', params: { deviceIdSource: 'mcp-app', focusClientId: 'msg' }, listed: 'current', expected: 'retired' },
])('resolves a pinned $name consistently before the gate and in the session', ({ params, listed, expected, alias = 'current', linked = 'retired' }) => {
  const route = { ...params, deviceId: linked };
  const row = { id: 'pinned', deviceLinkDeviceId: listed, canonicalDeviceId: listed };
  const store = {
    getSessions: () => [row],
    getSessionDeviceId: () => listed,
    resolveCanonicalDeviceId: (id: string) => id === linked ? alias : id,
    getCompanionHomeDeviceId: vi.fn(() => 'other'),
    getCompanionHomeTarget: vi.fn(() => ({ deviceId: 'other', botId: 'bot-1' })),
  };
  const read = (value: string | undefined) => value ?? null;
  const layout = wireLayout(route, row.id, store, read, resolveSessionLinkDeviceId,
    () => row, (device: string, id: string) => [device, id]);
  const page = wirePage(layout.deviceId, row.id, store,
    (deviceId: string) => createMobileMakerTransport({ deviceId, invoke: context.invoke }), isScopedPeer);
  expect(layout).toEqual({ deviceId: expected, session: [expected, row.id] });
  expect(page.deviceId).toBe(expected);
  expect(store.getCompanionHomeDeviceId).not.toHaveBeenCalled();
  expect(store.getCompanionHomeTarget).not.toHaveBeenCalled();
});

it.each([
  { name: 'both thread root params', extra: { resourceThreadRootSessionId: 'old-main', resourceThreadRootClientId: 'root-1' } },
  { name: 'only resourceThreadRootSessionId', extra: { resourceThreadRootSessionId: 'old-main' } },
  { name: 'only resourceThreadRootClientId', extra: { resourceThreadRootClientId: 'root-1' } },
  { name: 'focusClientId message link', extra: { focusClientId: 'msg-anchor-1' } },
])('pins companion threads and message-focused routes to their source computer in both layout and page when $name is set', ({ extra }) => {
  const topicId = 'topic-on-old-mac';
  const params = {
    deviceId: 'old-mac',
    resourceCollectionId: 'teammates',
    resourceKind: 'bot',
    resourceId: 'bot-1',
    ...extra,
  };
  const getCompanionHomeDeviceId = vi.fn(() => 'new-mini');
  const fixtureStore = {
    getSessions: () => [{ id: topicId, canonicalDeviceId: 'old-mac', deviceLinkDeviceId: 'old-mac', source: 'bot' }],
    getSessionDeviceId: () => 'old-mac',
    getCompanionHomeDeviceId,
    getCompanionHomeTarget: vi.fn(() => ({ deviceId: 'new-mini', botId: 'bot-1' })),
  };
  const doSelect = (deviceId: string) => createMobileMakerTransport({ deviceId, invoke: context.invoke });
  const readRouteParam = (value: string | undefined) => value ?? null;
  const layout = wireLayout(
    params,
    topicId,
    fixtureStore,
    readRouteParam,
    resolveSessionLinkDeviceId,
    () => fixtureStore.getSessions()[0],
    (device: string, id: string) => [device, id],
  );
  const routed = wirePage(layout.deviceId, topicId, fixtureStore, doSelect, isScopedPeer);
  expect(layout).toEqual({ deviceId: 'old-mac', session: ['old-mac', topicId] });
  expect(routed.deviceId).toBe('old-mac');
  expect(getCompanionHomeDeviceId).not.toHaveBeenCalled();
  expect(fixtureStore.getCompanionHomeTarget).not.toHaveBeenCalled();
});

it.each(['after the first selection', 'during a newer selection'])(
  'routes an authoritative credential-failure patch %s',
  async (when) => {
    const prior = { model: 'original', providerId: 'source-a', effort: 'low', fastMode: true } as const;
    const picked = { model: 'selected', providerId: 'source-b', effort: 'high', fastMode: false } as const;
    const newer = { model: 'newer', providerId: 'source-c', effort: 'medium', fastMode: false } as const;
    const id = 'credential-settings-task';
    const deviceId = 'controlled';
    const row: RemoteSession = {
      id, userId: 'test-account', title: 'Credential settings task', status: 'active', agentKind: 'cc',
      workingDir: '/fixture', workspaceKind: 'project', permissionMode: 'default', userSendAt: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...prior,
    };
    remoteSessionStore.upsertDeviceSession(deviceId, 'Fixture computer', row);
    const read = () => remoteSessionStore.getSessions().find(session => session.id === id);
    const firstWrite = sessionPendingWrites.track(id, Object.keys(picked));
    remoteSessionStore.applySessionPatch(deviceId, id, picked);
    expect(read()).toMatchObject(picked);
    firstWrite();
    const inFlight = when === 'during a newer selection';
    const finishNewer = inFlight ? sessionPendingWrites.track(id, Object.keys(newer)) : undefined;
    if (inFlight) remoteSessionStore.applySessionPatch(deviceId, id, newer);
    try {
      const client = transport.clients[0];
      await act(async () => client.frame({
        v: 1, kind: 'push', src: deviceId, dst: 'mobile', payload: {
          channel: 'local-db:sessions:patched', payload: { sessionId: id, patch: { ...prior, agentSwitchIntent: null } },
        },
      } as Parameters<typeof client.frame>[0]));
      expect(read()).toMatchObject(inFlight ? newer : { ...prior, agentSwitchIntent: null });
    } finally {
      finishNewer?.();
      remoteSessionStore.clear();
    }
  },
);

function noticeSession(id: string, createdAt: string, userSendAt: string): RemoteSession {
  return {
    id, userId: 'fixture', title: 'fixture', status: 'active', createdAt, userSendAt, updatedAt: userSendAt,
    workingDir: null, workspaceKind: 'dialogue', agentKind: 'cc', source: 'desktop',
    model: 'fixture', effort: 'medium', permissionMode: 'default', fastMode: false,
  };
}

describe('Provider device roster reads', () => {
  it('tolerates repeat delivery of one older Host row after the newer reply is visible', async () => {
    const sessionId = 'l343-notice-row';
    const device = 'l343-host';
    const client = transport.clients[0];
    const oldTime = '2026-08-03T00:00:00.000Z';
    const newTime = '2026-08-03T00:01:00.000Z';
    const original: RemoteMessage = {
      id: 'db-old', clientId: 'old', sessionId, role: 'user', content: 'first prompt',
      createdAt: oldTime, agentMeta: null, toolUseId: null,
    };
    const next: RemoteMessage = { ...original, id: 'db-next', clientId: 'next', content: 'second', createdAt: newTime };
    const refreshed: RemoteMessage = { ...original, agentMeta: { inputNotice: 'oversized-input-skipped' } };
    const push = (channel: string, payload: object, src = device) => {
      client.frame({ v: 1, kind: 'push', src, dst: 'mobile', payload: { channel, payload } } as Parameters<typeof client.frame>[0]);
    };
    const page = (rows: RemoteMessage[]): HistoryViewPage<RemoteMessage> => ({
      version: HISTORY_VIEW_VERSION, nextCursor: null, hasMore: false,
      items: [{ type: 'messages', key: original.id, messages: rows }],
    });
    const reader = {
      readHistoryView: vi.fn().mockResolvedValueOnce(page([original, next])).mockResolvedValue(page([refreshed, next])),
      readWorkDetails: vi.fn(),
      setHistoryExpanded: vi.fn(),
    };
    remoteSessionStore.upsertDeviceSession(device, 'Fixture', noticeSession(sessionId, oldTime, newTime));
    push('local-db:messages:created', { sessionId, message: original });
    push('local-db:messages:created', { sessionId, message: next });
    vi.useFakeTimers();
    const entry = getRemoteHistoryView(device, sessionId, reader);
    const unmount = mountRemoteHistoryView(entry, reader, true);
    try {
      await entry.view.refresh();
      expect(entry.view.getSnapshot().ready).toBe(true);
      push(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running', attention: false });
      push('maker:event', { sessionId, persistId: 'live-next', event: {
        type: 'text', data: { text: 'live next reply', isFinal: false },
      } });
      await vi.advanceTimersByTimeAsync(100);
      const reply = remoteSessionStore.getMessages(sessionId).find(row => row.clientId === 'live-next');
      expect(reply?.content).toBe('live next reply');
      const attention = remoteSessionStore.getSessionLiveActivity(sessionId, device);
      expect(attention).toMatchObject({ phase: 'running', attention: false });
      const visible = (rows: readonly RemoteMessage[]) => normalizeRemoteMessages(rows).map(({ source, ...message }) => message);
      const before = visible(remoteSessionStore.getMessages(sessionId));
      push('local-db:messages:created', { sessionId, message: refreshed, listMessage: true }, 'unrelated-host');
      expect(remoteSessionStore.getMessages(sessionId).find(row => row.id === original.id)?.agentMeta).toBeNull();

      push('local-db:messages:created', { sessionId, message: refreshed });
      push('local-db:messages:created', { sessionId, message: refreshed });
      const raw = remoteSessionStore.getMessages(sessionId);
      expect(raw.filter(row => row.role === 'user')).toEqual([refreshed, next]);
      expect(raw.find(row => row.clientId === 'live-next')).toEqual(reply);
      expect(remoteSessionStore.getSessionLiveActivity(sessionId, device)).toEqual(attention);
      expect(visible(raw)).toEqual(before);
      await vi.advanceTimersByTimeAsync(500);
      expect(reader.readHistoryView).toHaveBeenCalledTimes(2);
      expect(entry.view.getSnapshot().items).toEqual(page([refreshed, next]).items);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('prevents freshKey coalescing when local-db:messages:created arrives during a cold-start in-flight read', async () => {
    const client = transport.clients[0];
    const device = 'cold-start-device';
    const sessionId = 'cold-start-session';
    const firstMsg: RemoteMessage = {
      id: 'cs-1',
      clientId: 'cs-1',
      sessionId,
      role: 'assistant',
      content: 'first',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-22T00:00:01.000Z',
    };
    const secondMsg: RemoteMessage = {
      id: 'cs-2',
      clientId: 'cs-2',
      sessionId,
      role: 'assistant',
      content: 'second',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-12-22T00:00:02.000Z',
    };
    const makePage = (rows: RemoteMessage[]): HistoryViewPage<RemoteMessage> => ({
      version: HISTORY_VIEW_VERSION,
      nextCursor: null,
      hasMore: false,
      items: [{ type: 'messages', key: rows[0]!.id, messages: rows }],
    });
    let resolveFirst!: (value: HistoryViewPage<RemoteMessage>) => void;
    let resolveSecond!: (value: HistoryViewPage<RemoteMessage>) => void;
    const reader = {
      readHistoryView: vi.fn()
        .mockImplementationOnce(() => new Promise<HistoryViewPage<RemoteMessage>>((resolve) => { resolveFirst = resolve; }))
        .mockImplementationOnce(() => new Promise<HistoryViewPage<RemoteMessage>>((resolve) => { resolveSecond = resolve; })),
      readWorkDetails: vi.fn(),
      setHistoryExpanded: vi.fn(),
    };
    const entry = getRemoteHistoryView(device, sessionId, reader);
    const unmount = mountRemoteHistoryView(entry, reader, true);
    try {
      expect(entry.view.getSnapshot().ready).toBe(false);
      const freshKey = JSON.stringify(['global:u1', 1, device, sessionId, 1, 10]);
      const readOne = entry.view.refresh(false, freshKey);
      client.frame({
        v: 1,
        kind: 'push',
        src: device,
        dst: 'mobile',
        payload: { channel: 'local-db:messages:created', payload: { sessionId, message: secondMsg } },
      } as Parameters<typeof client.frame>[0]);
      const readTwo = entry.view.refreshLatest(freshKey);
      expect(reader.readHistoryView).toHaveBeenCalledTimes(1);
      resolveFirst(makePage([firstMsg]));
      await readOne;
      expect(reader.readHistoryView).toHaveBeenCalledTimes(2);
      resolveSecond(makePage([firstMsg, secondMsg]));
      const receipt = await readTwo;
      expect(receipt).toBe(entry.view.getSnapshot().readReceipt);
      expect(entry.view.getSnapshot().items).toEqual(makePage([firstMsg, secondMsg]).items);
    } finally {
      unmount();
    }
  });

  it('uses the pure direct-path query for render/read readiness', async () => {
    const client = transport.clients[0];
    client.retainedPeers.add('M');
    const mutating = vi.spyOn(client, 'hasOfflineDirectPath');
    expect(context.getConnectionState?.('M')?.usingRetainedDirect).toBe(true);
    expect(mutating).not.toHaveBeenCalled();
    mutating.mockRestore();
  });

  it('retries model auto-refresh when only the old computer reconnects after upgrading', async () => {
    const deviceId = 'picker-upgrade';
    const client = transport.clients.at(-1)!;
    const presence = (online: boolean) => act(async () => client.presenceChanged({
      deviceId, deviceName: 'Host', platform: 'darwin', appVersion: online ? 'new' : 'old',
      online, remoteControlEnabled: online, busy: false, lastSeenAt: 1,
    }));
    function Picker({ open }: { open: boolean }) {
      useDeviceProviders(deviceId, open);
      return null;
    }
    const show = (open: boolean) => act(async () => render(createElement(Picker, { open })));
    const refresh = vi.fn();
    client.openLink.mockResolvedValue(accepted());
    client.invoke.mockImplementation(async (_id, { channel }) => {
      if (channel === 'maker:provider:models-auto-refresh') {
        refresh();
        if (refresh.mock.calls.length === 1) {
          return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
        }
        return { ok: true, result: { ok: true } };
      }
      return { ok: true, result: { providers: [] } };
    });
    await act(async () => client.statusChanged('online'));
    await act(async () => { await context.openLink(deviceId); });
    const epoch = context.connectionEpoch;
    await show(true);
    await show(false);
    await show(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    await show(false);
    await presence(false);
    await presence(true);
    expect(context.connectionEpoch).toBe(epoch);
    await show(true);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('trusts Worker run state only while the computer link advertises Worker activity', async () => {
    const client = transport.clients.at(-1)!;
    const presence = (online: boolean): PresenceSnapshot => ({ deviceId: 'host', deviceName: 'Host', platform: 'darwin',
      appVersion: 'test', online, remoteControlEnabled: online, busy: false, lastSeenAt: 1 });
    remoteSessionStore.setOrcaWorkerActivityHost('host', false);

    client.openLink.mockResolvedValue(accepted([CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1]));
    await act(async () => { await context.openLink('host'); });
    expect(client.openLink).toHaveBeenCalledWith('host', expect.objectContaining({
      capabilities: expect.arrayContaining([CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1]),
    }), undefined, { beforeDispatch: expect.any(Function) });
    expect(remoteSessionStore.hasOrcaWorkerActivity('host')).toBe(true);

    const scoped = sharedTaskHostPeer('worker-activity', 'host');
    await act(async () => { await context.openLink(scoped); });
    expect(client.openLink).toHaveBeenCalledWith(scoped, expect.objectContaining({
      capabilities: expect.not.arrayContaining([CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1]),
    }), undefined, { beforeDispatch: expect.any(Function) });

    await act(async () => client.frame({ v: 1, kind: 'link-close', src: 'host', dst: 'mobile',
      payload: { reason: 'shutdown' } } as Parameters<typeof client.frame>[0]));
    expect(remoteSessionStore.hasOrcaWorkerActivity('host')).toBe(false);

    await act(async () => { await context.openLink('host'); });
    expect(remoteSessionStore.hasOrcaWorkerActivity('host')).toBe(true);
    await act(async () => client.presenceChanged(presence(false)));
    expect(remoteSessionStore.hasOrcaWorkerActivity('host')).toBe(false);

    client.openLink.mockResolvedValue(accepted([DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1]));
    await act(async () => client.presenceChanged(presence(true)));
    await act(async () => { await context.openLink('host'); });
    expect(remoteSessionStore.hasOrcaWorkerActivity('host')).toBe(false);
  });

  it('negotiates group changes and refreshes only the observed catalogs on the sending computer', async () => {
    vi.useFakeTimers();
    catalogEnabled = true;
    const names: (string | undefined)[] = [];
    function Picker({ index }: { index: number }) {
      const transport = useMobileMakerTransport('controlled');
      const groups = useHostModelGroupsState('controlled', transport, true);
      names[index] = groups.unsupported ? 'unsupported' : groups.payload?.groups[0]?.name;
      return null;
    }
    let unsubscribe: (() => void) | undefined;
    try {
      setMobileAuthOwner('owner');
      auth.accountGeneration++;
      await act(async () => { render(); });
      const before = catalogShareVersion;
      const client = transport.clients.at(-1)!;
      client.openLink.mockResolvedValue(accepted());
      await act(async () => { await context.openLink('controlled'); });
      expect(client.openLink).toHaveBeenCalledWith('controlled', expect.objectContaining({
        capabilities: expect.arrayContaining([DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1]),
      }), undefined, { beforeDispatch: expect.any(Function) });
      const scoped = sharedTaskHostPeer('catalog', 'controlled');
      await act(async () => { await context.openLink(scoped); });
      expect(client.openLink).toHaveBeenCalledWith(scoped, expect.objectContaining({
        capabilities: expect.not.arrayContaining([CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1]),
      }), undefined, { beforeDispatch: expect.any(Function) });
      let name = 'First';
      let groupRead = Promise.resolve();
      client.invoke.mockImplementation(async (_id, { channel }) => {
        if (channel !== 'model-groups:get') return { ok: true, result: { providers: [{ id: name }] } };
        await groupRead;
        return { ok: true, result: { routes: [{ id: 'group', name }] } };
      });
      const push = (channel: string, src = 'controlled') => client.frame({ v: 1, kind: 'push', src, dst: 'mobile',
        payload: { channel, payload: {} } } as Parameters<typeof client.frame>[0]);
      await act(async () => { render(createElement('div', null, createElement(Picker, { index: 0 }), createElement(Picker, { index: 1 }))); });
      expect(names).toEqual(['First', 'First']);
      const summary = vi.fn();
      unsubscribe = subscribeDeviceProviders('controlled', summary);
      client.invoke.mockClear();
      name = 'Updated';
      let finishRead!: () => void;
      groupRead = new Promise(resolve => { finishRead = resolve; });
      const scopedGeneration = getDeviceProvidersGen(scoped);
      await act(async () => {
        push(PROVIDER_GROUP_CHANGED_CHANNEL, scoped);
        push(PROVIDER_GROUP_CHANGED_CHANNEL, 'other-host');
        for (let index = 0; index < 8; index++) push(PROVIDER_GROUP_CHANGED_CHANNEL);
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(getDeviceProvidersGen(scoped)).toBe(scopedGeneration);
      expect(names).toEqual(['First', 'First']);
      await act(async () => { finishRead(); });
      expect(names).toEqual(['Updated', 'Updated']);
      expect(summary).toHaveBeenCalledExactlyOnceWith({ providers: [{ id: 'Updated' }] });
      expect(client.invoke.mock.calls.map(([id, { channel }]) => [id, channel]).sort()).toEqual([
        ['controlled', 'maker:provider:list'], ['controlled', 'model-groups:get'],
      ]);
      expect(catalogShareVersion).toBe(before);
      client.invoke.mockClear();
      await act(async () => { push('maker:provider:changed'); await vi.advanceTimersByTimeAsync(50); });
      expect(client.invoke.mock.calls.map(([, { channel }]) => channel).sort()).toEqual(['maker:provider:list', 'model-groups:get']);
      unsubscribe();
      await act(async () => { render(); });
      client.invoke.mockClear();
      await act(async () => {
        push(PROVIDER_GROUP_CHANGED_CHANNEL);
        push('maker:provider:changed');
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(cachedHostModelGroups('controlled')?.[0]?.name).toBe('Updated');
      expect(client.invoke).not.toHaveBeenCalled();
      expect(catalogShareVersion).toBe(before);
      client.invoke.mockResolvedValueOnce({ ok: true, result: null });
      await act(async () => { render(createElement(Picker, { index: 0 })); });
      expect(names[0]).toBe('unsupported');
      expect(client.invoke.mock.calls.map(([, { channel }]) => channel)).toEqual(['model-groups:get']);
      await act(async () => { push('maker:model-catalog:changed'); });
      expect(catalogShareVersion).toBe(before + 1);
      await act(async () => { push(PROVIDER_GROUP_CHANGED_CHANNEL); });
      expect(names[0]).toBe('unsupported');
      await act(async () => client.presenceChanged({ deviceId: 'controlled', deviceName: 'Host', platform: 'darwin',
        appVersion: 'test', online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 }));
      expect(names[0]).toBeUndefined();
      expect(cachedHostModelGroups('controlled')).toBeNull();
    } finally {
      unsubscribe?.();
      catalogEnabled = false;
      await act(async () => { render(); });
      vi.useRealTimers();
    }
  });

  it('reloads a mounted host route when the host saves its route config and pushes a provider change', async () => {
    vi.useFakeTimers();
    const deviceId = 'route-edit-host';
    const sources: number[] = [];
    function Picker() {
      const transport = useMobileMakerTransport(deviceId);
      const groups = useHostModelGroupsState(deviceId, transport, true);
      const count = groups.payload?.groups[0]?.sources;
      if (count !== undefined) sources.push(count);
      return null;
    }
    try {
      setMobileAuthOwner('owner');
      auth.accountGeneration++;
      await act(async () => { render(); });
      const client = transport.clients.at(-1)!;
      client.openLink.mockResolvedValue(accepted());
      await act(async () => { await context.openLink(deviceId); });
      let candidates: unknown[] = [];
      client.invoke.mockImplementation(async (_id, { channel }) => {
        if (channel === 'model-groups:get') {
          return { ok: true, result: { routes: [{ id: 'pi-route', name: 'Pi', candidates }] } };
        }
        return { ok: true, result: { providers: [] } };
      });
      await act(async () => { render(createElement(Picker)); });
      expect(sources.at(-1)).toBe(0);
      candidates = [{ agentKind: 'pi', providerId: 'pi', model: 'pi-1', agentDeviceId: 'studio' }];
      client.invoke.mockClear();
      await act(async () => {
        client.frame({ v: 1, kind: 'push', src: deviceId, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(sources.at(-1)).toBe(1);
    } finally {
      resetHostModelGroupsCacheForTests();
      await act(async () => { render(); });
      vi.useRealTimers();
    }
  });

  it('invalidates an unmounted host route cache when a provider change arrives', async () => {
    vi.useFakeTimers();
    const deviceId = 'route-cache-host';
    const sources: number[] = [];
    function Picker() {
      const transport = useMobileMakerTransport(deviceId);
      const groups = useHostModelGroupsState(deviceId, transport, true);
      const count = groups.payload?.groups[0]?.sources;
      if (count !== undefined) sources.push(count);
      return null;
    }
    try {
      setMobileAuthOwner('owner');
      auth.accountGeneration++;
      await act(async () => { render(); });
      const client = transport.clients.at(-1)!;
      client.openLink.mockResolvedValue(accepted());
      await act(async () => { await context.openLink(deviceId); });
      let candidates: unknown[] = [];
      client.invoke.mockImplementation(async (_id, { channel }) => {
        if (channel === 'model-groups:get') {
          return { ok: true, result: { routes: [{ id: 'pi-route', name: 'Pi', candidates }] } };
        }
        return { ok: true, result: { providers: [] } };
      });
      await act(async () => { render(createElement(Picker)); });
      expect(sources.at(-1)).toBe(0);
      await act(async () => { render(); });
      candidates = [{ agentKind: 'pi', providerId: 'pi', model: 'pi-1', agentDeviceId: 'studio' }];
      await act(async () => {
        client.frame({ v: 1, kind: 'push', src: deviceId, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(50);
      });
      await act(async () => { render(createElement(Picker)); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(sources.at(-1)).toBe(1);
    } finally {
      resetHostModelGroupsCacheForTests();
      await act(async () => { render(); });
      vi.useRealTimers();
    }
  });

  it.each([
    [{ partial: true }, undefined],
    [{ encryptedOnly: true }, undefined],
    [{}, true],
  ] as const)('forwards roster coverage for %j to Home', async (source, accountDirectory) => {
    const device: DeviceView = { deviceId: 'visible', name: 'Studio', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: null, isSelf: false };
    const response = { devices: [device], ...source };
    auth.apiFetch.mockResolvedValue(response);
    await act(async () => { render(); });
    await act(async () => {
      const roster = await context.readDeviceList({ fresh: true });
      expect(roster.devices).toEqual([device]);
      expect(roster.partial).toBe('partial' in source ? true : undefined);
      expect(roster.encryptedOnly).toBe('encryptedOnly' in source ? true : undefined);
      expect(roster.accountDirectory).toBe(accountDirectory);
    });
  });

  it('persists a complete roster but never lets a partial roster overwrite the stored device directory', async () => {
    const device = (deviceId: string): DeviceView => ({ deviceId, name: deviceId, platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: null, isSelf: false });
    setMobileAuthOwner('owner');
    clearDeviceDirectoryCache();
    await act(async () => { render(); });
    auth.apiFetch.mockResolvedValueOnce({ devices: [device('one'), device('two')] });
    await act(async () => { await context.readDeviceList({ fresh: true }); });
    expect(getCachedDeviceDirectory()?.map(row => row.deviceId)).toEqual(['one', 'two']);
    auth.apiFetch.mockResolvedValueOnce({ devices: [device('one')], partial: true });
    await act(async () => { await context.readDeviceList({ fresh: true }); });
    expect(getCachedDeviceDirectory()?.map(row => row.deviceId)).toEqual(['one', 'two']);
  });

  it('keeps a complete private relay snapshot outside the account roster', async () => {
    await act(async () => { render(); });
    const relay = vi.spyOn(relayRouting, 'getActiveSelfHostedRelay').mockReturnValue({
      relayId: 'private', name: 'Private', baseUrl: 'https://relay.example.invalid', credential: 'test', signing: null,
    });
    try {
      await expect(context.readDeviceList({ fresh: true })).resolves.toEqual({
        devices: [], displayBudget: { remainingMs: expect.any(Number) },
      });
    } finally {
      relay.mockRestore();
    }
  });

  it('uses a bounded roster during an HTTP outage, projects only actual retained peers online, and never treats it as new presence', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      const device = (deviceId: string): DeviceView => ({ deviceId, name: deviceId, platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: new Date().toISOString(), isSelf: false });
      auth.apiFetch.mockResolvedValueOnce({ devices: [device('M'), device('other')] });
      let fresh!: { devices: DeviceView[]; stale?: boolean; displayBudget?: { remainingMs: number } };
      await act(async () => { fresh = await context.readDeviceList({ fresh: true }); });
      expect(fresh.stale).toBeUndefined();
      expect(fresh.displayBudget?.remainingMs).toBeGreaterThan(0);
      const client = transport.clients[0]; client.readyPeers.add('M');
      const rosterVersionBefore = context.rosterVersion;
      auth.apiFetch.mockRejectedValue(Object.assign(new Error('service unavailable'), { status: 503 }));
      vi.setSystemTime(Date.now() + 5 * 60_000);
      let snapshot!: { devices: DeviceView[] };
      await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
      expect(snapshot.devices.map(row => [row.deviceId, row.online])).toEqual([['M', true], ['other', false]]);
      expect((snapshot as { stale?: boolean }).stale).toBe(true);
      expect(context.getPresenceAvailability('other')).toBe(true);
      expect(context.rosterVersion).toBe(rosterVersionBefore);
      client.readyPeers.clear(); client.retainedPeers.add('M'); client.status = 'connecting';
      await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
      expect(snapshot.devices.map(row => [row.deviceId, row.online])).toEqual([['M', true], ['other', false]]);
      vi.setSystemTime(Date.now() + 25 * 60_000 + 1);
      await expect(context.readDeviceList({ fresh: true })).rejects.toThrow('service unavailable');
    } finally { vi.useRealTimers(); }
  });
  it('forwards a zero roster display budget instead of dropping it as a legacy stamp', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    try {
      let resolveFetch!: (value: { devices: DeviceView[] }) => void;
      auth.apiFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));
      let result!: { devices: DeviceView[]; stale?: boolean; displayBudget?: { remainingMs: number } };
      const pending = context.readDeviceList({ fresh: true }).then((value) => { result = value; });
      vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
      await act(async () => { resolveFetch({ devices: [] }); await pending; });
      expect(result.displayBudget).toEqual({ remainingMs: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets discovery await the directory refresh after a stale fallback without starting another request', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      auth.apiFetch.mockResolvedValueOnce({ devices: [] });
      await act(async () => { await context.readDeviceList({ fresh: true }); });
      let finish!: (value: { devices: DeviceView[] }) => void;
      auth.apiFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const initial = context.readDeviceList({ fresh: true });
      const calls = auth.apiFetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await initial).stale).toBe(true);
      const refresh = context.readDeviceList({ waitForRefresh: true });
      expect(auth.apiFetch).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(3_000);
      const mac: DeviceView = { deviceId: 'mac', name: 'Mac', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: new Date().toISOString(), isSelf: false };
      await act(async () => {
        finish({ devices: [mac] });
        expect((await refresh).devices).toEqual([mac]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires the mounted roster after a late 403 and never returns the old concurrent fallback', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const old: DeviceView = { deviceId: 'old', name: 'Old', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: new Date().toISOString(), isSelf: false };
      auth.apiFetch.mockResolvedValueOnce({ devices: [old] });
      await act(async () => { await context.readDeviceList({ fresh: true }); });

      let rejectFirst!: (error: unknown) => void;
      auth.apiFetch.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
      const first = context.readDeviceList({ fresh: true });
      await vi.advanceTimersByTimeAsync(2_000);
      await act(async () => { await first; });

      let rejectSecond!: (error: unknown) => void;
      auth.apiFetch.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject; }));
      const rosterVersionBeforeDenial = context.rosterVersion;
      const second = context.readDeviceList({ fresh: true }).then(value => value, error => error);
      expect(typeof rejectSecond).toBe('function');
      rejectFirst(Object.assign(new Error('directory denied'), { statusCode: 403 }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(context.rosterVersion).toBeGreaterThan(rosterVersionBeforeDenial);

      await vi.advanceTimersByTimeAsync(2_000);
      const outcome = await second;
      expect(outcome).not.toMatchObject({ devices: [old] });

      auth.apiFetch.mockRejectedValue(Object.assign(new Error('service unavailable'), { statusCode: 503 }));
      await expect(context.readDeviceList({ fresh: true })).rejects.toThrow('service unavailable');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not self-excite the mounted catalog reader under a persistent denial and re-arms after a fresh success', async () => {
    catalogEnabled = true;
    const client = transport.clients[0];
    const old: DeviceView = { deviceId: 'old', name: 'Old', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: false, busy: false, lastSeenAt: new Date().toISOString(), isSelf: false };
    const reads: Array<{ resolve: (value: { devices: DeviceView[] }) => void; reject: (error: unknown) => void }> = [];
    auth.apiFetch.mockReset();
    auth.apiFetch.mockImplementation((path: unknown) => {
      if (String(path) === '/api/device-link/devices') {
        return new Promise((resolve, reject) => { reads.push({ resolve, reject }); });
      }
      return Promise.resolve({ devices: [] });
    });
    await act(async () => { render(); client.status = 'online'; client.statusChanged('online'); });
    for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
    expect(reads).toHaveLength(1);
    await act(async () => { reads[0].resolve({ devices: [old] }); await Promise.resolve(); await Promise.resolve(); });
    expect(catalogRows.map(row => row.deviceId)).toContain('old');
    const versionBefore = catalogRosterVersion;

    const denial = context.readDeviceList({ fresh: true }).then(() => null, error => error);
    await act(async () => { await Promise.resolve(); });
    expect(reads).toHaveLength(2);
    await act(async () => { reads[1].reject(Object.assign(new Error('denied'), { status: 403 })); await Promise.resolve(); await Promise.resolve(); });
    expect(catalogRosterVersion).toBe(versionBefore + 1);
    expect(catalogRows.map(row => row.deviceId)).not.toContain('old');
    const versionAfter = catalogRosterVersion;
    for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
    expect(reads).toHaveLength(2);
    expect(catalogRosterVersion).toBe(versionAfter);
    await denial;

    const fresh = context.readDeviceList({ fresh: true }).then(() => null, error => error);
    await act(async () => { await Promise.resolve(); });
    expect(reads).toHaveLength(3);
    await act(async () => { reads[2].resolve({ devices: [old] }); await Promise.resolve(); await Promise.resolve(); });
    await fresh;
    const reArmVersion = catalogRosterVersion;
    const denialAgain = context.readDeviceList({ fresh: true }).then(() => null, error => error);
    await act(async () => { await Promise.resolve(); });
    expect(reads).toHaveLength(4);
    await act(async () => { reads[3].reject(Object.assign(new Error('denied'), { status: 403 })); await Promise.resolve(); await Promise.resolve(); });
    expect(catalogRosterVersion).toBe(reArmVersion + 1);
    for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
    expect(reads).toHaveLength(4);
    await denialAgain;
    catalogEnabled = false;
    await act(async () => { render(); await Promise.resolve(); });
  });

  it('starts a fresh snapshot when Home joins a recovery read that predates its presence fence', async () => {
    const stale = deferredRoster();
    const current = deferredRoster();
    auth.apiFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
    const client = transport.clients[0];

    await act(async () => {
      client.status = 'online';
      client.statusChanged('online');
    });
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);

    await act(async () => client.presenceChanged({
      deviceId: 'desktop', deviceName: 'Desktop', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1,
    }));
    const joined = context.readDeviceList();
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    const fresh = context.readDeviceList({ fresh: true });
    expect(auth.apiFetch).toHaveBeenCalledTimes(2);

    const desktop: DeviceView = {
      deviceId: 'desktop', name: 'Desktop', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: new Date(1).toISOString(),
      isSelf: false,
    };
    await act(async () => {
      stale.resolve({ devices: [] });
      current.resolve({ devices: [desktop] });
    });

    expect(await joined).toEqual({ devices: [], accountDirectory: true, displayBudget: { remainingMs: expect.any(Number) } });
    expect(await fresh).toEqual({ devices: [desktop], accountDirectory: true, displayBudget: { remainingMs: expect.any(Number) } });
  });

  it('fences stale rosters without disturbing another device or a second controller sharing the host', async () => {
    const secondRoot = createRoot(document.createElement('div'));
    let secondContext!: DeviceLinkContextValue;
    function SecondProbe() { secondContext = useDeviceLink(); return null; }
    await act(async () => secondRoot.render(createElement(DeviceLinkProvider, null, createElement(SecondProbe))));
    try {
      const client = transport.clients[0];
      const secondClient = transport.clients[1];
      const stale = deferredRoster();
      const current = deferredRoster();
      auth.apiFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
      client.openLink.mockResolvedValue(accepted(supported));
      secondClient.openLink.mockResolvedValue(accepted(supported));
      let settleOtherDevice!: (value: { ok: true; result: string }) => void;
      let settleOtherController!: (value: { ok: true; result: string }) => void;
      client.invoke.mockImplementationOnce(() => new Promise(resolve => { settleOtherDevice = resolve; }));
      secondClient.invoke.mockImplementationOnce(() => new Promise(resolve => { settleOtherController = resolve; }));
      const presence = (deviceId: string): PresenceSnapshot => ({
        deviceId, deviceName: deviceId, platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1,
      });
      await act(async () => {
        client.presenceChanged(presence('other-host'));
        secondClient.presenceChanged(presence('desktop'));
      });
      let otherDeviceRead!: Promise<unknown>;
      let otherControllerRead!: Promise<unknown>;
      await act(async () => {
        otherDeviceRead = context.invoke('other-host', historyChannel);
        otherControllerRead = secondContext.invoke('desktop', historyChannel);
      });
      expect(client.invoke).toHaveBeenCalledTimes(1);
      expect(secondClient.invoke).toHaveBeenCalledTimes(1);
      const oldRead = context.readDeviceList();
      const freshRead = context.readDeviceList({ fresh: true });
      const row = (deviceId: string, online: boolean): DeviceView => ({
        deviceId, name: deviceId, platform: 'darwin', appVersion: 'test',
        online, remoteControlEnabled: true, busy: false, lastSeenAt: new Date(1).toISOString(), isSelf: false,
      });
      const staleRows = [row('desktop', false), row('other-host', false)];
      await act(async () => stale.resolve({ devices: staleRows }));
      expect(await oldRead).toEqual({ devices: staleRows, accountDirectory: true, displayBudget: { remainingMs: expect.any(Number) } });
      expect(context.getPresenceAvailability('desktop')).toBeNull();
      expect(context.getPresenceAvailability('other-host')).toBe(true);
      expect(secondContext.getPresenceAvailability('desktop')).toBe(true);
      const currentRows = [row('desktop', true), row('other-host', true)];
      await act(async () => current.resolve({ devices: currentRows }));
      expect(await freshRead).toEqual({ devices: currentRows, accountDirectory: true, displayBudget: { remainingMs: expect.any(Number) } });
      expect(context.getPresenceAvailability('desktop')).toBe(true);
      expect(context.getPresenceAvailability('other-host')).toBe(true);
      expect(secondContext.getPresenceAvailability('desktop')).toBe(true);
      await act(async () => {
        settleOtherDevice({ ok: true, result: 'other device result' });
        settleOtherController({ ok: true, result: 'other controller result' });
      });
      expect(await otherDeviceRead).toBe('other device result');
      expect(await otherControllerRead).toBe('other controller result');
      await act(async () => {
        await context.invoke('other-host', historyChannel);
        await secondContext.invoke('desktop', historyChannel);
      });
      for (const peer of [client, secondClient]) {
        expect(peer.openLink).toHaveBeenCalledTimes(1);
        expect(peer.invoke).toHaveBeenCalledTimes(2);
        expect(peer.stop).not.toHaveBeenCalled();
        expect(peer.restartConnection).not.toHaveBeenCalled();
        expect(peer.connectNow).not.toHaveBeenCalled();
      }
    } finally { await act(async () => secondRoot.unmount()); }
  });

  it('prevents an older roster response from superseding a newer fresh read', async () => {
    const stale = deferredRoster();
    const current = deferredRoster();
    auth.apiFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
    const client = transport.clients[0];

    await act(async () => {
      client.status = 'online';
      client.statusChanged('online');
    });
    const joined = context.readDeviceList();
    const fresh = context.readDeviceList({ fresh: true });

    const offlineDesktop: DeviceView = {
      deviceId: 'desktop', name: 'Desktop', platform: 'darwin', appVersion: 'test',
      online: false, remoteControlEnabled: true, busy: false, lastSeenAt: new Date(1).toISOString(),
      isSelf: false,
    };
    const onlineDesktop: DeviceView = { ...offlineDesktop, online: true };
    await act(async () => {
      stale.resolve({ devices: [offlineDesktop] });
    });
    expect(context.getPresenceAvailability('desktop')).toBeNull();
    await act(async () => {
      current.resolve({ devices: [onlineDesktop] });
    });

    expect(await joined).toEqual({ devices: [offlineDesktop], accountDirectory: true, displayBudget: { remainingMs: expect.any(Number) } });
    expect(await fresh).toEqual({ devices: [onlineDesktop], accountDirectory: true, displayBudget: { remainingMs: expect.any(Number) } });
    expect(context.getPresenceAvailability('desktop')).toBe(true);
  });
});

it('offers this phone to Agent-Net after each connection and holds the switch while a request is in flight', async () => {
  auth.deviceId = 'phone';
  defaultJoin.mockClear();
  try {
    auth.accountGeneration += 1;
    await act(async () => render());
    const client = transport.clients.at(-1)!;
    expect(defaultJoin).not.toHaveBeenCalled();
    await act(async () => { client.statusChanged('online'); });
    expect(defaultJoin).toHaveBeenCalledTimes(1);
    const options = defaultJoin.mock.calls[0][0];
    expect(options.enrollment).toMatchObject({ deviceId: 'phone', getAccessToken: auth.getAccessToken });
    expect(options.isCurrent()).toBe(true);
    expect(options.isIdle()).toBe(true);
    const link = deferredAccept();
    client.openLink.mockReturnValue(link.promise);
    client.hasPendingRequestsTo.mockImplementation(peer => peer === 'host');
    const opening = context.openLink('host').catch(() => undefined);
    await act(async () => { await Promise.resolve(); });
    expect(options.isIdle()).toBe(false);
    client.hasPendingRequestsTo.mockReturnValue(false);
    expect(options.isIdle()).toBe(true);
    networkEvents.state = 'background';
    expect(options.isIdle()).toBe(false);
    networkEvents.state = 'active';
    await act(async () => { link.resolve(accepted()); await opening; });
    auth.accountGeneration += 1;
    await act(async () => render());
    expect(options.isCurrent()).toBe(false);
  } finally { auth.deviceId = undefined; }
});

describe('Provider retained foreground direct paths', () => {
  it('keeps accepted history and per-device readiness through relay loss, then ends readiness with the path', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    const transportOwner = directTransport.owner;
    await act(async () => {
      client.retainedPeers.add('host');
      client.status = 'connecting'; client.statusChanged('connecting');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: false, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
    });
    expect(scopedContext.status).toBe('online');
    expect(scopedContext.signalingStatus).toBe('connecting');
    expect(directTransport).toMatchObject({ enabled: true, owner: transportOwner });
    expect(context.getPresenceAvailability('host')).toBe(true);
    await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('history page'); });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(client.waitUntilOnline).not.toHaveBeenCalled();
    await act(async () => { client.retainedPeers.clear(); client.peerPath({ deviceId: 'host', path: 'relay' }); });
    expect(scopedContext.status).toBe('connecting');
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(directTransport.enabled).toBe(false);
    expect(client.restartConnection).not.toHaveBeenCalled();
  });

  it('does not declare the computer offline when the phone loses its relay and then the direct path', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    await act(async () => {
      client.retainedPeers.add('host');
      client.status = 'connecting'; client.statusChanged('connecting');
    });
    expect(scopedContext.status).toBe('online');
    await act(async () => { client.retainedPeers.clear(); client.peerPath({ deviceId: 'host', path: 'relay' }); });
    expect(scopedContext.status).toBe('connecting');
    expect(context.getPresenceAvailability('host')).not.toBe(false);
    expect(directTransport.enabled).toBe(false);
    const { result } = await readHistory();
    expect(await result).toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('keeps a disabled verdict across relay restart and masked offline presence until online enabled', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    await act(async () => {
      client.retainedPeers.add('host');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(false);
    await act(async () => {
      client.status = 'connecting'; client.statusChanged('connecting');
      client.status = 'online'; client.statusChanged('online');
    });
    expect(context.getPresenceAvailability('host')).toBe(false);
    await act(async () => {
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: false, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(false);
    const sent = client.invoke.mock.calls.length;
    await expect(context.invoke('host', historyChannel)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    expect(client.invoke).toHaveBeenCalledTimes(sent);
    await act(async () => {
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(true);
    await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('history page'); });
  });

  it('still obeys an explicit remote-control prohibition while a path was retained', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    const evictions = vi.fn();
    const offEvictions = subscribeDeviceProvidersGen('host', evictions);
    try {
      await act(async () => {
        client.retainedPeers.add('host');
        client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
          online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
      });
      expect(context.getPresenceAvailability('host')).toBe(false);
      expect(scopedContext.usingRetainedDirect).not.toBe(true);
      expect(evictions).toHaveBeenCalledWith('evict');
      const sent = client.invoke.mock.calls.length;
      await expect(context.invoke('host', historyChannel)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
      expect(client.invoke).toHaveBeenCalledTimes(sent);
    } finally { offEvictions(); }
  });

  it('keeps retained foreground control through a fresh offline REST projection', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    const evictions = vi.fn();
    const offEvictions = subscribeDeviceProvidersGen('host', evictions);
    try {
      await act(async () => {
        client.retainedPeers.add('host');
        client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
          online: false, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
      });
      expect(context.getPresenceAvailability('host')).toBe(true);
      client.retainedPeers.add('phone');
      auth.apiFetch.mockResolvedValueOnce({ devices: [{ deviceId: 'host', name: 'Host', platform: 'darwin',
        appVersion: 'test', online: false, remoteControlEnabled: false, busy: false,
        lastSeenAt: new Date(1).toISOString(), isSelf: false },
        { deviceId: 'phone', name: 'Phone', platform: 'ios', appVersion: 'test', online: false,
          remoteControlEnabled: false, busy: false, lastSeenAt: new Date(1).toISOString(), isSelf: false }] });
      let snapshot!: { devices: DeviceView[] };
      await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
      expect(snapshot.devices[0]).toMatchObject({ deviceId: 'host', online: true, remoteControlEnabled: true });
      expect(snapshot.devices[1]).toMatchObject({ deviceId: 'phone', online: true, remoteControlEnabled: false });
      expect(context.getPresenceAvailability('host')).toBe(true);
      expect(scopedContext.usingRetainedDirect).toBe(true);
      expect(evictions).not.toHaveBeenCalled();
    } finally { offEvictions(); }
  });

  it('fresh online REST control-off overrides a retained path and does not resurrect from later masks', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    await act(async () => {
      client.retainedPeers.add('host');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: false, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(true);
    client.noteRemoteControlEnabled.mockClear();
    const row = (online: boolean, remoteControlEnabled: boolean) => ({ deviceId: 'host', name: 'Host',
      platform: 'darwin', appVersion: 'test', online, remoteControlEnabled, busy: false,
      lastSeenAt: new Date(1).toISOString(), isSelf: false });
    auth.apiFetch.mockResolvedValueOnce({ devices: [row(true, false)] });
    let snapshot!: { devices: DeviceView[] };
    await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
    expect(snapshot.devices[0]).toMatchObject({ online: true, remoteControlEnabled: false });
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(client.noteRemoteControlEnabled).not.toHaveBeenCalled();
    const sent = client.invoke.mock.calls.length;
    await expect(context.invoke('host', historyChannel)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    expect(client.invoke).toHaveBeenCalledTimes(sent);
    await act(async () => {
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: false, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
    });
    auth.apiFetch.mockResolvedValueOnce({ devices: [row(false, false)] });
    await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
    expect(snapshot.devices[0]).toMatchObject({ online: true, remoteControlEnabled: false });
    expect(context.getPresenceAvailability('host')).toBe(false);
    await expect(context.invoke('host', historyChannel)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    auth.apiFetch.mockRejectedValue(Object.assign(new Error('service unavailable'), { status: 503 }));
    await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
    expect(snapshot.devices[0]).toMatchObject({ online: true, remoteControlEnabled: false });
    expect(context.getPresenceAvailability('host')).toBe(false);
    await act(async () => {
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(true);
    await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('history page'); });
  });

  it('older REST control-off cannot override a newer WS enabled presence', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    const pending = deferredRoster();
    auth.apiFetch.mockImplementationOnce(() => pending.promise);
    let reading!: Promise<{ devices: DeviceView[] }>;
    await act(async () => { reading = context.readDeviceList({ fresh: true }); });
    await act(async () => {
      client.retainedPeers.add('host');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(true);
    await act(async () => {
      pending.resolve({ devices: [{ deviceId: 'host', name: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: false, busy: false, lastSeenAt: new Date(1).toISOString(), isSelf: false }] });
      await reading;
    });
    const snapshot = await reading;
    expect(snapshot.devices[0]).toMatchObject({ online: true, remoteControlEnabled: true });
    expect(context.getPresenceAvailability('host')).toBe(true);
    await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('history page'); });
  });

  it('uses fresh enabled roster evidence while signaling is connecting', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    client.retainedPeers.add('host');
    client.retainedPeers.add('neighbor');
    await act(async () => {
      client.status = 'connecting'; client.statusChanged('connecting');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
      client.presenceChanged({ deviceId: 'neighbor', deviceName: 'Neighbor', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(context.getPresenceAvailability('neighbor')).toBe(true);
    client.noteRemoteControlEnabled.mockClear();
    const row = (deviceId: string, online: boolean, remoteControlEnabled: boolean) => ({ deviceId,
      name: deviceId, platform: 'darwin', appVersion: 'test', online, remoteControlEnabled, busy: false,
      lastSeenAt: new Date(1).toISOString(), isSelf: false });
    auth.apiFetch.mockResolvedValueOnce({ devices: [row('host', true, true), row('neighbor', true, true)] });
    let snapshot!: { devices: DeviceView[] };
    await act(async () => { snapshot = await context.readDeviceList({ fresh: true }); });
    expect(snapshot.devices.find(device => device.deviceId === 'host')).toMatchObject({
      online: true, remoteControlEnabled: true });
    expect(context.getPresenceAvailability('host')).toBe(true);
    expect(client.noteRemoteControlEnabled).toHaveBeenCalledWith('host');
    expect(scopedContext.status).toBe('online');
    expect(scopedContext.signalingStatus).toBe('connecting');
    expect(scopedContext.usingRetainedDirect).toBe(true);
    expect(context.getPresenceAvailability('neighbor')).toBe(true);
    await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('history page'); });
  });

  it('uses fresh disabled roster evidence while connecting and isolates the target', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    client.retainedPeers.add('host');
    client.retainedPeers.add('neighbor');
    await act(async () => {
      client.status = 'connecting'; client.statusChanged('connecting');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
      client.presenceChanged({ deviceId: 'neighbor', deviceName: 'Neighbor', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(true);
    const row = (deviceId: string, online: boolean, remoteControlEnabled: boolean) => ({ deviceId,
      name: deviceId, platform: 'darwin', appVersion: 'test', online, remoteControlEnabled, busy: false,
      lastSeenAt: new Date(1).toISOString(), isSelf: false });
    auth.apiFetch.mockResolvedValueOnce({ devices: [row('host', true, false), row('neighbor', true, true)] });
    await act(async () => { await context.readDeviceList({ fresh: true }); });
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(context.getPresenceAvailability('neighbor')).toBe(true);
    expect(scopedContext.status).toBe('connecting');
    const sent = client.invoke.mock.calls.length;
    await expect(context.invoke('host', historyChannel)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    expect(client.invoke).toHaveBeenCalledTimes(sent);
  });
  it('treats a fresh online REST row as positive control evidence', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    scopedPeer = 'host';
    await act(async () => { render(); await context.invoke('host', historyChannel); });
    await act(async () => {
      client.retainedPeers.add('host');
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
        online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
    });
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(client.noteRemoteControlEnabled).not.toHaveBeenCalled();
    auth.apiFetch.mockResolvedValueOnce({ devices: [{ deviceId: 'host', name: 'Host', platform: 'darwin',
      appVersion: 'test', online: true, remoteControlEnabled: true, busy: false,
      lastSeenAt: new Date(1).toISOString(), isSelf: false }] });
    await act(async () => { await context.readDeviceList({ fresh: true }); });
    expect(client.noteRemoteControlEnabled).toHaveBeenCalledWith('host');
    expect(context.getPresenceAvailability('host')).toBe(true);
  });
});

describe('Provider queued send guards', () => {
  it('opts the production text reader into file transfer and honors pre-cancelled reads', async () => {
    const client = transport.clients[0];
    client.invoke.mockResolvedValue({ ok: true, result: { success: true, data: 'text', size: 4 } });
    await act(async () => {
      expect(await maker.fs.readTextFilePreview('/text.txt')).toMatchObject({ data: 'text' });
    });
    expect(client.invoke).toHaveBeenCalledWith('host', {
      channel: 'text-file:read-preview', args: [{ filePath: '/text.txt', allowFileTransfer: true }],
    }, undefined, expect.any(Object));
    client.invoke.mockClear();
    const abort = new AbortController(); abort.abort();
    await expect(maker.fs.readTextFilePreview('/text.txt', { signal: abort.signal })).rejects.toThrow('PREVIEW_CANCELLED');
    expect(client.invoke).not.toHaveBeenCalled();
  });
  it('preserves background intent without changing ordinary resource reads', async () => {
    const client = transport.clients[0];
    await act(async () => {
      await context.invoke('host', 'maker:remote-resources:manifest', [], { background: true });
      await context.invoke('host', 'maker:remote-resources:manifest', []);
    });
    const calls = client.invoke.mock.calls.filter(([, payload]) => payload.channel === 'maker:remote-resources:manifest');
    expect(calls.map(call => call[3]?.background)).toEqual([true, undefined]);
    expect(calls.map(call => call[1])).toEqual([
      { channel: 'maker:remote-resources:manifest', args: [] },
      { channel: 'maker:remote-resources:manifest', args: [] },
    ]);
  });
  it('rejects a write cancelled after admission without sending or counting a remote timeout', async () => {
    resetDeviceResponsivenessTracking();
    const client = transport.clients[0];
    const send = vi.fn();
    const cancelled = new DeviceLinkError('INVOKE_TIMEOUT', 'local operation expired');
    for (let i = 0; i < 2; i++) settleDeviceSend('host', acquireDeviceSendSlot('host'), 'timeout');
    let current = true;
    let dispatch!: () => void;
    client.invoke.mockImplementation((_deviceId, _payload, _timeout, options) => new Promise((resolve, reject) => {
      dispatch = () => {
        try { options?.preSend?.(); send(); resolve({ ok: true, result: null }); }
        catch (error) { reject(error); }
      };
    }));
    let result!: Promise<unknown>;
    await act(async () => {
      result = context.invoke('host', 'maker:send', [], {
        preSend: () => { if (!current) throw cancelled; },
      }).catch(error => error);
    });
    expect(client.invoke).toHaveBeenCalledTimes(1);
    current = false;
    await act(async () => dispatch());
    expect(await result).toBe(cancelled);
    expect(send).not.toHaveBeenCalled();
    expect(unresponsiveDevicesStore.getSnapshot().has('host')).toBe(false);
    resetDeviceResponsivenessTracking();
  });
});

describe('Provider pre-send link recovery', () => {
  it.each(['invoke', 'subscribe'] as const)('reopens a previously reliable link before a new %s without touching another host', async kind => {
    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
    client.openLink.mockImplementation(async () => { recovering = false; return accepted(supported); });
    await act(async () => {
      if (kind === 'invoke') await context.invoke('host', 'maker:send', []);
      else await context.subscribe('home', 'host', ['sessions']);
      await context.invoke('other-host', 'maker:send', []);
    });
    const firstHostSend = client.invoke.mock.calls.findIndex(([deviceId]) => deviceId === 'host');
    expect(client.openLink.mock.calls.map(([deviceId]) => deviceId)).toEqual(['host']);
    expect(client.openLink.mock.invocationCallOrder[0]).toBeLessThan(client.invoke.mock.invocationCallOrder[firstHostSend]);
    expect(client.invoke.mock.calls.filter(([deviceId]) => deviceId === 'other-host')).toHaveLength(1);
    expect(client.restartConnection).not.toHaveBeenCalled();
    expect(client.stop).not.toHaveBeenCalled();
  });

  it('does not write the request when the user closes the link during recovery', async () => {
    const client = transport.clients[0];
    client.needsLinkRecovery = deviceId => deviceId === 'host';
    const open = deferredAccept();
    client.openLink.mockReturnValue(open.promise);
    let result!: Promise<unknown>;
    await act(async () => { result = context.invoke('host', 'maker:send', []).catch(error => error); });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    await act(async () => {
      context.closeLink('host');
      client.isOutboundExplicitlyClosed.mockImplementation(deviceId => deviceId === 'host');
      open.resolve(accepted(supported));
    });
    expect(await result).toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(client.invoke).not.toHaveBeenCalled();
  });

  it('does not reopen the link when the user closes it while the relay is still reconnecting', async () => {
    const client = transport.clients[0];
    client.needsLinkRecovery = deviceId => deviceId === 'host';
    let online!: () => void;
    client.waitUntilOnline.mockImplementation(() => new Promise<never>(resolve => {
      online = () => resolve(undefined as never);
    }));
    client.status = 'connecting';
    let result!: Promise<unknown>;
    await act(async () => { result = context.invoke('host', 'maker:send', []).catch(error => error); });
    expect(client.waitUntilOnline).toHaveBeenCalledTimes(1);
    expect(client.openLink).not.toHaveBeenCalled();
    await act(async () => {
      context.closeLink('host');
      client.isOutboundExplicitlyClosed.mockImplementation(deviceId => deviceId === 'host');
      client.status = 'online';
      online();
    });
    expect(await result).toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(client.openLink).not.toHaveBeenCalled();
    expect(client.invoke).not.toHaveBeenCalled();
  });

  const hostOnline = {
    deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
    online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1,
  } as const;
  const sentOn = (client: (typeof transport.clients)[number], channel: string) =>
    client.invoke.mock.calls.filter(([deviceId, payload]) => deviceId === 'host' && payload.channel === channel);

  describe('what an unconfirmed subscription has reached', () => {
    const topics = ['sessions', 'session:abc'] as const;
    type Invoke = DeviceLinkClient['invoke'];
    type Pending = { options: Parameters<Invoke>[3]; resolve(): void; reject(error: unknown): void };
    const holdSubscribes = (client: (typeof transport.clients)[number]) => {
      const pending: Pending[] = [];
      client.invoke.mockImplementation((_deviceId, payload, _timeout, options) => payload.channel === 'device-link:subscribe'
        ? new Promise((resolve, reject) => { pending.push({ options, resolve: () => resolve({ ok: true, result: null }), reject }); })
        : Promise.resolve().then(() => { options?.preSend?.(); return { ok: true, result: 'history page' }; }));
      return pending;
    };
    const subscribe = async (deviceId = 'host', wanted: readonly string[] = topics, owner = 'task') => {
      let done!: Promise<unknown>;
      await act(async () => { done = context.subscribe(owner, deviceId, [...wanted]).catch(error => error); });
      return { done };
    };

    it('follows one subscription without extra requests or renders', async () => {
      const client = transport.clients[0];
      let recovering = true;
      client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
      const open = deferredAccept();
      client.openLink.mockReturnValue(open.promise);
      const pending = holdSubscribes(client);
      const read = context.trackSubscriptionWait!('host', topics);
      expect(read()).toEqual({ phase: 'not_held', retryCount: 0 });
      const { done } = await subscribe();
      expect(read()).toEqual({ phase: 'link_recovery', retryCount: 0 });
      await act(async () => { recovering = false; open.resolve(accepted(supported)); });
      const rendered = context;
      expect(read()).toEqual({ phase: 'before_handoff', retryCount: 0 });
      await act(async () => pending[0].options?.preSend?.());
      expect(read()).toEqual({ phase: 'handed_off', retryCount: 0 });
      await act(async () => pending[0].options?.onRequestWritten?.());
      expect(read()).toEqual({ phase: 'write_reported', retryCount: 0 });
      expect(context).toBe(rendered);
      expect(context.getSubscriptionIdentity!('host', topics)).toBeNull();
      await act(async () => { pending[0].resolve(); await done; });
      expect(read()).toBeNull();
      expect(context.getSubscriptionIdentity!('host', topics)).not.toBeNull();
      expect(client.openLink).toHaveBeenCalledTimes(1);
      expect(sentOn(client, 'device-link:subscribe')).toHaveLength(1);
    });

    it('is not moved by a locally built error or a direct reply to other requests', async () => {
      const client = transport.clients[0];
      const pending = holdSubscribes(client);
      client.openLink.mockResolvedValue(accepted(supported));
      await act(async () => { await context.invoke('host', historyChannel); });
      const read = context.trackSubscriptionWait!('host', topics);
      const { done } = await subscribe();
      await act(async () => pending[0].options?.preSend?.());
      const before = { phase: 'handed_off', retryCount: 0 };
      expect(read()).toEqual(before);
      const held = client.invoke.getMockImplementation()!;
      client.invoke.mockImplementation((deviceId, payload, timeout, options) => payload.channel === 'git-context:github-read'
        ? Promise.resolve({ ok: false, error: { code: 'IPC_ERROR', message: 'GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries' } })
        : held(deviceId, payload, timeout, options));
      await act(async () => { await context.invoke('host', 'git-context:github-read', [{}]).catch(() => undefined); });
      expect(read()).toEqual(before);
      const { installPeerInvoke } = await import('../device-link/peerFileRegistry');
      const uninstall = installPeerInvoke(async () => ({ ok: true, result: 'direct page' }));
      const reachability = () => [context.getPresenceAvailability('host'), context.presenceVersion, context.availabilityVersion];
      const reachable = reachability();
      const sent = client.invoke.mock.calls.length;
      try {
        await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('direct page'); });
      } finally { uninstall(); }
      expect(read()).toEqual(before);
      expect(reachability()).toEqual(reachable);
      expect(client.invoke).toHaveBeenCalledTimes(sent);
      await act(async () => { await context.invoke('host', historyChannel); });
      expect(read()).toEqual(before);
      const ordinary = client.invoke.mock.calls.filter(([, payload]) => payload.channel !== 'device-link:subscribe');
      expect(ordinary.length).toBeGreaterThan(1);
      expect(ordinary.every(([, , , options]) => options?.onRequestWritten === undefined)).toBe(true);
      await act(async () => { pending[0].resolve(); await done; });
      expect(read()).toBeNull();
    });

    it('does not claim a write for a subscription refused on the phone', async () => {
      const client = transport.clients[0];
      const pending = holdSubscribes(client);
      const read = context.trackSubscriptionWait!('host', topics);
      const { done } = await subscribe();
      await act(async () => pending[0].options?.preSend?.());
      await act(async () => { pending[0].reject(new DeviceLinkError('BACKPRESSURE', 'queue is full')); await done; });
      expect(read()).toEqual({ phase: 'no_activity', retryCount: 0 });
      await subscribe();
      expect(read()).toEqual({ phase: 'before_handoff', retryCount: 1 });
      await act(async () => pending[1].resolve());
      expect(read()).toBeNull();
    });

    it.each([
      ['CINDY_UPSTREAM_DISCONNECTED', 'SYNC_PEER_APP_DISCONNECTED'],
      ['CINDY_APP_UPGRADING', 'SYNC_PEER_APP_UPGRADING'],
      ['CINDY_DAEMON_UPGRADING', 'SYNC_PEER_APP_UPGRADING'],
      ['CINDY_UPSTREAM_SUPERSEDED', 'SYNC_PEER_APP_SWITCHING'],
      ['REMOTE_DAEMON_STOPPED', 'SYNC_PEER_APP_SWITCHING'],
      ['DAEMON_OWNER_UNAVAILABLE', 'SYNC_PEER_APP_SWITCHING'],
      ['UPSTREAM_INVOKE_TIMEOUT', 'SYNC_PEER_APP_TIMEOUT'],
    ])('names a computer that answers without its app (%s) and sends the subscription once', async (message, errorCode) => {
      const client = transport.clients[0];
      client.openLink.mockResolvedValue(accepted(supported));
      client.invoke.mockResolvedValue({ ok: false, error: { code: 'IPC_ERROR', message } });
      vi.mocked(mobileDebugLog).mockClear();
      const { done } = await subscribe();
      await act(async () => { await done; });
      expect(await done).toMatchObject({ message });
      expect(mobileDebugLog).toHaveBeenCalledWith('info', 'device-link', 'recovery phase',
        expect.objectContaining({ phase: 'subscription', outcome: 'failed', errorCode }));
      expect(sentOn(client, 'device-link:subscribe')).toHaveLength(1);
    });

    it('counts the existing resend after a timeout', async () => {
      const client = transport.clients[0];
      const pending = holdSubscribes(client);
      const read = context.trackSubscriptionWait!('host', topics);
      await subscribe();
      await act(async () => { pending[0].options?.preSend?.(); pending[0].options?.onRequestWritten?.(); });
      expect(read()).toEqual({ phase: 'write_reported', retryCount: 0 });
      await act(async () => pending[0].reject(new DeviceLinkError('INVOKE_TIMEOUT', 'no reply')));
      expect(read()).toEqual({ phase: 'before_handoff', retryCount: 1 });
      await act(async () => pending[1].resolve());
      expect(read()).toBeNull();
      expect(sentOn(client, 'device-link:subscribe')).toHaveLength(2);
    });

    it('drops the count with the released topic and starts from zero when it is subscribed again', async () => {
      const client = transport.clients[0];
      const pending = holdSubscribes(client);
      const read = context.trackSubscriptionWait!('host', topics);
      const first = await subscribe();
      await act(async () => { pending[0].reject(new DeviceLinkError('BACKPRESSURE', 'queue is full')); await first.done; });
      await subscribe();
      expect(read()).toEqual({ phase: 'before_handoff', retryCount: 1 });
      await act(async () => { await context.unsubscribe('task', 'host', [...topics]); });
      expect(read()).toEqual({ phase: 'not_held', retryCount: 0 });
      await subscribe();
      expect(read()).toEqual({ phase: 'before_handoff', retryCount: 0 });
      await act(async () => { for (const request of pending.slice(1)) request.resolve(); });
      expect(read()).toBeNull();
    });

    it('starts the released task topic from zero after a background trip and keeps counting the other one', async () => {
      const client = transport.clients[0];
      const pending = holdSubscribes(client);
      await subscribe();
      await act(async () => pending[0].options?.preSend?.());
      const read = context.trackSubscriptionWait!('host', topics);
      const readList = context.trackSubscriptionWait!('host', ['sessions']);
      const readTask = context.trackSubscriptionWait!('host', ['session:abc']);
      expect(read()).toEqual({ phase: 'handed_off', retryCount: 0 });
      await act(async () => { networkEvents.state = 'background'; networkEvents.app('background'); });
      expect(read()).toEqual({ phase: 'superseded', retryCount: 0 });
      await act(async () => { networkEvents.state = 'active'; networkEvents.app('active'); });
      await vi.waitFor(() => expect(pending.length).toBeGreaterThan(1));
      expect(readTask()).toEqual({ phase: 'before_handoff', retryCount: 0 });
      expect(readList()).toEqual({ phase: 'before_handoff', retryCount: 1 });
      await act(async () => { for (const request of pending) request.resolve(); });
      await vi.waitFor(() => expect(read()).toBeNull());
    });

    it('stops trusting a request for every topic once one of them was released', async () => {
      const client = transport.clients[0];
      const pending = holdSubscribes(client);
      await subscribe();
      await act(async () => pending[0].options?.preSend?.());
      const readList = context.trackSubscriptionWait!('host', ['sessions']);
      const readTask = context.trackSubscriptionWait!('host', ['session:abc']);
      await act(async () => { await context.unsubscribe('task', 'host', ['session:abc']); });
      expect(readTask()).toEqual({ phase: 'not_held', retryCount: 0 });
      expect(readList()).toEqual({ phase: 'superseded', retryCount: 0 });
      await subscribe('host', ['session:abc']);
      expect(readTask()).toEqual({ phase: 'before_handoff', retryCount: 0 });
      expect(readList()).toEqual({ phase: 'superseded', retryCount: 0 });
      await act(async () => pending[0].resolve());
      expect(readList()).toEqual({ phase: 'before_handoff', retryCount: 1 });
      await act(async () => { for (const request of pending.slice(1)) request.resolve(); });
      expect([readTask(), readList()]).toEqual([null, null]);
    });

    describe('when another task in the same request is released', () => {
      const recovery = [...topics, 'session:old'];
      const recoverThenOpen = async (client: (typeof transport.clients)[number]) => {
        const pending = holdSubscribes(client);
        await subscribe('host', recovery, 'recovery');
        await subscribe();
        expect(pending).toHaveLength(1);
        return { pending, read: context.trackSubscriptionWait!('host', topics) };
      };
      const releaseOld = () => act(async () => { await context.unsubscribe('recovery', 'host', ['session:old']); });

      it('does not call a queued request that will be refused a pending one', async () => {
        const { pending, read } = await recoverThenOpen(transport.clients[0]);
        expect(read()).toEqual({ phase: 'before_handoff', retryCount: 0 });
        await releaseOld();
        expect(read()).toEqual({ phase: 'superseded', retryCount: 0 });
        let refusal: unknown;
        try { pending[0].options?.preSend?.(); } catch (error) { refusal = error; }
        expect(refusal).toBeDefined();
        await act(async () => pending[0].reject(refusal));
        expect(pending.length).toBeGreaterThan(1);
        expect(read()).toMatchObject({ phase: 'before_handoff' });
        await act(async () => { for (const request of pending.slice(1)) request.resolve(); });
        expect(read()).toBeNull();
      });

      it('does not blame the computer for a written request whose reply will be dropped', async () => {
        const { pending, read } = await recoverThenOpen(transport.clients[0]);
        await act(async () => { pending[0].options?.preSend?.(); pending[0].options?.onRequestWritten?.(); });
        expect(read()).toEqual({ phase: 'write_reported', retryCount: 0 });
        await releaseOld();
        expect(read()).toEqual({ phase: 'superseded', retryCount: 0 });
        await act(async () => pending[0].resolve());
        expect(context.getSubscriptionIdentity!('host', topics)).toBeNull();
        expect(pending.length).toBeGreaterThan(1);
        expect(read()).toMatchObject({ phase: 'before_handoff' });
        await act(async () => { for (const request of pending.slice(1)) request.resolve(); });
        expect(read()).toBeNull();
      });

      it('follows the request that replaces it while the old one is still open', async () => {
        const { pending, read } = await recoverThenOpen(transport.clients[0]);
        await act(async () => { pending[0].options?.preSend?.(); pending[0].options?.onRequestWritten?.(); });
        await releaseOld();
        await subscribe('host', recovery, 'recovery');
        expect(pending).toHaveLength(2);
        expect(read()).toEqual({ phase: 'before_handoff', retryCount: 1 });
        await act(async () => pending[1].options?.preSend?.());
        expect(read()).toEqual({ phase: 'handed_off', retryCount: 1 });
        await act(async () => pending[1].resolve());
        expect(read()).toBeNull();
        await act(async () => pending[0].resolve());
        expect(read()).toBeNull();
      });

      it.each([
        ['a caller that joined can still confirm it', true],
        ['nobody else can confirm it', false],
      ])('draws no conclusion when the released task was already confirmed and %s', async (_name, joined) => {
        const pending = holdSubscribes(transport.clients[0]);
        await subscribe('host', ['session:old'], 'recovery');
        await act(async () => pending[0].resolve());
        await subscribe('host', recovery, 'recovery');
        if (joined) await subscribe();
        expect(pending).toHaveLength(2);
        const read = context.trackSubscriptionWait!('host', topics);
        await act(async () => { pending[1].options?.preSend?.(); pending[1].options?.onRequestWritten?.(); });
        expect(read()).toEqual({ phase: 'write_reported', retryCount: 0 });
        await releaseOld();
        expect(read()).toEqual({ phase: 'round_inconclusive', retryCount: 0 });
        await act(async () => pending[1].resolve());
        expect(read()).toEqual(joined ? null : { phase: 'before_handoff', retryCount: 1 });
        await act(async () => { for (const request of pending.slice(2)) request.resolve(); });
        expect(read()).toBeNull();
      });
    });

    it.each([
      ['a direct reply is not evidence', 'direct', false],
      ['a locally built error stays evidence', 'local', null],
    ] as const)('leaves reachability as it was: %s', async (_name, reply, expected) => {
      const client = transport.clients[0];
      client.openLink.mockResolvedValue(accepted(supported));
      await act(async () => { await context.invoke('host', historyChannel); });
      const roster = deferredRoster();
      auth.apiFetch.mockReturnValueOnce(roster.promise);
      const devices = context.readDeviceList();
      const { installPeerInvoke } = await import('../device-link/peerFileRegistry');
      const uninstall = reply === 'direct' ? installPeerInvoke(async () => ({ ok: true, result: 'direct page' })) : () => undefined;
      if (reply === 'local') client.invoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: 'GITHUB_READ_UNSUPPORTED' } });
      try {
        await act(async () => {
          await context.invoke('host', reply === 'direct' ? historyChannel : 'git-context:github-read', [{}]).catch(() => undefined);
        });
      } finally { uninstall(); }
      expect(context.getPresenceAvailability('host')).toBeNull();
      await act(async () => {
        roster.resolve({ devices: [{
          deviceId: 'host', name: 'host', platform: 'darwin', appVersion: 'test', online: false,
          remoteControlEnabled: true, busy: false, lastSeenAt: new Date(1).toISOString(), isSelf: false,
        }] });
        await devices;
      });
      expect(context.getPresenceAvailability('host')).toBe(expected);
    });

    it('ignores the task list topic that a shared task never subscribes to', async () => {
      const client = transport.clients[0];
      const shared = sharedTaskHostPeer('wait-task', 'host');
      const pending = holdSubscribes(client);
      const read = context.trackSubscriptionWait!(shared, topics);
      await subscribe(shared);
      await act(async () => pending[0].options?.preSend?.());
      expect(read()).toEqual({ phase: 'handed_off', retryCount: 0 });
      await act(async () => pending[0].resolve());
      expect(read()).toBeNull();
    });
  });

  it('sends the request when a presence update lands between link-open and link-accept', async () => {
    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
    const open = deferredAccept();
    client.openLink.mockReturnValue(open.promise);
    let result!: Promise<unknown>;
    await act(async () => { result = context.invoke('host', 'maker:send', []).catch(error => error); });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    await act(async () => {
      client.presenceChanged(hostOnline);
      recovering = false;
      open.resolve(accepted(supported));
    });
    expect(await result).toBe('history page');
    expect(sentOn(client, 'maker:send')).toHaveLength(1);
  });

  it('still sends the recovery handshake when presence arrives while waiting for the relay', async () => {
    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
    client.openLink.mockImplementation(async () => { recovering = false; return accepted(supported); });
    let online!: () => void;
    client.waitUntilOnline.mockImplementation(() => new Promise<never>(resolve => {
      online = () => resolve(undefined as never);
    }));
    client.status = 'connecting';
    let result!: Promise<unknown>;
    await act(async () => { result = context.invoke('host', 'maker:send', []).catch(error => error); });
    expect(client.openLink).not.toHaveBeenCalled();
    await act(async () => {
      client.presenceChanged(hostOnline);
      client.status = 'online';
      online();
    });
    expect(await result).toBe('history page');
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(sentOn(client, 'maker:send')).toHaveLength(1);
  });

  it('keeps subscribing the topics still held when another one is released during recovery', async () => {
    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
    const open = deferredAccept();
    client.openLink.mockReturnValue(open.promise);
    let home!: Promise<unknown>;
    let page!: Promise<unknown>;
    await act(async () => {
      home = context.subscribe('home', 'host', ['sessions']).catch(error => error);
      page = context.subscribe('session:abc', 'host', ['sessions', 'session:abc']).catch(error => error);
    });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    await act(async () => {
      await context.unsubscribe('session:abc', 'host', ['sessions', 'session:abc']);
      recovering = false;
      open.resolve(accepted(supported));
    });
    expect(await home).toBeUndefined();
    expect(await page).toBeUndefined();
    const subscriptions = sentOn(client, 'device-link:subscribe')
      .map(([, payload]) => payload.args[0] as { topics: string[]; capabilities: string[] });
    expect(subscriptions).toContainEqual(expect.objectContaining({
      topics: ['sessions'], capabilities: expect.arrayContaining([CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
        DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1]),
    }));
    expect(subscriptions.flatMap(s => s.topics)).not.toContain('session:abc');
  });

  it('does not send the recovery handshake once no waiting request still needs it', async () => {
    const client = transport.clients[0];
    client.needsLinkRecovery = deviceId => deviceId === 'host';
    let online!: () => void;
    client.waitUntilOnline.mockImplementation(() => new Promise<never>(resolve => {
      online = () => resolve(undefined as never);
    }));
    client.status = 'connecting';
    let page!: Promise<unknown>;
    await act(async () => { page = context.subscribe('session:abc', 'host', ['session:abc']).catch(error => error); });
    expect(client.openLink).not.toHaveBeenCalled();
    let left!: Promise<unknown>;
    await act(async () => {
      left = context.unsubscribe('session:abc', 'host', ['session:abc']).catch(error => error);
      client.status = 'online';
      online();
    });
    await act(async () => { await left; });
    expect(await page).toBeUndefined();
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sentOn(client, 'device-link:subscribe')).toHaveLength(0);
  });

  it('still sends the shared recovery handshake when an explicit openLink joined it', async () => {
    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
    client.openLink.mockImplementation(async () => { recovering = false; return accepted(supported); });
    let online!: () => void;
    client.waitUntilOnline.mockImplementation(() => new Promise<never>(resolve => {
      online = () => resolve(undefined as never);
    }));
    client.status = 'connecting';
    let page!: Promise<unknown>;
    let opened!: Promise<unknown>;
    await act(async () => {
      page = context.subscribe('session:abc', 'host', ['session:abc']).catch(error => error);
    });
    await act(async () => {
      opened = context.openLink('host').catch(error => error);
    });
    let left!: Promise<unknown>;
    await act(async () => {
      left = context.unsubscribe('session:abc', 'host', ['session:abc']).catch(error => error);
      client.status = 'online';
      online();
    });
    await act(async () => { await left; });
    expect(await page).toBeUndefined();
    expect(await opened).toMatchObject({ capabilities: supported });
    expect(client.openLink).toHaveBeenCalledTimes(1);
  });

  it('still sends the shared recovery handshake while another request waits for it', async () => {
    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = deviceId => deviceId === 'host' && recovering;
    client.openLink.mockImplementation(async () => { recovering = false; return accepted(supported); });
    let online!: () => void;
    client.waitUntilOnline.mockImplementation(() => new Promise<never>(resolve => {
      online = () => resolve(undefined as never);
    }));
    client.status = 'connecting';
    let page!: Promise<unknown>;
    let send!: Promise<unknown>;
    await act(async () => {
      page = context.subscribe('session:abc', 'host', ['session:abc']).catch(error => error);
      send = context.invoke('host', 'maker:send', []).catch(error => error);
    });
    let left!: Promise<unknown>;
    await act(async () => {
      left = context.unsubscribe('session:abc', 'host', ['session:abc']).catch(error => error);
      client.status = 'online';
      online();
    });
    await act(async () => { await left; });
    expect(await page).toBeUndefined();
    expect(await send).toBe('history page');
    expect(client.openLink).toHaveBeenCalledTimes(1);
  });

  it('keeps file cleanup on the existing link instead of reopening it', async () => {
    const client = transport.clients[0];
    client.needsLinkRecovery = deviceId => deviceId === 'host';
    const cleanup = [{ action: 'close', connection: 'remote-1' }];
    let result!: unknown;
    await act(async () => {
      result = await context.invoke('host', 'device-link:file-peer', cleanup).catch(error => error);
    });
    expect(result).toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sentOn(client, 'device-link:file-peer')).toHaveLength(0);
    client.needsLinkRecovery = () => false;
    await act(async () => { await context.invoke('host', 'device-link:file-peer', cleanup); });
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sentOn(client, 'device-link:file-peer')).toHaveLength(1);
  });

  it('lets a history read finish when a refresh replaces the settled handshake it is using', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    await act(async () => { await context.openLink('host'); });
    const fresh = deferredAccept();
    client.openLink.mockReturnValue(fresh.promise);
    let history!: Promise<unknown>;
    await act(async () => {
      history = context.invoke('host', historyChannel).catch(error => error);
      void context.reopenLink('host').catch(() => undefined);
    });
    expect(await history).toBe('history page');
    await act(async () => fresh.resolve(accepted(supported)));
  });
});

describe('desktop notification probe deadline', () => {
  type Reply = { afterMs: number; result?: unknown; error?: string };
  const saves = ['create', 'edit'] as const;
  const cached = () => getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey('host', 'claude-code'));

  async function open(reply: (agentKind: unknown) => Reply | undefined) {
    vi.useFakeTimers();
    resetAgentCapabilitiesCache();
    const client = transport.clients[0]!;
    client.openLink.mockResolvedValue(accepted(supported));
    const scheduler = new InvokeScheduler();
    const coalescer = new RemoteListingReadCoalescer();
    const sent: { atMs: number; call: string; desktop?: boolean }[] = [];
    let startedAt = 0;
    const write = async (channel: string, args: unknown[] | undefined, timeoutMs: number) => {
      const atMs = Date.now() - startedAt;
      if (channel === 'maker:get-capabilities') {
        sent.push({ atMs, call: `probe ${String(args![0])}` });
        const answer = reply(args![0]);
        const answered = answer !== undefined && answer.afterMs < timeoutMs;
        await new Promise(resolve => setTimeout(resolve, answered ? answer.afterMs : timeoutMs));
        if (!answered) throw new DeviceLinkError('INVOKE_TIMEOUT', 'no reply');
        if (answer.error) throw new Error(answer.error);
        return { ok: true as const, result: answer.result };
      }
      if (channel === 'maker:schedule:create' || channel === 'maker:schedule:update') {
        const input = args!.at(-1) as { notify?: { desktop?: boolean } };
        sent.push({ atMs, call: channel === 'maker:schedule:create' ? 'create' : 'edit', desktop: input.notify?.desktop });
        return { ok: true as const, result: { id: 'saved' } };
      }
      return { ok: true as const, result: [] };
    };
    client.invoke.mockImplementation((id, payload, timeout = 30_000, options) => coalescer.run(
      'scope', id, payload, options?.background ? 'background' : 'foreground', timeout, options,
      (priority, waitMs, execute) => scheduler.run(id, priority, waitMs, execute),
      wire => write(wire.payload.channel, wire.payload.args, wire.timeoutMs),
    ) ?? scheduler.run(id, 'foreground', timeout, async () => {
      options?.preSend?.();
      return write(payload.channel, payload.args, timeout);
    }));
    await act(async () => { render(createElement(AutomationsProbe)); });
    return {
      client, sent,
      fillQueue: (ms: number) => {
        for (let slot = 0; slot < 12; slot += 1) {
          void scheduler.run('host', 'foreground', 30_000, () => new Promise<void>(resolve => setTimeout(resolve, ms)));
        }
      },
      save: async (kind: typeof saves[number]) => {
        startedAt = Date.now();
        const input = { name: 'Daily check', notify: { desktop: true } } as Parameters<typeof automations.createAutomation>[1];
        await act(async () => {
          void (kind === 'create' ? automations.createAutomation('host', input) : automations.updateAutomation('host', 'saved', input))
            .catch(() => undefined);
        });
      },
      advance: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }),
    };
  }
  afterEach(() => {
    agentNetPeerStates.clear();
    resetAgentCapabilitiesCache();
    vi.useRealTimers();
  });

  it.each(saves.flatMap(kind => [[kind, 'never comes'], [kind, 'comes late']] as const))(
    'saves the original %s after five seconds when the probe queues for 3.5 seconds and its reply %s', async (kind, outcome) => {
      const page = await open(() => outcome === 'comes late'
        ? { afterMs: 2_500, result: { supportsScheduleDesktopNotification: false } } : undefined);
      page.fillQueue(3_500);
      await page.save(kind);
      await page.advance(30_000);
      expect(page.sent).toEqual([
        { atMs: 3_500, call: 'probe claude-code' },
        { atMs: 5_000, call: kind, desktop: true },
      ]);
      expect(cached()).toBeFalsy();
    });

  it.each(saves)('sends the original %s, not another probe, once a computer that dropped mid-probe is back', async kind => {
    const page = await open(() => ({ afterMs: 1_000, error: "Agent 'claude-code' is not registered" }));
    const online = { deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1 } as const;
    await act(async () => { page.client.presenceChanged(online); });
    agentNetPeerStates.set('host', 'online');
    await page.save(kind);
    await page.advance(900);
    await act(async () => { page.client.presenceChanged({ ...online, online: false, remoteControlEnabled: false }); });
    await page.advance(4_700);
    expect(page.sent).toEqual([{ atMs: 0, call: 'probe claude-code' }]);
    await act(async () => { page.client.presenceChanged(online); });
    await page.advance(30_000);
    expect(page.sent).toEqual([
      { atMs: 0, call: 'probe claude-code' },
      { atMs: 5_600, call: kind, desktop: true },
    ]);
  });

  it.each(['leaving the page', 'switching accounts'])('drops a queued probe after %s', async change => {
    const page = await open(() => ({ afterMs: 0, result: { supportsScheduleDesktopNotification: false } }));
    page.fillQueue(3_500);
    await page.save('create');
    await page.advance(1_000);
    await act(async () => { if (change === 'leaving the page') render(); else setMobileAuthOwner('next-owner'); });
    await page.advance(30_000);
    expect(page.sent).toEqual([]);
    expect(cached()).toBeFalsy();
  });

  it('clears the deadline as soon as the computer answers', async () => {
    const page = await open(() => ({ afterMs: 200, result: { supportsScheduleDesktopNotification: false } }));
    const armed = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await page.save('create');
      const deadlines = armed.mock.results.filter((_, index) => armed.mock.calls[index]![1] === 5_000).map(result => result.value);
      expect(deadlines).toHaveLength(1);
      await page.advance(200);
      expect(page.sent).toEqual([
        { atMs: 0, call: 'probe claude-code' },
        { atMs: 200, call: 'create', desktop: false },
      ]);
      expect(cleared.mock.calls.map(([timer]) => timer)).toContain(deadlines[0]);
    } finally {
      armed.mockRestore();
      cleared.mockRestore();
    }
  });
});

describe('pending catalog recovery', () => {
  it.each([true, false])('saves an automation within five seconds while a slow computer reloads its catalog (target replies=%s)', async replies => {
    vi.useFakeTimers();
    resetAgentCapabilitiesCache();
    const client = transport.clients[0]!;
    const peer = 'slow-catalog';
    client.openLink.mockResolvedValue(accepted(supported));
    const created: { afterMs: number; desktop?: boolean }[] = [];
    let startedAt = 0;
    client.invoke.mockImplementation(async (id, { channel, args }, timeout, options) => {
      options?.preSend?.();
      if (id === peer) return new Promise<never>(() => {});
      if (channel === 'maker:get-capabilities') {
        if (replies) return { ok: true, result: { supportsScheduleDesktopNotification: false } };
        await new Promise(resolve => setTimeout(resolve, timeout));
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'no reply');
      }
      if (channel === 'maker:schedule:create') {
        const input = args![0] as { notify?: { desktop?: boolean } };
        created.push({ afterMs: Date.now() - startedAt, desktop: input.notify?.desktop });
        return { ok: true, result: { id: 'created' } };
      }
      return { ok: true, result: [] };
    });
    try {
      await act(async () => {
        render(createElement(AutomationsProbe));
        client.frame({ v: 1, kind: 'push', src: peer, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(client.invoke.mock.calls.filter(([id]) => id === peer)).toHaveLength(4);
      startedAt = Date.now();
      await act(async () => {
        void automations.createAutomation('host', { name: 'Daily check', notify: { desktop: true } } as Parameters<typeof automations.createAutomation>[1]);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(created).toEqual([{ afterMs: replies ? 0 : 4_000, desktop: !replies }]);
    } finally { vi.useRealTimers(); }
  });

  it('holds automatic provider and capability refresh while serving a foreground cellular task', async () => {
    vi.useFakeTimers();
    const release = focusRecoverySession('host', 'visible');
    const client = transport.clients[0]!;
    const peer = 'cellular-catalog';
    client.openLink.mockResolvedValue(accepted(supported));
    client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
      options?.preSend?.();
      return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
    });
    try {
      await act(async () => {
        networkEvents.network({ type: 'NONE', isConnected: false });
        networkEvents.network({ type: 'CELLULAR', isConnected: true, isInternetReachable: true });
        client.frame({ v: 1, kind: 'push', src: peer, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(3_000);
      });
      const reads = () => client.invoke.mock.calls.filter(([id]) => id === peer).map(([, p]) => p.channel);
      expect(reads()).toEqual([]);
      await act(async () => {
        await context.invoke('host', 'maker:send', []);
        await context.invoke('host', 'maker:get-capabilities', ['pi'], { background: false });
        await context.invoke('host', historyChannel, ['visible', {}]);
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(reads().filter(c => c === 'maker:provider:list')).toHaveLength(1);
      expect(reads().filter(c => c === 'maker:get-capabilities')).toHaveLength(3);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('sends foreground listProviders pre-checks immediately during cellular recovery while holding background reads', async () => {
    vi.useFakeTimers();
    const release = focusRecoverySession('host', 'visible');
    const client = transport.clients[0]!;
    const peer = 'cellular-precheck';
    client.openLink.mockResolvedValue(accepted(supported));
    client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
      options?.preSend?.();
      return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
    });
    try {
      const maker = createMobileMakerTransport({ deviceId: peer, invoke: context.invoke });
      await act(async () => {
        networkEvents.network({ type: 'NONE', isConnected: false });
        networkEvents.network({ type: 'CELLULAR', isConnected: true, isInternetReachable: true });
      });
      let backgroundDone = false;
      const backgroundRead = fetchDeviceProvidersFresh(peer, () => maker.listProviders()).then(() => { backgroundDone = true; });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(backgroundDone).toBe(false);

      let foregroundDone = false;
      const foregroundRead = confirmNewSessionAgentAuth(
        peer,
        'claude-code',
        () => maker.listProviders(undefined, { background: false }),
      ).then((verdict) => {
        foregroundDone = verdict.fresh !== null;
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(foregroundDone).toBe(true);
      expect(backgroundDone).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await Promise.all([foregroundRead, backgroundRead]);
      expect(backgroundDone).toBe(true);
    } finally {
      evictDeviceProviders(peer);
      release();
      vi.useRealTimers();
    }
  });

  it('keeps catalog refresh off a recovering peer and resumes it once after control returns', async () => {
    vi.useFakeTimers();
    try {
      const client = transport.clients[0];
      const peer = 'catalog-recovery';
      let recovering = true;
      client.needsLinkRecovery = id => id === peer && recovering;
      client.openLink.mockImplementation(async () => { recovering = false; return accepted(supported); });
      client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
      });
      const refresh = (src: string) => client.frame({ v: 1, kind: 'push', src, dst: 'mobile',
        payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
      const channels = (id: string) => client.invoke.mock.calls.filter(([dst]) => dst === id).map(([, payload]) => payload.channel);
      await act(async () => {
        refresh(peer);
        refresh('catalog-neighbor');
        await vi.advanceTimersByTimeAsync(10_050);
        refresh(peer);
        await vi.advanceTimersByTimeAsync(10_050);
      });
      expect(channels(peer)).toEqual([]);
      expect(channels('catalog-neighbor')).toHaveLength(4);
      expect(client.openLink).not.toHaveBeenCalled();
      await act(async () => { await context.invoke(peer, 'maker:send', []); });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(client.openLink).toHaveBeenCalledTimes(1);
      expect(channels(peer).filter(channel => channel === 'maker:send')).toHaveLength(1);
      expect(channels(peer).filter(channel => channel === 'maker:provider:list')).toHaveLength(1);
      expect(channels(peer).filter(channel => channel === 'maker:get-capabilities')).toHaveLength(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(channels(peer)).toHaveLength(5);
    } finally { vi.useRealTimers(); }
  });

  it('keeps refreshing the catalog through a healthy fallback Device Link while the Agent-Net session link recovers', async () => {
    vi.useFakeTimers();
    const peer = 'host';
    try {
      await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
      const client = transport.clients.at(-1)!;
      client.readyPeers.add(peer);
      const session = { closedReason: null,
        open: vi.fn(async () => accepted(supported)),
        request: vi.fn(async (_channel: string) => ({ ok: true, result: { ok: true, result: 'ok' } })) };
      peerSession.current = session;
      client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
      });
      await act(async () => { await context.invoke(peer, historyChannel); });
      expect(session.open).toHaveBeenCalledTimes(1);
      await act(async () => { await agentNetSessions.config!.handlers(peer).onClose?.('transport-timeout'); });
      const channels = () => client.invoke.mock.calls.filter(([dst]) => dst === peer).map(([, payload]) => payload.channel);
      await act(async () => {
        client.frame({ v: 1, kind: 'push', src: peer, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(10_050);
      });
      expect(channels().filter(channel => channel === 'maker:provider:list')).toHaveLength(1);
      expect(channels().filter(channel => channel === 'maker:get-capabilities')).toHaveLength(3);
      expect(session.request.mock.calls.filter(([channel]) => channel === 'maker:provider:list')).toEqual([]);
    } finally {
      peerSession.current = null;
      await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
      vi.useRealTimers();
    }
  });

  it('keeps catalog refresh off a relay-recovering fallback link and resumes once the fallback is healthy', async () => {
    vi.useFakeTimers();
    const peer = 'host';
    try {
      await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
      const client = transport.clients.at(-1)!;
      client.readyPeers.add(peer);
      const session = { closedReason: null,
        open: vi.fn(async () => accepted(supported)),
        request: vi.fn(async (_channel: string) => ({ ok: true, result: { ok: true, result: 'ok' } })) };
      peerSession.current = session;
      client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
      });
      await act(async () => { await context.invoke(peer, historyChannel); });
      expect(session.open).toHaveBeenCalledTimes(1);
      await act(async () => { await agentNetSessions.config!.handlers(peer).onClose?.('transport-timeout'); });
      client.needsLinkRecovery = id => id === peer;
      const refresh = () => client.frame({ v: 1, kind: 'push', src: peer, dst: 'mobile',
        payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
      const channels = () => client.invoke.mock.calls.filter(([dst]) => dst === peer).map(([, payload]) => payload.channel);
      await act(async () => { refresh(); await vi.advanceTimersByTimeAsync(10_050); });
      expect(channels()).toEqual([]);
      client.needsLinkRecovery = () => false;
      await act(async () => { refresh(); await vi.advanceTimersByTimeAsync(10_050); });
      expect(channels().filter(channel => channel === 'maker:provider:list')).toHaveLength(1);
      expect(channels().filter(channel => channel === 'maker:get-capabilities')).toHaveLength(3);
    } finally {
      peerSession.current = null;
      await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
      vi.useRealTimers();
    }
  });

  it('keeps catalog refresh off a peer whose Device Link still awaits relay recovery', async () => {
    vi.useFakeTimers();
    try {
      const client = transport.clients[0];
      const peer = 'relay-recovering';
      client.readyPeers.add(peer);
      client.needsLinkRecovery = id => id === peer;
      client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
      });
      const channels = () => client.invoke.mock.calls.filter(([dst]) => dst === peer).map(([, payload]) => payload.channel);
      await act(async () => {
        client.frame({ v: 1, kind: 'push', src: peer, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(10_050);
      });
      expect(channels()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['relay reconnect', 'peer timeout'] as const)('refreshes mounted model groups after %s without clearing them', async (recovery) => {
    vi.useFakeTimers();
    const deviceId = 'model-groups-' + recovery.replace(' ', '-');
    const names: (string | undefined)[] = [];
    function Picker({ index }: { index: number }) {
      const transport = useMobileMakerTransport(deviceId);
      names[index] = useHostModelGroupsState(deviceId, transport, true).payload?.groups[0]?.name;
      return null;
    }
    try {
      setMobileAuthOwner('owner');
      auth.accountGeneration++;
      await act(async () => { render(); });
      const client = transport.clients.at(-1)!;
      client.openLink.mockResolvedValue(accepted(supported));
      const groups = (name: string) => ({ ok: true as const, result: { routes: [{ id: 'group', name }] } });
      let finishOldRead!: (value: ReturnType<typeof groups>) => void;
      const oldRead = new Promise<ReturnType<typeof groups>>(resolve => { finishOldRead = resolve; });
      client.invoke.mockResolvedValue(groups('Before'));
      await act(async () => { render(createElement('div', null, createElement(Picker, { index: 0 }), createElement(Picker, { index: 1 }))); });
      expect(names).toEqual(['Before', 'Before']);

      client.invoke.mockClear();
      const modelReads = () => client.invoke.mock.calls.filter(([, { channel }]) => channel === 'model-groups:get');
      if (recovery === 'peer timeout') {
        client.invoke.mockImplementation(async (_peer, { channel }) => channel === 'model-groups:get' ? oldRead : { ok: true, result: null });
        await act(async () => {
          client.frame({ v: 1, kind: 'push', src: deviceId, dst: 'mobile',
            payload: { channel: PROVIDER_GROUP_CHANGED_CHANNEL, payload: {} } } as Parameters<typeof client.frame>[0]);
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(modelReads()).toHaveLength(1);
      }
      const relayStatus = (status: DeviceLinkStatus) => {
        client.status = status;
        client.statusChanged(status);
      };
      await act(async () => {
        if (recovery === 'relay reconnect') relayStatus('connecting');
        else client.frame({ v: 1, kind: 'link-close', src: deviceId, dst: 'mobile',
          payload: { reason: 'transport-timeout' } } as Parameters<typeof client.frame>[0]);
      });
      expect(names).toEqual(['Before', 'Before']);
      expect(modelReads()).toHaveLength(recovery === 'peer timeout' ? 1 : 0);

      let finishNewRead!: (value: ReturnType<typeof groups>) => void;
      const newRead = new Promise<ReturnType<typeof groups>>(resolve => { finishNewRead = resolve; });
      client.invoke.mockImplementation(async (_peer, { channel }) => channel === 'model-groups:get' ? newRead : { ok: true, result: null });
      if (recovery === 'peer timeout') await act(async () => { finishOldRead(groups('Obsolete')); });
      else await act(async () => relayStatus('online'));
      expect(names).toEqual(['Before', 'Before']);
      expect(modelReads()).toHaveLength(recovery === 'peer timeout' ? 2 : 1);
      expect(client.invoke.mock.calls.some(([, { channel }]) => channel === 'maker:provider:list' || channel === 'maker:get-capabilities')).toBe(false);
      await act(async () => { finishNewRead(groups('After')); });
      expect(names).toEqual(['After', 'After']);

      await act(async () => { relayStatus('connecting'); render(); });
      client.invoke.mockClear();
      await act(async () => relayStatus('online'));
      expect(modelReads()).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['foreground', 'peer response'] as const)('wakes a blocked invalidation on %s before its long retry timer expires', async (recovery) => {
    vi.useFakeTimers();
    try {
      const client = transport.clients[0];
      const deviceId = recovery === 'foreground' ? 'background-catalog' : 'unresponsive-catalog';
      client.openLink.mockResolvedValue(accepted(supported));
      client.invoke.mockImplementation(async (_id, { channel }, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: channel === 'maker:provider:list' ? { providers: [] } : null };
      });
      await act(async () => {
        if (recovery === 'foreground') {
          networkEvents.state = 'background'; networkEvents.app('background');
        } else unresponsiveDevicesStore.markUnresponsive(deviceId);
        client.frame({ v: 1, kind: 'push', src: deviceId, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        await vi.advanceTimersByTimeAsync(60000);
      });
      expect(client.invoke).not.toHaveBeenCalled();
      expect(getDeviceFetchEpoch(deviceId)).toBeUndefined();
      await act(async () => {
        if (recovery === 'foreground') {
          networkEvents.state = 'active'; networkEvents.app('active');
        } else unresponsiveDevicesStore.clearUnresponsive(deviceId);
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(client.invoke).toHaveBeenCalledWith(deviceId, expect.objectContaining({
        channel: 'maker:provider:list',
        args: [{ capabilities: expect.arrayContaining([CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2, CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1]) }],
      }), undefined, expect.objectContaining({ preSend: expect.any(Function) }));
      expect(client.invoke).toHaveBeenCalledWith(deviceId, expect.objectContaining({ channel: 'maker:get-capabilities' }), undefined, expect.objectContaining({ preSend: expect.any(Function) }));
      expect(getDeviceFetchEpoch(deviceId)).toBe(context.connectionEpoch);
    } finally { unresponsiveDevicesStore.clearAll(); vi.useRealTimers(); }
  });
});

describe('pending probe reply recovery', () => {
  afterEach(async () => {
    await act(async () => {
      resetDeviceResponsivenessTracking();
      revokedDevicesStore.clearAll();
    });
  });
  it('probes only the newly focused computer, joins an ongoing check and waits for a real response', async () => {
    vi.useFakeTimers();
    const client = transport.clients[0]!;
    client.openLink.mockResolvedValue(accepted(supported));
    let reply!: (value: { ok: true; result: string }) => void;
    client.invoke.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    let release = () => {};
    try {
      await act(async () => {
        for (const id of ['host', 'other']) {
          for (let i = 0; i < 3; i++) settleDeviceSend(id, acquireDeviceSendSlot(id), 'timeout');
        }
      });
      expect(client.invoke).not.toHaveBeenCalled();
      await act(async () => { release = focusRecoverySession('host', 's'); });
      expect(client.invoke).toHaveBeenCalledExactlyOnceWith('host', expect.objectContaining({
        channel: 'local-db:sessions:list', args: [1, 'all', { includePinned: false }],
      }), expect.any(Number), expect.anything());
      expect(unresponsiveDevicesStore.has('host')).toBe(true);
      await act(async () => { release(); release = focusRecoverySession('host', 's2'); });
      expect(client.invoke).toHaveBeenCalledTimes(1);
      await act(async () => { reply({ ok: true, result: 'verified' }); });
      expect(unresponsiveDevicesStore.has('host')).toBe(false);
      expect(unresponsiveDevicesStore.has('other')).toBe(true);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it.each(['closed', 'revoked', 'background', 'failed'] as const)('respects %s when focusing a stalled computer', async mode => {
    vi.useFakeTimers();
    const client = transport.clients[0]!;
    client.openLink.mockResolvedValue(accepted(supported));
    client.invoke.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timeout'));
    let release = () => {};
    try {
      await act(async () => {
        for (let i = 0; i < 3; i++) settleDeviceSend('host', acquireDeviceSendSlot('host'), 'timeout');
        if (mode === 'closed') client.isOutboundExplicitlyClosed.mockReturnValue(true);
        if (mode === 'revoked') revokedDevicesStore.markRevoked('host');
        if (mode === 'background') {
          networkEvents.state = 'background';
          networkEvents.app('background');
        }
      });
      await act(async () => { release = focusRecoverySession('host', 's'); });
      await act(async () => { release(); release = focusRecoverySession('host', 's2'); });
      expect(client.invoke).toHaveBeenCalledTimes(mode === 'failed' ? 1 : 0);
      if (mode === 'failed') expect(unresponsiveDevicesStore.has('host')).toBe(true);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it.each(['relay reconnect', 'short background'] as const)('reopens the reply link after %s while the old business probe still owns its slot', async recovery => {
    vi.useFakeTimers();
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    let resolveProbe!: (value: { ok: true; result: string }) => void;
    const probe = new Promise<{ ok: true; result: string }>(resolve => { resolveProbe = resolve; });
    client.invoke.mockImplementation(() => probe);
    try {
      await act(async () => { await context.openLink('host'); });
      await act(async () => {
        for (let i = 0; i < 3; i++) settleDeviceSend('host', acquireDeviceSendSlot('host'), 'timeout');
        await vi.advanceTimersByTimeAsync(14_000);
      });
      expect(client.invoke).toHaveBeenCalledExactlyOnceWith('host', expect.objectContaining({ channel: 'local-db:sessions:list' }), expect.any(Number), expect.objectContaining({ preSend: expect.any(Function) }));
      expect(unresponsiveDevicesStore.has('host')).toBe(true);
      client.hasPendingRequestsTo.mockImplementation(device => device === 'host');
      const freshAccept = deferredAccept();
      client.openLink.mockReturnValue(freshAccept.promise);
      if (recovery === 'relay reconnect') {
        await act(async () => { client.status = 'connecting'; client.statusChanged('connecting'); });
        await act(async () => { client.status = 'online'; client.statusChanged('online'); });
      } else {
        await act(async () => { networkEvents.state = 'background'; networkEvents.app('background'); });
        await act(async () => { networkEvents.state = 'active'; networkEvents.app('active'); });
        expect(client.stop).not.toHaveBeenCalled();
        expect(client.restartConnection).not.toHaveBeenCalled();
      }
      expect(client.openLink).toHaveBeenCalledTimes(2);
      expect(client.invoke).toHaveBeenCalledTimes(1);
      expect(unresponsiveDevicesStore.has('host')).toBe(true);
      await act(async () => networkEvents.app('active'));
      expect(client.openLink).toHaveBeenCalledTimes(2);
      await act(async () => freshAccept.resolve(accepted(supported)));
      await act(async () => networkEvents.app('active'));
      expect(client.openLink).toHaveBeenCalledTimes(2);
      expect(client.invoke).toHaveBeenCalledTimes(1);
      await act(async () => {
        client.hasPendingRequestsTo.mockReturnValue(false);
        resolveProbe({ ok: true, result: 'probe response' });
      });
      expect(unresponsiveDevicesStore.has('host')).toBe(false);
    } finally {
      await act(async () => { resolveProbe({ ok: true, result: 'cleanup' }); });
      vi.useRealTimers();
    }
  });

  it.each(['no pending request', 'revoked', 'explicitly closed', 'background', 'settled before send', 'offline before send'] as const)(
    'does not bypass lifecycle guards: %s', async reason => {
      vi.useFakeTimers();
      const client = transport.clients[0];
      client.openLink.mockResolvedValue(accepted(supported));
      let resolveProbe!: (value: { ok: true; result: string }) => void;
      client.invoke.mockImplementation(() => new Promise(resolve => { resolveProbe = resolve; }));
      try {
        await act(async () => { await context.openLink('host'); });
        await act(async () => {
          for (let i = 0; i < 3; i++) settleDeviceSend('host', acquireDeviceSendSlot('host'), 'timeout');
          await vi.advanceTimersByTimeAsync(14_000);
        });
        expect(client.invoke).toHaveBeenCalledTimes(1);
        client.hasPendingRequestsTo.mockReturnValue(reason !== 'no pending request');
        await act(async () => {
          client.status = 'connecting'; client.statusChanged('connecting');
          if (reason === 'revoked') revokedDevicesStore.markRevoked('host');
          if (reason === 'explicitly closed') client.isOutboundExplicitlyClosed.mockReturnValue(true);
          if (reason === 'background') { networkEvents.state = 'background'; networkEvents.app('background'); }
          client.status = 'online'; client.statusChanged('online');
          if (reason === 'settled before send') client.hasPendingRequestsTo.mockReturnValue(false);
          if (reason === 'offline before send') { client.status = 'connecting'; client.statusChanged('connecting'); }
        });
        expect(client.openLink).toHaveBeenCalledTimes(1);
        expect(client.invoke).toHaveBeenCalledTimes(1);
        if (reason === 'background') {
          await act(async () => { networkEvents.state = 'active'; networkEvents.app('active'); });
          expect(client.openLink).toHaveBeenCalledTimes(2);
          expect(client.invoke).toHaveBeenCalledTimes(1);
          expect(unresponsiveDevicesStore.has('host')).toBe(true);
        }
      } finally {
        client.hasPendingRequestsTo.mockReturnValue(false);
        await act(async () => resolveProbe?.({ ok: true, result: 'cleanup' }));
        vi.useRealTimers();
      }
    },
  );
});

describe('goal status recovery', () => {
  const sessionId = 'goal-task';
  const channel = 'maker:goal:get-status';
  const goal = { sessionId, objective: 'Finish the task', status: 'active' };
  const refusal = { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` } } as const;
  const pending = [{ request: { kind: 'plan_review', requestId: 'review' } }];
  afterEach(() => remoteSessionStore.clear());

  async function subscribe(deviceId: string, read: () => ReturnType<DeviceLinkClient['invoke']>) {
    const client = transport.clients[0];
    const scoped = isScopedPeer(deviceId);
    if (scoped) {
      client.separate = new transport.Client();
      client.scopedPeers.add(deviceId);
    }
    const time = '2026-01-01T00:00:00.000Z';
    remoteSessionStore.upsertDeviceSession(deviceId, 'Computer', noticeSession(sessionId, time, time));
    remoteSessionStore.enterSessionMessageDetail(sessionId);
    client.openLink.mockResolvedValue(accepted(supported));
    client.invoke.mockImplementation(async (_, request) => {
      switch (request.channel) {
        case channel: return read();
        case 'local-db:messages:list': return { ok: true, result: [
          { id: 'latest', clientId: 'local', sessionId, role: 'user', content: 'Hello', createdAt: time, agentMeta: null, toolUseId: null },
        ] };
        case 'maker:get-pending-interactions': return { ok: true, result: pending };
        case 'maker:input:get-projection': return { ok: true, result: { sessionId, pendingQueue: [], queuePaused: true } };
        default: return { ok: true, result: null };
      }
    });
    await act(async () => {
      await context.openLink(deviceId);
      await context.subscribe('detail', deviceId, [`session:${sessionId}`]);
    });
    vi.mocked(mobileDebugLog).mockClear();
    return async () => {
      const status = scoped ? client.crossAccountStatusChanged : client.statusChanged;
      await act(async () => { status('connecting'); status('online'); });
    };
  }

  function expectRecovered() {
    expect(remoteSessionStore.getMessages(sessionId).map(row => row.id)).toEqual(['latest']);
    expect(remoteSessionStore.getPendingInteractions(sessionId)).toEqual(pending);
    expect(remoteSessionStore.getInputProjection(sessionId).queuePaused).toBe(true);
    expect(mobileDebugLog).not.toHaveBeenCalledWith('info', 'device-link', 'recovery phase',
      expect.objectContaining({ phase: 'goal', outcome: 'failed' }));
  }

  it('restores shared task data without requesting a private goal', async () => {
    const read = vi.fn(async () => refusal);
    const reconnect = await subscribe(shared, read);
    await reconnect();
    expect(read).not.toHaveBeenCalled();
    expectRecovered();
    await expect(context.invoke(shared, channel, [sessionId])).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(read).not.toHaveBeenCalled();
  });

  it('remembers a legacy refusal across reconnects and page reads until the offer changes', async () => {
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>().mockResolvedValueOnce(refusal).mockResolvedValue({ ok: true, result: goal });
    const reconnect = await subscribe('host', read);
    await reconnect();
    await reconnect();
    expect(read).toHaveBeenCalledTimes(1);
    expectRecovered();
    expect(remoteSessionStore.getGoalStatus(sessionId)).toBeUndefined();
    await expect(maker.goal.getStatus(sessionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(read).toHaveBeenCalledTimes(1);
    transport.clients[0].openLink.mockResolvedValue({ ...accepted(supported), allowlistHash: 'upgraded' });
    await reconnect();
    expect(read).toHaveBeenCalledTimes(2);
    expect(remoteSessionStore.getGoalStatus(sessionId)).toEqual(goal);
  });

  it('shares a page refusal with snapshots without affecting another computer', async () => {
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>()
      .mockResolvedValueOnce(refusal).mockResolvedValue({ ok: true, result: goal });
    const reconnect = await subscribe('host', read);
    await expect(maker.goal.getStatus(sessionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    await reconnect();
    expect(read).toHaveBeenCalledTimes(1);
    expectRecovered();
    await expect(context.invoke('other-host', channel, [sessionId])).resolves.toEqual(goal);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not turn a skipped goal into evidence of an online computer', async () => {
    const reconnect = await subscribe('host', async () => refusal);
    await reconnect();
    const client = transport.clients[0];
    client.invoke.mockImplementation(async (_, request) => {
      if (request.channel === 'device-link:subscribe') return { ok: true, result: null };
      throw new DeviceLinkError('DEVICE_OFFLINE', 'offline');
    });
    await reconnect();
    expect(context.getPresenceAvailability('host')).toBe(false);
  });

  it('ignores a late refusal after a newer successful page read', async () => {
    let finish!: (reply: typeof refusal) => void;
    const late = new Promise<typeof refusal>(resolve => { finish = resolve; });
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>().mockReturnValueOnce(late).mockResolvedValue({ ok: true, result: goal });
    await subscribe('host', read);
    const pendingRead = maker.goal.getStatus(sessionId).catch(error => error);
    try {
      await expect(maker.goal.getStatus('another-task')).resolves.toEqual(goal);
    } finally {
      finish(refusal);
      await pendingRead;
    }
    await expect(maker.goal.getStatus(sessionId)).resolves.toEqual(goal);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps transport policy failures visible and retryable', async () => {
    const read = vi.fn(async () => ({ ok: false as const, error: { code: 'CHANNEL_NOT_ALLOWED' as const, message: 'Encrypted transport required' } }));
    const reconnect = await subscribe('host', read);
    await reconnect();
    expect(mobileDebugLog).toHaveBeenCalledWith('info', 'device-link', 'recovery phase',
      expect.objectContaining({ phase: 'goal', outcome: 'failed', errorCode: 'SYNC_ENCRYPTION_REQUIRED' }));
    await expect(maker.goal.getStatus(sessionId)).rejects.toThrow('Encrypted transport required');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('applies both active and cleared goals from a supported computer', async () => {
    const read = vi.fn(async () => ({ ok: true as const, result: goal as typeof goal | null }));
    const reconnect = await subscribe('host', read);
    await reconnect();
    expect(remoteSessionStore.getGoalStatus(sessionId)).toEqual(goal);
    read.mockResolvedValueOnce({ ok: true, result: null });
    await reconnect();
    expect(remoteSessionStore.getGoalStatus(sessionId)).toBeNull();
    expectRecovered();
  });

  it('recovers the link before checking cached goal refusal so an upgraded computer succeeds', async () => {
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>()
      .mockResolvedValueOnce(refusal).mockResolvedValue({ ok: true, result: goal });
    const reconnect = await subscribe('host', read);
    await reconnect();
    expect(read).toHaveBeenCalledTimes(1);

    const client = transport.clients[0];
    let recovering = true;
    client.needsLinkRecovery = id => id === 'host' && recovering;
    client.openLink.mockImplementation(async () => {
      recovering = false;
      return accepted(supported);
    });
    await expect(maker.goal.getStatus(sessionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(read).toHaveBeenCalledTimes(1);

    recovering = true;
    client.openLink.mockImplementation(async () => {
      recovering = false;
      return { ...accepted(supported), allowlistHash: 'upgraded' };
    });
    await expect(maker.goal.getStatus(sessionId)).resolves.toEqual(goal);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('waits for an in-flight openLink before rejecting a page goal read with a stale refusal', async () => {
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>()
      .mockResolvedValueOnce(refusal).mockResolvedValue({ ok: true, result: goal });
    const reconnect = await subscribe('host', read);
    await reconnect();
    expect(read).toHaveBeenCalledTimes(1);

    const client = transport.clients[0];
    let resolveOpen!: (value: LinkAcceptPayload) => void;
    const pendingOpen = new Promise<LinkAcceptPayload>(resolve => { resolveOpen = resolve; });
    client.openLink.mockReturnValueOnce(pendingOpen);
    const reopen = context.reopenLink('host');
    const goalRead = maker.goal.getStatus(sessionId).catch(error => error);
    await Promise.resolve();
    resolveOpen({ ...accepted(supported), allowlistHash: 'upgraded' });
    await act(async () => { await reopen; });
    await expect(goalRead).resolves.toEqual(goal);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('caches a refusal from a cold page read started while initial openLink is still in flight', async () => {
    const client = transport.clients[0];
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>().mockResolvedValue(refusal);
    let resolveOpen!: (value: LinkAcceptPayload) => void;
    const pendingOpen = new Promise<LinkAcceptPayload>(resolve => { resolveOpen = resolve; });
    client.openLink.mockReturnValueOnce(pendingOpen);
    client.invoke.mockImplementation(async (_, request) => {
      if (request.channel === channel) return read();
      return { ok: true, result: null };
    });
    const opening = context.openLink('cold-host');
    const firstRead = context.invoke('cold-host', channel, [sessionId]).catch(error => error);
    await Promise.resolve();
    resolveOpen(accepted(supported));
    await act(async () => { await opening; });
    await expect(firstRead).resolves.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(read).toHaveBeenCalledTimes(1);
    await expect(context.invoke('cold-host', channel, [sessionId])).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('retries after successive presence upgrades without a new handshake', async () => {
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>()
      .mockResolvedValueOnce(refusal).mockResolvedValueOnce(refusal).mockResolvedValue({ ok: true, result: goal });
    await subscribe('host', read);
    const client = transport.clients[0];
    client.openLink.mockClear();
    const announce = (appVersion: string) => act(async () => {
      client.presenceChanged({
        deviceId: 'host', deviceName: 'Computer', platform: 'darwin', appVersion,
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: Date.now(),
      });
    });
    await expect(maker.goal.getStatus(sessionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    for (let i = 0; i < 2; i++) {
      await announce('2.0.0');
      await expect(maker.goal.getStatus(sessionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
      expect(read).toHaveBeenCalledTimes(2);
    }
    await announce('3.0.0');
    await expect(maker.goal.getStatus(sessionId)).resolves.toEqual(goal);
    expect(read).toHaveBeenCalledTimes(3);
    expect(client.openLink).not.toHaveBeenCalled();
  });

  it('clears a cached goal refusal when presence announces a new computer appVersion', async () => {
    const read = vi.fn<() => ReturnType<DeviceLinkClient['invoke']>>()
      .mockResolvedValueOnce(refusal).mockResolvedValue({ ok: true, result: goal });
    const reconnect = await subscribe('host', read);
    await reconnect();
    expect(read).toHaveBeenCalledTimes(1);

    const client = transport.clients[0];
    await act(async () => {
      context.closeLink('host');
      client.presenceChanged({
        deviceId: 'host', deviceName: 'Computer', platform: 'darwin', appVersion: '2.0.0',
        online: true, remoteControlEnabled: true, busy: false, lastSeenAt: Date.now(),
      });
    });
    await expect(maker.goal.getStatus(sessionId)).resolves.toEqual(goal);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('Provider shared-task relay compatibility', () => {
  it('keeps shared requests, subscriptions and scoped UI online while the primary relay is stopped', async () => {
    const client = transport.clients[0];
    const shared = sharedTaskHostPeer('independent-task', 'host');
    scopedPeer = shared;
    client.separate = new transport.Client();
    client.scopedPeers.add(shared);
    client.openLink.mockResolvedValue(accepted(supported));
    await act(async () => { render(); client.statusChanged('online'); client.crossAccountStatusChanged('online'); });
    await act(async () => {
      await context.openLink(shared);
      await context.subscribe('shared-screen', shared, ['session:task']);
      await context.subscribe('ordinary-screen', 'host', ['session:ordinary']);
    });
    const epoch = scopedContext.connectionEpoch;
    const subscription = context.getSubscriptionIdentity!(shared, ['session:task']);
    expect(subscription).not.toBeNull();
    const interrupted = vi.spyOn(remoteSessionStore, 'noteLiveStreamInterrupted');
    await act(async () => { client.status = 'stopped'; client.statusChanged('stopped'); });
    expect(context.status).toBe('stopped');
    expect(scopedContext.status).toBe('online');
    expect(scopedContext.connectionEpoch).toBe(epoch);
    expect(context.getSubscriptionIdentity!(shared, ['session:task'])).toBe(subscription);
    expect(context.getSubscriptionIdentity!('host', ['session:ordinary'])).toBeNull();
    expect(interrupted.mock.calls).toEqual([['ordinary']]);
    interrupted.mockRestore();
    await act(async () => expect(await context.invoke(shared, historyChannel)).toBe('history page'));
    await expect(context.invoke('other-host', historyChannel)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    client.openLink.mockClear();
    await act(async () => {
      client.crossAccountStatusChanged('connecting');
      client.crossAccountStatusChanged('online');
    });
    expect(client.openLink).toHaveBeenCalledExactlyOnceWith(shared, expect.any(Object), undefined, { beforeDispatch: expect.any(Function) });
    expect(scopedContext.status).toBe('online');
    expect(scopedContext.connectionEpoch).toBeGreaterThan(epoch);
    await act(async () => expect(await context.invoke(shared, historyChannel)).toBe('history page'));
  });

  it.each(['stays', 'leaves', 'is removed'] as const)('probes a stalled shared task only while the guest still takes part (guest %s)', async change => {
    vi.useFakeTimers();
    const client = transport.clients[0]!;
    const shared = sharedTaskHostPeer('stalled-task', 'host');
    client.openLink.mockResolvedValue(accepted(supported));
    let answer!: (value: never) => void;
    auth.apiFetch.mockImplementation(async (path: unknown) => String(path).includes('stalled-task')
      ? new Promise<never>(resolve => { answer = resolve; }) : { devices: [] });
    try {
      await act(async () => {
        for (let i = 0; i < 3; i++) settleDeviceSend(shared, acquireDeviceSendSlot(shared), 'timeout');
        await vi.advanceTimersByTimeAsync(0);
      });
      for (let i = 0; i < 120 && !answer; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(answer).toBeTypeOf('function');
      expect(client.openLink).not.toHaveBeenCalled();
      await act(async () => {
        if (change === 'leaves') context.closeLink(shared);
        if (change === 'is removed') client.frame({ v: 1, kind: 'link-close', src: shared, payload: { reason: 'revoked' } } as never);
        answer({ sharedTaskId: 'stalled-task', sessionId: 'session', status: 'active', title: 'Shared', ownerAccountId: 'owner', hostDeviceId: 'host', revision: 1, guests: [] } as never);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(client.openLink).toHaveBeenCalledTimes(change === 'stays' ? 1 : 0);
    } finally {
      await act(async () => { resetDeviceResponsivenessTracking(); revokedDevicesStore.clearAll(); });
      vi.useRealTimers();
    }
  });

  it('retains a shared catalog refresh across primary disconnection and records its own epoch', async () => {
    vi.useFakeTimers();
    try {
      const client = transport.clients[0];
      const shared = sharedTaskHostPeer('catalog-task', 'host');
      scopedPeer = shared;
      client.separate = new transport.Client();
      client.scopedPeers.add(shared);
      client.openLink.mockResolvedValue(accepted(supported));
      client.invoke.mockImplementation(async (_deviceId, payload, _timeout, options) => {
        options?.preSend?.();
        return { ok: true, result: payload.channel === 'maker:provider:list' ? { providers: [] } : null };
      });
      await act(async () => { render(); client.statusChanged('online'); client.crossAccountStatusChanged('online'); });
      await act(async () => {
        client.frame({ v: 1, kind: 'push', src: shared, dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        client.frame({ v: 1, kind: 'push', src: 'catalog-only-host', dst: 'mobile',
          payload: { channel: 'maker:provider:changed', payload: {} } } as Parameters<typeof client.frame>[0]);
        client.status = 'stopped'; client.statusChanged('stopped');
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(client.invoke).toHaveBeenCalledWith(shared, expect.objectContaining({ channel: 'maker:provider:list' }), undefined, expect.any(Object));
      expect(getDeviceFetchEpoch(shared)).toBe(scopedContext.connectionEpoch);
      expect(scopedContext.connectionEpoch).not.toBe(context.connectionEpoch);
      expect(client.invoke.mock.calls.some(([peer]) => peer === 'catalog-only-host')).toBe(false);
      expect(getDeviceFetchEpoch('catalog-only-host')).toBeUndefined();
      await act(async () => {
        client.status = 'online'; client.statusChanged('online');
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(client.invoke.mock.calls.some(([peer]) => peer === 'catalog-only-host')).toBe(false);
      expect(getDeviceFetchEpoch(shared)).toBe(scopedContext.connectionEpoch);
    } finally { vi.useRealTimers(); }
  });

  it('recovers shared peers after an official reconnect without clearing same-account verdicts or links', async () => {
    const client = transport.clients[0];
    const shared = sharedTaskHostPeer('shared-task', 'host');
    client.separate = new transport.Client();
    client.scopedPeers.add(shared);
    client.openLink.mockResolvedValue(accepted(supported));
    await act(async () => {
      await context.openLink(shared);
      await context.openLink('other-host');
      client.presenceChanged({ deviceId: 'disabled-host', deviceName: 'Disabled', platform: 'darwin',
        appVersion: 'test', online: true, remoteControlEnabled: false, busy: false, lastSeenAt: 1 });
    });
    await act(async () => client.crossAccountStatusChanged('connecting'));
    const beforeDisabled = context.presenceVersion;
    client.openLink.mockRejectedValueOnce(new DeviceLinkError('REMOTE_DISABLED', 'host disabled'));
    await act(async () => client.crossAccountStatusChanged('online'));
    expect(context.presenceVersion).toBeGreaterThan(beforeDisabled);
    await expect(context.invoke(shared, historyChannel)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    await act(async () => client.frame({ v: 1, kind: 'link-close', src: shared, dst: 'mobile',
      payload: { reason: 'toggle-off' } } as Parameters<typeof client.frame>[0]));

    client.openLink.mockClear();
    const recovering = deferredAccept();
    client.openLink.mockReturnValueOnce(recovering.promise);
    const beforeReconnect = context.presenceVersion;
    await act(async () => {
      client.crossAccountStatusChanged('connecting');
      client.crossAccountStatusChanged('online');
    });
    expect(context.presenceVersion).toBeGreaterThan(beforeReconnect);
    expect(client.openLink).toHaveBeenCalledExactlyOnceWith(shared, expect.any(Object), undefined, { beforeDispatch: expect.any(Function) });
    expect(context.getPresenceAvailability('disabled-host')).toBe(false);
    await act(async () => recovering.resolve(accepted(supported)));
    await act(async () => {
      expect(await context.invoke(shared, historyChannel)).toBe('history page');
      expect(await context.invoke('other-host', historyChannel)).toBe('history page');
    });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(client.stop).not.toHaveBeenCalled();
    expect(client.restartConnection).not.toHaveBeenCalled();
  });

  it('distinguishes an old online relay from disconnection and re-negotiates after upgrade', async () => {
    const client = transport.clients[0];
    expect(context.sharedTaskAvailable).toBeUndefined();
    const transition = (status: DeviceLinkStatus) => act(async () => { client.status = status; client.statusChanged(status); });
    await transition('online');
    expect(context.sharedTaskAvailable).toBe(false);
    await transition('connecting');
    expect(context.sharedTaskAvailable).toBeUndefined();
    client.serverCapabilities = [SHARED_TASK_CAPABILITY];
    await transition('online');
    expect(context.sharedTaskAvailable).toBe(true);
    await transition('stopped');
    expect(context.sharedTaskAvailable).toBeUndefined();
  });

  it('advances getDevicePresenceEpoch for target WS snapshots without following other devices or path switches', async () => {
    const client = transport.clients[0];
    const snap = (
      deviceId: string,
      over: Partial<PresenceSnapshot> = {},
    ): PresenceSnapshot => ({
      deviceId,
      deviceName: deviceId,
      platform: 'darwin',
      appVersion: '0.1.150',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      lastSeenAt: 1,
      ...over,
    });

    await act(async () => {
      client.presenceChanged(snap('mbp-16'));
    });
    const baseline = context.getDevicePresenceEpoch!('mbp-16');
    expect(baseline).toBeGreaterThan(0);

    const globalBefore = context.presenceVersion;
    const availBeforePath = context.availabilityVersion;
    await act(async () => {
      client.peerPath({ deviceId: 'mbp-16', path: 'direct' });
      client.peerPath({ deviceId: 'mbp-16', path: 'relay' });
    });
    expect(context.presenceVersion).toBeGreaterThan(globalBefore);
    expect(context.availabilityVersion).toBe(availBeforePath);
    await act(async () => {
      client.presenceChanged(snap('mac-studio', { busy: true }));
      client.presenceChanged(snap('mac-studio', { online: false, remoteControlEnabled: false }));
    });
    expect(context.availabilityVersion).toBeGreaterThan(availBeforePath!);
    expect(context.getDevicePresenceEpoch!('mbp-16')).toBe(baseline);

    await act(async () => {
      client.presenceChanged(snap('mbp-16', { busy: true }));
    });
    const afterBusyOnlyReconnect = context.getDevicePresenceEpoch!('mbp-16');
    expect(afterBusyOnlyReconnect).toBeGreaterThan(baseline);

    await act(async () => {
      client.presenceChanged(snap('mbp-16', { busy: false }));
      client.presenceChanged(snap('mbp-16', { deviceName: 'MBP 16 Renamed' }));
    });
    expect(context.getDevicePresenceEpoch!('mbp-16')).toBeGreaterThan(afterBusyOnlyReconnect);

    await act(async () => {
      client.presenceChanged(snap('mbp-16', { online: false, remoteControlEnabled: false }));
    });
    const afterOffline = context.getDevicePresenceEpoch!('mbp-16');
    expect(afterOffline).toBeGreaterThan(afterBusyOnlyReconnect);

    await act(async () => {
      client.presenceChanged(snap('mbp-16', { online: true, remoteControlEnabled: true }));
    });
    const afterRecovery = context.getDevicePresenceEpoch!('mbp-16');
    expect(afterRecovery).toBeGreaterThan(afterOffline);

    await act(async () => {
      client.presenceChanged(snap('mbp-16', { online: true, remoteControlEnabled: true }));
    });
    const afterFastRestart = context.getDevicePresenceEpoch!('mbp-16');
    expect(afterFastRestart).toBeGreaterThan(afterRecovery);

    await act(async () => {
      client.presenceChanged(snap('mbp-16', { appVersion: '0.1.151' }));
    });
    expect(context.getDevicePresenceEpoch!('mbp-16')).toBeGreaterThan(afterFastRestart);
  });
});

describe('Provider network recovery priority', () => {
  it('checks again at dispatch when the app backgrounds while a list read waits', async () => {
    const client = transport.clients[0]!;
    const write = vi.fn();
    let dispatch!: () => void;
    client.invoke.mockImplementationOnce((_device, _payload, _timeout, options) => new Promise((resolve, reject) => {
      dispatch = () => {
        try {
          options?.preSend?.();
          write();
          resolve({ ok: true, result: [] });
        } catch (error) { reject(error); }
      };
    }));
    const pending = context.invoke('host', 'maker:list-active', []);
    await act(async () => {});
    await act(async () => { networkEvents.state = 'background'; networkEvents.app('background'); });
    dispatch();
    await expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps an explicitly held background connection usable until the caller releases it', async () => {
    const release = context.holdBackgroundConnection!();
    try {
      await act(async () => { networkEvents.state = 'background'; networkEvents.app('background'); });
      await expect(context.invoke('host', 'maker:list-active', [])).resolves.toBe('history page');
    } finally { release(); }
    await expect(context.invoke('host', 'maker:list-active', [])).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('prevents stale list requests after backgrounding but permits cleanup and foreground refresh', async () => {
    const client = transport.clients[0]!;
    await act(async () => { networkEvents.state = 'background'; networkEvents.app('background'); });
    const calls = ['maker:list-active', 'maker:side-chat:list:v1', 'local-db:sessions:list'];
    for (const name of calls) {
      const notSent = vi.fn();
      await expect(context.invoke('host', name, [], { onNotSent: notSent })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(notSent).toHaveBeenCalledTimes(1);
    }
    await context.invoke('host', 'device-link:unsubscribe', []);
    await context.invoke('host', 'maker:send', ['session', 'message']);
    expect(client.invoke.mock.calls.map(([, p]) => p.channel)).toEqual(['device-link:unsubscribe', 'maker:send']);
    await act(async () => { networkEvents.state = 'active'; networkEvents.app('active'); });
    for (const name of calls) await context.invoke('host', name, []);
    expect(client.invoke.mock.calls.map(([, p]) => p.channel)).toEqual(expect.arrayContaining(calls));
  });

  it('holds background reads until the focused screen commits, logging only summary fields and the app version', async () => {
    vi.useFakeTimers();
    const release = focusRecoverySession('host', 'visible');
    const client = transport.clients[0]!;
    const channel = 'git-context:pr-refs:list-all';
    const requested = () => client.invoke.mock.calls.some(([, payload]) => payload.channel === channel);
    client.openLink.mockResolvedValue(accepted(supported));
    vi.mocked(mobileDebugLog).mockClear();
    try {
      expect(context.beginTaskSync?.('host', 'elsewhere')).toBeUndefined();
      expect(context.beginTaskSync?.('other', 'visible')).toBeUndefined();
      const finish = context.beginTaskSync!('host', 'visible')!;
      let list!: Promise<unknown>;
      await act(async () => {
        list = context.invoke('other', channel);
        await context.openLink('host');
        await vi.advanceTimersByTimeAsync(8_000);
        await context.invoke('host', historyChannel, ['visible', {}]);
        await vi.advanceTimersByTimeAsync(1_200);
      });
      expect(requested()).toBe(false);
      await act(async () => {
        finish();
        finish();
        await vi.advanceTimersByTimeAsync(249);
      });
      expect(requested()).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); await list; });
      expect(requested()).toBe(true);
      const records = vi.mocked(mobileDebugLog).mock.calls.filter(call => call[2] === 'background read protection ended');
      expect(records).toEqual([['debug', 'recovery', 'background read protection ended', {
        trigger: 'task-sync', heldReads: 1, durationMs: 9_450, releasedBy: 'latest', appVersion: mobileRuntimeIdentity().version,
      }]]);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('ignores the previous screen on the same computer while its replacement waits for the subscription', async () => {
    vi.useFakeTimers();
    const leaveFirst = focusRecoverySession('host', 'first');
    const first = context.beginTaskSync!('host', 'first')!;
    const leaveSecond = focusRecoverySession('host', 'second');
    leaveFirst();
    const channel = 'git-context:pr-refs:list-all';
    const requested = () => transport.clients[0]!.invoke.mock.calls.some(([, payload]) => payload.channel === channel);
    try {
      const list = context.invoke('other', channel);
      first();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(requested()).toBe(false);
      const second = context.beginTaskSync!('host', 'second')!;
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(requested()).toBe(false);
      second();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); await list; });
      expect(requested()).toBe(true);
    } finally {
      leaveSecond();
      vi.useRealTimers();
    }
  });

  it.each(['early', 'late'] as const)('protects a %s task open through a pending handshake without a network event', async timing => {
    vi.useFakeTimers();
    let unfocus = () => {};
    const client = transport.clients[0]!;
    const key = 'git-context:pr-refs:list-all';
    const channels = () => client.invoke.mock.calls.map(([, payload]) => payload.channel);
    let finishOpen!: () => void;
    client.openLink.mockImplementation(async id => {
      if (id === 'host') await new Promise<void>(resolve => { finishOpen = resolve; });
      return accepted(supported);
    });
    const work: Promise<unknown>[] = [];
    try {
      await act(async () => {
        if (timing === 'early') unfocus = focusRecoverySession('host', 'visible');
        work.push(context.invoke('other', key));
        await vi.advanceTimersByTimeAsync(50);
        work.push(context.invoke('third', 'maker:remote-resources:list', [{ collectionId: 'bot-groups' }]));
        await vi.advanceTimersByTimeAsync(400);
        if (timing === 'late') unfocus = focusRecoverySession('host', 'visible');
        work.push(context.openLink('host'));
        await vi.advanceTimersByTimeAsync(timing === 'early' ? 7_000 : 18_000);
        await context.invoke('other', 'maker:send', ['once']);
        await context.invoke('third', 'maker:get-capabilities', ['pi'], { background: false });
      });
      expect(channels()).toEqual(['maker:send', 'maker:get-capabilities']);
      await act(async () => {
        finishOpen();
        await context.invoke('host', historyChannel, ['visible', {}]);
        await vi.advanceTimersByTimeAsync(249);
      });
      expect(channels()).not.toContain(key);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        await Promise.all(work);
      });
      expect(channels().filter(c => c === key)).toHaveLength(1);
      expect(channels().filter(c => c === 'maker:remote-resources:list')).toHaveLength(1);
      expect(channels().filter(c => c === 'maker:send')).toHaveLength(1);
    } finally {
      unfocus();
      vi.useRealTimers();
    }
  });

  const wifi = { type: 'WIFI', isConnected: true, isInternetReachable: true };
  it.each(['network', 'relay'] as const)('prioritizes the visible task over another computer after cellular %s recovery', async trigger => {
    vi.useFakeTimers();
    const unfocus = focusRecoverySession('host', 'session');
    try {
      const client = transport.clients[0]!;
      client.openLink.mockResolvedValue(accepted(supported));
      await act(async () => {
        if (trigger === 'network') networkEvents.network({ type: 'NONE', isConnected: false });
        networkEvents.network({ ...wifi, type: 'CELLULAR' });
        if (trigger === 'relay') {
          client.statusChanged('connecting');
          client.statusChanged('online');
        }
      });
      let list!: Promise<unknown>;
      const requested = () => client.invoke.mock.calls.map(([, payload]) => payload.channel);
      await act(async () => {
        list = context.invoke('other', 'git-context:pr-refs:list-all');
        await context.invoke('other', historyChannel, ['session', {}]);
        await context.invoke('host', historyChannel, ['session', { before: 1 }]);
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(requested()).not.toContain('git-context:pr-refs:list-all');
      await act(async () => {
        await context.invoke('host', historyChannel, ['session', {}]);
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(requested()).toContain('git-context:pr-refs:list-all');
      await list;
    } finally {
      unfocus();
      vi.useRealTimers();
    }
  });

  it('refreshes native state on foreground and ignores snapshots older than a network event', async () => {
    networkEvents.read.mockResolvedValueOnce({ type: 'NONE', isConnected: false });
    await act(async () => networkEvents.app('active'));
    expect(localNetworkStore.getSnapshot().status).toBe('unavailable');
    let complete!: (network: NetworkState) => void;
    networkEvents.read.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    await act(async () => networkEvents.app('active'));
    await act(async () => {
      networkEvents.network(wifi);
      complete({ type: 'NONE', isConnected: false });
    });
    expect(localNetworkStore.getSnapshot().status).toBe('available');
  });

  it.each([
    [{ type: 'WIFI', isConnected: true, isInternetReachable: false }, 'unavailable'],
    [{ type: 'UNKNOWN', isConnected: false, isInternetReachable: false }, 'unknown'],
  ] as const)('uses native evidence without turning lookup failures into phone outages (%j)', async (network, expected) => {
    await act(async () => networkEvents.network(network));
    expect(localNetworkStore.getSnapshot().status).toBe(expected);
  });

  it.each(['outage', 'route switch'] as const)('does not blame either computer for timeouts spanning a phone %s', async (change) => {
    resetDeviceResponsivenessTracking();
    await act(async () => networkEvents.network(wifi));
    const devices = ['host-a', 'host-b'];
    const pending = devices.map(device => Array.from({ length: 3 }, () => acquireDeviceSendSlot(device)));
    await act(async () => {
      networkEvents.network(change === 'outage'
        ? { type: 'NONE', isConnected: false, isInternetReachable: false }
        : { ...wifi, type: 'CELLULAR' });
      networkEvents.network(wifi);
      devices.forEach((device, index) => {
        pending[index].forEach(slot => settleDeviceSend(device, slot, 'timeout'));
      });
    });
    expect([...unresponsiveDevicesStore.getSnapshot()]).toEqual([]);
    const fresh = Array.from({ length: 3 }, () => acquireDeviceSendSlot('host-a'));
    await act(async () => {
      networkEvents.network(wifi);
      fresh.forEach(slot => settleDeviceSend('host-a', slot, 'timeout'));
    });
    expect(unresponsiveDevicesStore.has('host-a')).toBe(true);
  });

  it('ignores requests issued offline, then counts new failures after recovery', async () => {
    resetDeviceResponsivenessTracking();
    await act(async () => networkEvents.network({ type: 'NONE', isConnected: false }));
    const pending = Array.from({ length: 3 }, () => acquireDeviceSendSlot('host'));
    await act(async () => networkEvents.network(wifi));
    pending.forEach(slot => settleDeviceSend('host', slot, 'timeout'));
    expect(unresponsiveDevicesStore.has('host')).toBe(false);
    const fresh = Array.from({ length: 3 }, () => acquireDeviceSendSlot('host'));
    await act(async () => fresh.forEach(slot => settleDeviceSend('host', slot, 'timeout')));
    expect(unresponsiveDevicesStore.has('host')).toBe(true);
    await act(async () => networkEvents.network({ type: 'NONE', isConnected: false }));
    expect(unresponsiveDevicesStore.has('host')).toBe(false);
  });

  it('replaces an online socket on physical route changes and suppresses burst equal hints while retaining post-cooldown probes', async () => {
    const client = transport.clients[0];
    const nowSpy = vi.spyOn(Date, 'now');
    let now = 1_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      await act(async () => {
        networkEvents.network(wifi);
        networkEvents.network(wifi);
        now += 61_000;
        networkEvents.network(wifi);
        networkEvents.network({ ...wifi, type: 'CELLULAR' });
        networkEvents.network({ type: 'NONE', isConnected: false, isInternetReachable: false });
        networkEvents.network(wifi);
      });
      expect(client.notifyNetworkChanged.mock.calls).toEqual([
        [{ urgent: false }], [{ urgent: false }],
      ]);
      expect(client.restartConnection.mock.calls).toEqual([
        ['network-path-changed'], ['network-path-changed'],
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each([
    { enabled: true, encrypted: true, change: 'outage' },
    { enabled: false, encrypted: false, change: 'outage' },
    { enabled: false, encrypted: true, change: 'cellular' },
    { enabled: false, encrypted: true, change: 'background' },
  ])('recovers the actual primary on $change (enabled=$enabled, encrypted=$encrypted)', async ({ enabled, encrypted, change }) => {
    auth.deviceId = 'phone';
    agentNetPrimary.socket = encrypted ? {} : null;
    agentNetNetworkChanged.mockClear();
    try {
      await act(async () => { await setMobileAgentNetPreferences({ enabled }); });
      const client = transport.clients.at(-1)!;
      const { createWebSocket } = client.options as { createWebSocket: (url: string, headers: Record<string, string>) => Promise<unknown> };
      if (encrypted) await expect(createWebSocket('wss://relay.example/ws', {})).resolves.toBe(agentNetPrimary.socket);
      const next = change === 'outage' ? wifi : { ...wifi, type: 'CELLULAR' };
      await act(async () => {
        networkEvents.network(wifi);
        if (change === 'background') {
          networkEvents.state = 'background';
          networkEvents.app('background');
        }
        if (change === 'outage') networkEvents.network({ type: 'NONE', isConnected: false, isInternetReachable: false });
        networkEvents.network(next);
      });
      if (change === 'background') {
        expect(agentNetNetworkChanged).not.toHaveBeenCalled();
        expect(client.restartConnections).not.toHaveBeenCalled();
        networkEvents.read.mockResolvedValueOnce(next);
        await act(async () => {
          networkEvents.state = 'active';
          networkEvents.app('active');
        });
      }
      await act(async () => networkEvents.network(next));
      expect(client.restartConnections).toHaveBeenCalledExactlyOnceWith('network-path-changed', { keepPrimary: encrypted });
      if (encrypted) expect(agentNetNetworkChanged).toHaveBeenCalledExactlyOnceWith({ routeChanged: true });
      else expect(agentNetNetworkChanged).not.toHaveBeenCalled();
    } finally {
      agentNetPrimary.socket = null;
      auth.deviceId = undefined;
      await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
    }
  });

  it('does not replace a slow socket for reachability changes or repeated network capabilities', async () => {
    const client = transport.clients[0];
    const nowSpy = vi.spyOn(Date, 'now');
    let now = 2_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      await act(async () => {
        networkEvents.network(wifi);
        networkEvents.network({ ...wifi, isInternetReachable: false });
        networkEvents.network(wifi);
        networkEvents.network(wifi);
        now += 61_000;
        networkEvents.network(wifi);
      });
      expect(client.restartConnection).not.toHaveBeenCalled();
      expect(client.notifyNetworkChanged.mock.calls).toEqual([
        [{ urgent: false }], [{ urgent: true }], [{ urgent: true }], [{ urgent: false }],
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps presenceVersion and accepted openLink stable across steady-state online presence heartbeats', async () => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted(supported));
    const base: PresenceSnapshot = {
      deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1000,
    };
    await act(async () => { client.presenceChanged(base); });
    await act(async () => { await context.openLink('host'); });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    const stableVersion = context.presenceVersion;
    const firstSnapshot = context.lastPresenceSnapshot;

    await act(async () => { client.presenceChanged({ ...base, lastSeenAt: 2000 }); });
    expect(context.presenceVersion).toBe(stableVersion);
    expect(context.lastPresenceSnapshot).toBe(firstSnapshot);

    await act(async () => { client.presenceChanged({ ...base, busy: true, lastSeenAt: 3000 }); });
    expect(context.presenceVersion).toBe(stableVersion);
    expect(context.lastPresenceSnapshot?.busy).toBe(true);
    await act(async () => { await context.openLink('host'); });
    expect(client.openLink).toHaveBeenCalledTimes(1);

    await act(async () => { client.presenceChanged({ ...base, online: false, remoteControlEnabled: false, lastSeenAt: 4000 }); });
    expect(context.presenceVersion).toBeGreaterThan(stableVersion);
    expect(context.getPresenceAvailability('host')).toBe(false);
  });

  it.each(['UNKNOWN', undefined])('probes an unknown network (%s) without treating it as route loss', async type => {
    const client = transport.clients[0];
    await act(async () => {
      networkEvents.network(wifi);
      networkEvents.network({ type, isConnected: false, isInternetReachable: false });
      networkEvents.network(wifi);
    });
    expect(client.restartConnection).not.toHaveBeenCalled();
    expect(client.notifyNetworkChanged.mock.calls).toEqual([
      [{ urgent: false }], [{ urgent: true }], [{ urgent: true }],
    ]);
  });

  it.each([false, true])('keeps confirmed route loss pending across UNKNOWN (connected=%s)', async isConnected => {
    const client = transport.clients[0];
    await act(async () => {
      networkEvents.network(wifi);
      networkEvents.network({ type: 'NONE', isConnected: false, isInternetReachable: false });
      networkEvents.network({ type: 'UNKNOWN', isConnected, isInternetReachable: false });
    });
    expect(client.restartConnection).not.toHaveBeenCalled();
    await act(async () => networkEvents.network(wifi));
    expect(client.restartConnection).toHaveBeenCalledExactlyOnceWith('network-path-changed');
  });

  it('does not retain unknown background notifications as a lost route', async () => {
    const client = transport.clients[0];
    await act(async () => {
      networkEvents.network(wifi);
      client.notifyNetworkChanged.mockClear();
      networkEvents.state = 'background'; networkEvents.app('background');
      networkEvents.network({ type: 'UNKNOWN', isConnected: false, isInternetReachable: false });
    });
    expect(client.notifyNetworkChanged).not.toHaveBeenCalled();
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
      networkEvents.network(wifi);
    });
    expect(client.restartConnection).not.toHaveBeenCalled();
    expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: true });
  });

  it('remembers a lost route even when the replacement has the same network type', async () => {
    const client = transport.clients[0];
    await act(async () => {
      networkEvents.network(wifi);
      networkEvents.network({ type: 'NONE', isConnected: false, isInternetReachable: false });
      networkEvents.network(wifi);
      networkEvents.network(wifi);
    });
    expect(client.restartConnection).toHaveBeenCalledTimes(1);
  });

  it.each(['connecting', 'stopped'] as const)('does not bypass handshakes or congestion backoff while %s', async status => {
    const client = transport.clients[0];
    client.status = status;
    await act(async () => {
      networkEvents.network(wifi);
      networkEvents.network({ ...wifi, type: 'CELLULAR' });
    });
    expect(client.restartConnection).not.toHaveBeenCalled();
    expect(client.notifyNetworkChanged).toHaveBeenLastCalledWith({ urgent: true });
  });

  it.each([false, true])('defers a background route change unless a new connection supersedes it (connected=%s)', async connected => {
    const client = transport.clients[0];
    await act(async () => {
      networkEvents.network(wifi);
      networkEvents.state = 'background'; networkEvents.app('background');
      networkEvents.network({ ...wifi, type: 'CELLULAR' });
      if (connected) client.statusChanged('online');
    });
    expect(client.restartConnection).not.toHaveBeenCalled();
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
    });
    expect(client.restartConnection).toHaveBeenCalledTimes(connected ? 0 : 1);
  });

  it.each(['online', 'stopped', 'connecting'] as const)('recovers immediately from background with a %s connection', async (status) => {
    const client = transport.clients[0];
    client.status = status;
    await act(async () => {
      networkEvents.state = 'background'; networkEvents.app('background');
      networkEvents.network(wifi);
    });
    expect(client.notifyNetworkChanged).not.toHaveBeenCalled();
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
    });
    expect(client.connectNow).toHaveBeenCalledWith('appstate-active', {
      overrideCongestionCooldown: true,
      keepInFlightAttempt: true,
    });
    if (status === 'online') expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: true });
    else expect(client.notifyNetworkChanged).not.toHaveBeenCalled();
    expect(client.stop).not.toHaveBeenCalled();
  });

  it('deduplicates redundant foreground network recovery when getNetworkStateAsync returns the unchanged network, while still restarting on real route changes', async () => {
    const client = transport.clients[0];
    client.status = 'online';
    await act(async () => {
      networkEvents.network(wifi);
    });
    client.notifyNetworkChanged.mockClear();
    client.restartConnection.mockClear();

    networkEvents.read.mockResolvedValueOnce(wifi);
    await act(async () => {
      networkEvents.state = 'background'; networkEvents.app('background');
    });
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
    });
    expect(client.notifyNetworkChanged).toHaveBeenCalledTimes(1);
    expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: true });
    expect(client.restartConnection).not.toHaveBeenCalled();

    client.notifyNetworkChanged.mockClear();
    client.restartConnection.mockClear();
    networkEvents.read.mockResolvedValueOnce({ ...wifi, type: 'CELLULAR' });
    await act(async () => {
      networkEvents.state = 'background'; networkEvents.app('background');
    });
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
    });
    expect(client.restartConnection).toHaveBeenCalledWith('network-path-changed');
  });

  it('does not swallow foreground network recovery after leaving online for connecting and returning via inactive to active', async () => {
    const client = transport.clients[0];
    client.status = 'online';
    await act(async () => {
      networkEvents.network(wifi);
    });
    client.notifyNetworkChanged.mockClear();

    networkEvents.read.mockResolvedValueOnce(wifi);
    await act(async () => {
      networkEvents.state = 'background'; networkEvents.app('background');
    });
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
    });
    expect(client.notifyNetworkChanged).toHaveBeenCalledTimes(1);
    expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: true });

    client.notifyNetworkChanged.mockClear();
    await act(async () => {
      client.status = 'connecting';
      client.statusChanged('connecting');
    });

    networkEvents.read.mockResolvedValueOnce(wifi);
    await act(async () => {
      networkEvents.state = 'inactive'; networkEvents.app('inactive');
    });
    await act(async () => {
      networkEvents.state = 'active'; networkEvents.app('active');
    });
    expect(client.notifyNetworkChanged).toHaveBeenCalledTimes(1);
    expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: false });
  });

  it('detects Wi-Fi to cellular route changes under connected UNKNOWN via local interface IPs', async () => {
    vi.useFakeTimers();
    const supportsSpy = vi.spyOn(MobileAgentNetEngine, 'supportsLocalIpAddresses').mockReturnValue(true);
    let currentIps: string[] = ['192.168.1.50', '198.18.0.1'];
    const ipsSpy = vi.spyOn(MobileAgentNetEngine, 'localIpAddresses').mockImplementation(async () => currentIps);
    try {
      await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
      const client = transport.clients.at(-1)!;
      agentNetNetworkChanged.mockClear();
      client.restartConnection.mockClear();
      const unknownConnected: NetworkState = { type: 'UNKNOWN', isConnected: true, isInternetReachable: true };

      await act(async () => { networkEvents.network(unknownConnected); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      await act(async () => { networkEvents.network(unknownConnected); });
      expect(client.restartConnection).not.toHaveBeenCalled();
      expect(agentNetNetworkChanged).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      currentIps = ['10.22.33.44', '198.18.0.1'];
      await act(async () => { networkEvents.network(unknownConnected); });
      expect(client.restartConnection).toHaveBeenCalledExactlyOnceWith('network-path-changed');
      expect(agentNetNetworkChanged).toHaveBeenCalledWith({ routeChanged: true });

      client.restartConnection.mockClear();
      agentNetNetworkChanged.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      currentIps = ['192.168.1.50', '198.18.0.1'];
      await act(async () => {
        networkEvents.state = 'background'; networkEvents.app('background');
        networkEvents.network(unknownConnected);
      });
      expect(client.restartConnection).not.toHaveBeenCalled();
      await act(async () => {
        networkEvents.state = 'active'; networkEvents.app('active');
      });
      expect(client.restartConnection).toHaveBeenCalledExactlyOnceWith('network-path-changed');
      expect(agentNetNetworkChanged).toHaveBeenCalledWith({ routeChanged: true });

      client.restartConnection.mockClear();
      agentNetNetworkChanged.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      await act(async () => { networkEvents.network(unknownConnected); });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      currentIps = ['10.99.88.77', '198.18.0.1'];
      await act(async () => { networkEvents.network(unknownConnected); });
      expect(client.restartConnection).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(client.restartConnection).toHaveBeenCalledExactlyOnceWith('network-path-changed');
      expect(agentNetNetworkChanged).toHaveBeenCalledWith({ routeChanged: true });
    } finally {
      supportsSpy.mockRestore();
      ipsSpy.mockRestore();
      await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
      vi.useRealTimers();
    }
  });

  it('normalizes local IP signatures to ignore ULA and IPv6 privacy churn and probes when a primary IPv4 stays active', async () => {
    expect(normalizeLocalIpSignature([
      '192.168.1.50',
      'fd7a:115c:a1e0::1',
      '240e:390:1234:5678:aaaa:bbbb:cccc:1111',
    ])).toBe('192.168.1.50');
    expect(normalizeLocalIpSignature([
      '192.168.1.50',
      'fd7a:115c:a1e0::2',
      '240e:390:1234:5678:9999:8888:7777:2222',
    ])).toBe('192.168.1.50');
    expect(normalizeLocalIpSignature([
      'fd00::1',
      '240e:390:1234:5678:aaaa:bbbb:cccc:1111',
    ])).toBe(normalizeLocalIpSignature([
      'fc00::2',
      '240e:390:1234:5678:1111:2222:3333:4444',
    ]));
    expect(normalizeLocalIpSignature([
      '198.18.0.1',
      '240e:390:aaaa:1111::1',
    ])).not.toBe(normalizeLocalIpSignature([
      '198.18.0.1',
      '2409:8a00:bbbb:2222::1',
    ]));
    expect(normalizeLocalIpSignature([
      '198.18.0.1',
      '240e:390:aaaa:1111::1',
    ])).toBe(normalizeLocalIpSignature([
      '198.18.0.1',
      '240e:390:aaaa:1111::9999',
    ]));
    expect(isLocalIpRouteReplaced('192.168.1.50,198.18.0.1', '10.22.33.44,198.18.0.1')).toBe(true);
    expect(isLocalIpRouteReplaced('192.168.1.50,198.18.0.1', '10.0.0.2,192.168.1.50,198.18.0.1')).toBe(false);

    vi.useFakeTimers();
    const supportsSpy = vi.spyOn(MobileAgentNetEngine, 'supportsLocalIpAddresses').mockReturnValue(true);
    let currentIps: string[] = ['192.168.1.50', '198.18.0.1'];
    const ipsSpy = vi.spyOn(MobileAgentNetEngine, 'localIpAddresses').mockImplementation(async () => currentIps);
    try {
      await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
      const client = transport.clients.at(-1)!;
      await act(async () => {
        client.status = 'online';
        client.statusChanged('online');
      });
      agentNetNetworkChanged.mockClear();
      client.restartConnection.mockClear();
      client.notifyNetworkChanged.mockClear();
      const unknownConnected: NetworkState = { type: 'UNKNOWN', isConnected: true, isInternetReachable: true };

      await act(async () => { networkEvents.network(unknownConnected); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      currentIps = ['192.168.1.50', '10.0.0.2', '198.18.0.1'];
      await act(async () => { networkEvents.network(unknownConnected); });

      expect(client.restartConnection).not.toHaveBeenCalled();
      expect(agentNetNetworkChanged).toHaveBeenCalledWith({ routeChanged: false });
      expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: true });
    } finally {
      supportsSpy.mockRestore();
      ipsSpy.mockRestore();
      await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
      vi.useRealTimers();
    }
  });

  it.each([
    { encrypted: true },
    { encrypted: false },
  ])('probes the active encrypted primary when local IPs change with a retained address (enabled=false, encrypted=$encrypted)', async ({ encrypted }) => {
    vi.useFakeTimers();
    const supportsSpy = vi.spyOn(MobileAgentNetEngine, 'supportsLocalIpAddresses').mockReturnValue(true);
    let currentIps: string[] = ['192.168.1.50', '198.18.0.1'];
    const ipsSpy = vi.spyOn(MobileAgentNetEngine, 'localIpAddresses').mockImplementation(async () => currentIps);
    auth.deviceId = 'phone';
    agentNetPrimary.socket = encrypted ? {} : null;
    try {
      const client = transport.clients.at(-1)!;
      if (encrypted) {
        const { createWebSocket } = client.options as { createWebSocket: (url: string, headers: Record<string, string>) => Promise<unknown> };
        await expect(createWebSocket('wss://relay.example/ws', {})).resolves.toBe(agentNetPrimary.socket);
      }
      await act(async () => {
        client.status = 'online';
        client.statusChanged('online');
      });
      agentNetNetworkChanged.mockClear();
      client.restartConnection.mockClear();
      client.restartConnections.mockClear();
      client.notifyNetworkChanged.mockClear();
      const unknownConnected: NetworkState = { type: 'UNKNOWN', isConnected: true, isInternetReachable: true };

      await act(async () => { networkEvents.network(unknownConnected); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      currentIps = ['192.168.1.50', '10.0.0.2', '198.18.0.1'];
      await act(async () => { networkEvents.network(unknownConnected); });

      expect(client.restartConnection).not.toHaveBeenCalled();
      expect(client.restartConnections).not.toHaveBeenCalled();
      if (encrypted) expect(agentNetNetworkChanged).toHaveBeenCalledExactlyOnceWith({ routeChanged: false });
      else expect(agentNetNetworkChanged).not.toHaveBeenCalled();
      expect(client.notifyNetworkChanged).toHaveBeenCalledWith({ urgent: true });
    } finally {
      agentNetPrimary.socket = null;
      auth.deviceId = undefined;
      supportsSpy.mockRestore();
      ipsSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

it('uses the new session after a background suspension with Agent-Net enabled', async () => {
  vi.useFakeTimers();
  try {
    await act(async () => { await setMobileAgentNetPreferences({ enabled: true }); });
    const client = transport.clients.at(-1)!;
    client.openLink.mockResolvedValue(accepted(supported));
    await act(async () => {
      networkEvents.state = 'background';
      networkEvents.app('background');
      await vi.advanceTimersByTimeAsync(BACKGROUND_STOP_GRACE_MS + 1_500);
    });
    expect(client.stop).toHaveBeenCalled();
    const session = { closedReason: null, open: vi.fn(async () => accepted(supported)),
      request: vi.fn(async () => ({ ok: true, result: { ok: true, result: 'after foreground' } })) };
    peerSession.current = session;
    await act(async () => { networkEvents.state = 'active'; networkEvents.app('active'); });
    await expect((await readHistory()).result).resolves.toBe('after foreground');
    expect(session.request).toHaveBeenCalled();
    expect(client.invoke).not.toHaveBeenCalled();
  } finally {
    peerSession.current = null;
    await act(async () => { await setMobileAgentNetPreferences({ enabled: false }); });
    vi.useRealTimers();
  }
});

describe('Provider history handshake lifetime', () => {
  it.each(['presence', 'reconnect', 'peer reset', 'account switch'] as const)(
    'rejects a late accept after %s and lets the current handshake read history', async (event) => {
      const client = transport.clients[0];
      const old = deferredAccept();
      const current = deferredAccept();
      client.openLink.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
      const pending = await readHistory();
      expect(client.openLink).toHaveBeenCalledTimes(1);
      expect(client.invoke).not.toHaveBeenCalled();

      await act(async () => {
        if (event === 'presence') {
          for (const online of [false, true]) {
            client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'win32',
              appVersion: 'test', online, remoteControlEnabled: true, busy: false, lastSeenAt: 0 });
          }
        } else if (event === 'reconnect') {
          client.status = 'stopped'; client.statusChanged('stopped');
          client.status = 'online'; client.statusChanged('online');
        } else if (event === 'peer reset') {
          client.peerReset({ deviceId: 'host', reason: 'ack-timeout', connectionEpoch: 1, linkGeneration: 1, seq: 1 });
        } else {
          auth.accountGeneration++;
          render();
        }
      });
      const currentClient = transport.clients.at(-1)!;
      if (currentClient !== client) currentClient.openLink.mockReturnValueOnce(current.promise);
      const fresh = await readHistory();

      await act(async () => old.resolve(accepted()));
      const error = await pending.result;
      expect(error).toMatchObject({ code: 'NOT_CONNECTED' });
      expect(isHistoryViewUnavailable(error)).toBe(false);
      expect(client.invoke).not.toHaveBeenCalled();
      expect(currentClient.invoke).not.toHaveBeenCalled();

      await act(async () => current.resolve(accepted(supported)));
      expect(await fresh.result).toBe('history page');
      expect(currentClient.invoke).toHaveBeenCalledTimes(1);
      expect(currentClient.invoke).toHaveBeenCalledWith('host', { channel: historyChannel, args: [] }, 30_000, expect.objectContaining({ preSend: expect.any(Function) }));
      await act(async () => { expect(await context.invoke('host', historyChannel)).toBe('history page'); });
      expect(currentClient.openLink).toHaveBeenCalledTimes(currentClient === client ? 2 : 1);
    },
  );

  it('keeps the in-flight handshake when the first online roster entry arrives', async () => {
    const client = transport.clients[0];
    const open = deferredAccept();
    client.openLink.mockReturnValueOnce(open.promise);
    const pending = await readHistory();
    await act(async () => {
      client.presenceChanged({ deviceId: 'host', deviceName: 'Host', platform: 'win32',
        appVersion: 'test', online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 0 });
    });
    await readHistory();
    expect(client.openLink).toHaveBeenCalledTimes(1);
    await act(async () => open.resolve(accepted(supported)));
    expect(await pending.result).toBe('history page');
    expect(client.openLink).toHaveBeenCalledTimes(1);
  });

  it('does not send a stale supported invocation or invalidate another peer', async () => {
    const client = transport.clients[0];
    const old = deferredAccept();
    client.openLink.mockReturnValueOnce(old.promise).mockResolvedValue(accepted(supported));
    const pending = await readHistory();
    await act(async () => { await context.invoke('other-host', historyChannel); });
    await act(async () => client.peerReset({ deviceId: 'host', reason: 'ack-timeout', connectionEpoch: 1, linkGeneration: 1, seq: 1 }));
    await act(async () => old.resolve(accepted(supported)));
    expect(await pending.result).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(client.invoke).toHaveBeenCalledTimes(1);
    await act(async () => { await context.invoke('other-host', historyChannel); });
    expect(client.openLink.mock.calls.map(([deviceId]) => deviceId)).toEqual(['host', 'other-host']);
  });

  it.each([
    ['a closed app as temporary', { code: 'IPC_ERROR', message: 'CINDY_UPSTREAM_DISCONNECTED' }, false],
    ['a refused channel as unsupported', { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${historyChannel}' not allowed remotely` }, true],
  ] as const)('asks a current host that does not announce the history view and reports %s', async (_name, refusal, unavailable) => {
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted([DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2]));
    client.invoke.mockResolvedValue({ ok: false, error: refusal });
    const error = await (await readHistory()).result;
    expect(client.invoke).toHaveBeenCalledTimes(1);
    expect(isHistoryViewUnavailable(error)).toBe(unavailable);
    expect(isTransientRemoteError(error)).toBe(!unavailable);
  });

  it('shares the current handshake across all projection channels without blocking legacy reads', async () => {
    const client = transport.clients[0];
    const open = deferredAccept();
    client.openLink.mockReturnValue(open.promise);
    const channels = [historyChannel, 'local-db:messages:work-details', 'local-db:messages:view-intent'];
    let pending!: Promise<unknown>[];
    await act(async () => { pending = channels.map(channel => context.invoke('host', channel)); });
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(client.invoke).not.toHaveBeenCalled();
    await act(async () => { await context.invoke('host', 'local-db:messages:list'); });
    expect(client.invoke).toHaveBeenCalledTimes(1);
    await act(async () => { open.resolve(accepted(supported)); await Promise.all(pending); });
    expect(client.invoke).toHaveBeenCalledTimes(4);
    expect(client.openLink).toHaveBeenCalledTimes(1);
  });
});

describe('Provider Agent-Net peer redial window', () => {
  const hostOnline = {
    deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
    online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1,
  } as const;
  const dropped = { ...hostOnline, online: false, remoteControlEnabled: false } as const;
  async function startDropped(request: () => Promise<unknown> = () => context.invoke('host', 'maker:send', [])) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const client = transport.clients[0];
    await act(async () => { client.presenceChanged(hostOnline); });
    agentNetPeerStates.set('host', 'online');
    await act(async () => { client.presenceChanged(dropped); });
    let settled: unknown;
    let done = false;
    await act(async () => {
      void request().then(
        value => { settled = value; done = true; }, error => { settled = error; done = true; });
    });
    return { client, result: () => ({ done, settled }) };
  }
  const sends = (client: (typeof transport.clients)[number]) =>
    client.invoke.mock.calls.filter(([deviceId, payload]) => deviceId === 'host' && payload.channel === 'maker:send');
  afterEach(() => {
    agentNetPeerStates.clear();
    agentNetDirectory.pending = false;
    revokedDevicesStore.clearAll();
    vi.useRealTimers();
  });

  const publishedStates = () => (context.lastPresenceBatch ?? []).filter(snap => snap.deviceId === 'host').map(snap => snap.online);
  const knownState = () => context.getPresenceSnapshots?.().find(snap => snap.deviceId === 'host')?.online;

  it('keeps a dropped computer out of the published offline states until the directory confirms it', async () => {
    const { client } = await startDropped();
    expect(publishedStates()).toEqual([true]);
    expect(knownState()).toBe(true);
    await act(async () => { client.presenceChanged(hostOnline); });
    expect(knownState()).toBe(true);
    await act(async () => { client.presenceChanged(dropped); });
    expect(knownState()).toBe(true);
    await act(async () => {
      agentNetPeerStates.set('host', 'offline');
      for (const listener of agentNetDirectoryListeners) listener();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(publishedStates()).toEqual([false]);
    expect(knownState()).toBe(false);
  });

  it('does not turn a cached computer list into offline computers while the live list is missing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const client = transport.clients[0];
    agentNetDirectory.pending = true;
    const cached = { ...dropped, deviceId: 'cached-host' };
    await act(async () => { client.presenceChanged(cached); });
    expect(context.getPresenceAvailability('cached-host')).toBeNull();
    expect(context.getPresenceSnapshots?.().some(snap => snap.deviceId === 'cached-host')).toBe(false);
    const refused = vi.fn();
    await act(async () => {
      void context.invoke('cached-host', 'maker:send', []).catch(error => refused(error.code));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(refused).toHaveBeenCalledExactlyOnceWith('NOT_CONNECTED');
    await act(async () => {
      agentNetDirectory.pending = false;
      agentNetPeerStates.set('cached-host', 'offline');
      for (const listener of agentNetDirectoryListeners) listener();
      await Promise.resolve();
    });
    expect(context.getPresenceAvailability('cached-host')).toBe(false);
    expect(context.getPresenceSnapshots?.().find(snap => snap.deviceId === 'cached-host')?.online).toBe(false);
  });

  it('keeps a computer that the live list already reported offline as offline when the list goes stale', async () => {
    const client = transport.clients[0];
    agentNetPeerStates.set('host', 'offline');
    await act(async () => { client.presenceChanged(dropped); });
    expect(context.getPresenceAvailability('host')).toBe(false);
    agentNetDirectory.pending = true;
    await act(async () => { client.presenceChanged(dropped); });
    expect(context.getPresenceAvailability('host')).toBe(false);
  });

  it.each([true, false])('reloads a computer when it connects only if a dial failed before (failed=%s)', async failed => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const client = transport.clients[0];
    client.openLink.mockResolvedValue(accepted());
    await act(async () => { client.presenceChanged(hostOnline); });
    const release = vi.spyOn(remoteSessionStore, 'requestReseed');
    try {
      await act(async () => { await context.subscribe('home', 'host', ['sessions']); await vi.advanceTimersByTimeAsync(1_000); });
      release.mockClear();
      await act(async () => { if (failed) for (const listener of agentNetFailedDialListeners) listener('host'); });
      await act(async () => { client.presenceChanged(hostOnline); await vi.advanceTimersByTimeAsync(1_000); });
      expect(release.mock.calls.filter(([deviceId]) => deviceId === 'host').length > 0).toBe(failed);
    } finally {
      release.mockRestore();
      await act(async () => { await context.unsubscribe('home', 'host', ['sessions']); });
    }
  });

  it('describes a computer as slow only while nothing confirms or reaches it', async () => {
    const client = transport.clients[0];
    agentNetPeerStates.set('host', 'online');
    agentNetSlowPeers.add('host');
    try {
      await act(async () => { client.presenceChanged(hostOnline); });
      client.readyPeers.delete('host');
      expect(context.isDeviceConnectionSlow?.('host')).toBe(true);
      expect(context.isDeviceConnectionSlow?.('other')).toBe(false);
      client.readyPeers.add('host');
      expect(context.isDeviceConnectionSlow?.('host')).toBe(false);
      client.readyPeers.delete('host');
      agentNetPeerStates.set('host', 'offline');
      await act(async () => { client.presenceChanged(dropped); });
      expect(context.isDeviceConnectionSlow?.('host')).toBe(false);
    } finally {
      agentNetSlowPeers.clear();
      client.readyPeers.delete('host');
    }
  });

  it('waits for the redial and sends the request once the computer is back', async () => {
    const { client, result } = await startDropped();
    expect(context.getPresenceAvailability('host')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(result().done).toBe(false);
    expect(sends(client)).toHaveLength(0);
    await act(async () => { client.presenceChanged(hostOnline); await vi.advanceTimersByTimeAsync(0); });
    expect(context.getPresenceAvailability('host')).toBe(true);
    expect(result()).toEqual({ done: true, settled: 'history page' });
    expect(sends(client)).toHaveLength(1);
  });

  it('keeps the redial grace on a cache-only socket and ends it on a fresh offline directory', async () => {
    const { client, result } = await startDropped();
    expect(context.getPresenceAvailability('host')).toBeNull();
    const availabilityVersion = context.availabilityVersion ?? 0;
    await act(async () => {
      agentNetDirectory.pending = true;
      agentNetPeerStates.set('host', 'offline');
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(context.getPresenceAvailability('host')).toBeNull();
    expect(result().done).toBe(false);
    expect(sends(client)).toHaveLength(0);
    await act(async () => {
      agentNetDirectory.pending = false;
      for (const listener of agentNetDirectoryListeners) listener();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(context.availabilityVersion).toBeGreaterThan(availabilityVersion);
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(result()).toMatchObject({ done: true, settled: { code: 'DEVICE_OFFLINE' } });
  });

  it('shares one redial deadline across requests even if the socket and live directory never return', async () => {
    const { client, result } = await startDropped();
    agentNetDirectory.pending = true;
    agentNetPeerStates.delete('host');
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    const later = vi.fn();
    await act(async () => {
      void context.invoke('host', 'maker:send', []).catch(later);
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(result().done).toBe(false);
    expect(later).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result()).toMatchObject({ done: true, settled: { code: 'NOT_CONNECTED' } });
    expect(later).toHaveBeenCalledWith(expect.objectContaining({ code: 'NOT_CONNECTED' }));
    const afterDeadline = vi.fn();
    await act(async () => { void context.invoke('host', 'maker:send', []).catch(afterDeadline); });
    expect(afterDeadline).toHaveBeenCalledWith(expect.objectContaining({ code: 'NOT_CONNECTED' }));
    expect(context.getPresenceAvailability('host')).toBeNull();
    expect(sends(client)).toHaveLength(0);
  });

  it.each([
    ['openLink', () => context.openLink('host')],
    ['reopenLink', () => context.reopenLink('host')],
    ['invoke', () => context.invoke('host', 'maker:send', [])],
  ] as const)('cancels a waiting %s when the user closes the link', async (_name, request) => {
    const { client, result } = await startDropped(request);
    expect(result().done).toBe(false);
    client.openLink.mockClear();

    await act(async () => { context.closeLink('host'); });
    expect(result()).toMatchObject({ done: true, settled: { code: 'LINK_NOT_OPEN' } });
    await act(async () => { client.presenceChanged(hostOnline); });
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sends(client)).toHaveLength(0);
  });

  it.each([false, true])('rechecks user close before a directory change releases a shared handshake (close=%s)', async close => {
    const client = transport.clients[0];
    const legacy = new transport.Client();
    legacy.status = 'connecting';
    legacy.waitUntilOnline.mockImplementation(() => new Promise<never>(() => {}));
    client.separate = legacy;
    client.scopedPeers.add('host');
    client.openLink.mockResolvedValue(accepted());
    let requests!: Promise<unknown>[];
    await act(async () => {
      requests = [context.openLink('host'), context.openLink('host')].map(request => request.catch(error => error));
    });
    expect(legacy.waitUntilOnline).toHaveBeenCalledOnce();
    expect(client.openLink).not.toHaveBeenCalled();
    await act(async () => {
      client.scopedPeers.delete('host');
      for (const listener of agentNetDirectoryListeners) listener();
      if (close) context.closeLink('host');
    });
    const results = await Promise.all(requests);
    if (close) {
      expect(results).toMatchObject([{ code: 'LINK_NOT_OPEN' }, { code: 'LINK_NOT_OPEN' }]);
      expect(client.openLink).not.toHaveBeenCalled();
    } else {
      expect(results).toEqual([accepted(), accepted()]);
      expect(client.openLink).toHaveBeenCalledOnce();
    }
  });

  it('does not send a link-open if the user closes during connection readiness after redial', async () => {
    const { client, result } = await startDropped(() => context.openLink('host'));
    client.openLink.mockClear();
    let online!: () => void;
    client.waitUntilOnline.mockImplementation(() => new Promise<never>(resolve => {
      online = () => resolve(undefined as never);
    }));
    client.status = 'connecting';

    await act(async () => { client.presenceChanged(hostOnline); });
    expect(client.waitUntilOnline).toHaveBeenCalled();
    expect(result().done).toBe(false);
    await act(async () => {
      context.closeLink('host');
      client.status = 'online';
      online();
    });
    expect(result()).toMatchObject({ done: true, settled: { code: 'LINK_NOT_OPEN' } });
    expect(client.openLink).not.toHaveBeenCalled();

    client.openLink.mockResolvedValue(accepted());
    await act(async () => { await context.openLink('host'); });
    expect(client.openLink).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the directory reports it offline', 'DEVICE_OFFLINE', (client: (typeof transport.clients)[number]) => {
      agentNetPeerStates.set('host', 'offline');
      client.presenceChanged(dropped);
    }],
    ['its owner turns remote control off', 'REMOTE_DISABLED', (client: (typeof transport.clients)[number]) => {
      client.presenceChanged({ ...hostOnline, remoteControlEnabled: false });
    }],
    ['its access is revoked', 'DEVICE_OFFLINE', (client: (typeof transport.clients)[number]) => {
      client.frame({ v: 1, kind: 'link-close', src: 'host', payload: { reason: 'revoked' } } as never);
    }],
  ] as const)('stops waiting at once when %s', async (_name, code, change) => {
    const { client, result } = await startDropped();
    expect(context.getPresenceAvailability('host')).toBeNull();
    const versionBefore = context.availabilityVersion ?? 0;
    await act(async () => { change(client); await vi.advanceTimersByTimeAsync(0); });
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(context.availabilityVersion ?? 0).toBeGreaterThan(versionBefore);
    expect(result()).toMatchObject({ done: true, settled: { code } });
    expect(sends(client)).toHaveLength(0);
  });

  it('keeps shared task peers optimistic before handshake settles and marks offline only on DEVICE_OFFLINE', async () => {
    const client = transport.clients[0];
    const sharedPeer = sharedTaskHostPeer('optimistic-shared', 'host');
    expect(context.getPresenceAvailability(sharedPeer)).toBeNull();
    client.openLink.mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'host offline'));
    const beforeOffline = context.availabilityVersion ?? 0;
    await act(async () => {
      await expect(context.openLink(sharedPeer)).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
    });
    expect(context.getPresenceAvailability(sharedPeer)).toBe(false);
    expect(context.availabilityVersion ?? 0).toBeGreaterThan(beforeOffline);

    const beforeRecovered = context.availabilityVersion ?? 0;
    client.openLink.mockImplementationOnce(async () => {
      client.readyPeers.add(sharedPeer);
      return accepted(supported);
    });
    await act(async () => { await context.openLink(sharedPeer); });
    expect(context.getPresenceAvailability(sharedPeer)).toBe(true);
    expect(context.availabilityVersion ?? 0).toBeGreaterThan(beforeRecovered);

    client.readyPeers.delete(sharedPeer);
    await act(async () => {
      client.frame({ v: 1, kind: 'link-close', src: sharedPeer, dst: 'mobile', payload: { reason: 'transport-timeout' } } as never);
    });
    expect(context.getPresenceAvailability(sharedPeer)).toBeNull();

    await act(async () => {
      client.frame({ v: 1, kind: 'link-close', src: sharedPeer, dst: 'mobile', payload: { reason: 'shutdown' } } as never);
    });
    expect(context.getPresenceAvailability(sharedPeer)).toBe(false);
  });

  it('reports a slow connection rather than an offline computer after the bounded wait', async () => {
    const { client, result } = await startDropped();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(result().done).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result()).toMatchObject({ done: true, settled: { code: 'NOT_CONNECTED' } });
    expect(sends(client)).toHaveLength(0);
  });

  it('never moves a waiting request to the next account', async () => {
    setMobileAuthOwner('owner-a');
    const { client, result } = await startDropped();
    await act(async () => { setMobileAuthOwner('owner-b'); await vi.advanceTimersByTimeAsync(0); });
    expect(result()).toMatchObject({ done: true, settled: { code: 'NOT_CONNECTED' } });
    await act(async () => { client.presenceChanged(hostOnline); await vi.advanceTimersByTimeAsync(0); });
    expect(sends(client)).toHaveLength(0);
  });

  it('does not wait when Agent-Net never had the computer online', async () => {
    vi.useFakeTimers();
    const client = transport.clients[0];
    await act(async () => { client.presenceChanged(hostOnline); client.presenceChanged(dropped); });
    let error: unknown;
    await act(async () => { error = await context.invoke('host', 'maker:send', []).catch(e => e); });
    expect(error).toMatchObject({ code: 'DEVICE_OFFLINE' });
  });

  it('coalesces burst presence updates without dropping intermediate devices', async () => {
    const client = transport.clients[0];
    const beforePresence = context.presenceVersion;
    const beforeAvailability = context.availabilityVersion ?? 0;
    const snap = (deviceId: string, busy = false) => ({
      deviceId,
      deviceName: deviceId,
      platform: 'darwin',
      appVersion: '0.1.200',
      online: true,
      remoteControlEnabled: true,
      busy,
      lastSeenAt: 100,
    });
    await act(async () => {
      client.presenceChanged(snap('host-a', false));
      client.presenceChanged(snap('host-b', false));
      client.presenceChanged(snap('host-c', false));
      client.presenceChanged(snap('host-a', true));
    });
    expect(context.presenceVersion).toBe(beforePresence + 1);
    expect(context.availabilityVersion).toBe(beforeAvailability + 1);
    expect(context.lastPresenceBatch?.map((s) => `${s.deviceId}:${s.busy}`)).toEqual([
      'host-b:false',
      'host-c:false',
      'host-a:true',
    ]);
    expect(context.lastPresenceSnapshot).toMatchObject({ deviceId: 'host-a', busy: true });
  });

  it('stops the active client immediately when an authenticated auth owner is cleared', async () => {
    setMobileAuthOwner('signed-in-owner', 'global');
    auth.accountGeneration += 1;
    await act(async () => render());
    const activeClient = transport.clients.at(-1)!;
    activeClient.stop.mockClear();
    await act(async () => { setMobileAuthOwner(null); });
    expect(activeClient.stop).toHaveBeenCalledTimes(1);
  });

  it('configures adaptive weak-network heartbeat and timeout ceilings across primary, cross-account, and legacy connections', () => {
    const client = transport.clients[0]!;
    const expectedTiming = {
      pingIntervalMs: 10_000,
      pongMissLimit: 1,
      weakNetPongMissLimit: 4,
      requestTimeoutMs: 15_000,
      weakNetRequestTimeoutMs: 30_000,
    };
    expect((client.options as { timing?: unknown })?.timing).toMatchObject(expectedTiming);
    expect((client.crossAccountOptions as { options?: { timing?: unknown } })?.options?.timing).toMatchObject(expectedTiming);
    expect((client.legacyOptions as { options?: { timing?: unknown } })?.options?.timing).toMatchObject(expectedTiming);
  });

  it.each(['REMOTE_DISABLED', 'DEVICE_OFFLINE'] as const)('updates cached presence after rehydration returns %s', async (code) => {
    const client = transport.clients[0]!;
    const online: PresenceSnapshot = {
      deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 1,
    };
    client.openLink.mockResolvedValue(accepted(supported));
    await act(async () => {
      client.presenceChanged(online);
      await context.openLink('host');
      await context.subscribe('home', 'host', ['sessions']);
    });
    expect(context.getPresenceSnapshots?.()).toContainEqual(online);

    client.openLink.mockRejectedValueOnce(new DeviceLinkError(code, 'host unavailable'));
    await act(async () => {
      client.status = 'connecting'; client.statusChanged('connecting');
      client.status = 'online'; client.statusChanged('online');
    });
    expect(client.openLink).toHaveBeenCalledTimes(2);
    expect(context.getPresenceAvailability('host')).toBe(false);
    expect(context.getPresenceSnapshots?.()).toContainEqual({
      ...online,
      online: code === 'REMOTE_DISABLED',
      remoteControlEnabled: code !== 'REMOTE_DISABLED',
    });

    await act(async () => client.presenceChanged(online));
    expect(context.getPresenceSnapshots?.()).toContainEqual(online);
  });

  it('tracks live presence snapshots via getPresenceSnapshots and clears them on account switch', async () => {
    const client = transport.clients[0]!;
    await act(async () => {
      client.presenceChanged({
        deviceId: 'studio',
        deviceName: 'Dash的Mac Studio',
        platform: 'darwin',
        app: 'cindy',
        appVersion: '0.1.300',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        lastSeenAt: 1000,
      });
    });
    expect(context.getPresenceSnapshots?.()).toContainEqual(expect.objectContaining({
      deviceId: 'studio',
      deviceName: 'Dash的Mac Studio',
      online: true,
      remoteControlEnabled: true,
    }));

    auth.accountGeneration += 1;
    await act(async () => render());
    expect(context.getPresenceSnapshots?.()).toEqual([]);
  });

  it('fast-fails non-probe openLink with DEVICE_UNRESPONSIVE while an unresponsive probe openLink is in flight', async () => {
    const client = transport.clients[0]!;
    const peerId = 'stale-peer';
    try {
      await act(async () => {
        client.presenceChanged({
          deviceId: peerId,
          deviceName: 'Stale Peer',
          platform: 'darwin',
          app: 'cindy',
          appVersion: '0.1.300',
          online: false,
          remoteControlEnabled: true,
          busy: false,
          lastSeenAt: 1000,
        });
      });
      await act(async () => {
        for (let i = 0; i < 3; i += 1) {
          const slot = acquireDeviceSendSlot(peerId);
          settleDeviceSend(peerId, slot, 'timeout');
        }
      });
      expect(unresponsiveDevicesStore.has(peerId)).toBe(true);

      const probeGate = deferredAccept();
      client.openLink.mockImplementationOnce(() => probeGate.promise);
      client.invoke.mockResolvedValue({ ok: true, result: [] });

      await act(async () => {
        client.presenceChanged({
          deviceId: peerId,
          deviceName: 'Stale Peer',
          platform: 'darwin',
          app: 'cindy',
          appVersion: '0.1.300',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          lastSeenAt: 2000,
        });
      });
      expect(client.openLink).toHaveBeenCalledTimes(1);

      let callerError: unknown;
      await act(async () => {
        callerError = await context.openLink(peerId).catch((error) => error);
      });
      expect(callerError).toMatchObject({ code: 'DEVICE_UNRESPONSIVE' });
      expect(client.openLink).toHaveBeenCalledTimes(1);

      await act(async () => {
        probeGate.resolve(accepted());
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      expect(unresponsiveDevicesStore.has(peerId)).toBe(false);
    } finally {
      await act(async () => {
        resetDeviceResponsivenessTracking();
      });
    }
  });

  it('publishes topic subscription acknowledgements to decoupled session observers without rerendering peer detail', async () => {
    const client = transport.clients[0]!;
    const shared = sharedTaskHostPeer('shared-sub-task', 'host');
    client.separate = new transport.Client();
    client.scopedPeers.add(shared);
    client.openLink.mockResolvedValue(accepted(supported));

    let sessionObserverRenders = 0;
    let peerDetailRenders = 0;
    const observed: { ack: number | null; sharedAck: number | null } = {
      ack: null,
      sharedAck: null,
    };
    const recoveryTriggers: string[] = [];

    function DecoupledSessionObserver() {
      sessionObserverRenders += 1;
      useDeviceLinkActions();
      const { connectionEpoch, status } = useDeviceLinkPeerDetail('host');
      const subscriptionAck = useDeviceLinkSubscriptionIdentity('host', ['sessions', 'session:s1']);
      observed.ack = subscriptionAck;
      const contentRecoveryKey = subscriptionAck === null
        ? null
        : JSON.stringify(['host', 's1', connectionEpoch, subscriptionAck]);
      useEffect(() => {
        if (contentRecoveryKey && status === 'online') {
          recoveryTriggers.push(contentRecoveryKey);
        }
      }, [contentRecoveryKey, status]);
      return null;
    }

    function PeerDetailOnlyObserver() {
      peerDetailRenders += 1;
      useDeviceLinkPeerDetail('host');
      return null;
    }

    function SharedSubscriptionObserver() {
      observed.sharedAck = useDeviceLinkSubscriptionIdentity(shared, ['sessions', 'session:task']);
      return null;
    }

    await act(async () => {
      render(createElement(
        'div',
        null,
        createElement(DecoupledSessionObserver),
        createElement(PeerDetailOnlyObserver),
        createElement(SharedSubscriptionObserver),
      ));
      client.statusChanged('online');
      client.crossAccountStatusChanged('online');
    });
    expect(observed.ack).toBeNull();
    expect(observed.sharedAck).toBeNull();
    expect(recoveryTriggers).toEqual([]);
    const rendersBeforeSub = sessionObserverRenders;
    const peerRendersBeforeSub = peerDetailRenders;

    await act(async () => {
      await context.openLink('host');
      await context.subscribe('home', 'host', ['sessions']);
    });
    expect(observed.ack).toBeNull();
    expect(recoveryTriggers).toEqual([]);
    expect(sessionObserverRenders).toBe(rendersBeforeSub);
    expect(peerDetailRenders).toBe(peerRendersBeforeSub);

    await act(async () => {
      await context.subscribe('session:s1', 'host', ['sessions', 'session:s1']);
    });
    const firstAck = observed.ack;
    expect(typeof firstAck).toBe('number');
    if (typeof firstAck !== 'number') throw new Error('expected numeric subscription acknowledgement');
    expect(sessionObserverRenders).toBe(rendersBeforeSub + 1);
    expect(peerDetailRenders).toBe(peerRendersBeforeSub);
    expect(recoveryTriggers).toHaveLength(1);

    await act(async () => {
      await context.subscribe('session:s2', 'host', ['session:s2']);
      await context.openLink('other-host');
      await context.subscribe('other', 'other-host', ['sessions', 'session:s1']);
    });
    expect(observed.ack).toBe(firstAck);
    expect(sessionObserverRenders).toBe(rendersBeforeSub + 1);
    expect(peerDetailRenders).toBe(peerRendersBeforeSub);
    expect(recoveryTriggers).toHaveLength(1);

    await act(async () => {
      await context.unsubscribe('session:s1', 'host', ['sessions', 'session:s1']);
    });
    expect(observed.ack).toBeNull();
    expect(sessionObserverRenders).toBe(rendersBeforeSub + 2);
    expect(peerDetailRenders).toBe(peerRendersBeforeSub);

    await act(async () => {
      await context.subscribe('session:s1', 'host', ['sessions', 'session:s1']);
    });
    expect(observed.ack).toBeGreaterThan(firstAck);
    expect(sessionObserverRenders).toBe(rendersBeforeSub + 3);
    expect(peerDetailRenders).toBe(peerRendersBeforeSub);
    expect(recoveryTriggers).toHaveLength(2);

    await act(async () => {
      await context.openLink(shared);
      await context.subscribe('shared-screen', shared, ['session:task']);
    });
    expect(typeof observed.sharedAck).toBe('number');
  });

  it('supports DeviceLinkContext fallback without DeviceLinkStateStoreContext across empty deviceId and topics toggles', async () => {
    let observed: number | null | undefined;
    function FallbackObserver(props: { deviceId: string | undefined; topics: readonly ('sessions' | `session:${string}`)[] }) {
      observed = useDeviceLinkSubscriptionIdentity(props.deviceId, props.topics);
      return null;
    }
    const makeCtx = (ack: number | null) => ({
      ...context,
      getSubscriptionIdentity: (_deviceId: string, topics: readonly string[]) => (topics.length === 0 ? 0 : ack),
    });

    await act(async () => {
      root.render(createElement(
        DeviceLinkContext.Provider,
        { value: makeCtx(null) },
        createElement(FallbackObserver, { deviceId: undefined, topics: [] }),
      ));
    });
    expect(observed).toBeNull();

    await act(async () => {
      root.render(createElement(
        DeviceLinkContext.Provider,
        { value: makeCtx(3) },
        createElement(FallbackObserver, { deviceId: 'host', topics: [] }),
      ));
    });
    expect(observed).toBeNull();

    await act(async () => {
      root.render(createElement(
        DeviceLinkContext.Provider,
        { value: makeCtx(3) },
        createElement(FallbackObserver, { deviceId: 'host', topics: ['sessions', 'session:s1'] }),
      ));
    });
    expect(observed).toBe(3);

    await act(async () => {
      root.render(createElement(
        DeviceLinkContext.Provider,
        { value: makeCtx(4) },
        createElement(FallbackObserver, { deviceId: 'host', topics: ['sessions', 'session:s1'] }),
      ));
    });
    expect(observed).toBe(4);
  });
});

describe('recovery while the reads of an earlier round are still unanswered', () => {
  const task = 'session:lead-task';
  const contentChannels = ['local-db:messages:list', 'maker:get-pending-interactions', 'maker:input:get-projection', 'maker:goal:get-status'];
  const aliases = 'sidebar-settings:get-project-aliases';
  type Held = { channel: string; resolve(value?: unknown): void; reject(code: string): void };
  let client: (typeof transport.clients)[number];
  let holding: boolean;
  let held: Held[];

  const trips = {
    background: async () => {
      await act(async () => { networkEvents.state = 'background'; networkEvents.app('background'); });
      await act(async () => { networkEvents.state = 'active'; networkEvents.app('active'); });
    },
    reconnect: async () => {
      await act(async () => { client.status = 'connecting'; client.statusChanged('connecting'); });
      await act(async () => { client.status = 'online'; client.statusChanged('online'); });
    },
    presence: async () => {
      const host = { deviceId: 'host', deviceName: 'Host', platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false, lastSeenAt: 1 };
      await act(async () => { client.presenceChanged({ ...host, online: true }); client.presenceChanged({ ...host, online: false }); });
      await act(async () => { client.presenceChanged({ ...host, online: true }); });
    },
  };
  const drop = {
    reset: () => act(async () => { client.peerReset({ deviceId: 'host' } as Parameters<typeof client.peerReset>[0]); }),
    'timeout close': () => act(async () => { client.frame({ kind: 'link-close', src: 'host', payload: { reason: 'transport-timeout' } } as Parameters<typeof client.frame>[0]); }),
    'frame before link': () => act(async () => { client.beforeLink('host'); }),
  };
  const settle = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); });
  const sent = (...channels: string[]) => client.invoke.mock.calls
    .filter(([deviceId, payload]) => deviceId === 'host' && channels.includes(payload.channel)).map(([, payload]) => payload.channel);
  const subscribed = () => context.getSubscriptionIdentity!('host', ['sessions', task]) !== null;
  const answer = async (requests = held.splice(0)) => {
    await act(async () => { for (const request of requests) request.resolve(); });
    await settle();
  };
  const stall = async (trip: keyof typeof trips) => {
    holding = true;
    await trips[trip]();
    await settle();
    expect(held.map(request => request.channel)).toEqual(expect.arrayContaining(contentChannels));
    client.invoke.mockClear();
    client.openLink.mockClear();
  };

  beforeEach(async () => {
    revokedDevicesStore.clearAll();
    resetDeviceResponsivenessTracking();
    client = transport.clients.at(-1)!;
    holding = false;
    held = [];
    client.openLink.mockResolvedValue(accepted(supported));
    client.invoke.mockImplementation(async (_deviceId, payload, _timeout, options) => {
      options?.preSend?.();
      const result = { ok: true as const, result: payload.channel === 'maker:goal:get-status' ? null : [] };
      if (!holding || payload.channel.startsWith('device-link:')) return result;
      return new Promise((resolve, reject) => {
        held.push({ channel: payload.channel, resolve: value => resolve(value === undefined ? result : { ok: true, result: value }),
          reject: code => reject(new DeviceLinkError(code as DeviceLinkError['code'], code)) });
      });
    });
    await act(async () => { client.statusChanged('online'); });
    await act(async () => { await context.openLink('host'); await context.subscribe('home', 'host', ['sessions']); await context.subscribe('task', 'host', [task]); });
    await settle();
  });
  afterEach(async () => {
    holding = false;
    await answer();
    await act(async () => { revokedDevicesStore.clearAll(); resetDeviceResponsivenessTracking(); });
  });

  it.each(['background', 'reconnect'] as const)('restores live updates after a %s trip and reads once the earlier reads settle', async trip => {
    await stall(trip);
    await trips[trip]();
    await settle();
    expect(subscribed()).toBe(true);
    expect(sent('device-link:subscribe')).toHaveLength(1);
    expect(sent(...contentChannels)).toEqual([]);
    holding = false;
    await answer();
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
    expect(sent('device-link:subscribe')).toHaveLength(1);
  });

  it('keeps the project name read behind the earlier reads and hands it to the trailing round', async () => {
    await stall('reconnect');
    await trips.reconnect();
    await settle();
    expect(subscribed()).toBe(true);
    expect(sent(aliases)).toEqual([]);
    await drop.reset();
    await settle();
    expect(subscribed()).toBe(true);
    expect(sent(aliases, ...contentChannels)).toEqual([]);
    holding = false;
    await answer();
    expect(sent(aliases)).toEqual([aliases]);
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
    expect(subscribed()).toBe(true);
  });

  it.each([
    ['background', 'reset'], ['reconnect', 'reset'], ['background', 'timeout close'], ['background', 'frame before link'],
  ] as const)('restores live updates again after a %s trip and a %s while reads wait', async (trip, loss) => {
    await stall(trip);
    await trips[trip]();
    await settle();
    client.openLink.mockClear();
    client.invoke.mockClear();
    await drop[loss]();
    await settle();
    expect(subscribed()).toBe(true);
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(sent('device-link:subscribe')).toHaveLength(1);
    expect(sent(aliases, ...contentChannels)).toEqual([]);
    holding = false;
    await answer();
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(sent('device-link:subscribe')).toHaveLength(1);
  });

  it('opens and subscribes once per reset across five resets', async () => {
    await stall('background');
    await trips.background();
    await settle();
    client.openLink.mockClear();
    client.invoke.mockClear();
    for (let count = 1; count <= 5; count += 1) {
      await drop.reset();
      await settle();
      expect(subscribed()).toBe(true);
      expect(client.openLink).toHaveBeenCalledTimes(count);
      expect(sent('device-link:subscribe')).toHaveLength(count);
      expect(sent(aliases, ...contentChannels)).toEqual([]);
    }
    holding = false;
    await answer();
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
    expect(client.openLink).toHaveBeenCalledTimes(5);
    expect(sent('device-link:subscribe')).toHaveLength(5);
  });

  it('does not open more links than before when the round resets the peer by opening it', async () => {
    await stall('reconnect');
    client.openLink.mockImplementationOnce(async () => {
      client.peerReset({ deviceId: 'host' } as Parameters<typeof client.peerReset>[0]);
      return accepted(supported);
    });
    await trips.reconnect();
    await settle();
    expect(client.openLink).toHaveBeenCalledTimes(1);
    expect(subscribed()).toBe(true);
    expect(sent(aliases, ...contentChannels)).toEqual([]);
    holding = false;
    await answer();
    expect(client.openLink).toHaveBeenCalledTimes(2);
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
  });

  it('does not open the link again for an ordinary recovery request', async () => {
    await stall('background');
    await trips.background();
    await settle();
    client.openLink.mockClear();
    client.invoke.mockClear();
    await act(async () => { networkEvents.app('active'); });
    await settle();
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sent('device-link:subscribe', aliases, ...contentChannels)).toEqual([]);
    holding = false;
    await answer();
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
  });

  it('releases a waiting automation index read only after the earlier reads settle', async () => {
    const invoke = vi.fn(async () => ({ schedules: [], runs: [] }));
    const automations = createMobileMakerTransport({ deviceId: 'host', invoke: invoke as Parameters<typeof createMobileMakerTransport>[0]['invoke'] });
    const load = () => loadSharedSessionScheduleIndex('host', automations, () => true, { coalesceEvents: true });
    await stall('reconnect');
    try {
      await load();
      const before = invoke.mock.calls.length;
      noteScheduleEventInIndexCache('host', { invalidate: true, sessionId: null, scheduleListChanged: true });
      const waiting = load();
      await trips.reconnect();
      await settle();
      expect(subscribed()).toBe(true);
      expect(invoke).toHaveBeenCalledTimes(before);
      holding = false;
      await answer();
      await waiting;
      expect(invoke.mock.calls.length).toBeGreaterThan(before);
    } finally { clearSessionScheduleIndexCache(); }
  });

  it('reads the automation index at once when the recovered link has nothing to subscribe', async () => {
    const invoke = vi.fn(async () => ({ schedules: [], runs: [] }));
    const automations = createMobileMakerTransport({ deviceId: 'host', invoke: invoke as Parameters<typeof createMobileMakerTransport>[0]['invoke'] });
    const load = () => loadSharedSessionScheduleIndex('host', automations, () => true, { coalesceEvents: true });
    await stall('reconnect');
    try {
      await load();
      const before = invoke.mock.calls.length;
      noteScheduleEventInIndexCache('host', { invalidate: true, sessionId: null, scheduleListChanged: true });
      const waiting = load();
      await act(async () => { await context.unsubscribe('home', 'host', ['sessions']); await context.unsubscribe('task', 'host', [task]); });
      await act(async () => { client.status = 'connecting'; client.statusChanged('connecting'); });
      await drop.reset();
      await act(async () => { client.status = 'online'; client.statusChanged('online'); });
      await settle();
      expect(client.openLink).toHaveBeenCalled();
      expect(sent('device-link:subscribe')).toEqual([]);
      expect(invoke.mock.calls.length).toBeGreaterThan(before);
      await waiting;
    } finally { clearSessionScheduleIndexCache(); }
  });

  it.each(['background', 'reconnect'] as const)('does not pile up reads across rapid %s trips', async trip => {
    await stall(trip);
    for (let count = 0; count < 5; count += 1) {
      await trips[trip]();
      await settle();
      expect(subscribed()).toBe(true);
    }
    expect(sent('device-link:subscribe')).toHaveLength(5);
    expect(sent(...contentChannels)).toEqual([]);
    holding = false;
    await answer();
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
  });

  it('sends nothing more once the user closes the link while a round waits', async () => {
    await stall('background');
    await trips.background();
    await settle();
    client.isOutboundExplicitlyClosed.mockImplementation(deviceId => deviceId === 'host');
    await act(async () => { context.closeLink('host'); });
    client.invoke.mockClear();
    client.openLink.mockClear();
    holding = false;
    await answer();
    expect(client.openLink).not.toHaveBeenCalled();
    expect(sent('device-link:subscribe', aliases, ...contentChannels)).toEqual([]);
  });

  it('does not probe a closed unresponsive peer after the wait', async () => {
    await stall('background');
    await act(async () => {
      for (let count = 0; count < 3; count += 1) settleDeviceSend('host', acquireDeviceSendSlot('host'), 'timeout');
    });
    expect(unresponsiveDevicesStore.has('host')).toBe(true);
    await trips.background();
    await settle();
    client.isOutboundExplicitlyClosed.mockImplementation(deviceId => deviceId === 'host');
    client.invoke.mockClear();
    client.openLink.mockClear();
    await act(async () => { for (const request of held.splice(0)) request.reject('INVOKE_TIMEOUT'); });
    await settle();
    expect(client.openLink).not.toHaveBeenCalled();
    expect(client.invoke).not.toHaveBeenCalled();
  });

  it('revokes access at once when an earlier read is refused, even though the new subscription succeeded', async () => {
    await stall('background');
    await trips.background();
    await settle();
    expect(subscribed()).toBe(true);
    client.invoke.mockClear();
    await act(async () => { held.shift()!.reject('ACCESS_REVOKED'); });
    expect(revokedDevicesStore.has('host')).toBe(true);
    holding = false;
    await answer();
    expect(revokedDevicesStore.has('host')).toBe(true);
    expect(sent(aliases, ...contentChannels)).toEqual([]);
  });

  it('does not resend the leading subscription after an earlier read revokes access', async () => {
    await stall('background');
    const reply = client.invoke.getMockImplementation()!;
    let expire!: () => void;
    client.invoke.mockImplementation((deviceId, payload, timeout, options) => payload.channel === 'device-link:subscribe'
      ? new Promise((_resolve, reject) => { options?.preSend?.(); expire = () => reject(new DeviceLinkError('INVOKE_TIMEOUT', 'no reply')); })
      : reply(deviceId, payload, timeout, options));
    await trips.background();
    await settle();
    expect(sent('device-link:subscribe')).toHaveLength(1);
    await act(async () => { held.shift()!.reject('ACCESS_REVOKED'); });
    expect(revokedDevicesStore.has('host')).toBe(true);
    await act(async () => { expire(); });
    await settle();
    expect(sent('device-link:subscribe')).toHaveLength(1);
    expect(subscribed()).toBe(false);
  });

  it.each([
    ['the user closes the link', async () => { context.closeLink('host'); }],
    ['an earlier read is refused', async () => { held.shift()!.reject('ACCESS_REVOKED'); }],
  ] as const)('drops the postponed project name read when %s, even after access returns', async (_name, end) => {
    await stall('reconnect');
    await trips.reconnect();
    await settle();
    expect(subscribed()).toBe(true);
    await act(end);
    await act(async () => { await context.reopenLink('host'); });
    expect(revokedDevicesStore.has('host')).toBe(false);
    holding = false;
    await answer();
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
    expect(sent(aliases)).toEqual([]);
  });

  it('never shows the late messages of a superseded round', async () => {
    const message = (id: string) => ({ id, clientId: id, sessionId: 'lead-task', role: 'user', content: id, createdAt: new Date(1).toISOString() });
    const shown = () => remoteSessionStore.getMessages('lead-task').map(row => row.id);
    const history = () => held.splice(held.findIndex(request => request.channel === contentChannels[0]), 1)[0];
    remoteSessionStore.enterSessionMessageDetail('lead-task');
    await stall('presence');
    await trips.presence();
    await settle();
    expect(subscribed()).toBe(true);
    await act(async () => { history().resolve([message('before')]); });
    await answer();
    expect(shown()).toEqual([]);
    expect(held.map(request => request.channel)).toContain(contentChannels[0]);
    await act(async () => { history().resolve([message('after')]); });
    await answer();
    expect(shown()).toEqual(['after']);
  });

  it('ignores a late remote-disabled answer from the superseded round', async () => {
    await stall('background');
    await trips.background();
    await settle();
    holding = false;
    await act(async () => { for (const request of held.splice(0)) request.reject('REMOTE_DISABLED'); });
    await settle();
    expect(context.getPresenceAvailability('host')).not.toBe(false);
    expect(subscribed()).toBe(true);
    expect(sent(...contentChannels).sort()).toEqual([...contentChannels].sort());
  });

  it('refreshes a visible history view only after the earlier page settles', async () => {
    const pages: { resolve(page: HistoryViewPage<RemoteMessage>): void }[] = [];
    const page = (id: string): HistoryViewPage<RemoteMessage> => ({ version: HISTORY_VIEW_VERSION, nextCursor: null, hasMore: false,
      items: [{ type: 'messages', key: id, messages: [{ id, clientId: id, sessionId: 'lead-task', role: 'user', content: id, createdAt: new Date(1).toISOString() } as RemoteMessage] }] });
    const reader = { readHistoryView: vi.fn(() => new Promise<HistoryViewPage<RemoteMessage>>(resolve => { pages.push({ resolve }); })),
      readWorkDetails: vi.fn(), setHistoryExpanded: vi.fn() };
    const entry = getRemoteHistoryView('host', 'lead-task', reader);
    const unmount = mountRemoteHistoryView(entry, reader, true);
    try {
      await trips.background();
      await settle();
      expect(pages).toHaveLength(1);
      await trips.background();
      await settle();
      expect(subscribed()).toBe(true);
      expect(pages).toHaveLength(1);
      await act(async () => { pages[0].resolve(page('before')); });
      await settle();
      expect(pages).toHaveLength(2);
      await act(async () => { pages[1].resolve(page('after')); });
      await settle();
      expect(entry.view.getSnapshot().items).toEqual(page('after').items);
    } finally { unmount(); }
  });
});
