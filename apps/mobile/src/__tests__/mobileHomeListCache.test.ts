import { startLocalStallWork, startStallWork } from '@/debug/stallWork';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBackgroundCacheFlushers } from '@/session/backgroundCacheFlushRegistry';
import {
  cacheHomeListSnapshot,
  prefetchCachedHomeListState,
  getHomeDeviceDirectoryScopeKey,
  getCachedHomeListSnapshot,
  getHomeDeviceDeletions,
  MAX_CACHED_HOME_LIST_BYTES,
  MAX_CACHED_UNREAD_RUN_IDS,
  MIN_CACHED_HOME_SESSIONS_PER_DEVICE,
  __testing as cacheTesting,
  reconcileHomeDeviceDeletions,
  removeDeletedHomeDevice,
} from '@/session/mobileHomeListCache';
import { hydrateRemoteProjectAliases, refreshRemoteProjectAliases, remoteProjectAliasesSnapshot, setRemoteProjectAliasesAccount } from '@/session/remoteProjectAliases';
import { hasPendingSessionInterruption } from '@cindy/maker-shared/session-activity';
import { resolveProjectAliasForSessions } from '@cindy/maker-shared/project-alias-sync';
import type { RemoteSessionScheduleInfo } from '@cindy/maker-shared/session-list';
import type { RemoteSession } from '@/session/types';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { unarchiveSessionAfterSend } from '@/session/unarchiveAfterSend';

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
  it('attributes synchronous home snapshot preparation without storage time', async () => {
    let now = 0;
    const local = startLocalStallWork(() => now);
    const automaticNow = vi.fn(() => now);
    const automatic = startStallWork(automaticNow);
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async () => { now += 7_000; });
    const inboxSignals = new Map<string, never>();
    const entries = inboxSignals[Symbol.iterator].bind(inboxSignals);
    inboxSignals[Symbol.iterator] = () => {
      now += 4_000;
      return entries();
    };
    try {
      await cacheHomeListSnapshot('timed-snapshot', [makeSession('s1', 'd1')], 'timed-snapshot', { inboxSignals });
      expect(now).toBe(11_000);
      expect(automaticNow).not.toHaveBeenCalled();
      expect(local.takePhase(true)).toEqual({ phase: 'home_snapshot', phaseMs: 4_000 });
    } finally {
      local.stop();
      automatic.stop();
    }
  });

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

  it('keeps a deletion across delayed reads and writes and allows fresh tasks after re-adding the device', async () => {
    const accountId = 'readded-home-device-account';
    const removed = makeSession('removed-task', 'removed-device');
    const offline = makeSession('offline-task', 'offline-device');
    const directory = [{ deviceId: 'removed-device' }, { deviceId: 'offline-device' }];
    await cacheHomeListSnapshot(accountId, [removed, offline]);

    const beforeDeletion = getHomeDeviceDeletions(accountId);
    await removeDeletedHomeDevice(accountId, 'removed-device');
    reconcileHomeDeviceDeletions(accountId, directory, beforeDeletion);
    expect(getHomeDeviceDeletions(accountId).has('removed-device')).toBe(true);

    const staleWrite = cacheHomeListSnapshot(accountId, [removed, offline]);
    const readDuringDeletion = getCachedHomeListSnapshot(accountId);
    reconcileHomeDeviceDeletions(accountId, directory, getHomeDeviceDeletions(accountId));
    expect(getHomeDeviceDeletions(accountId).has('removed-device')).toBe(false);
    await staleWrite;
    expect((await readDuringDeletion).map(({ deviceId }) => deviceId)).toEqual(['offline-device']);
    expect((await getCachedHomeListSnapshot(accountId)).map(({ deviceId }) => deviceId)).toEqual(['offline-device']);

    await cacheHomeListSnapshot(accountId, [makeSession('fresh-task', 'removed-device'), offline]);
    const snapshot = await getCachedHomeListSnapshot(accountId);
    expect(snapshot.find(({ deviceId }) => deviceId === 'removed-device')?.sessions.map(({ id }) => id)).toEqual(['fresh-task']);
  });

  it('isolates a confirmed deletion by account region and relay directory', async () => {
    const accountId = 'same-membership-id';
    const officialAccountKey = 'global:same-membership-id';
    const cnAccountKey = 'cn:same-membership-id';
    const officialScope = getHomeDeviceDirectoryScopeKey(officialAccountKey);
    const removed = makeSession('official-task', 'shared-device');
    const offline = makeSession('official-offline-task', 'offline-device');

    try {
      setActiveSelfHostedRelay(null);
      const cnOfficialScope = getHomeDeviceDirectoryScopeKey(cnAccountKey);
      await cacheHomeListSnapshot(accountId, [removed, offline]);
      expect((await getCachedHomeListSnapshot(accountId, officialScope)).map(({ deviceId }) => deviceId))
        .toEqual(['shared-device', 'offline-device']);
      await removeDeletedHomeDevice(accountId, 'shared-device', officialScope);
      expect(getHomeDeviceDeletions(officialScope).has('shared-device')).toBe(true);
      expect((await getCachedHomeListSnapshot(accountId, cnOfficialScope)).map(({ deviceId }) => deviceId)).toEqual([]);
      await cacheHomeListSnapshot(accountId, [makeSession('cn-task', 'shared-device')], cnOfficialScope);
      expect((await getCachedHomeListSnapshot(accountId, cnOfficialScope)).map(({ deviceId }) => deviceId))
        .toEqual(['shared-device']);

      const relay = {
        relayId: 'relay-a',
        name: 'Relay A',
        baseUrl: 'https://relay-a.example.invalid',
        credential: null,
        signing: null,
      };
      setActiveSelfHostedRelay(relay);
      const relayScope = getHomeDeviceDirectoryScopeKey(officialAccountKey);
      const cnRegionScope = getHomeDeviceDirectoryScopeKey(cnAccountKey);
      const relayTask = makeSession('relay-task', 'shared-device');
      const relayOfflineTask = makeSession('relay-offline-task', 'offline-device');
      await cacheHomeListSnapshot(accountId, [relayTask, relayOfflineTask], relayScope);

      expect(relayScope).not.toBe(officialScope);
      expect(cnRegionScope).not.toBe(relayScope);
      expect(getHomeDeviceDeletions(relayScope).has('shared-device')).toBe(false);
      expect(getHomeDeviceDeletions(cnRegionScope).has('shared-device')).toBe(false);
      expect((await getCachedHomeListSnapshot(accountId, relayScope)).map(({ deviceId }) => deviceId))
        .toEqual(['shared-device', 'offline-device']);

      setActiveSelfHostedRelay(null);
      expect((await getCachedHomeListSnapshot(accountId, officialScope)).map(({ deviceId }) => deviceId))
        .toEqual(['offline-device']);
      expect((await getCachedHomeListSnapshot(accountId, cnOfficialScope)).map(({ deviceId }) => deviceId))
        .toEqual(['shared-device']);
    } finally {
      setActiveSelfHostedRelay(null);
    }
  });

  it('persists a confirmed status only in the selected account region and relay directory', async () => {
    const { cacheConfirmedHomeSessionStatus } = await import('@/session/mobileHomeListCache');
    const accountId = 'same-status-membership-id';
    const globalAccountKey = 'global:same-status-membership-id';
    const cnAccountKey = 'cn:same-status-membership-id';
    const globalOfficialScope = getHomeDeviceDirectoryScopeKey(globalAccountKey);
    const cnOfficialScope = getHomeDeviceDirectoryScopeKey(cnAccountKey);
    const officialTask = makeSession('official-status-task', 'shared-device', {
      status: 'archived', archivedAt: isoAt(2),
    });
    const cnTask = makeSession('cn-status-task', 'shared-device', {
      status: 'archived', archivedAt: isoAt(3),
    });
    const relay = {
      relayId: 'relay-status',
      name: 'Relay status',
      baseUrl: 'https://relay-status.example.invalid',
      credential: null,
      signing: null,
    };

    try {
      setActiveSelfHostedRelay(null);
      await cacheHomeListSnapshot(accountId, [officialTask], globalOfficialScope);
      await cacheHomeListSnapshot(accountId, [cnTask], cnOfficialScope);
      setActiveSelfHostedRelay(relay);
      const globalRelayScope = getHomeDeviceDirectoryScopeKey(globalAccountKey);
      const relayTask = makeSession('relay-status-task', 'shared-device', {
        status: 'archived', archivedAt: isoAt(4),
      });
      await cacheHomeListSnapshot(accountId, [relayTask], globalRelayScope);

      await cacheConfirmedHomeSessionStatus(accountId, 'shared-device', relayTask.id, {
        status: 'active', updatedAt: isoAt(5),
      }, () => true, globalRelayScope);

      expect((await getCachedHomeListSnapshot(accountId, globalRelayScope))[0].sessions[0])
        .toMatchObject({ status: 'active', archivedAt: null, updatedAt: isoAt(5) });
      setActiveSelfHostedRelay(null);
      expect((await getCachedHomeListSnapshot(accountId, globalOfficialScope))[0].sessions[0])
        .toMatchObject({ status: 'archived', archivedAt: isoAt(2) });
      expect((await getCachedHomeListSnapshot(accountId, cnOfficialScope))[0].sessions[0])
        .toMatchObject({ status: 'archived', archivedAt: isoAt(3) });
    } finally {
      setActiveSelfHostedRelay(null);
    }
  });

  it('persists a confirmed device removal after one transient snapshot write error', async () => {
    const { default: storage } = await import('@react-native-async-storage/async-storage');
    const accountId = 'retry-deleted-home-device';
    const removed = makeSession('removed-task', 'removed-device');
    const offline = makeSession('offline-task', 'offline-device');
    await cacheHomeListSnapshot(accountId, [removed, offline]);
    vi.mocked(storage.setItem).mockRejectedValueOnce(new Error('temporary write error'));
    await removeDeletedHomeDevice(accountId, 'removed-device');

    const saved = JSON.parse(store.get(`xdt.mobileHomeListCache.v2.${accountId}`)!);
    expect(saved.devices.map(({ deviceId }: { deviceId: string }) => deviceId)).toEqual(['offline-device']);
  });

  it('retains lane ownership, creator avatars and snooze deadlines across cold starts', async () => {
    const { getCachedHomeListSnapshot, cacheHomeListSnapshot } = await import('@/session/mobileHomeListCache');
    const companion = { id: 'cindy-default', role: 'routine' };
    const taskTeammate = { id: 'cindy-default', name: 'Cindy', avatar: { kind: 'asset', value: 'cindy://avatar/preset/cindy', fallbackText: 'C' } };
    await cacheHomeListSnapshot(USER_ID, [makeSession('routine', 'mac', { source: 'bot', companion, taskTeammate, snoozedUntil: isoAt(5), snoozedAt: isoAt(3), archivedAt: isoAt(6) })]);
    const [cached] = await getCachedHomeListSnapshot(USER_ID);
    expect(cached.sessions[0]).toMatchObject({ companion, taskTeammate, snoozedUntil: isoAt(5), snoozedAt: isoAt(3), archivedAt: isoAt(6) });
  });

  it('retains the last turn inbox policy so a cold start offline keeps silent tasks out of Pending', async () => {
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('silent', 'mac', { lastTurnInboxPolicy: 'silent' }),
      makeSession('ordinary', 'mac', { lastTurnInboxPolicy: null }),
      makeSession('older-host', 'mac'),
      makeSession('corrupt', 'mac', { lastTurnInboxPolicy: 'loud' as never }),
    ]);
    const [{ sessions }] = await getCachedHomeListSnapshot(USER_ID);
    const byId = new Map(sessions.map(row => [row.id, row]));
    expect(byId.get('silent')?.lastTurnInboxPolicy).toBe('silent');
    expect(byId.get('ordinary')?.lastTurnInboxPolicy).toBeNull();
    expect(byId.get('older-host')).not.toHaveProperty('lastTurnInboxPolicy');
    expect(byId.get('corrupt')).not.toHaveProperty('lastTurnInboxPolicy');
  });

  it('retains which task created a task and drops creators it cannot identify', async () => {
    const { MAX_CACHED_HOME_TEXT_CHARS } = await import('@/session/mobileHomeListCache');
    const creator = {
      kind: 'session' as const, sessionId: 'parent', messageClientId: 'message', title: 'Parent',
      deviceId: 'mac', deviceName: 'Mac', botId: 'bot', botName: 'Bot', groupId: 'group', groupName: 'Group',
    };
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('child', 'mac', { createdBySession: creator }),
      makeSession('long-title', 'mac', { createdBySession: { ...creator, title: 'T'.repeat(10_000) } }),
      makeSession('missing-id', 'mac', { createdBySession: { ...creator, sessionId: '' } }),
      makeSession('oversized-id', 'mac', { createdBySession: { ...creator, sessionId: 'x'.repeat(10_000) } }),
      makeSession('unknown-kind', 'mac', { createdBySession: { ...creator, kind: 'other' } as never }),
    ]);
    const [{ sessions }] = await getCachedHomeListSnapshot(USER_ID);
    const creators = new Map(sessions.map(row => [row.id, row.createdBySession]));
    expect(creators.get('child')).toEqual(creator);
    expect(creators.get('long-title')).toEqual({ ...creator, title: 'T'.repeat(MAX_CACHED_HOME_TEXT_CHARS) });
    for (const id of ['missing-id', 'oversized-id', 'unknown-kind']) expect(creators.get(id)).toBeUndefined();
  });

  it('retains follow-up state only for saved tasks and never claims an automation is still running', async () => {
    const info = {
      scheduleId: 'schedule', scheduleName: 'Nightly', scheduleStatus: 'active' as const, hasActiveFollowUp: true,
      unreadRunIds: ['run-1'], unreadCount: 1, running: true, latestRunAt: 5,
    };
    const manyUnread = Array.from({ length: MAX_CACHED_UNREAD_RUN_IDS + 1 }, (_, index) => `run-${index}`);
    await cacheHomeListSnapshot(USER_ID, [makeSession('task', 'mac'), makeSession('busy', 'mac')], USER_ID, {
      scheduleIndex: new Map([
        ['task', info],
        ['busy', { ...info, running: false, unreadRunIds: manyUnread, unreadCount: manyUnread.length }],
        ['gone', info],
      ]),
      inboxSignals: new Map([['task', { running: true }], ['gone', { waiting: true }]]),
    });
    const [device] = await getCachedHomeListSnapshot(USER_ID);
    expect(device.scheduleIndex).toEqual({
      task: { ...info, running: false, runningBeforeOffline: true },
      busy: { ...info, running: false, unreadRunIds: [], unreadCount: manyUnread.length },
    });
    expect(device.inboxSignals).toEqual({ task: { running: true } });
  });

  it('loads tasks saved by an older version and ignores malformed task state', async () => {
    const { __testing } = await import('@/session/mobileHomeListCache');
    store.set(__testing.storageKeyForUser(USER_ID), JSON.stringify({ version: 2, devices: [
      { deviceId: 'old', deviceName: 'Old', sessions: [makeSession('old-task', 'old', { updatedAt: isoAt(2) })] },
      {
        deviceId: 'bad', deviceName: 'Bad', sessions: [makeSession('bad-task', 'bad', { createdBySession: 'parent' as never })],
        scheduleIndex: { 'bad-task': { running: true } },
        inboxSignals: { 'bad-task': { running: 'yes', turnInboxPolicy: 'loud' } },
      },
    ] }));
    const devices = await getCachedHomeListSnapshot(USER_ID);
    expect(devices.map(({ sessions }) => sessions.map(({ id }) => id)).sort()).toEqual([['bad-task'], ['old-task']]);
    for (const device of devices) {
      expect(device.scheduleIndex).toBeUndefined();
      expect(device.inboxSignals).toBeUndefined();
      expect(device.sessions[0].createdBySession).toBeUndefined();
    }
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
      version: 2,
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

  it('ignores old snapshots without Worker identity and preserves the v2 release marker', async () => {
    const { __testing } = await import('@/session/mobileHomeListCache');
    const key = __testing.storageKeyForUser(USER_ID);
    const lead = { leadDeviceId: 'lead-dev', leadDeviceName: 'Lead', leadSessionId: 'lead',
      leadTitle: 'Lead task', workerLabel: 'developer', releasedAt: 25 };
    const worker = makeSession('entity', 'exec', { orcaRole: null, orcaRemoteLead: lead });
    store.set(key, JSON.stringify({ version: 1, devices: [{ deviceId: 'exec', sessions: [worker] }] }));
    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);
    await cacheHomeListSnapshot(USER_ID, [worker]);
    expect(JSON.parse(store.get(key)!).version).toBe(2);
    expect((await getCachedHomeListSnapshot(USER_ID))[0].sessions[0].orcaRemoteLead).toEqual(lead);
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

  it.each(['😀', '𠮷'])('keeps a full %s or drops it at the cold-list text budget', async (pair) => {
    const { MAX_CACHED_HOME_TEXT_CHARS: limit } = await import('@/session/mobileHomeListCache');
    const fit = '行'.repeat(limit - 2) + pair;
    const prefix = '行'.repeat(limit - 1);
    const split = prefix + pair + '尾';
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('split', 'mac', { title: split, preview: split }),
      makeSession('fits', 'mac', { title: fit, preview: fit + '尾' }),
    ]);
    const [device] = await getCachedHomeListSnapshot(USER_ID);
    const [a, b] = ['split', 'fits'].map(id => device.sessions.find(row => row.id === id)!);
    expect(b.title).toBe(fit);
    expect(b.preview).toBe(fit);
    expect(a.title).toBe(prefix);
    expect(a.preview).toBe(prefix);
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
    const { MAX_CACHED_HOME_PREVIEW_CHARS, MAX_CACHED_HOME_TEXT_CHARS, cacheHomeListSnapshot, getCachedHomeListSnapshot } =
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
    expect(cached.preview).toHaveLength(MAX_CACHED_HOME_PREVIEW_CHARS);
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

  it('restores every task of a full computer list, including the few with an unfinished turn', async () => {
    const createdBySession = { kind: 'session' as const, sessionId: 'parent' };
    const sessions = Array.from({ length: 205 }, (_, index) => makeSession(`s-${index}`, 'dev-a', {
      updatedAt: isoAt(index), createdAt: isoAt(index),
      ...(index % 5 ? { createdBySession } : {}),
      ...(index === 1 ? { activeTurnStartedAt: 9, interruptedTurnStartedAt: 9, interruptedAwaitingAnswerAt: 9, lastTurnEndedAt: 3 } : {}),
      ...(index === 2 ? { activeTurnStartedAt: 9, interruptedTurnStartedAt: 9, lastTurnEndedAt: 12 } : {}),
    }));
    await cacheHomeListSnapshot(USER_ID, sessions);

    const [device] = await getCachedHomeListSnapshot(USER_ID);
    expect(device.sessions.map((s) => s.id).sort()).toEqual(sessions.map((s) => s.id).sort());
    expect(device.sessions.filter((s) => hasPendingSessionInterruption(s)).map((s) => s.id)).toEqual(['s-1']);
    expect(device.sessions.find(s => s.id === 's-1')?.interruptedAwaitingAnswerAt).toBe(9);
  });

  it('gives up tasks created by other tasks first when many computers exceed the byte cap', async () => {
    const createdBySession = { kind: 'session' as const, sessionId: 'parent', title: '来'.repeat(200) };
    const devices = Array.from({ length: 8 }, (_, index) => `dev-${index}`);
    const isOwn = (index: number) => index % 5 === 0;
    const sessions = devices.flatMap((deviceId) => Array.from({ length: 200 }, (_, index) =>
      makeSession(`${deviceId}-${index}`, deviceId, {
        preview: '回'.repeat(200), updatedAt: isoAt(1000 - index), createdAt: isoAt(1000 - index),
        ...(isOwn(index) ? {} : { createdBySession }),
      })));
    const idle = makeSession('idle-only', 'dev-idle', { createdBySession, updatedAt: isoAt(1), createdAt: isoAt(1) });
    const inboxSignals = new Map([['dev-7-199', { waiting: true as const }], ['dev-7-198', { running: true as const }]]);
    const run = { scheduleId: 'daily', scheduleName: 'Daily', unreadRunIds: ['run'], unreadCount: 1, running: false, latestRunAt: 1 };
    const scheduleIndex = new Map<string, RemoteSessionScheduleInfo>([['dev-7-197', { ...run, hasUnreadFailedRun: true }], ['dev-7-196', run]]);
    await cacheHomeListSnapshot(USER_ID, [...sessions, idle], USER_ID, { inboxSignals, scheduleIndex });

    const raw = store.get(cacheTesting.storageKeyForUser(USER_ID))!;
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(MAX_CACHED_HOME_LIST_BYTES);
    expect(Buffer.byteLength(raw)).toBeGreaterThan(MAX_CACHED_HOME_LIST_BYTES * 0.98);
    const snapshot = await getCachedHomeListSnapshot(USER_ID);
    const kept = new Set(snapshot.flatMap((device) => device.sessions.map((s) => s.id)));
    expect(kept.size).toBeLessThan(sessions.length);
    expect(sessions.filter((s) => !s.createdBySession && !kept.has(s.id))).toEqual([]);
    expect(kept.has('idle-only')).toBe(true);
    expect(kept.has('dev-7-199')).toBe(true);
    expect(kept.has('dev-7-198')).toBe(false);
    expect(kept.has('dev-7-197')).toBe(true);
    expect(kept.has('dev-7-196')).toBe(false);
    expect(snapshot.find(({ deviceId }) => deviceId === 'dev-7')?.inboxSignals).toEqual({ 'dev-7-199': { waiting: true } });
    expect(Math.min(...devices.map((id) => snapshot.find(({ deviceId }) => deviceId === id)!.sessions.length)))
      .toBeGreaterThanOrEqual(MIN_CACHED_HOME_SESSIONS_PER_DEVICE);
  });

  it('keeps a shorter task that still fits after a longer one does not', async () => {
    const devices = Array.from({ length: 8 }, (_, index) => `dev-${index}`);
    const sessions = devices.flatMap((deviceId) => Array.from({ length: 200 }, (_, index) =>
      makeSession(`${deviceId}-${index}`, deviceId, {
        title: '长'.repeat(240), preview: '回'.repeat(120), updatedAt: isoAt(1000 - index), createdAt: isoAt(1000 - index),
      })));
    await cacheHomeListSnapshot(USER_ID, [...sessions, makeSession('short', 'dev-0', { updatedAt: isoAt(1), createdAt: isoAt(1) })]);

    expect(Buffer.byteLength(store.get(cacheTesting.storageKeyForUser(USER_ID))!)).toBeLessThanOrEqual(MAX_CACHED_HOME_LIST_BYTES);
    const kept = new Set((await getCachedHomeListSnapshot(USER_ID)).flatMap((device) => device.sessions.map((s) => s.id)));
    expect(kept.size).toBeLessThan(sessions.length);
    expect(kept.has('short')).toBe(true);
  });

  it('writing an empty snapshot clears the cache entry', async () => {
    const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');

    await cacheHomeListSnapshot(USER_ID, [makeSession('s-1', 'dev-a')]);
    expect(store.size).toBe(1);
    prefetchCachedHomeListState(USER_ID);
    await cacheHomeListSnapshot(USER_ID, []);
    expect(store.size).toBe(0);
    await expect(getCachedHomeListSnapshot(USER_ID)).resolves.toEqual([]);
  });

  it('debounces scheduled persists and writes only the latest snapshot', async () => {
    const { __testing, scheduleHomeListSnapshotPersist } = await import('@/session/mobileHomeListCache');

    vi.useFakeTimers();
    const firstCollect = vi.fn(() => ({ sessions: [makeSession('s-old', 'dev-a')] }));
    const secondCollect = vi.fn(() => ({ sessions: [makeSession('s-new', 'dev-a')] }));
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
    scheduleHomeListSnapshotPersist(USER_ID, () => ({ sessions: [makeSession('s-leak', 'dev-a')] }), 50);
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

  it('drops a missing session from both deep links and the prefetched Home list', async () => {
    const { findCachedHomeSession, getCachedHomeListState, removeMissingHomeSession } =
      await import('@/session/mobileHomeListCache');
    const scope = getHomeDeviceDirectoryScopeKey('global:missing-task');
    await cacheHomeListSnapshot(USER_ID, [makeSession('missing', 'mac')], scope);
    prefetchCachedHomeListState(USER_ID, scope);
    expect(await findCachedHomeSession(USER_ID, 'missing', scope)).toMatchObject({ deviceId: 'mac' });

    await removeMissingHomeSession(USER_ID, 'mac', 'missing', () => true, scope);

    expect(await findCachedHomeSession(USER_ID, 'missing', scope)).toBeNull();
    expect((await getCachedHomeListState(USER_ID, scope)).devices).toEqual([]);
  });

  it.each(['status', 'snapshot', 'logout'] as const)(
    'rejects a late prefetched deep link after a %s write',
    async change => {
      const { cacheConfirmedHomeSessionStatus, clearCachedHomeListSnapshot, findCachedHomeSession } =
        await import('@/session/mobileHomeListCache');
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      const task = makeSession('late-task', 'mac');
      const scope = getHomeDeviceDirectoryScopeKey('global:late-' + change);
      await cacheHomeListSnapshot(USER_ID, [task], scope);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.mocked(storage.getItem).mockImplementationOnce(async key => {
        const old = store.get(key) ?? null;
        started.resolve();
        await release.promise;
        return old;
      });
      prefetchCachedHomeListState(USER_ID, scope);
      const lookup = findCachedHomeSession(USER_ID, task.id, scope);
      try {
        await started.promise;
        if (change === 'logout') await clearCachedHomeListSnapshot();
        if (change === 'snapshot') await cacheHomeListSnapshot(USER_ID, [makeSession('new-task', 'mac')], scope);
        if (change === 'status') {
          await cacheConfirmedHomeSessionStatus(USER_ID, 'mac', task.id, { status: 'archived' }, () => true, scope);
        }
      } finally {
        release.resolve();
      }
      if (change === 'status') expect((await lookup)?.session.status).toBe('archived');
      else expect(await lookup).toBeNull();
    },
  );

  it('does not restore an archived task as pending when reopening from the prefetched Home cache', async () => {
    const { prefetchCachedHomeListState } = await import('@/session/mobileHomeListCache');
    const task = makeSession('archived-on-host', 'mac', { snoozedUntil: isoAt(8), snoozedAt: isoAt(2) });
    setMobileAuthOwner(USER_ID);
    try {
      const scopeKey = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await cacheHomeListSnapshot(USER_ID, [task, makeSession('other-task', 'mac')], scopeKey);
      prefetchCachedHomeListState(USER_ID, scopeKey);
      await Promise.resolve();

      remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
        sessionId: task.id,
        patch: { status: 'archived', archivedAt: isoAt(4), updatedAt: isoAt(4) },
      });

      const [device] = await getCachedHomeListSnapshot(USER_ID, scopeKey);
      expect(device.sessions).toHaveLength(2);
      expect(device.sessions.find(row => row.id === task.id)).toMatchObject({
        status: 'archived', archivedAt: isoAt(4), snoozedUntil: null, snoozedAt: null,
      });
      expect(device.sessions.find(row => row.id === 'other-task')?.status).toBe('active');

      remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
        sessionId: task.id,
        patch: { status: 'active', updatedAt: isoAt(5) },
      });
      const [restored] = await getCachedHomeListSnapshot(USER_ID, scopeKey);
      expect(restored.sessions.find(row => row.id === task.id)).toMatchObject({
        status: 'active', archivedAt: null,
      });
    } finally {
      remoteSessionStore.clear();
      setMobileAuthOwner(null);
    }
  });

  it('discards a stale Home prefetch started during a confirmed restore write', async () => {
    const { cacheConfirmedHomeSessionStatus, prefetchCachedHomeListState } = await import('@/session/mobileHomeListCache');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const task = makeSession('restored-during-prefetch', 'mac', { status: 'archived', archivedAt: isoAt(4) });
    await cacheHomeListSnapshot(USER_ID, [task]);

    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    vi.mocked(storage.setItem).mockImplementationOnce(async (key, value) => {
      writeStarted.resolve();
      await finishWrite.promise;
      store.set(key, value);
    });
    const restore = cacheConfirmedHomeSessionStatus(USER_ID, 'mac', task.id, {
      status: 'active', updatedAt: isoAt(5),
    }, () => true);
    await writeStarted.promise;
    prefetchCachedHomeListState(USER_ID);
    const reopening = getCachedHomeListSnapshot(USER_ID);
    finishWrite.resolve();
    await restore;

    expect((await reopening)[0].sessions[0]).toMatchObject({
      id: task.id, status: 'active', archivedAt: null, updatedAt: isoAt(5),
    });
  });

  it('preserves snooze fields when a host push coalesces restore and snooze', async () => {
    const task = makeSession('restored-and-snoozed', 'mac', { status: 'archived', archivedAt: isoAt(4) });
    setMobileAuthOwner(USER_ID);
    try {
      const scopeKey = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await cacheHomeListSnapshot(USER_ID, [task], scopeKey);
      remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
        sessionId: task.id,
        patch: { status: 'active', archivedAt: null, snoozedAt: isoAt(6), snoozedUntil: isoAt(12) },
      });
      remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
        sessionId: task.id, patch: { status: 'active' },
      });
      expect((await getCachedHomeListSnapshot(USER_ID, scopeKey))[0].sessions[0]).toMatchObject({
        status: 'active', archivedAt: null, snoozedAt: isoAt(6), snoozedUntil: isoAt(12),
      });

      remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
        sessionId: task.id, patch: { status: 'active', snoozedAt: null, snoozedUntil: null },
      });
      expect((await getCachedHomeListSnapshot(USER_ID, scopeKey))[0].sessions[0]).toMatchObject({
        status: 'active', snoozedAt: null, snoozedUntil: null,
      });
    } finally {
      remoteSessionStore.clear();
      setMobileAuthOwner(null);
    }
  });

  it.each([true, false])('persists a restore after sending only if the host confirms it (%s)', async confirmed => {
    const task = makeSession(
      confirmed ? 'send-restore-confirmed' : 'send-restore-rejected', 'mac',
      { status: 'archived', archivedAt: isoAt(4) },
    );
    setMobileAuthOwner(USER_ID);
    try {
      const scopeKey = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      remoteSessionStore.setDeviceSessions('mac', 'Mac', [task]);
      await cacheHomeListSnapshot(USER_ID, [task], scopeKey);

      let statusBeforeReceipt: RemoteSession['status'] | undefined;
      let requestedChannel: string | undefined;
      await unarchiveSessionAfterSend(task.id, 'mac', async <T,>(_deviceId: string, channel: string) => {
        requestedChannel = channel;
        statusBeforeReceipt = (await getCachedHomeListSnapshot(USER_ID, scopeKey))[0]?.sessions[0]?.status;
        if (!confirmed) throw new Error('HOST_REJECTED');
        return { ...task, status: 'active', archivedAt: null, updatedAt: isoAt(5) } as T;
      });

      expect(requestedChannel).toBe('local-db:sessions:get');
      expect(statusBeforeReceipt).toBe('archived');
      expect((await getCachedHomeListSnapshot(USER_ID, scopeKey))[0].sessions[0]).toMatchObject(confirmed
        ? { status: 'active', archivedAt: null, updatedAt: isoAt(5) }
        : { status: 'archived', archivedAt: isoAt(4) });
    } finally {
      remoteSessionStore.clear();
      setMobileAuthOwner(null);
    }
  });

  it('keeps an async unarchive receipt in the scope captured before a relay switch', async () => {
    const relay = {
      relayId: 'unarchive-scope-relay',
      name: 'Unarchive scope relay',
      baseUrl: 'https://unarchive-scope-relay.example.invalid',
      credential: null,
      signing: null,
    };
    const task = makeSession('unarchive-scope-task', 'mac', { status: 'archived', archivedAt: isoAt(4) });
    setMobileAuthOwner(USER_ID);
    try {
      setActiveSelfHostedRelay(null);
      const officialScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await cacheHomeListSnapshot(USER_ID, [task], officialScope);
      remoteSessionStore.setDeviceSessions('mac', 'Mac', [task]);

      await unarchiveSessionAfterSend(task.id, 'mac', async <T,>() => {
        setActiveSelfHostedRelay(relay);
        return { ...task, status: 'active', archivedAt: null, updatedAt: isoAt(5) } as T;
      });

      const relayScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await expect(getCachedHomeListSnapshot(USER_ID, officialScope)).resolves.toMatchObject([
        { sessions: [expect.objectContaining({ id: task.id, status: 'active' })] },
      ]);
      await expect(getCachedHomeListSnapshot(USER_ID, relayScope)).resolves.toEqual([]);
    } finally {
      remoteSessionStore.clear();
      setActiveSelfHostedRelay(null);
      setMobileAuthOwner(null);
    }
  });

  it('writes a remote status receipt into the active scoped Home cache', async () => {
    const relay = {
      relayId: 'push-scope-relay',
      name: 'Push scope relay',
      baseUrl: 'https://push-scope-relay.example.invalid',
      credential: null,
      signing: null,
    };
    const task = makeSession('push-scope-task', 'mac', { status: 'archived', archivedAt: isoAt(4) });
    setMobileAuthOwner(USER_ID);
    try {
      setActiveSelfHostedRelay(null);
      const officialScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await cacheHomeListSnapshot(USER_ID, [task], officialScope);
      setActiveSelfHostedRelay(relay);
      const relayScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await cacheHomeListSnapshot(USER_ID, [task], relayScope);
      remoteSessionStore.setDeviceSessions('mac', 'Mac', [task]);

      remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
        sessionId: task.id,
        patch: { status: 'active', archivedAt: null, updatedAt: isoAt(5) },
      });

      await expect(getCachedHomeListSnapshot(USER_ID, relayScope)).resolves.toMatchObject([
        { sessions: [expect.objectContaining({ id: task.id, status: 'active' })] },
      ]);
      await expect(getCachedHomeListSnapshot(USER_ID, officialScope)).resolves.toMatchObject([
        { sessions: [expect.objectContaining({ id: task.id, status: 'archived' })] },
      ]);
    } finally {
      remoteSessionStore.clear();
      setActiveSelfHostedRelay(null);
      setMobileAuthOwner(null);
    }
  });

  it.each([false, true])('reconciles a cache-only outbox restore without overriding a newer archive push (%s)', async newerArchive => {
    const task = makeSession('outbox-restore', 'mac', { status: 'archived', archivedAt: isoAt(4) });
    setMobileAuthOwner(USER_ID);
    remoteSessionStore.clear();
    try {
      const scopeKey = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
      await cacheHomeListSnapshot(USER_ID, [task], scopeKey);
      const invoke = vi.fn();
      await unarchiveSessionAfterSend(task.id, 'mac', invoke, async () => {
        if (newerArchive) {
          remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', {
            sessionId: task.id, patch: { status: 'archived', archivedAt: isoAt(6), updatedAt: isoAt(6) },
          });
        }
        return { ...task, status: 'active', archivedAt: null, updatedAt: isoAt(5) };
      });

      expect(invoke).not.toHaveBeenCalled();
      expect((await getCachedHomeListSnapshot(USER_ID, scopeKey))[0].sessions[0]).toMatchObject(newerArchive
        ? { status: 'archived', archivedAt: isoAt(6), updatedAt: isoAt(6) }
        : { status: 'active', archivedAt: null, updatedAt: isoAt(5) });
    } finally {
      remoteSessionStore.clear();
      setMobileAuthOwner(null);
    }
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

  it('keeps the offline computer in a Home restore already waiting on the prefetch when a snapshot is queued', async () => {
    const {
      cacheHomeListSnapshot,
      clearCachedHomeListSnapshot,
      getCachedHomeListState,
      prefetchCachedHomeListState,
    } = await import('@/session/mobileHomeListCache');
    await clearCachedHomeListSnapshot();
    await cacheHomeListSnapshot(USER_ID, [makeSession('online-task', 'online-dev'), makeSession('offline-task', 'offline-dev')]);
    prefetchCachedHomeListState(USER_ID);
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    let releaseSlowRead = () => {};
    const slowRead = new Promise<void>(resolve => { releaseSlowRead = resolve; });
    const getItemSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(async (key: string) => {
      await slowRead;
      return store.get(key) ?? null;
    });
    let restored;
    try {
      const restore = getCachedHomeListState(USER_ID);
      const snapshot = cacheHomeListSnapshot(USER_ID, [makeSession('online-task', 'online-dev', { title: 'Fresh' })]);
      await snapshot;
      releaseSlowRead();
      restored = await restore;
    } finally {
      getItemSpy.mockRestore();
    }
    expect(restored.devices.map(({ deviceId }) => deviceId).sort()).toEqual(['offline-dev', 'online-dev']);
    expect((await getCachedHomeListState(USER_ID)).devices.map(({ deviceId }) => deviceId)).toEqual(['online-dev']);
  });

  it.each(['committed', 'rejected', 'failed'] as const)(
    'restores only accepted session changes after the write guard flips (%s)',
    async outcome => {
      const { cacheConfirmedHomeSessionStatus, clearCachedHomeListSnapshot, removeMissingHomeSession } =
        await import('@/session/mobileHomeListCache');
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      await clearCachedHomeListSnapshot();
      const original = [makeSession('missing', 'mac'), makeSession('archive', 'mac')];
      await cacheHomeListSnapshot(USER_ID, original);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const getItem = vi.spyOn(storage, 'getItem');
      const setItem = vi.spyOn(storage, 'setItem');
      getItem.mockImplementationOnce(async key => {
        const raw = store.get(key) ?? null;
        started.resolve();
        await release.promise;
        return raw;
      });
      prefetchCachedHomeListState(USER_ID);
      const restore = getCachedHomeListSnapshot(USER_ID);
      let current = true;
      const isCurrent = () => current;
      const prepareWrite = () => {
        current = true;
        if (outcome === 'rejected') {
          getItem.mockImplementationOnce(async key => {
            current = false;
            return store.get(key) ?? null;
          });
        }
        if (outcome === 'failed') setItem.mockRejectedValueOnce(new Error('write failed'));
      };
      try {
        await started.promise;
        prepareWrite();
        await removeMissingHomeSession(USER_ID, 'mac', 'missing', isCurrent);
        prepareWrite();
        await cacheConfirmedHomeSessionStatus(USER_ID, 'mac', 'archive', { status: 'archived' }, isCurrent);
        current = outcome !== 'committed';
      } finally {
        release.resolve();
        getItem.mockRestore();
        setItem.mockRestore();
      }
      const expected = outcome === 'committed' ? { archive: 'archived' } : { missing: 'active', archive: 'active' };
      for (const devices of [await restore, await getCachedHomeListSnapshot(USER_ID)]) {
        expect(Object.fromEntries(devices[0].sessions.map(row => [row.id, row.status]))).toEqual(expected);
      }
    },
  );

  it.each(['status', 'missing-session', 'deleted-device'] as const)(
    'keeps the offline computer and applies a %s write in a Home restore waiting on the prefetch',
    async kind => {
      const {
        cacheConfirmedHomeSessionStatus,
        cacheHomeListSnapshot,
        clearCachedHomeListSnapshot,
        getCachedHomeListState,
        prefetchCachedHomeListState,
        removeDeletedHomeDevice,
        removeMissingHomeSession,
      } = await import('@/session/mobileHomeListCache');
      await clearCachedHomeListSnapshot();
      await cacheHomeListSnapshot(USER_ID, [
        makeSession('online-task', 'online-dev'),
        makeSession('ghost-task', 'online-dev'),
        makeSession('offline-task', 'offline-dev'),
        makeSession('gone-task', 'gone-dev'),
      ]);
      const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
      let releaseSlowRead = () => {};
      const slowRead = new Promise<void>(resolve => { releaseSlowRead = resolve; });
      const getItemSpy = vi.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(async (key: string) => {
        const raw = store.get(key) ?? null;
        await slowRead;
        return raw;
      });
      let restored;
      try {
        prefetchCachedHomeListState(USER_ID);
        const restore = getCachedHomeListState(USER_ID);
        await cacheHomeListSnapshot(USER_ID, [makeSession('online-task', 'online-dev')]);
        if (kind === 'status') {
          await cacheConfirmedHomeSessionStatus(USER_ID, 'online-dev', 'online-task', { status: 'archived', archivedAt: isoAt(5) }, () => true);
        } else if (kind === 'missing-session') {
          await removeMissingHomeSession(USER_ID, 'offline-dev', 'offline-task', () => true);
        } else {
          await removeDeletedHomeDevice(USER_ID, 'gone-dev');
        }
        releaseSlowRead();
        restored = await restore;
      } finally {
        getItemSpy.mockRestore();
      }
      const rows = restored.devices.flatMap(({ deviceId, sessions }) => sessions.map(row => `${deviceId}/${row.id}/${row.status}`)).sort();
      const expected = {
        status: ['gone-dev/gone-task/active', 'offline-dev/offline-task/active', 'online-dev/ghost-task/active', 'online-dev/online-task/archived'],
        'missing-session': ['gone-dev/gone-task/active', 'online-dev/ghost-task/active', 'online-dev/online-task/active'],
        'deleted-device': ['offline-dev/offline-task/active', 'online-dev/ghost-task/active', 'online-dev/online-task/active'],
      }[kind];
      expect(rows).toEqual(expected);
    },
  );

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
    scheduleHomeListSnapshotPersist(USER_ID, () => ({ sessions: [makeSession('s-flush', 'dev-a', { title: 'Flushed' })] }), 60_000);
    expect(await getCachedHomeListSnapshot(USER_ID)).toEqual([]);
    await flushHomeListSnapshotPersist();
    const restored = await getCachedHomeListSnapshot(USER_ID);
    expect(restored[0]?.sessions[0]?.title).toBe('Flushed');
  });

  it('saves the current list again whenever the app leaves the foreground, until logout', async () => {
    const { clearCachedHomeListSnapshot, flushHomeListSnapshotPersist, scheduleHomeListSnapshotPersist } =
      await import('@/session/mobileHomeListCache');
    const leaveForeground = () => Promise.all(listBackgroundCacheFlushers().map(flush => flush()));
    const savedTitle = async () => (await getCachedHomeListSnapshot(USER_ID))[0]?.sessions[0].title;
    let title = 'Loaded';
    scheduleHomeListSnapshotPersist(USER_ID, () => ({ sessions: [makeSession('task', 'dev-a', { title })] }));
    await flushHomeListSnapshotPersist();
    expect(await savedTitle()).toBe('Loaded');

    title = 'Changed later';
    await leaveForeground();
    expect(await savedTitle()).toBe('Changed later');

    await clearCachedHomeListSnapshot();
    await leaveForeground();
    expect(await savedTitle()).toBeUndefined();
  });

  it('finds a cached session without consuming the splash-prefetched snapshot for Home', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      cacheHomeListSnapshot,
      clearCachedHomeListSnapshot,
      findCachedHomeSession,
      getCachedHomeListState,
      prefetchCachedHomeListState,
    } = await import('@/session/mobileHomeListCache');
    await clearCachedHomeListSnapshot();
    await cacheHomeListSnapshot(USER_ID, [
      makeSession('s-a', 'dev-a', { title: 'Task A' }),
      makeSession('s-b', 'dev-b', { title: 'Task B' }),
    ]);
    const getItemSpy = vi.spyOn(AsyncStorage, 'getItem');
    try {
      prefetchCachedHomeListState(USER_ID);
      const match = await findCachedHomeSession(USER_ID, 's-b');
      expect(match).toMatchObject({
        deviceId: 'dev-b',
        deviceName: '电脑 dev-b',
        session: { id: 's-b', title: 'Task B' },
      });
      expect(await findCachedHomeSession(USER_ID, 'missing-id')).toBeNull();
      expect(await findCachedHomeSession('', 's-b')).toBeNull();
      const restored = await getCachedHomeListState(USER_ID);
      expect(restored.devices.map((d) => d.deviceId)).toEqual(['dev-a', 'dev-b']);
      expect(getItemSpy).toHaveBeenCalledTimes(1);
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('finds a deep-linked session only in the requested account and relay scope', async () => {
    const { cacheHomeListSnapshot, clearCachedHomeListSnapshot, findCachedHomeSession } =
      await import('@/session/mobileHomeListCache');
    const accountKey = 'global:deep-link-scope';
    const accountId = 'deep-link-scope';
    const relay = {
      relayId: 'deep-link-relay',
      name: 'Deep link relay',
      baseUrl: 'https://deep-link-relay.example.invalid',
      credential: null,
      signing: null,
    };
    try {
      await clearCachedHomeListSnapshot();
      setActiveSelfHostedRelay(null);
      const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
      await cacheHomeListSnapshot(accountId, [makeSession('same-session', 'official-device')], officialScope);

      setActiveSelfHostedRelay(relay);
      const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
      await cacheHomeListSnapshot(accountId, [makeSession('same-session', 'relay-device')], relayScope);

      await expect(findCachedHomeSession(accountId, 'same-session', relayScope)).resolves.toMatchObject({
        deviceId: 'relay-device',
      });
      await expect(findCachedHomeSession(accountId, 'same-session', officialScope)).resolves.toMatchObject({
        deviceId: 'official-device',
      });
    } finally {
      setActiveSelfHostedRelay(null);
      await clearCachedHomeListSnapshot();
    }
  });

  it('filters an in-flight deep-link read after deletion and preserves the same ID in another scope', async () => {
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      cacheHomeListSnapshot,
      findCachedHomeSession,
      getHomeDeviceDirectoryScopeKey,
      removeDeletedHomeDevice,
    } = await import('@/session/mobileHomeListCache');
    const accountId = 'delayed-deep-link-deletion';
    const accountKey = 'global:delayed-deep-link-deletion';
    const relay = {
      relayId: 'delayed-deep-link-relay',
      name: 'Delayed deep link relay',
      baseUrl: 'https://delayed-deep-link-relay.example.invalid',
      credential: null,
      signing: null,
    };
    setActiveSelfHostedRelay(null);
    const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
    await cacheHomeListSnapshot(accountId, [makeSession('same-task', 'shared-device')], officialScope);
    setActiveSelfHostedRelay(relay);
    const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
    await cacheHomeListSnapshot(accountId, [makeSession('same-task', 'shared-device')], relayScope);
    setActiveSelfHostedRelay(null);
    const officialKey = __testing.storageKeyForUser(accountId, officialScope);
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let delayed = true;
    const getItemSpy = vi.spyOn(storage, 'getItem').mockImplementation(async (key) => {
      const stale = store.get(key) ?? null;
      if (key === officialKey && delayed) {
        delayed = false;
        readStarted.resolve();
        await releaseRead.promise;
        return stale;
      }
      return stale;
    });
    try {
      const lookup = findCachedHomeSession(accountId, 'same-task', officialScope);
      await readStarted.promise;
      await removeDeletedHomeDevice(accountId, 'shared-device', officialScope);
      releaseRead.resolve();

      await expect(lookup).resolves.toBeNull();
      await expect(findCachedHomeSession(accountId, 'same-task', relayScope)).resolves.toMatchObject({
        deviceId: 'shared-device',
      });
    } finally {
      releaseRead.resolve();
      getItemSpy.mockRestore();
    }
  });

  it.each(['queued', 'writing'])('keeps a device deleted after reconciliation when prefetch overlaps removal (%s)', async phase => {
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      cacheHomeListSnapshot,
      findCachedHomeSession,
      getHomeDeviceDirectoryScopeKey,
      prefetchCachedHomeListState,
      removeDeletedHomeDevice,
    } = await import('@/session/mobileHomeListCache');
    const accountId = 'prefetched-deep-link-deletion-' + phase;
    const accountKey = 'global:' + accountId;
    const scopeKey = getHomeDeviceDirectoryScopeKey(accountKey);
    await cacheHomeListSnapshot(accountId, [
      makeSession('same-task', 'shared-device'), makeSession('keep-task', 'other-device'),
    ], scopeKey);

    const writeStarted = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const setItemSpy = vi.spyOn(storage, 'setItem').mockImplementationOnce(async (key, value) => {
      writeStarted.resolve();
      await releaseWrite.promise;
      store.set(key, value);
    });
    try {
      const blocker = phase === 'queued'
        ? cacheHomeListSnapshot('other-account', [makeSession('blocker', 'other-device')])
        : null;
      if (blocker) await writeStarted.promise;
      const removal = removeDeletedHomeDevice(accountId, 'shared-device', scopeKey);
      await writeStarted.promise;
      prefetchCachedHomeListState(accountId, scopeKey);
      releaseWrite.resolve();
      await Promise.all([blocker, removal]);

      await expect(findCachedHomeSession(accountId, 'same-task', scopeKey)).resolves.toBeNull();
      reconcileHomeDeviceDeletions(scopeKey, [{ deviceId: 'shared-device' }], getHomeDeviceDeletions(scopeKey));
      expect(getHomeDeviceDeletions(scopeKey).size).toBe(0);
      await expect(findCachedHomeSession(accountId, 'same-task', scopeKey)).resolves.toBeNull();
      expect((await getCachedHomeListSnapshot(accountId, scopeKey)).map(d => d.deviceId)).toEqual(['other-device']);
    } finally {
      releaseWrite.resolve();
      setItemSpy.mockRestore();
    }
  });
});

describe('scoped Home cache deletion persistence', () => {
  beforeEach(() => {
    store.clear();
    setActiveSelfHostedRelay(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setActiveSelfHostedRelay(null);
  });

  it('retains an empty scoped snapshot after deleting the last device from a legacy snapshot', async () => {
    const {
      __testing,
      cacheHomeListSnapshot,
      getCachedHomeListSnapshot,
      getHomeDeviceDeletions,
      getHomeDeviceDirectoryScopeKey,
      reconcileHomeDeviceDeletions,
      removeDeletedHomeDevice,
    } = await import('@/session/mobileHomeListCache');
    const accountId = 'legacy-delete-last-device';
    const scopeKey = getHomeDeviceDirectoryScopeKey('global:legacy-delete-last-device');
    const legacyKey = `xdt.mobileHomeListCache.v2.${accountId}`;
    const scopedKey = __testing.storageKeyForUser(accountId, scopeKey);
    store.set(legacyKey, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      devices: [{ deviceId: 'shared-device', deviceName: '电脑 shared-device', sessions: [makeSession('legacy-task', 'shared-device')] }],
    }));

    await removeDeletedHomeDevice(accountId, 'shared-device', scopeKey);

    expect(JSON.parse(store.get(scopedKey)!)).toMatchObject({ devices: [], scopeOwner: expect.any(String) });
    expect(store.has(legacyKey)).toBe(true);
    const deletionSnapshot = getHomeDeviceDeletions(scopeKey);
    reconcileHomeDeviceDeletions(scopeKey, [{ deviceId: 'shared-device' }], deletionSnapshot);
    expect(await getCachedHomeListSnapshot(accountId, scopeKey)).toEqual([]);
    await cacheHomeListSnapshot(accountId, [], scopeKey);
    expect(JSON.parse(store.get(scopedKey)!)).toMatchObject({ devices: [], scopeOwner: expect.any(String) });
  });

  it('persists a confirmed removal across route changes and keeps the same device in the relay scope', async () => {
    const { __testing, cacheHomeListSnapshot, getHomeDeviceDirectoryScopeKey, getCachedHomeListSnapshot, removeDeletedHomeDevice } =
      await import('@/session/mobileHomeListCache');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const accountId = 'route-change-delete-device';
    const accountKey = 'global:route-change-delete-device';
    const officialScope = getHomeDeviceDirectoryScopeKey(accountKey);
    const removed = makeSession('official-task', 'shared-device');
    const offline = makeSession('official-offline-task', 'offline-device');
    await cacheHomeListSnapshot(accountId, [removed, offline], officialScope);

    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    vi.spyOn(storage, 'setItem').mockImplementationOnce(async (key, value) => {
      writeStarted.resolve();
      await finishWrite.promise;
      store.set(key, value);
    });
    const earlierWrite = cacheHomeListSnapshot(accountId, [
      makeSession('official-task', 'shared-device', { title: 'Delayed snapshot' }), offline,
    ], officialScope);
    await writeStarted.promise;

    const removal = removeDeletedHomeDevice(accountId, 'shared-device', officialScope);
    const relay = {
      relayId: 'route-change-relay',
      name: 'Route change relay',
      baseUrl: 'https://route-change-relay.example.invalid',
      credential: null,
      signing: null,
    };
    setActiveSelfHostedRelay(relay);
    const relayScope = getHomeDeviceDirectoryScopeKey(accountKey);
    const relayWrite = cacheHomeListSnapshot(accountId, [
      makeSession('relay-task', 'shared-device'),
      makeSession('relay-offline-task', 'relay-offline-device'),
    ], relayScope);
    finishWrite.resolve();
    await Promise.all([earlierWrite, removal, relayWrite]);

    const officialKey = __testing.storageKeyForUser(accountId, officialScope);
    const officialSnapshot = JSON.parse(store.get(officialKey)!);
    expect(officialSnapshot.devices.map(({ deviceId }: { deviceId: string }) => deviceId)).toEqual(['offline-device']);
    expect((await getCachedHomeListSnapshot(accountId, relayScope)).map(({ deviceId }) => deviceId))
      .toEqual(['shared-device', 'relay-offline-device']);
  });

  it('keeps an explicit cache clear effective when a confirmed removal is queued', async () => {
    const { cacheHomeListSnapshot, clearCachedHomeListSnapshot, getHomeDeviceDirectoryScopeKey, removeDeletedHomeDevice } =
      await import('@/session/mobileHomeListCache');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const accountId = 'clear-queued-device-removal';
    const scopeKey = getHomeDeviceDirectoryScopeKey('global:clear-queued-device-removal');
    await cacheHomeListSnapshot(accountId, [makeSession('task', 'shared-device')], scopeKey);

    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    vi.spyOn(storage, 'setItem').mockImplementationOnce(async (key, value) => {
      writeStarted.resolve();
      await finishWrite.promise;
      store.set(key, value);
    });
    const earlierWrite = cacheHomeListSnapshot(accountId, [
      makeSession('task', 'shared-device', { title: 'Delayed snapshot' }),
    ], scopeKey);
    await writeStarted.promise;
    const removal = removeDeletedHomeDevice(accountId, 'shared-device', scopeKey);
    const clear = clearCachedHomeListSnapshot();
    finishWrite.resolve();
    await Promise.all([earlierWrite, removal, clear]);

    expect([...store.keys()].filter(key => key.startsWith('xdt.mobileHomeListCache.v2.'))).toEqual([]);
  });

  it('serializes delayed legacy migration before an explicit cache clear', async () => {
    const {
      __testing,
      clearCachedHomeListSnapshot,
      getCachedHomeListSnapshot,
      getHomeDeviceDirectoryScopeKey,
    } = await import('@/session/mobileHomeListCache');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const accountId = 'delayed-legacy-migration-clear';
    const scopeKey = getHomeDeviceDirectoryScopeKey('global:delayed-legacy-migration-clear');
    const legacyKey = `xdt.mobileHomeListCache.v2.${accountId}`;
    const scopedKey = __testing.storageKeyForUser(accountId, scopeKey);
    store.set(legacyKey, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      devices: [{ deviceId: 'shared-device', deviceName: '电脑 shared-device', sessions: [makeSession('legacy-task', 'shared-device')] }],
    }));

    const migrationWriteStarted = Promise.withResolvers<void>();
    const releaseMigrationWrite = Promise.withResolvers<void>();
    vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      if (key === scopedKey) {
        migrationWriteStarted.resolve();
        await releaseMigrationWrite.promise;
      }
      store.set(key, value);
    });

    const migration = getCachedHomeListSnapshot(accountId, scopeKey);
    await migrationWriteStarted.promise;
    let clearSettled = false;
    const clear = clearCachedHomeListSnapshot().then(() => { clearSettled = true; });
    await Promise.resolve();
    expect(clearSettled).toBe(false);

    releaseMigrationWrite.resolve();
    await Promise.all([migration, clear]);
    expect([...store.keys()].filter(key => key.startsWith('xdt.mobileHomeListCache.v2.'))).toEqual([]);
    await expect(getCachedHomeListSnapshot(accountId, scopeKey)).resolves.toEqual([]);
  });
});

it('separates home cache restoration, subscriber callbacks and home presentation', async () => {
  const account = 'home-timing';
  await cacheHomeListSnapshot(account, [makeSession('row', 'timing')]);
  let now = 0;
  const work = startStallWork(() => ++now);
  const release = remoteSessionStore.subscribe(() => { now += 100; });
  try {
    const [device] = await getCachedHomeListSnapshot(account);
    expect(work.take()?.home_restore).toBeGreaterThan(0);
    remoteSessionStore.setDeviceSessions('timing', 'device', device.sessions);
    expect(work.take()?.store_notify).toBeGreaterThanOrEqual(100);
    buildMobileHomePresentation({ sessions: device.sessions });
    expect(work.take()).toMatchObject({ home_build: 1, home_restore: 0, store_notify: 0 });
  } finally {
    release();
    work.stop();
    remoteSessionStore.removeDevice('timing');
  }
});
