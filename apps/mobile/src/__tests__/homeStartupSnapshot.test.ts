import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSharedTaskPeer } from '@cindy/device-link';
import { orcaLeadSessionKey } from '@cindy/maker-shared/orca-team';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import * as routing from '@/device-link/selfHostedRelayRouting';
import { observeDirectoryBudgetExpiry, toDeviceListItems } from '@/device-link/devices';
import * as presence from '@/device-link/presenceDevices';
import { runIndependentSnapshotReads } from '@/device-link/sessionSnapshotSingleFlight';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import * as sync from '@/session/homeDeviceSync';
import { HomeDeviceRosterPublisher } from '@/session/homeDeviceRosterPublisher';
import { applyHomeContentFilters } from '@/session/homeContentFilters';
import { listBackgroundCacheFlushers } from '@/session/backgroundCacheFlushRegistry';
import { buildHomeSections, buildInboxHomeSections } from '@/session/homeSections';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import * as cache from '@/session/mobileHomeListCache';
import * as scheduleIndexes from '@/session/scheduleIndex';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import { startBoundedStartupRead } from '@/session/mobileHomeStartup';
import { buildInitialTeammateTaskSessions } from '@/session/readTeammateTasks';
import { remoteSessionStore, sessionPendingWrites } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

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
    && ['setScheduleIndexInBackground', 'refreshDeviceScheduleIndex', 'hydrateDeviceSessionsOnce', 'hydrateDeviceSessions', 'loadHome', 'startSilentHomeSync', 'commitDisplayOrder'].includes(node.name.getText(source))) {
    callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source));
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0].getText(source).includes('getCachedHomeListState(homeCacheUserId')) {
    callbacks.set('startup', node.arguments[0].getText(source));
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0].getText(source).includes('rememberHomeWork(')) {
    callbacks.set('rememberWork', node.arguments[0].getText(source));
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'markDeviceViewsOffline') {
    callbacks.set(node.name.text, node.getText(source));
  }
  ts.forEachChild(node, collect);
}
collect(source);
const code = ts.transpileModule([...callbacks].map(([name, value]) => `const ${name} = ${value};`).join('\n') +
  '\nreturn { startup, loadHome, startSilentHomeSync, commitDisplayOrder, refreshDeviceScheduleIndex, rememberWork: typeof rememberWork === "undefined" ? () => {} : rememberWork };', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

it('prefetches Home with the active account and relay directory scope', () => {
  expect(layoutSource).toMatch(/prefetchCachedHomeListState\(auth\.user\.id,\s*scopeKey\)/);
  expect(layoutSource).toContain('getHomeDeviceDirectoryScopeKey(owner.accountKey)');
});

const user = 'test-owner';
let key = '';
let scopeKey = '';
const row = (id: string, deviceId: string) => ({
  id, title: id, userId: user, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: deviceId, status: 'active',
  workingDir: '', workspaceKind: 'dialogue', model: 'test', agentKind: 'cc',
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
} as RemoteSession);
const ref = <T>(current: T) => ({ current });
const noop = () => {};
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function boot(preferencesReady = true, savedList?: string) {
  vi.useFakeTimers();
  const read = Promise.withResolvers<string | null>();
  const list = Promise.withResolvers<RemoteSession[]>();
  const active: { current: unknown } = { current: null };
  setMobileAuthOwner(user);
  const homeDeviceDirectoryScopeKey = cache.getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
  scopeKey = homeDeviceDirectoryScopeKey;
  key = cache.__testing.storageKeyForUser(user, homeDeviceDirectoryScopeKey);
  await cache.cacheHomeListSnapshot(user, [row('old-a', 'a'), row('old-b', 'b')], homeDeviceDirectoryScopeKey);
  const snapshot = JSON.parse(disk.get(key)!);
  snapshot.displayOrder = { scope: 'cached', keys: ['old-b', 'old-a'] };
  for (const device of snapshot.devices) device.projectAliases = {
    platform: 'darwin', aliases: [{ projectKey: 'local:/test', alias: 'Cached name' }],
  };
  const original = savedList ?? JSON.stringify(snapshot);
  vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => read.promise);
  cache.prefetchCachedHomeListState(user, homeDeviceDirectoryScopeKey);
  const devices = ['a', 'b'].map(deviceId => ({ deviceId, name: deviceId, online: deviceId === 'a',
    isSelf: false, platform: 'darwin', remoteControlEnabled: true, busy: false }));
  const directory = { devices, accountDirectory: true, partial: false, stale: false };
  const revokedDevices = new Set<string>();
  const owner = ref(1);
  const route = ref(1);
  vi.spyOn(routing, 'getSelfHostedRelayRouteGeneration').mockImplementation(() => route.current);
  const rosterVersionRef = ref(0);
  const directoryBudgetRef = ref({ expired: false, wallUntil: Infinity, monoUntil: Infinity });
  const readDeviceList = vi.fn(async () => directory);
  const followed = new Map<string, string[]>();
  const invoke = vi.fn(async (device: string, method: string) => {
    if (method === 'local-db:sessions:list') return list.promise;
    if (method === 'maker:list-active') return list.promise.then(() => active.current);
    if (method === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    if (method !== 'maker:schedule:list') return null;
    return (followed.get(device) ?? []).map(id => ({
      id: `check-${id}`, name: `Check ${id}`, status: 'active', targetSessionId: id,
    }));
  });
  let scheduleIndex = new Map<string, RemoteSessionScheduleInfo>();
  type IndexUpdate = typeof scheduleIndex | ((current: typeof scheduleIndex) => typeof scheduleIndex);
  const setDisplayOrderSeed = vi.fn();
  const hydrateRemoteProjectAliases = vi.fn();
  const loadHomeRef = ref<() => void>(noop);
  const bindings = {
    ...presence, ...sync, ...cache, ...scheduleIndexes, remoteSessionStore, startBoundedStartupRead, withTransientRemoteRetry,
    runIndependentSnapshotReads, toDeviceListItems, observeDirectoryBudgetExpiry, isSharedTaskPeer,
    HOME_LIST_SUBSCRIPTION_OWNER: 'home', HOME_DEVICE_HYDRATE_CONCURRENCY: 2, LIST_LIMIT: 200,
    homeCacheUserId: user, homeDeviceDirectoryScopeKey, homeRelayRouteGeneration: route.current,
    accountGeneration: 1, homeAccountGenerationRef: owner,
    getMobileAuthOwner, isMobileAuthOwnerCurrent,
    getSelfHostedRelayRouteGeneration: routing.getSelfHostedRelayRouteGeneration, rosterVersionRef, directoryBudgetRef,
    deviceIdentityCacheReady: true, homeViewPreferencesHydrated: preferencesReady, homeListCacheHydrated: false,
    screenFocusedRef: ref(true), devicesRef: ref([]), deviceRosterStateRef: ref('none'),
    homeDeviceRosterPublisher: new HomeDeviceRosterPublisher(), selectedDeviceIdRef: ref(null),
    homeCacheDirectoryRef: ref('waiting'), pendingHomeCacheRestoreRef: ref(null), lastSyncedAtRef: ref(null),
    homeFullReloadOnFocusRef: ref(null), syncInFlightRef: ref(null), syncQueuedRef: ref(null), loadHomeRef,
    presenceFreshnessRef: ref(presence.createPresenceFreshnessTracker()), revokedDevices,
    revokedDevicesStore: { getSnapshot: () => revokedDevices }, readDeviceList, invoke,
    reconcileDeviceViews: (devices: unknown) => ({ devices }), clearDirectoryBudget: noop,
    homeSyncGenerationByDeviceRef: ref(new Map([['a', 1], ['b', 1]])), isCurrentHomeSyncTarget: () => true,
    requestedListFilter: 'active', homeListFilterRef: ref('active'), homeListOwnedDeviceIdsRef: ref(new Set()),
    homeHydrateInFlightByDeviceRef: ref(new Map()), homeDeviceSyncLimiterRef: ref(new sync.HomeDeviceSyncLimiter()),
    homeHydrateRerunTrackerRef: ref(sync.createHomeHydrateRerunTracker()), offlineReplayReadyDevicesRef: ref(new Map()),
    homeListFreshnessRef: ref({ capture: noop, markFresh: noop }), scheduleIndexDeferRegistryRef: ref({ schedule: noop }),
    subscribe: noop, getSubscriptionIdentity: () => 1, getColdStartScope: noop, putColdStartValue: noop, buildRecentWorkspaceOptions: noop,
    remoteProjectAliasesSnapshot: noop, buildInitialTeammateTaskSessions, readTeammateTasks: async ({ sessions }: { sessions: RemoteSession[] }) => sessions,
    subscribeMobileOfflineInboxIntents: () => noop, hydrateMobileOfflineInboxIntents: async () => {},
    triggerOfflineInboxReplayForDevice: noop, clearMobileOfflineInboxIntentsForDevice: noop,
    clearMobilePendingRemoteReadsForDevice: noop, invalidateScheduleIndexForDevice: noop,
    remoteScheduleEventStore: { clearDeviceMirrorInvalidation: noop, clearDevice: noop,
      getSnapshot: () => ({ scheduleTimings: new Map() }) },
    AppState: { currentState: 'active' }, homeSyncTargetDeviceIdsRef: ref(new Set(['a', 'b'])),
    homeScheduleIndexDirtyRef: ref(new Map()), reconcileMobileScheduleUnreadRuns: noop,
    applyRemoteScheduleTimingsToIndex: (index: typeof scheduleIndex) => index,
    setScheduleIndex: (update: IndexUpdate) => {
      scheduleIndex = typeof update === 'function' ? update(scheduleIndex) : update;
    },
    softInvalidateDeviceMirrors: (ids: string[]) => remoteSessionStore.markDevicesOffline(ids),
    invalidateOfflineScheduleIndexFailureFor: noop, reconcileHomeDeviceSyncScope: noop, markHomeScheduleIndexDirty: noop,
    requestHomeFullReload: noop, updateDeviceConnectionState: noop, setRefreshing: noop, setDevices: noop,
    setLastSyncedAt: noop, setHomeDirectoryRetryAttempt: noop, setDirectoryAuthoritative: noop,
    setDeviceRosterState: noop, setDeviceConnectionStates: noop, setDisplayOrderSeed, hydrateRemoteProjectAliases,
    setError: (value: unknown) => { if (value) throw Error(String(value)); },
    formatRemoteError: (error: unknown) => { throw error; },
    runningSessionIds: new Set<string>(), priorityContext: { waitingSessionIds: new Set<string>() },
    liveActivityIndex: new Map<string, unknown>(), orcaLeadFollowingKeys: new Set<string>(),
    setHomeListCacheHydrated: () => { bindings.homeListCacheHydrated = true; mount().startSilentHomeSync(); },
  };
  const create = new Function(...Object.keys(bindings), code);
  const mount = () => create(...Object.values(bindings));
  const { startup, loadHome, commitDisplayOrder, refreshDeviceScheduleIndex } = mount();
  loadHomeRef.current = loadHome;
  const cancel = startup();
  const finishPreferences = () => { bindings.homeViewPreferencesHydrated = true; mount().startSilentHomeSync(); };
  return { directory, owner, route, rosterVersionRef, directoryBudgetRef, revokedDevices, invoke, readDeviceList,
    finishPreferences, hydrateRemoteProjectAliases, commitDisplayOrder,
    reportFollowUps: async (device: string, sessionIds: string[]) => {
      followed.set(device, sessionIds);
      scheduleIndexes.invalidateScheduleIndexForDevice(device);
      refreshDeviceScheduleIndex(device, scheduleIndexes.scheduleIndexSessionIdsForDevice(remoteSessionStore.getSessions(), device));
      await advance(200);
    },
    showWork: (work: { running?: string[]; waiting?: string[]; leadFollowing?: string[] }) => {
      bindings.runningSessionIds = new Set(work.running);
      bindings.priorityContext = { waitingSessionIds: new Set(work.waiting) };
      bindings.orcaLeadFollowingKeys = new Set(work.leadFollowing);
      mount().rememberWork();
    },
    reportActive: (running: string[]) => {
      active.current = { format: 'active-sessions-v2', sessions: running.map(sessionId => ({ sessionId, isTurnRunning: true })) };
    },
    inbox: (hideTaskCreated = false) => Object.fromEntries(buildInboxHomeSections(
      applyHomeContentFilters(
        buildMobileHomePresentation({ sessions: remoteSessionStore.getHomeSessions(), scheduleIndex,
          liveActivityIndex: new Map(remoteSessionStore.getHomeSessions().flatMap(session => {
            const activity = remoteSessionStore.getSessionLiveActivity(session.id);
            return activity ? [[session.id, activity] as const] : [];
          })) }),
        { projects: 'all', vendor: 'all', lastActivity: 'all', hideAutomations: false, hideIm: false, hideTaskCreated },
        Date.parse('2026-10-02T00:00:00Z'),
      ),
      new Set(),
      { runningSessionIds: new Set(remoteSessionStore.getHomeSessions().map(session => session.id)
        .filter(id => remoteSessionStore.isSessionRunning(id))), waitingSessionIds: new Set(), unreadSessionIds: new Set() },
      Date.parse('2026-10-02T00:00:00Z'),
    ).map(section => [section.key, section.data.flatMap(item => item.kind === 'session' ? [item.item.session.id] : []).sort()])),
    setDisplayOrderSeed, cancel, loadHome, deliver: () => read.resolve(original),
    finish: (rows = [row('new-a', 'a')]) => list.resolve(rows) };
}

afterEach(async () => {
  await cache.clearCachedHomeListSnapshot();
  scheduleIndexes.clearSessionScheduleIndexCache();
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

async function relaunch(savedList: string) {
  await cache.clearCachedHomeListSnapshot();
  scheduleIndexes.clearSessionScheduleIndexCache();
  remoteSessionStore.clear();
  const app = await boot(true, savedList);
  app.deliver();
  await advance();
  return app;
}

it('keeps followed tasks in Working from launch and corrects each computer when it reports', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  expect(before.inbox()).toMatchObject({ 'inbox-inbox': ['old-a', 'old-b'], 'inbox-working': [] });
  await before.reportFollowUps('a', ['old-a']);
  await before.reportFollowUps('b', ['old-b']);
  await advance(1200);
  before.cancel();
  const saved = disk.get(key)!;

  const after = await relaunch(saved);
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': [], 'inbox-working': ['old-a', 'old-b'] });
  await after.reportFollowUps('a', []);
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': ['old-a'], 'inbox-working': ['old-b'] });
  await advance(1200);
  after.cancel();

  const offline = await relaunch(disk.get(key)!);
  expect(offline.inbox()).toMatchObject({ 'inbox-inbox': ['old-a'], 'inbox-working': ['old-b'] });
});

it('does not bring back a follow-up that ended before a slow list restore finished', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  await before.reportFollowUps('a', ['old-a']);
  await advance(1200);
  before.cancel();
  const saved = disk.get(key)!;

  await cache.clearCachedHomeListSnapshot();
  scheduleIndexes.clearSessionScheduleIndexCache();
  remoteSessionStore.clear();
  const app = await boot(true, saved);
  await advance(2000);
  app.finish([row('old-a', 'a')]);
  await advance();
  await app.reportFollowUps('a', []);
  app.deliver();
  await advance();
  expect(app.inbox()).toMatchObject({ 'inbox-inbox': ['old-a', 'old-b'], 'inbox-working': [] });
});

it('keeps tasks created by other tasks hidden from launch until each computer reports', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  remoteSessionStore.setDeviceSessions('a', 'a', [row('own', 'a'), {
    ...row('created', 'a'),
    createdBySession: { kind: 'session', sessionId: 'own', deviceId: 'a', title: 'Own task' },
  }]);
  expect(before.inbox(true)['inbox-inbox']).toEqual(['old-b', 'own']);
  await cache.cacheHomeListSnapshot(user, remoteSessionStore.getSessions(), scopeKey);
  before.cancel();

  const after = await relaunch(disk.get(key)!);
  expect(after.inbox()['inbox-inbox']).toEqual(['created', 'old-b', 'own']);
  expect(after.inbox(true)['inbox-inbox']).toEqual(['old-b', 'own']);
});

it('keeps running tasks in Working from launch until their computer reports', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  before.showWork({ running: ['old-a', 'old-b'] });
  await cache.cacheHomeListSnapshot(user, remoteSessionStore.getSessions(), scopeKey);
  before.cancel();

  const after = await relaunch(disk.get(key)!);
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': [], 'inbox-working': ['old-a', 'old-b'] });
  expect(remoteSessionStore.isSessionRunning('old-a')).toBe(false);
  after.reportActive(['still-a']);
  after.finish([row('old-a', 'a'), row('still-a', 'a')]);
  await advance(2000);
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': ['old-a'], 'inbox-working': ['old-b', 'still-a'] });
  after.showWork({ running: ['still-a'] });
  await Promise.all(listBackgroundCacheFlushers().map(flush => flush()));
  after.cancel();

  const offline = await relaunch(disk.get(key)!);
  expect(offline.inbox()).toMatchObject({ 'inbox-inbox': ['old-a'], 'inbox-working': ['old-b', 'still-a'] });
});

it('trusts a live result over the saved running state before the list arrives', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  before.showWork({ running: ['old-a', 'old-b'] });
  await cache.cacheHomeListSnapshot(user, remoteSessionStore.getSessions(), scopeKey);
  before.cancel();

  const after = await relaunch(disk.get(key)!);
  remoteSessionStore.applySessionActivity('a', { sessionId: 'old-a', phase: 'completed', attention: true, compactDetail: '' });
  expect(remoteSessionStore.getSessionLiveActivity('old-a')?.phase).toBe('completed');
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': ['old-a'], 'inbox-working': ['old-b'] });
});

it('does not save a running task that is waiting for an answer as Working', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  before.showWork({ running: ['old-a', 'old-b'], waiting: ['old-a'] });
  await cache.cacheHomeListSnapshot(user, remoteSessionStore.getSessions(), scopeKey);
  before.cancel();
  const after = await relaunch(disk.get(key)!);
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': ['old-a'], 'inbox-working': ['old-b'] });
});

it('keeps a handled team lead in Working from launch while its members are followed', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  const lead = (id: string, inboxHandledAt: string | null) => ({
    ...row(id, 'a'), orcaRole: 'lead', userSendAt: '2026-10-01T00:00:00Z', inboxHandledAt,
  } as RemoteSession);
  remoteSessionStore.setDeviceSessions('a', 'a', [lead('handled', '2026-10-01T01:00:00Z'), lead('new-result', null)]);
  before.showWork({ leadFollowing: ['handled', 'new-result'].map(id => orcaLeadSessionKey(id, 'a')) });
  await cache.cacheHomeListSnapshot(user, remoteSessionStore.getSessions(), scopeKey);
  before.cancel();
  const after = await relaunch(disk.get(key)!);
  expect(after.inbox()).toMatchObject({ 'inbox-inbox': ['new-result', 'old-b'], 'inbox-working': ['handled'] });
});

it('saves the latest list when the app leaves the foreground', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  before.finish([row('old-a', 'a')]);
  await advance(3200);
  const handledAt = '2026-10-01T02:00:00Z';
  remoteSessionStore.applySessionPatch('a', 'old-a', { inboxHandledAt: handledAt });
  before.showWork({ running: ['old-b'] });
  await advance(5000);
  expect(disk.get(key)).not.toContain(handledAt);
  await Promise.all(listBackgroundCacheFlushers().map(flush => flush()));
  expect(disk.get(key)).toContain(handledAt);
  before.cancel();
  const after = await relaunch(disk.get(key)!);
  expect(after.inbox()['inbox-working']).toEqual(['old-b']);
});

it('does not save an emptied list over the last one when leaving the foreground', async () => {
  const before = await boot();
  before.deliver();
  await advance();
  before.finish([row('old-a', 'a')]);
  await advance(3200);
  const saved = disk.get(key);
  remoteSessionStore.clear();
  await Promise.all(listBackgroundCacheFlushers().map(flush => flush()));
  expect(disk.get(key)).toBe(saved);
  before.cancel();
});
