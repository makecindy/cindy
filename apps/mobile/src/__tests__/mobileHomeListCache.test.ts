import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheHomeListSnapshot, getCachedHomeListSnapshot } from '@/session/mobileHomeListCache';
import { hydrateRemoteProjectAliases, refreshRemoteProjectAliases, remoteProjectAliasesSnapshot, setRemoteProjectAliasesAccount } from '@/session/remoteProjectAliases';
import { resolveProjectAliasForSessions } from '@cindy/maker-shared/project-alias-sync';
import type { RemoteSession } from '@/session/types';
import { sharedTaskHostPeer, type DeviceView } from '@cindy/device-link';
import { mergeDeviceViewsWithFreshPresence, patchDeviceViewsWithPresence } from '@/device-link/presenceDevices';
import { startBoundedStartupRead } from '@/session/mobileHomeStartup';

const store = vi.hoisted(() => new Map<string, string>());
const USER_ID = 'user-1';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...store.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    }),
  },
}));

function isoAt(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
}

function computer(deviceId: string, online: boolean): DeviceView {
  return {
    deviceId, name: `Current ${deviceId}`, platform: 'darwin', online, remoteControlEnabled: online,
    lastSeenAt: null, appVersion: null, busy: false, isSelf: false,
  };
}

function makeSession(
  id: string,
  deviceId: string,
  overrides: Partial<RemoteSession> & Record<string, unknown> = {},
): RemoteSession {
  return {
    id,
    userId: 'user-1',
    title: `会话 ${id}`,
    workingDir: '/repo/demo',
    workspaceKind: 'project',
    model: 'claude-sonnet',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: isoAt(1),
    updatedAt: isoAt(1),
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: `电脑 ${deviceId}`,
    preview: '上次的回复预览',
    ...overrides,
  } as RemoteSession;
}

describe('mobileHomeListCache', () => {
  beforeEach(() => {
    store.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('restores the cold list name and persists an authoritative clear', async () => {
    const workingDir = '/repo/' + 'long-directory/'.repeat(20) + 'app';
    const row = makeSession('s1', 'mac', { workingDir });
    const live = { platform: 'darwin', ownerStamp: { dataOwnerId: USER_ID, ownerGeneration: 1 },
      aliases: [{ projectKey: `local:${workingDir}`, alias: 'My project' }] };
    setRemoteProjectAliasesAccount(USER_ID, 1);
    await refreshRemoteProjectAliases('mac', async () => live);
    await cacheHomeListSnapshot(USER_ID, [row]);
    setRemoteProjectAliasesAccount(USER_ID, 2);
    const [device] = await getCachedHomeListSnapshot(USER_ID);
    hydrateRemoteProjectAliases(USER_ID, 'mac', device.projectAliases!);
    const label = () => resolveProjectAliasForSessions(device.sessions, remoteProjectAliasesSnapshot(), 'mac');
    expect(label()).toBe('My project');
    await refreshRemoteProjectAliases('mac', async () => ({ ...live, aliases: [] }));
    hydrateRemoteProjectAliases(USER_ID, 'mac', device.projectAliases!);
    expect(label()).toBeNull();
    await cacheHomeListSnapshot(USER_ID, [row]);
    expect((await getCachedHomeListSnapshot(USER_ID))[0].projectAliases).toBeUndefined();
  });

  it('retains lane ownership, creator avatars and snooze deadlines across cold starts', async () => {
    const { getCachedHomeListSnapshot, cacheHomeListSnapshot } = await import('@/session/mobileHomeListCache');
    const companion = { id: 'cindy-default', role: 'routine' };
    const taskTeammate = { id: 'cindy-default', name: 'Cindy', avatar: { kind: 'asset', value: 'cindy://avatar/preset/cindy', fallbackText: 'C' } };
    await cacheHomeListSnapshot(USER_ID, [makeSession('routine', 'mac', { source: 'bot', companion, taskTeammate, snoozedUntil: isoAt(5), snoozedAt: isoAt(3), archivedAt: isoAt(6) })]);
    const [cached] = await getCachedHomeListSnapshot(USER_ID);
    expect(cached.sessions[0]).toMatchObject({ companion, taskTeammate, snoozedUntil: isoAt(5), snoozedAt: isoAt(3), archivedAt: isoAt(6) });
  });

  it('retains linked follow-up history metadata in cached task rows', async () => {
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('follow-up', 'mac', { source: 'desktop', sideChatPromoted: true }),
      makeSession('ordinary', 'mac', { source: 'desktop' }),
    ]);
    const [{ sessions }] = await getCachedHomeListSnapshot(USER_ID);
    expect(sessions.find(row => row.id === 'follow-up')).toMatchObject({
      source: 'desktop', sideChatPromoted: true, createdAt: isoAt(1),
    });
    expect(sessions.find(row => row.id === 'ordinary')).not.toHaveProperty('sideChatPromoted');
  });

  it('round-trips a grouped device snapshot from a flat stamped session list', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [
      makeSession('preview', 'dev-a', { creationPreviewOnly: true }),
      makeSession('s-a1', 'dev-a', { updatedAt: isoAt(3) }),
      makeSession('s-a2', 'dev-a', { updatedAt: isoAt(5) }),
      makeSession('s-b1', 'dev-b', { updatedAt: isoAt(4) }),
    ]);

    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    expect(snapshot.map((d) => d.deviceId)).toEqual(['dev-a', 'dev-b']);
    expect(snapshot[0].deviceName).toBe('电脑 dev-a');
    expect(snapshot[0].sessions.map((s) => s.id)).toEqual(['s-a2', 's-a1']);
    expect(snapshot[0].sessions[0].title).toBe('会话 s-a2');
    expect(snapshot[0].sessions[0].preview).toBe('上次的回复预览');
    expect(snapshot[0].sessions[0].workingDir).toBe('/repo/demo');
    expect(snapshot[1].sessions.map((s) => s.id)).toEqual(['s-b1']);
  });

  it.each([{ projectDir: `/projects/${'long-project/'.repeat(24)}` }, { projectDir: null }, {}])(
    'preserves optional project membership through cold-start serialization: %j',
    async (membership) => {
      const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');
      await cacheHomeListSnapshot(USER_ID, [makeSession('s-project', 'dev-a', {
        workingDir: '/tmp/checkout', ...membership,
      })]);
      const [cached] = await getCachedHomeListSnapshot(USER_ID);
      expect(cached.sessions[0]).toMatchObject({ workingDir: '/tmp/checkout', ...membership });
      if (!('projectDir' in membership)) expect(cached.sessions[0]).not.toHaveProperty('projectDir');
    },
  );

  it('returns [] for missing cache, corrupt JSON, or wrong shapes', async () => {
    const { __testing, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);

    store.set(__testing.storageKeyForUser(USER_ID), 'not-json{{');
    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);

    store.set(__testing.storageKeyForUser(USER_ID), JSON.stringify(42));
    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);

    store.set(__testing.storageKeyForUser(USER_ID), JSON.stringify({ version: 1, devices: 'nope' }));
    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);

    store.set(__testing.storageKeyForUser(USER_ID), JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      devices: [
        null,
        { deviceId: '', sessions: [makeSession('s-x', 'dev-x')] },
        { deviceId: 'dev-ok', deviceName: 'OK 机', sessions: [makeSession('s-ok', 'dev-ok'), { broken: true }] },
      ],
    }));
    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    expect(snapshot.map((d) => d.deviceId)).toEqual(['dev-ok']);
    expect(snapshot[0].sessions.map((s) => s.id)).toEqual(['s-ok']);
  });

  it('keeps only the whitelisted slim fields and drops live-only / heavy fields', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [
      makeSession('s-1', 'dev-a', {
        _count: { messages: 42 },
        sdkSessionId: 'sdk-1',
        extraDirs: ['/a', '/b'],
        providerId: 'anthropic',
        totalTokenUsage: 99999,
        totalCostUsd: 1.5,
        totalMoney: { amount: 12, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        contextTokens: 4000,
        attached: true,
        deviceLinkAttached: true,
        hasDraft: true,
        hasPausedQueue: true,
        pinnedAt: isoAt(2),
        source: 'scheduler',
        orcaRole: 'lead',
        worktreePath: '/repo/demo/.claude/worktrees/x',
        remoteHostId: 'ssh-build-machine',
      }),
    ]);

    const cached = (await getCachedHomeListSnapshot(USER_ID))[0].sessions[0] as unknown as Record<string, unknown>;
    expect(cached.pinnedAt).toBe(isoAt(2));
    expect(cached.source).toBe('scheduler');
    expect(cached.orcaRole).toBe('lead');
    expect(cached.worktreePath).toBe('/repo/demo/.claude/worktrees/x');
    expect(cached.remoteHostId).toBe('ssh-build-machine');
    expect(cached.hasDraft).toBe(true);
    expect(cached.hasPausedQueue).toBe(true);
    expect(cached.totalTokenUsage).toBe(99999);
    expect(cached.totalCostUsd).toBe(1.5);
    expect(cached.totalMoney).toEqual({ amount: 12, currency: 'CNY', approximate: false, kind: 'actual-cost' });
    expect(cached.attached).toBeUndefined();
    expect(cached.deviceLinkAttached).toBeUndefined();
    expect(cached._count).toBeUndefined();
    expect(cached.sdkSessionId).toBeUndefined();
    expect(cached.extraDirs).toBeUndefined();
    expect(cached.providerId).toBeUndefined();
    expect(cached.contextTokens).toBeUndefined();
  });

  it('preserves acp agentKind, providerId, and agentDeviceId across cold-start cache round trips', async () => {
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('s-acp', 'dev-a', {
        agentKind: 'acp',
        providerId: 'acp-plugin:dsh:dsh',
        agentDeviceId: 'share:s1',
      }),
    ]);
    const [cached] = await getCachedHomeListSnapshot(USER_ID);
    expect(cached.sessions[0]).toMatchObject({
      id: 's-acp',
      agentKind: 'acp',
      providerId: 'acp-plugin:dsh:dsh',
      agentDeviceId: 'share:s1',
    });
  });

  it('drops orca worker sessions, deleted sessions and unstamped sessions', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [
      makeSession('s-keep', 'dev-a'),
      makeSession('s-worker', 'dev-a', { orcaRole: 'worker' }),
      makeSession('s-deleted', 'dev-a', { status: 'deleted' }),
      makeSession('s-nodev', '', {}),
    ]);

    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].sessions.map((s) => s.id)).toEqual(['s-keep']);
  });

  it('caps sessions per device to the newest MAX_CACHED_HOME_SESSIONS_PER_DEVICE', async () => {
    const { MAX_CACHED_HOME_SESSIONS_PER_DEVICE, cacheHomeListSnapshot, getCachedHomeListSnapshot } =
      await import('@/session/mobileHomeListCache');

    const total = MAX_CACHED_HOME_SESSIONS_PER_DEVICE + 7;
    await cacheHomeListSnapshot(USER_ID, Array.from({ length: total }, (_, index) =>
      makeSession(`s-${index}`, 'dev-a', { updatedAt: isoAt(index), createdAt: isoAt(index) })));

    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    expect(snapshot[0].sessions).toHaveLength(MAX_CACHED_HOME_SESSIONS_PER_DEVICE);
    expect(snapshot[0].sessions[0].id).toBe(`s-${total - 1}`);
    expect(snapshot[0].sessions.some((s) => s.id === 's-0')).toBe(false);
  });

  it('caps devices to the most recently active MAX_CACHED_HOME_DEVICES', async () => {
    const { MAX_CACHED_HOME_DEVICES, cacheHomeListSnapshot, getCachedHomeListSnapshot } =
      await import('@/session/mobileHomeListCache');

    const total = MAX_CACHED_HOME_DEVICES + 3;
    const sessions = Array.from({ length: total }, (_, index) =>
      makeSession(`s-${index}`, `dev-${index}`, { updatedAt: isoAt(index), createdAt: isoAt(index) }));
    await cacheHomeListSnapshot(USER_ID, sessions);

    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    expect(snapshot).toHaveLength(MAX_CACHED_HOME_DEVICES);
    expect(snapshot[0].deviceId).toBe(`dev-${total - 1}`);
    expect(snapshot.some((d) => d.deviceId === 'dev-0')).toBe(false);
  });

  it('truncates oversized text fields', async () => {
    const { MAX_CACHED_HOME_TEXT_CHARS, cacheHomeListSnapshot, getCachedHomeListSnapshot } =
      await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [
      makeSession('s-long', 'dev-a', {
        projectDir: '/repo/demo',
        title: 'T'.repeat(MAX_CACHED_HOME_TEXT_CHARS * 3),
        preview: 'P'.repeat(MAX_CACHED_HOME_TEXT_CHARS * 3),
        pinnedAt: isoAt(1),
        summary: 'S'.repeat(MAX_CACHED_HOME_TEXT_CHARS * 3),
        workingDir: `/repo/${'d'.repeat(MAX_CACHED_HOME_TEXT_CHARS * 3)}`,
      }),
    ]);

    const cached = (await getCachedHomeListSnapshot(USER_ID))[0].sessions[0];
    expect(cached.title).toHaveLength(MAX_CACHED_HOME_TEXT_CHARS);
    expect(cached.preview).toHaveLength(MAX_CACHED_HOME_TEXT_CHARS);
    expect(cached.summary).toHaveLength(MAX_CACHED_HOME_TEXT_CHARS);
    expect(cached.workingDir).toHaveLength(MAX_CACHED_HOME_TEXT_CHARS);
  });

  it('shrinks per-device session count when the serialized payload exceeds the byte cap', async () => {
    const {
      MAX_CACHED_HOME_DEVICES,
      MAX_CACHED_HOME_LIST_BYTES,
      MAX_CACHED_HOME_SESSIONS_PER_DEVICE,
      MAX_CACHED_HOME_TEXT_CHARS,
      __testing,
      cacheHomeListSnapshot,
      getCachedHomeListSnapshot,
    } = await import('@/session/mobileHomeListCache');

    const fat = (index: number, deviceId: string) => makeSession(`s-${deviceId}-${index}`, deviceId, {
      title: 'T'.repeat(MAX_CACHED_HOME_TEXT_CHARS),
      preview: 'P'.repeat(MAX_CACHED_HOME_TEXT_CHARS),
      workingDir: '/'.padEnd(MAX_CACHED_HOME_TEXT_CHARS, 'w'),
      worktreePath: '/'.padEnd(MAX_CACHED_HOME_TEXT_CHARS, 'x'),
      updatedAt: isoAt(index),
      createdAt: isoAt(index),
    });
    const sessions: RemoteSession[] = [];
    for (let d = 0; d < MAX_CACHED_HOME_DEVICES; d += 1) {
      for (let i = 0; i < MAX_CACHED_HOME_SESSIONS_PER_DEVICE; i += 1) sessions.push(fat(i, `dev-${d}`));
    }
    await cacheHomeListSnapshot(USER_ID, sessions);

    const raw = store.get(__testing.storageKeyForUser(USER_ID));
    expect(raw).toBeDefined();
    expect(raw!.length).toBeLessThanOrEqual(MAX_CACHED_HOME_LIST_BYTES);
    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    expect(snapshot).toHaveLength(MAX_CACHED_HOME_DEVICES);
    expect(snapshot[0].sessions.length).toBeLessThan(MAX_CACHED_HOME_SESSIONS_PER_DEVICE);
    expect(snapshot[0].sessions.length).toBeGreaterThan(0);
  });

  it('writing an empty snapshot clears the cache entry', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [makeSession('s-1', 'dev-a')]);
    expect(store.size).toBe(1);
    await cacheHomeListSnapshot(USER_ID, []);
    expect(store.size).toBe(0);
    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);
  });

  it('debounces scheduled persists and writes only the latest snapshot', async () => {
    const { __testing, scheduleHomeListSnapshotPersist } = await import('@/session/mobileHomeListCache');

    vi.useFakeTimers();
    const firstCollect = vi.fn(() => [makeSession('s-old', 'dev-a')]);
    const secondCollect = vi.fn(() => [makeSession('s-new', 'dev-a')]);
    scheduleHomeListSnapshotPersist(USER_ID, firstCollect, 50);
    scheduleHomeListSnapshotPersist(USER_ID, secondCollect, 50);

    await vi.advanceTimersByTimeAsync(40);
    expect(store.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(firstCollect).not.toHaveBeenCalled();
    expect(secondCollect).toHaveBeenCalledTimes(1);
    const raw = store.get(__testing.storageKeyForUser(USER_ID));
    expect(raw).toBeDefined();
    expect(raw!.includes('s-new')).toBe(true);
    expect(raw!.includes('s-old')).toBe(false);
  });

  it('clearCachedHomeListSnapshot removes the entry and cancels pending persists', async () => {
    const { __testing, cacheHomeListSnapshot, clearCachedHomeListSnapshot, scheduleHomeListSnapshotPersist } =
      await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [makeSession('s-1', 'dev-a')]);
    expect(store.has(__testing.storageKeyForUser(USER_ID))).toBe(true);

    vi.useFakeTimers();
    scheduleHomeListSnapshotPersist(USER_ID, () => [makeSession('s-leak', 'dev-a')], 50);
    await clearCachedHomeListSnapshot();
    await vi.advanceTimersByTimeAsync(120);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store.has(__testing.storageKeyForUser(USER_ID))).toBe(false);
  });

  it('keeps storage empty when a clear overlaps removal of a missing session', async () => {
    const { removeMissingHomeSession, clearCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    await cacheHomeListSnapshot(USER_ID, [makeSession('missing', 'a'), makeSession('private', 'a')]);
    let resume!: () => void;
    const reading = new Promise<void>(started => {
      vi.mocked(storage.getItem).mockImplementationOnce(key => new Promise(resolve => {
        const snapshot = store.get(key) ?? null;
        resume = () => resolve(snapshot);
        started();
      }));
    });
    const removal = removeMissingHomeSession(USER_ID, 'a', 'missing', () => true);
    await reading;
    const clear = clearCachedHomeListSnapshot();
    await Promise.resolve();
    resume();
    await Promise.all([removal, clear]);
    expect(store.size).toBe(0);
  });

  it('scopes the cache per user: another account never reads a previous account snapshot', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [makeSession('s-private', 'dev-a')]);
    await expect(getCachedHomeListSnapshot('user-2')).resolves.toEqual([]);
    const own = await getCachedHomeListSnapshot(USER_ID);
    expect(own[0].sessions.map((s) => s.id)).toEqual(['s-private']);
    await expect(getCachedHomeListSnapshot('')).resolves.toEqual([]);
    const sizeBefore = store.size;
    await cacheHomeListSnapshot('', [makeSession('s-noop', 'dev-a')]);
    expect(store.size).toBe(sizeBefore);
  });

  it('clears every account key plus the deprecated v1 global key on logout', async () => {
    const { __testing, cacheHomeListSnapshot, clearCachedHomeListSnapshot, getCachedHomeListSnapshot } =
      await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [makeSession('s-1', 'dev-a')]);
    await cacheHomeListSnapshot('user-2', [makeSession('s-2', 'dev-b')]);
    store.set(__testing.legacyStorageKey, JSON.stringify({ version: 1, devices: [] }));

    await clearCachedHomeListSnapshot();
    expect(store.size).toBe(0);

    store.set(__testing.legacyStorageKey, 'stale');
    await getCachedHomeListSnapshot(USER_ID);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.has(__testing.legacyStorageKey)).toBe(false);
  });

  it('keeps the initial order and offline seed but drops cached rows excluded by the raw directory before writing', async () => {
    const { remoteSessionStore, sessionPendingWrites } = await import('@/session/remoteSessionStore');
    const { reconcileHomeListSeeds, restoreHomeListBeforeSync } = await import('@/session/homeListRestore');
    const { clearCachedHomeListSnapshot, getCachedHomeListState, prefetchCachedHomeListState,
      rememberHomeDisplayOrder, scheduleHomeListSnapshotPersist } = await import('@/session/mobileHomeListCache');
    const order = { scope: 'all', keys: ['offline', 'old'] };
    const projected = [computer('a', true), computer('b', false), computer('disabled', false), computer('removed', false)];
    const raw = [computer('a', true), computer('b', false), { ...computer('disabled', true), remoteControlEnabled: false }];
    vi.useFakeTimers();
    remoteSessionStore.clear();
    try {
      await clearCachedHomeListSnapshot();
      rememberHomeDisplayOrder(USER_ID, order);
      await cacheHomeListSnapshot(USER_ID, [
        makeSession('old', 'a'), makeSession('offline', 'b'), makeSession('excluded', 'disabled'),
        makeSession('missing', 'removed'), makeSession('pending', 'removed'),
      ]);
      prefetchCachedHomeListState(USER_ID);
      const read = startBoundedStartupRead(getCachedHomeListState(USER_ID), { devices: [], displayOrder: null });
      const initial = await read.initial;
      expect(initial.timedOut).toBe(false);
      expect(initial.value.displayOrder).toEqual(order);
      expect(restoreHomeListBeforeSync(USER_ID, initial.value, 'cleared', true, 0)).toBe(true);
      expect(remoteSessionStore.getHomeSessions()).toHaveLength(5);
      remoteSessionStore.upsertDeviceSession('disabled', 'Current', makeSession('live', 'disabled'));
      const release = sessionPendingWrites.track('pending', ['title']);
      try {
        reconcileHomeListSeeds(raw, projected);
        expect(remoteSessionStore.getSessions().map(row => row.id).sort()).toEqual(['live', 'offline', 'old', 'pending']);
      } finally {
        release();
      }
      remoteSessionStore.setDeviceSessions('a', 'A', []);
      reconcileHomeListSeeds(raw, projected);
      scheduleHomeListSnapshotPersist(USER_ID, () => remoteSessionStore.getSessions());
      await vi.advanceTimersByTimeAsync(1201);
      const saved = await getCachedHomeListState(USER_ID);
      expect(saved.displayOrder).toEqual(order);
      expect(saved.devices.flatMap(device => device.sessions.map(row => row.id)).sort()).toEqual(['live', 'offline']);
    } finally {
      remoteSessionStore.clear();
      await clearCachedHomeListSnapshot();
      vi.useRealTimers();
    }
  });

  it('retains a timed-out read for the first sync without seeding a cleared roster', async () => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    const { restoreHomeListBeforeSync, restoreHomeListAfterSync } = await import('@/session/homeListRestore');
    const { clearCachedHomeListSnapshot, getCachedHomeListState } = await import('@/session/mobileHomeListCache');
    const directory = [computer('a', true), computer('b', false)];
    remoteSessionStore.clear();
    vi.useFakeTimers();
    try {
      await clearCachedHomeListSnapshot();
      await cacheHomeListSnapshot(USER_ID, [
        makeSession('old', 'a'), makeSession('offline', 'b'), makeSession('unbound', 'removed'),
      ]);
      const snapshot = await getCachedHomeListState(USER_ID);
      const read = startBoundedStartupRead(new Promise<typeof snapshot>(resolve => {
        setTimeout(() => resolve(snapshot), 2001);
      }), { devices: [], displayOrder: null });
      await vi.advanceTimersByTimeAsync(2000);
      expect((await read.initial).timedOut).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      const late = await read.completion;
      expect(late.ok).toBe(true);
      const retain = vi.fn<(pending: typeof snapshot) => void>();
      for (const access of [null, undefined]) {
        expect(restoreHomeListBeforeSync(USER_ID, late.value, 'cleared', false, access, retain)).toBe(false);
      }
      expect(retain).not.toHaveBeenCalled();
      expect(restoreHomeListBeforeSync(USER_ID, late.value, 'cleared', false, 0, retain)).toBe(false);
      expect(retain).toHaveBeenCalledExactlyOnceWith(snapshot);
      expect(remoteSessionStore.getSessions()).toEqual([]);
      remoteSessionStore.setDeviceSessions('a', 'A', []);
      restoreHomeListAfterSync(USER_ID, retain.mock.calls[0][0], directory, directory);
      expect(remoteSessionStore.getHomeSessions().map(row => row.id)).toEqual(['offline']);
      await vi.advanceTimersByTimeAsync(1201);
      expect((await getCachedHomeListSnapshot(USER_ID)).map(device => device.deviceId)).toEqual(['b']);
    } finally {
      remoteSessionStore.clear();
      await clearCachedHomeListSnapshot();
    }
  });

  it('keeps a joined shared task when offline presence races the account directory', async () => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    const { reconcileHomeListSeeds, restoreHomeListBeforeSync } = await import('@/session/homeListRestore');
    const { clearCachedHomeListSnapshot, getCachedHomeListState, scheduleHomeListSnapshotPersist } =
      await import('@/session/mobileHomeListCache');
    const peer = sharedTaskHostPeer('joined', 'host');
    const raw = [computer('a', true)];
    const presence = patchDeviceViewsWithPresence([computer('removed', false)], {
      deviceId: peer, deviceName: 'Host', platform: 'darwin', appVersion: 'test',
      online: false, remoteControlEnabled: false, busy: false, lastSeenAt: 1,
    }, 'self');
    const projected = mergeDeviceViewsWithFreshPresence(raw, presence.devices, new Set([peer, 'removed']));
    remoteSessionStore.clear();
    vi.useFakeTimers();
    try {
      await clearCachedHomeListSnapshot();
      await cacheHomeListSnapshot(USER_ID, [makeSession('shared', peer), makeSession('ghost', 'removed')]);
      const snapshot = await getCachedHomeListState(USER_ID);
      expect(restoreHomeListBeforeSync(USER_ID, snapshot, 'cleared', true, 0)).toBe(true);
      expect(remoteSessionStore.getHomeSessions()).toHaveLength(2);
      expect(projected.map(device => device.deviceId)).toContain(peer);
      reconcileHomeListSeeds(raw, projected);
      expect(remoteSessionStore.getHomeSessions().map(row => row.id)).toEqual(['shared']);
      scheduleHomeListSnapshotPersist(USER_ID, () => remoteSessionStore.getSessions());
      await vi.advanceTimersByTimeAsync(1201);
      expect((await getCachedHomeListSnapshot(USER_ID)).map(device => device.deviceId)).toEqual([peer]);
      remoteSessionStore.removeDevice(peer);
      reconcileHomeListSeeds(raw, projected);
      scheduleHomeListSnapshotPersist(USER_ID, () => remoteSessionStore.getSessions());
      await vi.advanceTimersByTimeAsync(1201);
      expect(await getCachedHomeListSnapshot(USER_ID)).toEqual([]);
    } finally {
      remoteSessionStore.clear();
      await clearCachedHomeListSnapshot();
    }
  });

  it.each([false, true])('restores only the unsynced computer when the startup read finishes late (already flushed: %s)', async flushed => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    const { restoreHomeListAfterSync } = await import('@/session/homeListRestore');
    const { clearCachedHomeListSnapshot, getCachedHomeListState, prefetchCachedHomeListState, scheduleHomeListSnapshotPersist } =
      await import('@/session/mobileHomeListCache');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const devices = [computer('a', true), computer('b', false)];
    vi.useFakeTimers();
    remoteSessionStore.clear();
    try {
      await clearCachedHomeListSnapshot();
      await cacheHomeListSnapshot(USER_ID, [makeSession('old', 'a'), makeSession('offline', 'b')]);
      let deliver!: () => void;
      vi.mocked(storage.getItem).mockImplementationOnce(key => new Promise(resolve => {
        const saved = store.get(key) ?? null;
        deliver = () => resolve(saved);
      }));
      prefetchCachedHomeListState(USER_ID);
      const read = startBoundedStartupRead(getCachedHomeListState(USER_ID), { devices: [], displayOrder: null });
      await vi.advanceTimersByTimeAsync(2000);
      expect((await read.initial).timedOut).toBe(true);
      remoteSessionStore.markDevicesOffline(['b']);
      remoteSessionStore.setDeviceSessions('a', 'a', [makeSession('fresh', 'a')]);
      scheduleHomeListSnapshotPersist(USER_ID, () => remoteSessionStore.getSessions());
      await vi.advanceTimersByTimeAsync(flushed ? 1201 : 1);
      deliver();
      const late = await read.completion;
      expect(late.ok).toBe(true);
      restoreHomeListAfterSync(USER_ID, late.value, devices, devices);
      expect(remoteSessionStore.getHomeSessions().map(row => row.id).sort()).toEqual(['fresh', 'offline']);
      expect(remoteSessionStore.getSessions().find(row => row.id === 'offline')).toMatchObject({
        cacheSeeded: true, deviceLinkDeviceName: 'Current b',
      });
      await vi.advanceTimersByTimeAsync(1200);
      const persisted = await getCachedHomeListSnapshot(USER_ID);
      expect(persisted.flatMap(device => device.sessions.map(row => row.id)).sort()).toEqual(['fresh', 'offline']);
    } finally {
      remoteSessionStore.clear();
      await clearCachedHomeListSnapshot();
    }
  });

  it('requires current directory membership and access even for devices absent from memory during sync', async () => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    const { restoreHomeListAfterSync } = await import('@/session/homeListRestore');
    const { revokedDevicesStore } = await import('@/device-link/revokedDevicesStore');
    const { getCachedHomeListState } = await import('@/session/mobileHomeListCache');
    const directory = [computer('empty', true), computer('revoked', false), computer('disabled', true),
      computer('archived', false), computer('deleted', false),
      { ...computer('directory-disabled', true), remoteControlEnabled: false }];
    const current = [...directory, computer('unbound', false)].map(device => {
      if (device.deviceId === 'disabled') return { ...device, remoteControlEnabled: false };
      if (device.deviceId === 'directory-disabled') return computer(device.deviceId, false);
      return device;
    });
    remoteSessionStore.clear();
    try {
      await cacheHomeListSnapshot(USER_ID, current.map(device => makeSession(device.deviceId, device.deviceId)));
      const snapshot = await getCachedHomeListState(USER_ID);
      remoteSessionStore.setDeviceSessions('empty', 'empty', []);
      revokedDevicesStore.markRevoked('revoked');
      for (const status of ['archived', 'deleted'] as const) {
        remoteSessionStore.applySessionPatch(status, status, { status });
      }
      restoreHomeListAfterSync(USER_ID, snapshot, directory, current);
      expect(remoteSessionStore.getSessions()).toEqual([]);
    } finally {
      revokedDevicesStore.clearAll();
      remoteSessionStore.clear();
    }
  });

  it('restores the home cache when an outbox task arrived before the full list', async () => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');
    remoteSessionStore.clear();
    try {
      await cacheHomeListSnapshot(USER_ID, [makeSession('s-outbox', 'dev-a'), makeSession('s-other', 'dev-a')]);
      const snapshot = await getCachedHomeListSnapshot(USER_ID);
      const restored = makeSession('s-outbox', 'dev-a', { title: 'restored draft', pendingLocalCreation: true });
      remoteSessionStore.upsertDeviceSession('dev-a', 'current computer', restored);
      remoteSessionStore.hydrateDeviceSessionsIfEmpty('dev-a', 'cached computer', snapshot[0].sessions);
      expect(remoteSessionStore.getSessions().map(s => s.id).sort()).toEqual(['s-other', 's-outbox']);
      expect(remoteSessionStore.getSessions().find(s => s.id === 's-outbox')).toMatchObject({
        title: 'restored draft', pendingLocalCreation: true, deviceLinkDeviceName: 'current computer',
      });
      expect(remoteSessionStore.getSessions().find(s => s.id === 's-outbox')?.cacheSeeded).toBeUndefined();
      expect(remoteSessionStore.getSessions().find(s => s.id === 's-other')?.cacheSeeded).toBe(true);
      remoteSessionStore.setDeviceSessions('dev-a', 'current computer', [makeSession('s-new', 'dev-a')]);
      expect(remoteSessionStore.getSessions().map(s => s.id).sort()).toEqual(['s-new', 's-outbox']);
    } finally { remoteSessionStore.clear(); }
  });

  it.each(['empty-list', 'removed-device', 'deleted', 'archived'] as const)(
    'does not restore stale home rows after %s', async (boundary) => {
      const { remoteSessionStore } = await import('@/session/remoteSessionStore');
      remoteSessionStore.clear();
      try {
        const cached = [makeSession('s-old', 'dev-a'), makeSession('s-other', 'dev-a')];
        remoteSessionStore.upsertDeviceSession('dev-a', 'computer', cached[0]);
        if (boundary === 'empty-list') remoteSessionStore.setDeviceSessions('dev-a', 'computer', []);
        else if (boundary === 'removed-device') remoteSessionStore.removeDevice('dev-a');
        else remoteSessionStore.applySessionPatch('dev-a', 's-old', { status: boundary });
        remoteSessionStore.hydrateDeviceSessionsIfEmpty('dev-a', 'computer', cached);
        expect(remoteSessionStore.getSessions()).toEqual([]);
      } finally { remoteSessionStore.clear(); }
    },
  );

  it('hydrateDeviceSessionsIfEmpty seeds an absent shard and never clobbers fresh data', async () => {
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    remoteSessionStore.clear();
    await cacheHomeListSnapshot(USER_ID, [makeSession('s-cached', 'dev-a', { updatedAt: isoAt(2) })]);
    const snapshot = await getCachedHomeListSnapshot(USER_ID);

    remoteSessionStore.hydrateDeviceSessionsIfEmpty('dev-a', '电脑 dev-a', snapshot[0].sessions);
    expect(remoteSessionStore.getSessions().map((s) => s.id)).toEqual(['s-cached']);
    expect(remoteSessionStore.getSessions()[0].deviceLinkDeviceId).toBe('dev-a');
    expect(remoteSessionStore.getSessions()[0].cacheSeeded).toBe(true);

    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('dev-a', '电脑 dev-a', [makeSession('s-fresh', 'dev-a')]);
    remoteSessionStore.hydrateDeviceSessionsIfEmpty('dev-a', '电脑 dev-a', snapshot[0].sessions);
    expect(remoteSessionStore.getSessions().map((s) => s.id)).toEqual(['s-fresh']);

    remoteSessionStore.clear();
    remoteSessionStore.hydrateDeviceSessionsIfEmpty('dev-a', '电脑 dev-a', snapshot[0].sessions);
    remoteSessionStore.setDeviceSessions('dev-a', '电脑 dev-a', [makeSession('s-fresh-2', 'dev-a')]);
    expect(remoteSessionStore.getSessions().map((s) => s.id)).toEqual(['s-fresh-2']);
    expect(remoteSessionStore.getSessions()[0].cacheSeeded).toBeUndefined();
    remoteSessionStore.clear();
  });

  it('preserves imChannel in cold-start cache', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('wx-group', 'mac', { source: 'plugin', imChannel: 'wechat' }),
      makeSession('ordinary', 'mac', { source: 'desktop' }),
    ]);
    const [cached] = await getCachedHomeListSnapshot(USER_ID);
    const byId = new Map(cached.sessions.map((row) => [row.id, row]));
    expect(byId.get('wx-group')?.imChannel).toBe('wechat');
    expect(byId.get('ordinary')?.imChannel).toBeUndefined();
  });
});

describe('utf8ByteLength', () => {
  it('按 UTF-8 编码宽度计字节:ASCII=1、中文=3、emoji(代理对)=4', async () => {
    const { utf8ByteLength } = await import('@/session/mobileHomeListCache');
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('会话')).toBe(6);
    expect(utf8ByteLength('\u00e9')).toBe(2);
    expect(utf8ByteLength('\ud83d\ude00')).toBe(4);
    expect(utf8ByteLength('')).toBe(0);
  });
});

it('preserves valid task tags across offline cache reads and drops invalid colors', async () => {
  const { cacheHomeListSnapshot, getCachedHomeListSnapshot } =
    await import('@/session/mobileHomeListCache');
  const tag = {
    id: 'work',
    name: 'Work',
    color: 'blue' as const,
    favoriteOrder: null,
    revision: 1,
  };
  await cacheHomeListSnapshot(USER_ID, [
    makeSession('tagged', 'dev-a', {
      tags: [tag, { ...tag, id: 'invalid', color: 'invalid' } as never],
    }),
  ]);
  expect((await getCachedHomeListSnapshot(USER_ID))[0].sessions[0].tags).toEqual([tag]);
});


describe('cached Home display order', () => {
  it('round-trips order with the same account snapshot and drops it on logout', async () => {
    const { rememberHomeDisplayOrder, cacheHomeListSnapshot, getCachedHomeListState, clearCachedHomeListSnapshot } =
      await import('@/session/mobileHomeListCache');
    const order = { scope: 'device-a/activity', keys: ['project:b', 'project:a'] };
    rememberHomeDisplayOrder(USER_ID, order);
    await cacheHomeListSnapshot(USER_ID, [makeSession('s1', 'dev-a')]);
    expect((await getCachedHomeListState(USER_ID)).displayOrder).toEqual(order);
    await cacheHomeListSnapshot('other-account', [makeSession('s2', 'dev-b')]);
    expect((await getCachedHomeListState('other-account')).displayOrder).toBeNull();
    await clearCachedHomeListSnapshot();
    await cacheHomeListSnapshot(USER_ID, [makeSession('s1', 'dev-a')]);
    expect((await getCachedHomeListState(USER_ID)).displayOrder).toBeNull();
  });

  it('keeps old snapshots readable and ignores malformed or oversized order metadata', async () => {
    const { __testing, cacheHomeListSnapshot, getCachedHomeListState } = await import('@/session/mobileHomeListCache');
    await cacheHomeListSnapshot(USER_ID, [makeSession('s1', 'dev-a')]);
    const key = __testing.storageKeyForUser(USER_ID);
    const base = JSON.parse(store.get(key)!);
    for (const displayOrder of [undefined, { scope: 'all', keys: [42] }, { scope: 'all', keys: Array(1001).fill('a') }]) {
      store.set(key, JSON.stringify({ ...base, displayOrder }));
      const restored = await getCachedHomeListState(USER_ID);
      expect(restored.devices[0].sessions[0].id).toBe('s1');
      expect(restored.displayOrder).toBeNull();
    }
  });

  it('skips redundant AsyncStorage writes when snapshot content is unchanged across calls', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const { cacheHomeListSnapshot, clearCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');
    await clearCachedHomeListSnapshot();
    const setItemSpy = vi.spyOn(AsyncStorage, 'setItem');
    try {
      const sessions = [makeSession('s1', 'dev-a', { title: 'Same' })];
      await cacheHomeListSnapshot(USER_ID, sessions);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      await cacheHomeListSnapshot(USER_ID, [makeSession('s1', 'dev-a', { title: 'Same' })]);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      await cacheHomeListSnapshot(USER_ID, [makeSession('s1', 'dev-a', { title: 'Updated' })]);
      expect(setItemSpy).toHaveBeenCalledTimes(2);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('reuses a splash-prefetched snapshot on first mount and drops it on logout', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      cacheHomeListSnapshot,
      clearCachedHomeListSnapshot,
      getCachedHomeListState,
      prefetchCachedHomeListState,
    } = await import('@/session/mobileHomeListCache');
    await clearCachedHomeListSnapshot();
    await cacheHomeListSnapshot(USER_ID, [makeSession('s1', 'dev-a', { title: 'Warm' })]);
    const getItemSpy = vi.spyOn(AsyncStorage, 'getItem');
    try {
      prefetchCachedHomeListState(USER_ID);
      prefetchCachedHomeListState(USER_ID);
      const restored = await getCachedHomeListState(USER_ID);
      expect(restored.devices[0]?.sessions[0]?.title).toBe('Warm');
      expect(getItemSpy).toHaveBeenCalledTimes(1);

      prefetchCachedHomeListState(USER_ID);
      await clearCachedHomeListSnapshot();
      const afterLogout = await getCachedHomeListState(USER_ID);
      expect(afterLogout.devices).toEqual([]);
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('preserves confirmed ordinary source: null while keeping unknown source undefined', async () => {
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('confirmed-null', 'mac', { source: null }),
      makeSession('confirmed-desktop', 'mac', { source: 'desktop' }),
      makeSession('unknown-source', 'mac', { source: undefined }),
    ]);
    const [cached] = await getCachedHomeListSnapshot(USER_ID);
    const byId = new Map(cached.sessions.map((row) => [row.id, row]));
    expect(byId.get('confirmed-null')?.source).toBeNull();
    expect(byId.get('confirmed-desktop')?.source).toBe('desktop');
    expect(byId.get('unknown-source')?.source).toBeUndefined();
  });

  it('flushes a pending debounced snapshot immediately when flushHomeListSnapshotPersist is called', async () => {
    const {
      clearCachedHomeListSnapshot,
      flushHomeListSnapshotPersist,
      getCachedHomeListSnapshot,
      scheduleHomeListSnapshotPersist,
    } = await import('@/session/mobileHomeListCache');
    await clearCachedHomeListSnapshot();
    scheduleHomeListSnapshotPersist(USER_ID, () => [makeSession('s-flush', 'dev-a', { title: 'Flushed' })], 60_000);
    expect(await getCachedHomeListSnapshot(USER_ID)).toEqual([]);
    await flushHomeListSnapshotPersist();
    const restored = await getCachedHomeListSnapshot(USER_ID);
    expect(restored[0]?.sessions[0]?.title).toBe('Flushed');
  });
});
