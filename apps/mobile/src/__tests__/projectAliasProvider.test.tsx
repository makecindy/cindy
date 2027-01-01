// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkAcceptPayload,
} from '@cindy/device-link';
import { PROJECT_ALIASES_GET_CHANNEL, PROJECT_ALIASES_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { DeviceLinkProvider, routeFrame, subscribeRemoteBotChanges, useDeviceLink, type DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import {
  __testing as prStoreTesting,
  homeSessionPrCacheKey,
  readHomeSessionPr,
  refreshHomeSessionPr,
  subscribeHomeSessionPrInvalidation,
} from '@/session/homeSessionPrStore';
import { remoteProjectAliasesSnapshot, useRemoteProjectAliases } from '@/session/remoteProjectAliases';
import {
  hasSettledControlledPluginEngineCatalogue,
  hasSettledPluginEngineCatalogue,
  setCachedControlledPluginEngines,
  setCachedPluginEngines,
} from '@/session/pluginEngines';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';

const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  accountGeneration: 0,
  user: { id: 'test-account' },
  getAccessToken: vi.fn(async () => 'test-token'),
  apiFetch: vi.fn(async () => ({ devices: [] })),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
const appState = vi.hoisted(() => ({ state: 'active', change: (_next: string) => {} }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    get currentState() { return appState.state; },
    addEventListener: (_event: string, listener: typeof appState.change) => {
      appState.change = listener;
      return { remove() {} };
    },
  },
}));
vi.mock('expo-network', () => ({ getNetworkStateAsync: vi.fn(async () => ({ isConnected: true })), addNetworkStateListener: () => ({ remove() {} }) }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => {}), deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}),
  getAllKeys: vi.fn(async () => []), multiRemove: vi.fn(async () => {}),
} }));
vi.mock('@/device-link/DirectLinkTransport', () => ({ DirectLinkTransport: () => null }));
vi.mock('../../modules/cindy-agent-net/src', () => ({ agentNetNative: null }));
vi.mock('@/notifications/nativeNotifications', () => ({ default: {} }));
vi.mock('@/notifications/nativePushEnvironment', () => ({ readIosPushEnvironment: async () => undefined }));
vi.mock('@/notifications/backgroundWork', () => ({
  beginExpiringBackgroundWork: async () => ({ granted: false, budgetMs: 0, end: () => {} }),
  supportsExpiringBackgroundWork: () => false,
}));
vi.mock('expo-updates', () => ({ updateId: null, runtimeVersion: null, isEmbeddedLaunch: true }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('@/device-link/rnWebSocket', () => ({ createRnWebSocket: vi.fn() }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('@/debug/visualMock', () => ({ prepareVisualMockDeviceLinkContext: vi.fn() }));

const transport = vi.hoisted(() => {
  class Client {
    invoke = vi.fn<(_device: string, request: InvokePayload) => Promise<InvokeResultPayload>>();
    openLink = vi.fn(async (): Promise<LinkAcceptPayload> => ({ appVersion: 'test', allowlistHash: 'test' }));
    noteRemoteControlEnabled = vi.fn();
    start = vi.fn();
    stop = vi.fn();
    connectNow = vi.fn();
    notifyNetworkChanged = vi.fn();
    getStatus = () => 'online';
    getConnectionEpoch = () => 1;
    getPeerLinkGeneration = () => 0;
    getSelfDeviceId = () => 'mobile';
    needsLinkRecovery = () => false;
    getReliableSendQueueDepth = () => 0;
    getPeerLinkSnapshots = () => [];
    onPeerRouteStateChanged = () => () => {};
    onPeerSendProgress = () => () => {};
    onPeerStreamAccepted = () => () => {};
    onInboundPeerReleased = () => () => {};
    waitUntilOnline = vi.fn(async () => {});
    hasOnlineConnection = () => true;
    connectionFor() { return this; }
    hasServerCapability = () => false;
    isOutboundExplicitlyClosed = () => false;
    hasPendingRequestsTo = () => false;
    presenceChanged: (snapshot: unknown) => void = () => {};
    onStatusChange = () => () => {};
    onPresenceChanged(listener: (snapshot: unknown) => void) { this.presenceChanged = listener; return () => {}; }
    onPeerTransportReset = () => () => {};
    onPeerPathChanged = () => () => {};
    hasOfflineDirectPath = () => false;
    peekOfflineDirectPath = () => false;
    onConnectionIssue = () => () => {};
    frame: (envelope: Envelope) => void = () => {};
    onFrame(listener: Client['frame']) { this.frame = listener; return () => {}; }
    beforeLink: (deviceId: string) => boolean = () => false;
    onReliableFrameBeforeLink(listener: (deviceId: string) => boolean) { this.beforeLink = listener; return () => {}; }
    onSeparateCrossAccountStatus = () => () => {};
    onSeparateCrossAccountIssue = () => () => {};
    onScopedConnectionStatus = () => () => {};
    crossAccountConnection() { return this; }
    connectAllNow(...args: unknown[]) { (this.connectNow as (...input: unknown[]) => void)(...args); }
  }
  return { Client, clients: [] as Client[] };
});
vi.mock('@cindy/device-link', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/device-link')>(),
  RoutedDeviceLinkClient: class extends transport.Client {
    constructor() { super(); transport.clients.push(this); }
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let context: DeviceLinkContextValue;
let aliasReads: Array<(alias: string | null) => void>;
let container: HTMLDivElement;
const sessions = [{ id: 'one', title: 'unchanged task', workingDir: '/repo/app', deviceLinkDeviceId: 'host',
  workspaceKind: 'project' as const, status: 'active' as const, agentKind: 'cc' as const, model: 'model',
  createdAt: '2026-10-23T00:00:00.000Z', updatedAt: '2026-10-23T00:00:00.000Z' }];
function Probe() {
  context = useDeviceLink();
  const projectAliases = useRemoteProjectAliases();
  return createElement('div', null, buildMobileHomePresentation({ sessions, projectAliases }).projects[0]?.title);
}
const currentAlias = () => remoteProjectAliasesSnapshot().get('host')?.aliases[0]?.alias;

beforeEach(async () => {
  auth.accountGeneration += 1;
  appState.state = 'active';
  transport.clients.length = 0;
  aliasReads = [];
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root.render(createElement(DeviceLinkProvider, null, createElement(Probe))));
  transport.clients[0].invoke.mockImplementation(async (_deviceId, request) => {
    if (request.channel !== PROJECT_ALIASES_GET_CHANNEL) return { ok: true, result: [] };
    return new Promise<InvokeResultPayload>((resolve) => {
      aliasReads.push((alias) => resolve({ ok: true, result: {
        aliases: alias === null ? [] : [{ projectKey: 'local:/repo/app', alias }],
        platform: 'darwin',
        ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 1 },
      } }));
    });
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    for (const resolve of aliasReads) resolve('finished after unmount');
  });
});

describe('project aliases follow the Provider sessions subscription lifetime', () => {
  it('updates a mounted project heading on host rename and removal notifications', async () => {
    await act(async () => context.subscribe('home', 'host', ['sessions']));
    expect(container.textContent).toBe('app');
    await act(async () => aliasReads[0]('电脑改后的项目名'));
    expect(container.textContent).toBe('电脑改后的项目名');
    await act(async () => transport.clients[0].frame({
      kind: 'push', src: 'host', dst: 'controller',
      payload: { channel: PROJECT_ALIASES_CHANGED_CHANNEL, payload: {},
        ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 1 } },
    } as Envelope));
    expect(aliasReads).toHaveLength(2);
    await act(async () => aliasReads[1](null));
    expect(container.textContent).toBe('app');
    expect(sessions[0].title).toBe('unchanged task');
  });

  it('keeps the home alias read alive when another owner releases its individual session stream', async () => {
    await act(async () => {
      await context.subscribe('home', 'host', ['sessions']);
      await context.subscribe('conversation', 'host', ['sessions', 'session:task']);
    });
    expect(aliasReads).toHaveLength(1);
    await act(async () => context.unsubscribe('conversation', 'host', ['sessions', 'session:task']));
    await act(async () => aliasReads[0]('仍属于首页的项目名'));
    expect(currentAlias()).toBe('仍属于首页的项目名');
  });

  it('starts a new read after the last owner leaves and immediately returns, fencing the old response', async () => {
    await act(async () => context.subscribe('home', 'host', ['sessions']));
    expect(aliasReads).toHaveLength(1);
    await act(async () => {
      await context.unsubscribe('home', 'host', ['sessions']);
      await context.subscribe('home', 'host', ['sessions']);
    });
    expect(aliasReads).toHaveLength(2);
    await act(async () => aliasReads[1]('重新进入后的项目名'));
    expect(currentAlias()).toBe('重新进入后的项目名');
    await act(async () => aliasReads[0]('离开前的旧项目名'));
    expect(currentAlias()).toBe('重新进入后的项目名');
  });

  it('refreshes a sessions-only page after a short background stay without waiting for its old read', async () => {
    await act(async () => context.subscribe('home', 'host', ['sessions']));
    expect(aliasReads).toHaveLength(1);
    await act(async () => {
      appState.state = 'background'; appState.change('background');
      appState.state = 'active'; appState.change('active');
    });
    await vi.waitFor(() => expect(aliasReads).toHaveLength(2));
    await act(async () => aliasReads[1]('回到前台后的项目名'));
    expect(currentAlias()).toBe('回到前台后的项目名');
    await act(async () => aliasReads[0]('后台迟到项目名'));
    expect(currentAlias()).toBe('回到前台后的项目名');
    expect(transport.clients[0].stop).not.toHaveBeenCalled();
  });
});

it('asks the plugin-engine catalogue for a re-read after an iOS background → inactive → active resume', async () => {
  act(() => { setCachedPluginEngines('resume-device', [], true); });
  expect(hasSettledPluginEngineCatalogue('resume-device')).toBe(true);
  await act(async () => {
    appState.state = 'background'; appState.change('background');
    appState.state = 'inactive'; appState.change('inactive');
    appState.state = 'active'; appState.change('active');
  });
  expect(hasSettledPluginEngineCatalogue('resume-device')).toBe(false);
});

it('asks local and controlled plugin-engine catalogues for a re-read when the unresponsive breaker closes', async () => {
  act(() => {
    setCachedPluginEngines('breaker-device', [], true);
    setCachedControlledPluginEngines('breaker-device', 'breaker-source', [], true);
  });
  expect(hasSettledPluginEngineCatalogue('breaker-device')).toBe(true);
  expect(hasSettledControlledPluginEngineCatalogue('breaker-device', 'breaker-source')).toBe(true);
  await act(async () => {
    unresponsiveDevicesStore.markUnresponsive('breaker-device');
    unresponsiveDevicesStore.clearUnresponsive('breaker-device');
  });
  expect(hasSettledPluginEngineCatalogue('breaker-device')).toBe(false);
  expect(hasSettledControlledPluginEngineCatalogue('breaker-device', 'breaker-source')).toBe(false);
});

it('invalidates local and controlled plugin-engine catalogues when task-host presence recovers', async () => {
  const client = transport.clients[0]!;
  act(() => {
    setCachedPluginEngines('presence-device', [], true);
    setCachedControlledPluginEngines('presence-device', 'presence-source', [], true);
  });
  expect(hasSettledPluginEngineCatalogue('presence-device')).toBe(true);
  expect(hasSettledControlledPluginEngineCatalogue('presence-device', 'presence-source')).toBe(true);
  await act(async () => {
    client.presenceChanged({ deviceId: 'presence-device', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: false, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
    client.presenceChanged({ deviceId: 'presence-device', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: true, remoteControlEnabled: true, busy: false, lastSeenAt: 2 });
  });
  expect(hasSettledPluginEngineCatalogue('presence-device')).toBe(false);
  expect(hasSettledControlledPluginEngineCatalogue('presence-device', 'presence-source')).toBe(false);
});

it('invalidates plugin-engine catalogues when an inbound frame restores presence', async () => {
  const client = transport.clients[0]!;
  act(() => {
    setCachedPluginEngines('frame-device', [], true);
    setCachedControlledPluginEngines('frame-device', 'frame-source', [], true);
  });
  await act(async () => {
    client.presenceChanged({ deviceId: 'frame-device', deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: false, remoteControlEnabled: true, busy: false, lastSeenAt: 1 });
  });
  expect(hasSettledPluginEngineCatalogue('frame-device')).toBe(true);
  expect(hasSettledControlledPluginEngineCatalogue('frame-device', 'frame-source')).toBe(true);
  await act(async () => { client.beforeLink('frame-device'); });
  expect(hasSettledPluginEngineCatalogue('frame-device')).toBe(false);
  expect(hasSettledControlledPluginEngineCatalogue('frame-device', 'frame-source')).toBe(false);
});

it('invalidates controlled plugin-engine catalogues when a model-catalog push reports share recovery', async () => {
  const client = transport.clients[0]!;
  act(() => {
    setCachedControlledPluginEngines('catalog-device', 'share:catalog-share', [], true);
  });
  expect(hasSettledControlledPluginEngineCatalogue('catalog-device', 'share:catalog-share')).toBe(true);
  await act(async () => client.frame({
    kind: 'push', src: 'catalog-device', dst: 'controller',
    payload: { channel: 'maker:model-catalog:changed', payload: {} },
  } as Envelope));
  expect(hasSettledControlledPluginEngineCatalogue('catalog-device', 'share:catalog-share')).toBe(false);
});

it('does not reread settled aliases when 20 conversation owners reuse an acknowledged sessions stream', async () => {
  await act(async () => context.subscribe('home', 'host', ['sessions']));
  await act(async () => aliasReads[0]('Current project'));
  for (let n = 0; n < 20; n++) {
    await act(async () => context.subscribe(`chat-${n}`, 'host', ['sessions', `session:task-${n}`]));
    await act(async () => context.unsubscribe(`chat-${n}`, 'host', ['sessions', `session:task-${n}`]));
  }
  expect(aliasReads).toHaveLength(1);
  expect(currentAlias()).toBe('Current project');
});

it('reuses settled aliases across consecutive sessions:list invokes until host notifies a change', async () => {
  await act(async () => context.subscribe('home', 'host', ['sessions']));
  expect(aliasReads).toHaveLength(1);
  await act(async () => aliasReads[0]('Cached alias'));
  await act(async () => {
    await context.invoke('host', 'local-db:sessions:list', [200, 'active', { includePinned: true, fresh: true }]);
    await context.invoke('host', 'local-db:sessions:list', [200, 'archived', { includePinned: true, fresh: true }]);
  });
  expect(aliasReads).toHaveLength(1);
  await act(async () => transport.clients[0].frame({
    kind: 'push', src: 'host', dst: 'controller',
    payload: {
      channel: PROJECT_ALIASES_CHANGED_CHANNEL, payload: {},
      ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 1 },
    },
  } as Envelope));
  expect(aliasReads).toHaveLength(2);
  await act(async () => aliasReads[1]('Updated alias'));
  expect(currentAlias()).toBe('Updated alias');
});

it('routes same-account PR status and refs pushes and rejects scoped or mismatched-owner pushes', async () => {
  prStoreTesting.reset();
  try {
    const scope = String(auth.accountGeneration);
    const baseKey = homeSessionPrCacheKey(scope, 'host', 'sess-1');
    const stripKey = `${baseKey}:strip`;
    const openStatus = {
      ok: true as const,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 136,
      status: 'open' as const,
      title: 'Fix sync',
      htmlUrl: 'https://github.com/makecindy/cindy/pull/136',
      branch: 'fix/sync',
      unresolvedCount: 1,
      observedAt: 1000,
    };
    const mergedStatus = { ...openStatus, status: 'merged' as const, unresolvedCount: 0, observedAt: 2000 };

    refreshHomeSessionPr(
      stripKey,
      () => Promise.resolve({
        ref: {
          id: 'pr-136',
          sessionId: 'sess-1',
          owner: 'makecindy',
          repo: 'cindy',
          prNumber: 136,
          url: openStatus.htmlUrl,
          firstSeenAt: 1,
          lastSeenAt: 1,
        },
        status: openStatus,
        additional: [],
      }),
      { now: 0, refreshKey: 'v1', reuseTaskStatuses: false },
    );
    for (let i = 0; i < 4; i += 1) await Promise.resolve();

    const invalidated = vi.fn();
    const unsub = subscribeHomeSessionPrInvalidation(stripKey, invalidated);

    routeFrame(
      {
        kind: 'push',
        src: 'host',
        dst: 'controller',
        payload: {
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: mergedStatus,
          ownerStamp: { dataOwnerId: 'other-account', ownerGeneration: 1 },
        },
      } as Envelope,
      { accountGeneration: auth.accountGeneration, currentDataOwnerId: 'test-account' },
    );
    routeFrame(
      {
        kind: 'push',
        src: 'st:shared:member:peer',
        dst: 'controller',
        payload: {
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: mergedStatus,
          ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 1 },
        },
      } as Envelope,
      { accountGeneration: auth.accountGeneration, currentDataOwnerId: 'test-account' },
    );
    routeFrame(
      {
        kind: 'push',
        src: 'host',
        dst: 'controller',
        payload: { channel: PR_STATUS_CHANGED_CHANNEL, payload: mergedStatus },
      } as Envelope,
      { accountGeneration: auth.accountGeneration, currentDataOwnerId: 'test-account' },
    );
    expect(readHomeSessionPr(stripKey)?.status).toEqual(openStatus);

    await act(async () => transport.clients[0].frame({
      kind: 'push',
      src: 'host',
      dst: 'controller',
      payload: {
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: mergedStatus,
        ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 2 },
      },
    } as Envelope));
    expect(readHomeSessionPr(stripKey)?.status).toEqual(mergedStatus);

    await act(async () => transport.clients[0].frame({
      kind: 'push',
      src: 'host',
      dst: 'controller',
      payload: {
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 'sess-1' },
        ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 1 },
      },
    } as Envelope));
    expect(invalidated).toHaveBeenCalledTimes(0);

    await act(async () => transport.clients[0].frame({
      kind: 'push',
      src: 'host',
      dst: 'controller',
      payload: {
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 'sess-1' },
        ownerStamp: { dataOwnerId: 'test-account', ownerGeneration: 2 },
      },
    } as Envelope));
    expect(invalidated).toHaveBeenCalledTimes(1);
    unsub();
  } finally {
    prStoreTesting.reset();
  }
});

it('announces a task renamed, pinned or archived on its computer and stays quiet for other task changes', () => {
  const changed = vi.fn();
  const unsubscribe = subscribeRemoteBotChanges(changed);
  const patched = (patch: Record<string, unknown>) => routeFrame({
    kind: 'push', src: 'host', dst: 'controller',
    payload: { channel: 'local-db:sessions:patched', payload: { sessionId: 'topic', patch } },
  } as Envelope, { accountGeneration: auth.accountGeneration, currentDataOwnerId: 'test-account' });
  patched({ snoozedUntil: null });
  expect(changed).not.toHaveBeenCalled();
  const announced = [{ title: 'Travel budget' }, { pinnedAt: '2026-01-01T00:00:00.000Z' }, { pinnedAt: null }, { status: 'archived' }];
  announced.forEach(patched);
  expect(changed.mock.calls).toEqual(announced.map((patch) =>
    ['host', 'local-db:sessions:patched', { sessionId: 'topic', patch }]));
  unsubscribe();
});
