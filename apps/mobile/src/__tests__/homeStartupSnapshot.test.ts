// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isBlockingConnectionIssue, isOptimisticConnectionError } from '@/components/connectionBannerVisibility';
import { discoverRemoteHomeCollections, planRemoteHomeCollectionDiscovery, remoteResourceDiscoveryTargets } from '@/device-link/remoteResources';
import { getEffectiveAppState, getSceneAppState, RECONCILED_WATCHDOG_INTERVAL_MS, reconcileForegroundStateFromNative, resetAppForegroundStateForTests, subscribeAppForegroundState, subscribeSceneAppState } from '@/platform/appForegroundState';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import * as routing from '@/device-link/selfHostedRelayRouting';
import { observeDirectoryBudgetExpiry, toDeviceListItems } from '@/device-link/devices';
import * as presence from '@/device-link/presenceDevices';
import { runIndependentSnapshotReads } from '@/device-link/sessionSnapshotSingleFlight';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import * as sync from '@/session/homeDeviceSync';
import { HomeDeviceRosterPublisher } from '@/session/homeDeviceRosterPublisher';
import i18n from '@/i18n';
import { collectHomeListSnapshot, HOME_SCHEDULE_INDEX_KEY } from '@/session/homeListSnapshot';
import { applyHomeContentFilters } from '@/session/homeContentFilters';
import { EMPTY_HOME_PRIORITY_CONTEXT } from '@/session/homeListPriority';
import { buildHomeSections, buildInboxHomeSections } from '@/session/homeSections';
import { getHomeViewSession } from '@/session/homeViewSession';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import * as cache from '@/session/mobileHomeListCache';
import { startBoundedStartupRead } from '@/session/mobileHomeStartup';
import { buildInitialTeammateTaskSessions, readTeammateTasks } from '@/session/readTeammateTasks';
import { remoteSessionStore, sessionPendingWrites } from '@/session/remoteSessionStore';
import { restoreSessionScheduleIndexEntries } from '@/session/scheduleIndex';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import { firstRemoteTaskPage } from '@/session/remoteTaskPages';
import type { RemoteSession } from '@/session/types';
import { useOfflineInboxReplayNotice } from '@/session/useOfflineInboxReplayNotice';

const nativeScene = vi.hoisted(() => ({ state: 'foregroundActive' }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'background', addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
  ? { getForegroundState: async () => ({ appState: 'active', windowSceneState: nativeScene.state }) } : null }));

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
  setItem: async (key: string, value: string) => { disk.set(key, value); },
  removeItem: async (key: string) => { disk.delete(key); },
  getAllKeys: async () => [...disk.keys()],
  multiRemove: async () => { disk.clear(); },
} }));

const source = ts.createSourceFile('HomeSurface.tsx', readFileSync('src/session/HomeSurface.tsx', 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const layoutSource = readFileSync('app/_layout.tsx', 'utf8');
const callbacks = new Map<string, string>();
function collect(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)
    && ['hydrateDeviceSessionsOnce', 'hydrateDeviceSessions', 'loadHome', 'startSilentHomeSync', 'commitDisplayOrder'].includes(node.name.getText(source))) {
    callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source));
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0].getText(source).includes('getCachedHomeListState(homeCacheUserId')) {
    callbacks.set('startup', node.arguments[0].getText(source));
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'markDeviceViewsOffline') {
    callbacks.set(node.name.text, node.getText(source));
  }
  ts.forEachChild(node, collect);
}
collect(source);
const code = ts.transpileModule([...callbacks].map(([name, value]) => `const ${name} = ${value};`).join('\n') +
  '\nreturn { startup, loadHome, startSilentHomeSync, commitDisplayOrder };', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

it('prefetches Home with the active account and relay directory scope', () => {
  expect(layoutSource).toMatch(/prefetchCachedHomeListState\(auth\.user\.id,\s*scopeKey\)/);
  expect(layoutSource).toContain('getHomeDeviceDirectoryScopeKey(owner.accountKey)');
});

const user = 'test-owner';
let key = '';
const row = (id: string, deviceId: string) => ({
  id, title: id, userId: user, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: deviceId, status: 'active',
  workingDir: '', workspaceKind: 'dialogue', model: 'test', agentKind: 'cc',
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
} as RemoteSession);
const ref = <T>(current: T) => ({ current });
type ScheduleIndex = Map<string, RemoteSessionScheduleInfo>;
const readScheduleIndex = () => getHomeViewSession().read<ScheduleIndex>(HOME_SCHEDULE_INDEX_KEY, () => new Map());
const noop = () => {};
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const ACTIVE_NONE = { format: 'active-sessions-v2', sessions: [] };

async function boot(
  preferencesReady = true,
  saved: Partial<cache.HomeListSnapshot> = {},
  options: { useRealReadTeammateTasks?: boolean; rosterVersion?: number } = {},
) {
  vi.useFakeTimers();
  const read = Promise.withResolvers<string | null>();
  const list = Promise.withResolvers<RemoteSession[]>();
  setMobileAuthOwner(user);
  const homeDeviceDirectoryScopeKey = cache.getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
  key = cache.__testing.storageKeyForUser(user, homeDeviceDirectoryScopeKey);
  await cache.cacheHomeListSnapshot(user, saved.sessions ?? [row('old-a', 'a'), row('old-b', 'b')], homeDeviceDirectoryScopeKey, saved);
  const snapshot = JSON.parse(disk.get(key)!);
  snapshot.displayOrder = { scope: 'cached', keys: ['old-b', 'old-a'] };
  for (const device of snapshot.devices) device.projectAliases = {
    platform: 'darwin', aliases: [{ projectKey: 'local:/test', alias: 'Cached name' }],
  };
  const original = JSON.stringify(snapshot);
  vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => read.promise);
  cache.prefetchCachedHomeListState(user, homeDeviceDirectoryScopeKey);
  const devices = ['a', 'b'].map(deviceId => ({ deviceId, name: deviceId, online: deviceId === 'a',
    isSelf: false, platform: 'darwin', remoteControlEnabled: true, busy: false }));
  const directory: { devices: typeof devices; accountDirectory: boolean; partial: boolean; stale: boolean; encryptedOnly?: boolean } =
    { devices, accountDirectory: true, partial: false, stale: false };
  const revokedDevices = new Set<string>();
  const agentNetEncrypted = ref(false);
  const owner = ref(1);
  const route = ref(1);
  vi.spyOn(routing, 'getSelfHostedRelayRouteGeneration').mockImplementation(() => route.current);
  const rosterVersionRef = ref(options.rosterVersion ?? 0);
  const directoryBudgetRef = ref({ expired: false, wallUntil: Infinity, monoUntil: Infinity });
  const readDeviceList = vi.fn(async () => directory);
  const historyQuery = Promise.withResolvers<{ ok: boolean; sessions: RemoteSession[] }>();
  const invoke = vi.fn(async (_device: string, method: string) =>
    method === 'local-db:sessions:list'
      ? list.promise
      : method === 'maker:list-active'
        ? ACTIVE_NONE
        : method === 'local-db:history:query'
          ? historyQuery.promise
          : null);
  const setCompleteRosterRoute = vi.fn();
  const setDisplayOrderSeed = vi.fn();
  const hydrateRemoteProjectAliases = vi.fn();
  const loadHomeRef = ref<() => void>(noop);
  const bindings = {
    ...presence, ...sync, ...cache, remoteSessionStore, startBoundedStartupRead, withTransientRemoteRetry,
    runIndependentSnapshotReads, toDeviceListItems, observeDirectoryBudgetExpiry, isSharedTaskPeer,
    HOME_LIST_SUBSCRIPTION_OWNER: 'home', HOME_DEVICE_HYDRATE_CONCURRENCY: 2, LIST_LIMIT: 200,
    homeCacheUserId: user, homeDeviceDirectoryScopeKey, homeRelayRouteGeneration: route.current,
    accountGeneration: 1, homeAccountGenerationRef: owner,
    getMobileAuthOwner, isMobileAuthOwnerCurrent, firstRemoteTaskPage, isOptimisticConnectionError,
    getSelfHostedRelayRouteGeneration: routing.getSelfHostedRelayRouteGeneration, getActiveSelfHostedRelay: routing.getActiveSelfHostedRelay, rosterVersionRef, directoryBudgetRef,
    mobileAgentNetRequiresEncryption: () => agentNetEncrypted.current,
    deviceIdentityCacheReady: true, homeViewPreferencesHydrated: preferencesReady, homeListCacheHydrated: false, yielding: false,
    screenFocusedRef: ref(true), devicesRef: ref([]), deviceRosterStateRef: ref(options.rosterVersion ? 'cleared' : 'none'),
    homeDeviceRosterPublisher: new HomeDeviceRosterPublisher(), selectedDeviceIdRef: ref(null),
    lastCompleteCacheDirectoryRef: ref(null), homeCacheDirectoryRef: ref('waiting'), pendingHomeCacheRestoreRef: ref(null), lastSyncedAtRef: ref(null),
    homeFullReloadOnFocusRef: ref(null), syncInFlightRef: ref(null), syncQueuedRef: ref(null), silentHomeSyncThisTickRef: ref(null), loadHomeRef,
    presenceFreshnessRef: ref(presence.createPresenceFreshnessTracker()), revokedDevices,
    revokedDevicesStore: { getSnapshot: () => revokedDevices }, readDeviceList, invoke,
    reconcileDeviceViews: (devices: unknown) => ({ devices }), clearDirectoryBudget: noop,
    homeSyncGenerationByDeviceRef: ref(new Map([['a', 1], ['b', 1]])), isCurrentHomeSyncTarget: () => true,
    requestedListFilter: 'active', homeListFilterRef: ref('active'), homeListOwnedDeviceIdsRef: ref(new Set()),
    homeHydrateInFlightByDeviceRef: ref(new Map()), homeDeviceSyncLimiterRef: ref(new sync.HomeDeviceSyncLimiter()),
    homeHydrateRerunTrackerRef: ref(sync.createHomeHydrateRerunTracker()), offlineReplayReadyDevicesRef: ref(new Map()),
    homeListFreshnessRef: ref({ capture: noop, markFresh: noop }), scheduleIndexDeferRegistryRef: ref({ schedule: noop }),
    subscribe: noop, getSubscriptionIdentity: () => 1, getColdStartScope: noop, putColdStartValue: noop, buildRecentWorkspaceOptions: noop,
    remoteProjectAliasesSnapshot: noop, buildInitialTeammateTaskSessions,
    readTeammateTasks: options.useRealReadTeammateTasks
      ? readTeammateTasks
      : async ({ sessions }: { sessions: RemoteSession[] }) => sessions,
    subscribeMobileOfflineInboxIntents: () => noop, hydrateMobileOfflineInboxIntents: async () => {},
    triggerOfflineInboxReplayForDevice: noop, clearMobileOfflineInboxIntentsForDevice: noop,
    clearMobilePendingRemoteReadsForDevice: noop, invalidateScheduleIndexForDevice: noop,
    remoteScheduleEventStore: { clearDeviceMirrorInvalidation: noop, clearDevice: noop },
    softInvalidateDeviceMirrors: (ids: string[]) => remoteSessionStore.markDevicesOffline(ids),
    invalidateOfflineScheduleIndexFailureFor: noop, reconcileHomeDeviceSyncScope: noop, markHomeScheduleIndexDirty: noop,
    requestHomeFullReload: noop, updateDeviceConnectionState: noop, setRefreshing: noop, setDevices: noop,
    setCompleteRosterRoute, setLastSyncedAt: noop, setHomeDirectoryRetryAttempt: noop, setDirectoryAuthoritative: noop,
    setCacheRestorePending: vi.fn(), setDeviceRosterState: noop, setDeviceConnectionStates: noop, setDisplayOrderSeed, hydrateRemoteProjectAliases,
    collectHomeListSnapshot, restoreSessionScheduleIndexEntries,
    setScheduleIndex: (update: (current: ScheduleIndex) => ScheduleIndex) =>
      getHomeViewSession().write(HOME_SCHEDULE_INDEX_KEY, update(readScheduleIndex())),
    setError: (value: unknown) => { if (value) throw Error(String(value)); },
    formatRemoteError: (error: unknown) => { throw error; },
    setHomeListCacheHydrated: () => { bindings.homeListCacheHydrated = true; mount().startSilentHomeSync(); },
  };
  const create = new Function(...Object.keys(bindings), code);
  const mount = () => create(...Object.values(bindings));
  const { startup, loadHome, commitDisplayOrder } = mount();
  loadHomeRef.current = loadHome;
  const cancel = startup();
  const finishPreferences = () => { bindings.homeViewPreferencesHydrated = true; mount().startSilentHomeSync(); };
  const switchAccount = () => { owner.current = bindings.accountGeneration = 2; loadHomeRef.current = mount().loadHome; };
  return { bindings, directory, agentNetEncrypted, owner, switchAccount, route, rosterVersionRef, screenFocusedRef: bindings.screenFocusedRef, directoryBudgetRef, revokedDevices, invoke, readDeviceList,
    finishPreferences, hydrateRemoteProjectAliases, commitDisplayOrder,
    setCompleteRosterRoute, setDisplayOrderSeed, cancel, loadHome, mount, yieldToBody: (yielding: boolean) => { bindings.yielding = yielding; }, deliver: () => read.resolve(original),
    finish: (rows = [row('new-a', 'a')]) => list.resolve(rows),
    finishHistory: (sessions: RemoteSession[] = []) => historyQuery.resolve({ ok: true, sessions }) };
}

function mountHomeForeground(app: Awaited<ReturnType<typeof boot>>) {
  const home = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'HomeScreenContent')!;
  const statements = home.body!.statements.map(node => node.getText(source));
  const state = statements.filter(line => /^const \[(homeAppActive|homeAppBackgrounded|homeDirectoryRetryAttempt|replayNoticeSceneActive),/.test(line));
  const notice = statements.filter(line => /^const (replayNoticeVisible|\{ report: reportReplayNotice)/.test(line));
  const effects = statements.filter(line => line.startsWith('const shouldRetryHomeDirectory =')
    || (line.startsWith('useEffect(') && /shouldRetryHomeDirectory|setHomeAppActive|setReplayNoticeSceneActive|discoverRemoteHomeCollections|updateWithHomeList\(\(\) => setInboxNow/.test(line)));
  const setRemoteHomeCollections = vi.fn();
  const setInboxNow = vi.fn();
  const setError = vi.fn();
  const manifest = vi.fn(async () => ({ protocolVersion: 1, collections: [
    { id: 'teammates', resourceKind: 'bot', placement: 'home-scope', title: 'Buddies' },
  ] }));
  const bindings = {
    ...app.bindings, useState, useEffect, useMemo, AppState, getEffectiveAppState, subscribeAppForegroundState,
    getSceneAppState, subscribeSceneAppState, useOfflineInboxReplayNotice,
    active: true, screenFocused: true, connectionEpoch: 1, network: 'available', status: 'online', connectionIssue: null,
    homeViewPreferencesHydrated: true, isBlockingConnectionIssue, isOptimisticConnectionError, formatRemoteError, setError,
    resourceCacheAccount: 1, hasSyncedOnce: false, homeCollectionsRefreshNonce: 0, i18nInstance: { language: 'en' },
    discoveryDevicesKey: 'a', discoveryDevicesRef: ref([{ ...app.directory.devices[0], canOpen: true }]),
    validatedHomeCollectionsRef: ref({ key: '', at: new Map() }), remoteHomeCollectionsRef: ref([]),
    discoverRemoteHomeCollections, planRemoteHomeCollectionDiscovery, remoteResourceDiscoveryTargets,
    cacheRemoteResourceHome: noop, setRemoteHomeCollections, setInboxNow,
    invoke: (device: string, channel: string, _args: unknown[], options?: { preSend(): void }) => {
      if (channel !== 'maker:remote-resources:manifest') return app.invoke(device, channel);
      options?.preSend();
      return manifest();
    },
  };
  const hook = ts.transpileModule(`return function useHomeForeground() {
    ${state.join('\n')}
    ${notice.join('\n')}
    const { startSilentHomeSync } = useMemo(() => { ${code} }, []);
    ${effects.join('\n')}
    return { homeAppActive, homeAppBackgrounded, replayNoticeVisible, replayNotice, reportReplayNotice };
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const useHomeForeground: () => {
    homeAppActive: boolean;
    homeAppBackgrounded: boolean;
    replayNoticeVisible: boolean;
    replayNotice: string | null;
    reportReplayNotice: ReturnType<typeof useOfflineInboxReplayNotice>['report'];
  } = new Function(...Object.keys(bindings), hook)(...Object.values(bindings));
  return { ...renderHook(useHomeForeground), manifest, setRemoteHomeCollections, setInboxNow, setError };
}

it('retries the Home directory after SYNC_TIMEOUT when iOS confirms foreground before mount', async () => {
  const app = await boot(false);
  app.deliver();
  await advance();
  expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
  app.readDeviceList.mockRejectedValueOnce(new Error('SYNC_TIMEOUT'));
  const home = mountHomeForeground(app);
  await act(async () => { await advance(); });
  expect(home.setError).toHaveBeenCalledWith('SYNC_TIMEOUT');
  await act(async () => { await advance(14_999); });
  expect(app.readDeviceList).toHaveBeenCalledOnce();
  await act(async () => { await advance(1); });
  expect(app.readDeviceList).toHaveBeenCalledTimes(2);
  expect(home.result.current).toMatchObject({ homeAppActive: true, homeAppBackgrounded: false });
  app.finish();
  await act(async () => { await advance(); });
  await checkRows(['new-a', 'old-b']);
});

it('resumes Home sync and remote discovery when iOS confirms foreground after mount', async () => {
  const app = await boot(false);
  app.deliver();
  await advance();
  app.finish();
  const home = mountHomeForeground(app);
  await act(async () => { await advance(); });
  expect(app.readDeviceList).toHaveBeenCalledOnce();
  expect(home.manifest).not.toHaveBeenCalled();
  await act(async () => {
    expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
    await advance();
  });
  expect(home.manifest).toHaveBeenCalledOnce();
  expect(home.setRemoteHomeCollections).toHaveBeenCalledWith([expect.objectContaining({ id: 'teammates' })]);
  act(() => { remoteSessionStore.flushHomeList(); });
  expect(home.setInboxNow).toHaveBeenCalledOnce();
  expect(app.readDeviceList).toHaveBeenCalledTimes(2);
  expect(home.result.current).toMatchObject({ homeAppActive: true, homeAppBackgrounded: false });
});

it('keeps an inbox replay notice while the iOS scene is covered after foreground reconciliation', async () => {
  const app = await boot(false);
  app.deliver();
  app.finish();
  expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
  const home = mountHomeForeground(app);
  const message = i18n.t('devices.list.menu.inbox.offlineCompleteRejectedDirty', { title: 'Review' });
  act(() => home.result.current.reportReplayNotice({ deviceId: 'a', sessionId: 'old-a', sessionTitle: 'Review' }, 'dirty-worktree'));
  expect(home.result.current).toMatchObject({ replayNoticeVisible: true, replayNotice: message });

  nativeScene.state = 'foregroundInactive';
  await act(async () => { await advance(RECONCILED_WATCHDOG_INTERVAL_MS); });
  expect(home.result.current).toMatchObject({ homeAppActive: true, replayNoticeVisible: false });
  await act(async () => { await advance(RECONCILED_WATCHDOG_INTERVAL_MS); });
  expect(home.result.current.replayNotice).toBe(message);

  nativeScene.state = 'foregroundActive';
  await act(async () => { await advance(RECONCILED_WATCHDOG_INTERVAL_MS); });
  expect(home.result.current).toMatchObject({ replayNoticeVisible: true, replayNotice: message });
  await act(async () => { await advance(5999); });
  expect(home.result.current.replayNotice).toBe(message);
  await act(async () => { await advance(1); });
  expect(home.result.current.replayNotice).toBeNull();
});

it('reconciles a relay deletion marker against the active relay directory', async () => {
  const relay = {
    relayId: 'relay-home-marker',
    name: 'Relay Home Marker',
    baseUrl: 'https://relay-home-marker.example.invalid',
    credential: null,
    signing: null,
  };
  routing.setActiveSelfHostedRelay(relay);
  try {
    const app = await boot();
    const scope = cache.getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
    await cache.removeDeletedHomeDevice(user, 'a', scope);
    expect(cache.getHomeDeviceDeletions(scope).has('a')).toBe(true);
    app.directory.accountDirectory = false;
    app.directory.encryptedOnly = false;
    app.agentNetEncrypted.current = false;
    app.deliver();
    await advance();
    app.finish();
    await advance();
    expect(app.setCompleteRosterRoute).toHaveBeenCalledWith(app.route.current);
    expect(cache.getHomeDeviceDeletions(scope).has('a')).toBe(false);
  } finally {
    routing.setActiveSelfHostedRelay(null);
  }
});

it.each([
  { label: 'encryptedOnly response', encryptedOnly: true, requiresEncryption: false },
  { label: 'encryption-required mode', encryptedOnly: false, requiresEncryption: true },
])('keeps a relay deletion marker while the relay directory is encrypted ($label)', async ({ encryptedOnly, requiresEncryption }) => {
  const relay = {
    relayId: `relay-home-marker-${requiresEncryption ? 'mode' : 'response'}`,
    name: 'Relay Home Marker Encrypted',
    baseUrl: `https://relay-home-marker-${requiresEncryption ? 'mode' : 'response'}.example.invalid`,
    credential: null,
    signing: null,
  };
  routing.setActiveSelfHostedRelay(relay);
  try {
    const app = await boot();
    const scope = cache.getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
    await cache.removeDeletedHomeDevice(user, 'a', scope);
    expect(cache.getHomeDeviceDeletions(scope).has('a')).toBe(true);
    app.directory.accountDirectory = false;
    app.directory.encryptedOnly = encryptedOnly;
    app.agentNetEncrypted.current = requiresEncryption;
    app.deliver();
    await advance();
    app.finish();
    await advance();
    expect(cache.getHomeDeviceDeletions(scope).has('a')).toBe(true);
  } finally {
    routing.setActiveSelfHostedRelay(null);
  }
});

afterEach(async () => {
  cleanup();
  resetAppForegroundStateForTests();
  nativeScene.state = 'foregroundActive';
  await cache.clearCachedHomeListSnapshot();
  remoteSessionStore.clear();
  setMobileAuthOwner(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function checkRows(ids: string[]) {
  expect(remoteSessionStore.getSessions().map(s => s.id).sort()).toEqual(ids);
  const home = buildMobileHomePresentation({ sessions: remoteSessionStore.getHomeSessions() });
  expect(buildHomeSections(home, false, false).flatMap(section => section.data.flatMap(
    row => row.kind === 'session' ? [row.item.session.id] : [],
  )).sort()).toEqual(ids);
  await advance(1200);
  const saved = (devices: cache.CachedHomeDeviceSnapshot[]) => devices.flatMap(d => d.sessions.map(s => s.id)).sort();
  expect(saved(JSON.parse(disk.get(key)!).devices)).toEqual(ids);
  expect(saved((await cache.getCachedHomeListState(
    user,
    cache.getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey),
  )).devices)).toEqual(ids);
}

it.each([1, 1999])('seeds the display order before syncing a cleared roster at %i ms', async ms => {
  const app = await boot(true, {}, { rosterVersion: 1 });
  await advance(ms);
  app.deliver();
  await advance();
  expect(app.setDisplayOrderSeed).toHaveBeenCalledWith({ scope: 'cached', keys: ['old-b', 'old-a'] });
  expect(app.setDisplayOrderSeed.mock.invocationCallOrder[0]).toBeLessThan(app.readDeviceList.mock.invocationCallOrder[0]);
  expect(remoteSessionStore.getSessions()).toEqual([]);
  app.finish();
  await advance();
  await checkRows(['new-a', 'old-b']);
  expect(app.setDisplayOrderSeed).toHaveBeenCalledTimes(1);
});

it.each(['partial', 'stale', 'non-account'])('uses the first complete directory after a queued retry of a %s sync', async reason => {
  const app = await boot(true, {}, { rosterVersion: 1 });
  const first = Promise.withResolvers<typeof app.directory>();
  app.readDeviceList.mockReturnValueOnce(first.promise);
  app.deliver();
  await advance();
  void app.loadHome();
  first.resolve({ ...app.directory, partial: reason === 'partial', stale: reason === 'stale', accountDirectory: reason !== 'non-account' });
  app.finish();
  await advance();
  expect(app.readDeviceList).toHaveBeenCalledTimes(2);
  await checkRows(['new-a', 'old-b']);
});

it('retains a staged snapshot when the retry starts after a partial sync finishes', async () => {
  const app = await boot(true, {}, { rosterVersion: 1 });
  app.readDeviceList.mockResolvedValueOnce({ ...app.directory, partial: true });
  app.deliver();
  app.finish();
  await advance();
  expect(app.bindings.syncInFlightRef.current).toBeNull();
  expect(app.bindings.setCacheRestorePending).toHaveBeenLastCalledWith(true);
  await cache.flushHomeListSnapshotPersist();
  await advance(1200);
  expect(JSON.parse(disk.get(key)!).devices.map((device: { deviceId: string }) => device.deviceId)).toEqual(['a', 'b']);
  await app.loadHome();
  await advance();
  expect(app.bindings.setCacheRestorePending).toHaveBeenLastCalledWith(false);
  await checkRows(['new-a', 'old-b']);
});

it.each(['encrypted', 'relay'])('releases staged ordering without hydrating a %s directory', async mode => {
  if (mode === 'relay') routing.setActiveSelfHostedRelay({
    relayId: 'test', name: 'test', baseUrl: 'https://test.invalid', credential: null, signing: null,
  });
  try {
    const app = await boot(true, {}, { rosterVersion: 1 });
    app.directory.accountDirectory = false;
    app.directory.encryptedOnly = mode === 'encrypted';
    app.deliver();
    app.finish();
    await advance();
    expect(app.bindings.setCacheRestorePending).toHaveBeenLastCalledWith(false);
    expect(app.bindings.pendingHomeCacheRestoreRef.current).toBeNull();
    await checkRows(['new-a']);
  } finally {
    if (mode === 'relay') routing.setActiveSelfHostedRelay(null);
  }
});

it('lets a queued complete directory restore the snapshot after a failed initial read', async () => {
  const app = await boot(false, {}, { rosterVersion: 1 });
  app.deliver();
  await advance();
  const setError = vi.fn();
  Object.assign(app.bindings, { formatRemoteError, setError });
  const { loadHome } = app.mount();
  const first = Promise.withResolvers<typeof app.directory>();
  app.readDeviceList.mockReturnValueOnce(first.promise);
  void loadHome();
  void loadHome();
  first.reject(new Error('SYNC_TIMEOUT'));
  app.finish();
  await advance();
  expect(setError).toHaveBeenCalledWith('SYNC_TIMEOUT');
  expect(app.readDeviceList).toHaveBeenCalledTimes(2);
  await checkRows(['new-a', 'old-b']);
});

it('retains a prior complete exclusion across an intervening partial directory', async () => {
  const app = await boot(true, {}, { rosterVersion: 1 });
  app.readDeviceList.mockResolvedValueOnce({ ...app.directory, devices: [app.directory.devices[0]] })
    .mockImplementationOnce(async () => {
      void app.loadHome();
      return { ...app.directory, partial: true };
    });
  app.deliver();
  await advance();
  void app.loadHome();
  app.finish();
  await advance();
  expect(app.readDeviceList).toHaveBeenCalledTimes(3);
  await checkRows(['new-a']);
  expect(app.hydrateRemoteProjectAliases).not.toHaveBeenCalled();
});

it.each(['removed', 'disabled'])('keeps an earlier directory exclusion across a queued sync (%s)', async reason => {
  const app = await boot(true, {}, { rosterVersion: 1 });
  const [a, b] = app.directory.devices;
  app.directory.devices = reason === 'removed' ? [a] : [a, { ...b, online: true, remoteControlEnabled: false }];
  app.deliver();
  await advance();
  void app.loadHome();
  app.directory.devices = [a, b];
  app.finish();
  await advance();
  expect(app.readDeviceList).toHaveBeenCalledTimes(2);
  await checkRows(['new-a']);
  expect(app.hydrateRemoteProjectAliases).not.toHaveBeenCalled();
});

it.each(['early', 'during', 'after', 'persisted', 'queued', 'preferences'])('restores only unrefreshed Home rows (%s)', async timing => {
  const app = await boot(timing !== 'preferences');
  await advance(1999);
  expect(app.readDeviceList).not.toHaveBeenCalled();
  if (timing === 'early') app.deliver();
  await advance(1);
  if (timing === 'preferences') {
    app.deliver();
    await advance();
    expect(remoteSessionStore.getSessions()).toEqual([]);
    app.finishPreferences();
    await advance();
  }
  expect(app.invoke).toHaveBeenCalledWith('a', 'local-db:sessions:list', expect.anything());
  if (timing === 'queued') void app.loadHome();
  await advance(1);
  if (timing === 'during' || timing === 'queued') app.deliver();
  await advance();
  app.finish();
  await advance();
  if (timing === 'persisted') {
    await advance(1200);
    expect(disk.get(key)).not.toContain('old-b');
  }
  if (timing === 'after' || timing === 'persisted') app.deliver();
  await advance();
  if (timing === 'queued') expect(app.readDeviceList).toHaveBeenCalledTimes(2);
  await checkRows(['new-a', 'old-b']);
  if (timing === 'early') expect(app.setDisplayOrderSeed).toHaveBeenCalledWith(expect.objectContaining({ scope: 'cached' }));
  else {
    expect(app.setDisplayOrderSeed).not.toHaveBeenCalledWith(expect.any(Object));
    expect(app.hydrateRemoteProjectAliases.mock.calls.map(call => call[1])).toEqual(['b']);
  }
});

it('reads each computer once when focus and mount ask together, and again for a change during that read', async () => {
  const app = await boot();
  app.deliver();
  await advance();
  app.finish();
  await advance();
  const lists = () => app.invoke.mock.calls.filter(([, method]) => method === 'local-db:sessions:list').length;
  const before = { directory: app.readDeviceList.mock.calls.length, lists: lists() };
  const { startSilentHomeSync } = app.mount();
  startSilentHomeSync();
  startSilentHomeSync();
  await advance();
  expect(app.readDeviceList).toHaveBeenCalledTimes(before.directory + 1);
  expect(lists()).toBe(before.lists + 1);

  const again = Promise.withResolvers<typeof app.directory>();
  app.readDeviceList.mockImplementationOnce(() => again.promise);
  startSilentHomeSync();
  await advance();
  startSilentHomeSync();
  again.resolve(app.directory);
  await advance();
  expect(app.readDeviceList).toHaveBeenCalledTimes(before.directory + 3);
  expect(lists()).toBe(before.lists + 3);
});

it.each([
  ['fills the list in once the network is back', 1],
  ['stops after one more try while the network stays down', Infinity],
])('reads again by itself when the first answer was only the saved computer list, and %s', async (_name, staleReads) => {
  const app = await boot();
  app.deliver();
  await advance();
  app.finish([row('old-a', 'a')]);
  await advance();
  const before = app.readDeviceList.mock.calls.length;
  const saved = { ...app.directory, stale: true, accountDirectory: false };
  const current = { ...app.directory, devices: app.directory.devices.map(device => ({ ...device, online: true })) };
  app.readDeviceList.mockImplementation(async () => app.readDeviceList.mock.calls.length - before <= staleReads ? saved : current);
  app.invoke.mockImplementation(async (device: string, method: string) =>
    method === 'local-db:sessions:list' ? [row(`new-${device}`, device)] : method === 'maker:list-active' ? ACTIVE_NONE : null);
  const { startSilentHomeSync } = app.mount();
  startSilentHomeSync();
  startSilentHomeSync();
  await advance(60_000);
  expect(app.readDeviceList).toHaveBeenCalledTimes(before + 2);
  expect(remoteSessionStore.getSessions().some(session => session.id === 'new-b')).toBe(staleReads === 1);
});

it.each(['idle', 'reading'])('reads no more than asked when one request gets the saved computer list (%s)', async (when) => {
  const app = await boot();
  app.deliver();
  await advance();
  app.finish();
  await advance();
  const before = app.readDeviceList.mock.calls.length;
  const saved = { ...app.directory, stale: true };
  const first = Promise.withResolvers<typeof saved>();
  app.readDeviceList.mockImplementation(async () => saved);
  if (when === 'reading') {
    app.readDeviceList.mockImplementationOnce(() => first.promise);
    void app.loadHome();
    await advance();
  }
  const { startSilentHomeSync } = app.mount();
  startSilentHomeSync();
  if (when === 'reading') startSilentHomeSync();
  first.resolve(saved);
  await advance(60_000);
  expect(app.readDeviceList).toHaveBeenCalledTimes(before + (when === 'reading' ? 2 : 1));
});

it.each(['account', 'focus', 'account after the answer', 'focus after the answer'])('drops the second read when %s is gone', async (gone) => {
  const app = await boot();
  app.deliver();
  await advance();
  app.finish();
  await advance();
  const before = app.readDeviceList.mock.calls.length;
  const leave = () => { if (gone.startsWith('account')) app.switchAccount(); else app.screenFocusedRef.current = false; };
  const late = gone.endsWith('answer');
  app.readDeviceList.mockImplementation(async () => {
    if (!late) leave();
    return { ...app.directory, stale: true };
  });
  const rows = Promise.withResolvers<RemoteSession[]>();
  app.invoke.mockClear();
  app.invoke.mockImplementation(async (_device: string, method: string) =>
    method === 'local-db:sessions:list' ? rows.promise : method === 'maker:list-active' ? ACTIVE_NONE : null);
  const { startSilentHomeSync } = app.mount();
  startSilentHomeSync();
  startSilentHomeSync();
  await advance();
  expect(app.invoke.mock.calls.some(([, method]) => method === 'local-db:sessions:list')).toBe(late);
  leave();
  rows.resolve([row('new-a', 'a')]);
  await advance(60_000);
  expect(app.readDeviceList).toHaveBeenCalledTimes(before + 1);
});

it('holds the refresh while the opening task is still drawing, then reads each computer once', async () => {
  const app = await boot();
  app.yieldToBody(true);
  app.deliver();
  await advance(2000);
  expect(app.readDeviceList).not.toHaveBeenCalled();
  app.yieldToBody(false);
  const { startSilentHomeSync } = app.mount();
  startSilentHomeSync();
  startSilentHomeSync();
  await advance();
  app.finish();
  await advance();
  expect(app.readDeviceList).toHaveBeenCalledOnce();
  await checkRows(['new-a', 'old-b']);
});

it.each(['empty', 'deleted', 'archived', 'removed', 'disabled', 'revoked', 'unlinked', 'partial', 'stale',
  'untrusted', 'expired', 'account', 'route', 'roster', 'cancel', 'pending', 'late-revoke'] as const)('rejects a late snapshot after %s', async boundary => {
  const app = await boot();
  if (boundary === 'unlinked') app.directory.devices.pop();
  if (boundary === 'disabled') Object.assign(app.directory.devices[1], { online: true, remoteControlEnabled: false });
  if (boundary === 'revoked') app.revokedDevices.add('b');
  if (boundary === 'partial') app.directory.partial = true;
  if (boundary === 'stale') app.directory.stale = true;
  if (boundary === 'untrusted') app.directory.accountDirectory = false;
  await advance(2000);
  app.finish();
  await advance();
  if (boundary === 'partial' || boundary === 'stale') expect(app.setCompleteRosterRoute).toHaveBeenLastCalledWith(null);
  if (boundary === 'empty') remoteSessionStore.setDeviceSessions('b', 'b', []);
  if (boundary === 'removed') remoteSessionStore.removeDevice('b');
  if (boundary === 'deleted' || boundary === 'archived') {
    remoteSessionStore.upsertDeviceSession('b', 'b', row('old-b', 'b'));
    remoteSessionStore.applySessionPatch('b', 'old-b', { status: boundary });
  }
  if (boundary === 'account') app.owner.current++;
  if (boundary === 'route') {
    await advance(1200);
    app.route.current++;
  }
  if (boundary === 'roster') app.rosterVersionRef.current++;
  if (boundary === 'expired') app.directoryBudgetRef.current.wallUntil = Date.now();
  if (boundary === 'cancel') app.cancel();
  if (boundary === 'late-revoke') app.revokedDevices.add('b');
  const release = boundary === 'pending' ? sessionPendingWrites.track('old-b', ['status']) : noop;
  try {
    app.deliver();
    await advance();
    await checkRows(['new-a']);
    expect(app.hydrateRemoteProjectAliases).not.toHaveBeenCalled();
  } finally { release(); }
});

it.each(['before', 'after'])('restores what grouping needs for the offline computer when the saved list loads %s the network', async order => {
  const createdBySession = { kind: 'session' as const, sessionId: 'parent' };
  const followUp: RemoteSessionScheduleInfo = { scheduleId: 'watch', scheduleName: 'Watch', hasActiveFollowUp: true,
    unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 0 };
  const app = await boot(true, {
    sessions: [row('old-a', 'a'), { ...row('old-b', 'b'), createdBySession }],
    scheduleIndex: new Map([['old-b', followUp]]),
    inboxSignals: new Map([['old-a', { running: true }], ['old-b', { running: true }]]),
  });
  if (order === 'before') app.deliver();
  await advance(2000);
  app.finish([row('old-a', 'a')]);
  await advance();
  if (order === 'after') app.deliver();
  await advance();

  expect([...remoteSessionStore.getOfflineInboxSignals()]).toEqual([['old-b', { running: true }]]);
  expect([...readScheduleIndex()]).toEqual([['old-b', followUp]]);
  await advance(1200);
  const { devices } = await cache.getCachedHomeListState(
    user,
    cache.getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey),
  );
  expect(devices.find(({ deviceId }) => deviceId === 'a')?.inboxSignals).toBeUndefined();
  expect(devices.find(({ deviceId }) => deviceId === 'b')).toMatchObject({
    sessions: [{ id: 'old-b', createdBySession }],
    scheduleIndex: { 'old-b': followUp },
    inboxSignals: { 'old-b': { running: true } },
  });
});

it('shows the same Needs attention count before and after an unchanged computer answers', async () => {
  const at = (index: number) => new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString();
  const sessions = Array.from({ length: 200 }, (_, index) => ({
    ...row(`task-${index}`, 'a'), lastActivityAt: at(index), updatedAt: at(index),
    ...(index % 5 ? { createdBySession: { kind: 'session' as const, sessionId: 'parent' } } : {}),
    ...(index === 1 ? { activeTurnStartedAt: 9, interruptedTurnStartedAt: 9 } : {}),
  }));
  const counts = () => ([true, false] as const).map((hideTaskCreated) => {
    const home = applyHomeContentFilters(
      buildMobileHomePresentation({ sessions: remoteSessionStore.getHomeSessions(), inboxMode: true, statusFilter: 'all' }),
      { hideTaskCreated, lastActivity: 'all', projects: 'all', vendor: 'all' }, Date.now(),
    );
    return buildInboxHomeSections(home, new Set(), EMPTY_HOME_PRIORITY_CONTEXT, Date.now())
      .find(section => section.key === 'inbox-inbox')?.data.length;
  });
  const app = await boot(true, { sessions });
  app.deliver();
  await advance();
  const restored = counts();
  await advance(2000);
  app.finish(sessions);
  await advance();
  expect(counts()).toEqual([41, 200]);
  expect(restored).toEqual([41, 200]);
});

it('keeps a successful empty RPC authoritative while restoring the offline computer', async () => {
  const app = await boot();
  await advance(2000);
  app.deliver();
  await advance();
  app.finish([]);
  await advance();
  await checkRows(['old-b']);
});

it.each(['owner', 'route'] as const)('does not collect another scope during a deferred write (%s)', async scope => {
  const app = await boot();
  await advance(2000);
  app.finish();
  await advance(1200);
  const saved = disk.get(key);
  app.deliver();
  await advance();
  expect(remoteSessionStore.getSessions()).toHaveLength(2);
  app.commitDisplayOrder({ scope: 'current', keys: ['new-a', 'old-b'] });
  if (scope === 'owner') setMobileAuthOwner('other');
  else app.route.current++;
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions('c', 'c', [row('other', 'c')]);
  await advance(1200);
  expect(disk.get(key)).toBe(saved);
});

it('keeps carried teammate tasks when the relay route changes during teammate enrichment', async () => {
  const teammateTask: RemoteSession = {
    ...row('teammate-a', 'a'),
    source: 'bot',
    companion: { id: 'bot-1', role: 'routine' },
  };
  const app = await boot(true, { sessions: [row('old-a', 'a'), teammateTask] }, { useRealReadTeammateTasks: true });
  app.deliver();
  await advance(2000);
  app.finish([row('new-a', 'a')]);
  await advance();

  expect(remoteSessionStore.getHomeSessions().map((s) => s.id).sort()).toEqual(['new-a', 'teammate-a']);
  expect(app.invoke).toHaveBeenCalledWith('a', 'local-db:history:query', expect.anything());

  app.route.current += 1;
  app.finishHistory([]);
  await advance();

  expect(remoteSessionStore.getHomeSessions().map((s) => s.id).sort()).toEqual(['new-a', 'teammate-a']);
});
