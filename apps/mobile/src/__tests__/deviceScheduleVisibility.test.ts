import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { beforeEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import {
  invalidateScheduleIndexForDevice,
  invalidateScheduleIndexesAfterLinkRecovery,
  isCurrentSessionScheduleIndex,
  loadSharedSessionScheduleIndex,
  noteScheduleEventInIndexCache,
  resetScheduleIndexThrottleForTesting,
  SCHEDULE_INDEX_EVENT_COALESCE_MS,
} from '@/session/scheduleIndex';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { readHomeSessionList } from '@/session/homeDeviceSync';
import { firstRemoteTaskPage } from '@/session/remoteTaskPages';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { createRemoteSyncRunner } from '@/device-link/remoteSyncTask';

const screen = readFileSync('app/devices/[deviceId].tsx', 'utf8');
const source = ts.createSourceFile('screen.tsx', screen, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let effectSource = '';
let dependencies: string[] = [];
let syncSource = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'syncSessions'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    syncSource = node.initializer.arguments[0]?.getText(source) ?? '';
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0]?.getText(source).includes('loadSharedSessionScheduleIndex')) {
    effectSource = node.arguments[0].getText(source);
    dependencies = (node.arguments[1] as ts.ArrayLiteralExpression).elements.map((e) => e.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
const runSessionSync = new Function('bindings', ts.transpile(`
  const { deviceId, deviceName, getMobileAuthOwner, isMobileAuthOwnerCurrent, listQueryScope,
    listQueryScopeRef, scheduleRefreshRequestRef, setLoading, setError, remoteSessionStore, withTransientRemoteRetry, subscribe,
    getSubscriptionIdentity, invoke, LIST_LIMIT, requestedListFilter, readHomeSessionList, readTeammateTasks,
    firstRemoteTaskPage, initialTaskPagesRef,
    remoteScheduleEventStore, invalidateOfflineScheduleIndexFailureFor, loadSharedSessionScheduleIndex,
    maker, canLoadScheduleIndex, includeScheduleHistory, setLastSyncedAt, setSyncedListQueryScope,
    formatRemoteError } = bindings;
  return (${syncSource})();
`));
const runEffect = new Function('bindings', ts.transpile(`
  const { appStateActive, canLoadScheduleIndex, deviceId, getMobileAuthOwner, isCurrentSessionScheduleIndex,
    includeScheduleHistory, isMobileAuthOwnerCurrent, lastSyncedAt, listQueryScope, listQueryScopeRef,
    loadSharedSessionScheduleIndex, maker, scheduleEventSnapshot, screenFocused, setScheduleIndex } = bindings;
  (${effectSource})();
`));
beforeEach(resetScheduleIndexThrottleForTesting);

it.each([
  ['active', 'none', 2],
  ['all', 'none', 2],
  ['archived', 'none', undefined],
  ['active', 'enrichment', 2],
  ['all', 'subscription', 1],
  ['all', 'archive-error', 1],
] as const)('records the %s project list for its subscription (interruption=%s)', async (status, interruption, expected) => {
  const deviceId = 'project-host';
  const listQueryScope = {};
  let subscription = 2;
  const completed = vi.fn();
  const reseed = vi.fn();
  const setError = vi.fn();
  const active = { id: 'older-active', status: 'active', updatedAt: '2026-12-15T00:00:00Z' } as RemoteSession;
  const archived = Array.from({ length: 200 }, (_, index) => ({
    id: `archived-${index}`, status: 'archived', updatedAt: '2026-12-16T00:00:00Z',
  }) as RemoteSession);
  const archiveError = new Error('archived list unavailable');
  const invoke = vi.fn(async (_device: string, _channel: string, [, filter]: [number, string]) => {
    if (filter === 'archived' && interruption === 'archive-error') throw archiveError;
    if (filter === 'active' && interruption === 'subscription') subscription += 1;
    return filter === 'active' ? [active] : archived;
  });
  const readTeammateTasks = vi.fn(async ({ current, publishInitial, sessions }: {
    current: () => boolean;
    publishInitial: (rows: RemoteSession[]) => void;
    sessions: RemoteSession[];
  }) => {
    expect(current()).toBe(true);
    publishInitial(sessions);
    expect(remoteSessionStore.getActiveDeviceSessionListSubscription(deviceId)).toBe(expected);
    if (interruption === 'enrichment') subscription += 1;
    expect(current()).toBe(interruption !== 'enrichment');
    return sessions;
  });
  remoteSessionStore.setDeviceSessions(deviceId, 'Studio', [], { status: 'active', subscription: 1 });
  try {
    await runSessionSync({
      deviceId, deviceName: 'Studio', getMobileAuthOwner, isMobileAuthOwnerCurrent, listQueryScope,
      listQueryScopeRef: { current: listQueryScope }, scheduleRefreshRequestRef: { current: null }, setLoading: vi.fn(), setError,
      remoteSessionStore: { ...remoteSessionStore, requestReseed: reseed },
      withTransientRemoteRetry: (operation: () => unknown) => operation(),
      subscribe: async () => {},
      getSubscriptionIdentity: () => subscription,
      invoke, readHomeSessionList, firstRemoteTaskPage,
      initialTaskPagesRef: { current: undefined },
      LIST_LIMIT: 200,
      requestedListFilter: status,
      readTeammateTasks,
      remoteScheduleEventStore: { clearDeviceMirrorInvalidation: vi.fn() },
      invalidateOfflineScheduleIndexFailureFor: vi.fn(),
      loadSharedSessionScheduleIndex: async () => new Map(),
      canLoadScheduleIndex: () => false,
      setLastSyncedAt: completed,
      setSyncedListQueryScope: vi.fn(),
      formatRemoteError: (error: unknown) => error,
    });
    const returnedError = interruption === 'archive-error';
    const superseded = interruption === 'subscription';
    const published = !returnedError && !superseded;
    expect(setError.mock.calls).toEqual(returnedError ? [[null], [archiveError]] : [[null]]);
    const expectedFilters = status !== 'all' ? [status] : superseded ? ['active'] : ['active', 'archived'];
    expect(invoke.mock.calls.map(([, , [limit, filter]]) => [limit, filter]))
      .toEqual(expectedFilters.map(filter => [200, filter]));
    expect(readTeammateTasks).toHaveBeenCalledTimes(published ? 1 : 0);
    expect(remoteSessionStore.getHomeSessions().some(session => session.id === active.id)).toBe(published && status !== 'archived');
    expect(remoteSessionStore.getHomeSessions().some(session => session.id === archived[0].id)).toBe(published && status !== 'active');
    expect(remoteSessionStore.getActiveDeviceSessionListSubscription(deviceId)).toBe(expected);
    expect(completed).toHaveBeenCalledTimes(interruption === 'none' ? 1 : 0);
    expect(reseed).toHaveBeenCalledTimes(superseded || interruption === 'enrichment' ? 1 : 0);
  } finally {
    remoteSessionStore.clear();
  }
});

it.each(['blur', 'background'] as const)('reloads a cancelled first index after %s with no schedule events', async (reason) => {
  expect(dependencies).toEqual(expect.arrayContaining(['screenFocused', 'appStateActive', 'lastSyncedAt']));
  let focused = reason !== 'blur';
  let foreground = reason !== 'background';
  const canStart = () => focused && foreground;
  const list = vi.fn(async () => []);
  const maker = { schedule: { list, listRuns: vi.fn(async () => []) } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
  await expect(loadSharedSessionScheduleIndex('device', maker, canStart)).rejects.toThrow('consumer inactive');
  const setIndex = vi.fn();
  const pending: Promise<unknown>[] = [];
  const load: typeof loadSharedSessionScheduleIndex = (...args) => {
    const result = loadSharedSessionScheduleIndex(...args);
    pending.push(result);
    return result;
  };
  const listQueryScope = { deviceId: 'device', filter: 'active', includeScheduleHistory: false };
  const run = (lastSyncedAt: number | null = 1) => runEffect({
    appStateActive: foreground, canLoadScheduleIndex: canStart, deviceId: 'device', getMobileAuthOwner,
    isCurrentSessionScheduleIndex, includeScheduleHistory: false, isMobileAuthOwnerCurrent, lastSyncedAt,
    listQueryScope, listQueryScopeRef: { current: listQueryScope }, loadSharedSessionScheduleIndex: load, maker,
    scheduleEventSnapshot: { sessionIndexVersion: 0, scheduleListVersion: 0, unreadClearVersion: 0 },
    screenFocused: focused, setScheduleIndex: setIndex,
  });
  run();
  expect(list).not.toHaveBeenCalled();
  focused = foreground = true;
  run(null);
  expect(list).not.toHaveBeenCalled();
  run();
  run();
  await Promise.all(pending);
  expect(list).toHaveBeenCalledTimes(1);
  expect(setIndex).toHaveBeenCalledWith(new Map());
  run();
  await Promise.all(pending);
  expect(list).toHaveBeenCalledTimes(1);
});

it.each(['current', 'scope changed', 'mutation reseed'] as const)('consumes pull-refresh intent only on a current list result (%s)', async (mode) => {
  const superseded = mode === 'scope changed';
  vi.useFakeTimers();
  let queued: Promise<unknown> | undefined;
  try {
    const deviceId = 'device-refresh';
    const listQueryScope = { deviceId, filter: 'all', includeScheduleHistory: true };
    const listQueryScopeRef = { current: listQueryScope };
    const listSides = vi.fn(async () => ({ runs: [] }));
    const maker = { schedule: { list: async () => [], listSidebarIndexRuns: listSides } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await loadSharedSessionScheduleIndex(deviceId, maker, undefined, { includeHistory: true });
    let finishList!: (rows: unknown[]) => void;
    const list = new Promise<unknown[]>(resolve => { finishList = resolve; });
    const invoke = vi.fn().mockReturnValueOnce(list).mockResolvedValue([]);
    let mutationEpoch = 0;
    let reseed: () => void = () => {};
    const requestReseed = vi.fn(() => reseed());
    const setScheduleIndex = vi.fn();
    const loads: ReturnType<typeof loadSharedSessionScheduleIndex>[] = [];
    const bindings = {
      deviceId, deviceName: 'Mac', maker, listQueryScope, listQueryScopeRef, invoke, setScheduleIndex,
      scheduleRefreshRequestRef: { current: null }, initialTaskPagesRef: { current: undefined },
      getMobileAuthOwner, isMobileAuthOwnerCurrent, firstRemoteTaskPage,
      useCallback: (fn: unknown) => fn,
      useRemoteSyncTask: (task: () => Promise<void>) => createRemoteSyncRunner(task).run,
      withTransientRemoteRetry: (task: () => Promise<unknown>) => task(),
      loadSharedSessionScheduleIndex: (...args: Parameters<typeof loadSharedSessionScheduleIndex>) => {
        const load = loadSharedSessionScheduleIndex(...args);
        loads.push(load);
        return load;
      },
      canLoadScheduleIndex: () => true, LIST_LIMIT: 30, includeScheduleHistory: true, requestedListFilter: 'all',
      subscribe: async () => undefined, isCurrentSessionScheduleIndex, readHomeSessionList, getSubscriptionIdentity: () => 1,
      readTeammateTasks: ({ sessions }: { sessions: unknown[] }) => sessions,
      remoteSessionStore: {
        captureDeviceSessionListMutationEpoch: () => mutationEpoch,
        isDeviceSessionListMutationEpochCurrent: (_deviceId: string, epoch: number) => epoch === mutationEpoch,
        getHomeSessions: () => [], setDeviceSessions: vi.fn(), requestReseed,
      },
      remoteScheduleEventStore: { clearDeviceMirrorInvalidation: vi.fn() },
      invalidateOfflineScheduleIndexFailureFor: vi.fn(), setLoading: vi.fn(), setError: vi.fn(),
      setLastSyncedAt: vi.fn(), setSyncedListQueryScope: vi.fn(), formatRemoteError: (error: unknown) => { throw error; },
    };
    const screenText = superseded ? screen.replace(/\r?\n/g, '\r\n') : screen;
    const syncStart = screenText.indexOf('const syncSessions = useCallback(');
    const syncEnd = screenText.indexOf('  useEffect(() => {', syncStart);
    expect(syncStart).toBeGreaterThanOrEqual(0);
    expect(syncEnd).toBeGreaterThan(syncStart);
    const body = screenText.slice(syncStart, syncEnd);
    const { loadSessions, refreshSessions } = new Function(...Object.keys(bindings), ts.transpile(`${body}\nreturn { loadSessions, refreshSessions };`))(...Object.values(bindings));
    reseed = () => { void loadSessions(); };
    const refreshed = refreshSessions();
    await Promise.resolve();
    expect(invoke.mock.calls.map(([, , args]) => args[1])).toEqual(['active', 'archived']);
    if (mode === 'current') void loadSessions();
    noteScheduleEventInIndexCache(deviceId, { invalidate: true, sessionId: 'task', scheduleListChanged: false });
    queued = loadSharedSessionScheduleIndex(deviceId, maker, undefined, { includeHistory: true });
    void queued.catch(() => undefined);
    expect(listSides).toHaveBeenCalledTimes(1);
    if (superseded) listQueryScopeRef.current = { ...listQueryScope, filter: 'archived' };
    if (mode === 'mutation reseed') mutationEpoch += 1;
    finishList([]);
    await refreshed;
    expect(requestReseed).toHaveBeenCalledTimes(mode === 'mutation reseed' ? 1 : 0);
    if (mode === 'mutation reseed') {
      expect(invoke.mock.calls.map(([, , args]) => args[1])).toEqual(['active', 'archived', 'active', 'archived']);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(listSides).toHaveBeenCalledTimes(superseded ? 1 : 2);
    if (superseded) expect(setScheduleIndex).not.toHaveBeenCalled();
    else {
      await Promise.all([queued, ...loads]);
      expect(setScheduleIndex).toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    expect(listSides).toHaveBeenCalledTimes(2);
  } finally {
    resetScheduleIndexThrottleForTesting();
    vi.useRealTimers();
  }
});

it.each([false, true])('applies a fresh recovery read from the queued history refresh, but not an invalidated response (invalidated=%s)', async (invalidated) => {
  vi.useFakeTimers();
  try {
    const deviceId = 'recovery-history-device';
    const listQueryScope = { deviceId, filter: 'all', includeScheduleHistory: true };
    const setScheduleIndex = vi.fn();
    let finish!: (value: { runs: unknown[] }) => void;
    const wire = new Promise<{ runs: unknown[] }>(resolve => { finish = resolve; });
    const listSidebarIndexRuns = vi.fn().mockResolvedValueOnce({ runs: [] }).mockReturnValueOnce(wire);
    const maker = { schedule: { list: async () => [], listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await loadSharedSessionScheduleIndex(deviceId, maker, undefined, { includeHistory: true });
    noteScheduleEventInIndexCache(deviceId, { invalidate: true, sessionId: 'task', scheduleListChanged: false });
    const pending: Promise<unknown>[] = [];
    const load: typeof loadSharedSessionScheduleIndex = (...args) => {
      const result = loadSharedSessionScheduleIndex(...args);
      pending.push(result);
      return result;
    };
    runEffect({ appStateActive: true, canLoadScheduleIndex: () => true, deviceId, getMobileAuthOwner,
      isCurrentSessionScheduleIndex, includeScheduleHistory: true, isMobileAuthOwnerCurrent, lastSyncedAt: 1,
      listQueryScope, listQueryScopeRef: { current: listQueryScope }, loadSharedSessionScheduleIndex: load, maker,
      scheduleEventSnapshot: { sessionIndexVersion: 1, scheduleListVersion: 0, unreadClearVersion: 0 },
      screenFocused: true, setScheduleIndex });
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(1);
    invalidateScheduleIndexesAfterLinkRecovery(deviceId);
    await vi.advanceTimersByTimeAsync(0);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
    if (invalidated) invalidateScheduleIndexForDevice(deviceId);
    finish({ runs: [] });
    await Promise.all(pending);
    expect(setScheduleIndex).toHaveBeenCalledTimes(invalidated ? 0 : 1);
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
  } finally {
    resetScheduleIndexThrottleForTesting();
    vi.useRealTimers();
  }
});
