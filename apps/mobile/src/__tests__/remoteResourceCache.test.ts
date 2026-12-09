import { beforeEach, expect, it, vi } from 'vitest';
import { resolveRemoteText } from '@cindy/device-link';
import { i18n } from '@/i18n';
const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
  mergeItem: vi.fn(async (key: string, value: string) => {
    disk.set(key, JSON.stringify({ ...JSON.parse(disk.get(key) ?? '{}'), ...JSON.parse(value) }));
  }),
  removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
  getAllKeys: vi.fn(async () => [...disk.keys()]),
  multiRemove: vi.fn(async (keys: string[]) => { keys.forEach((key) => disk.delete(key)); }),
} }));
import { failureReadScope, projectChatRosterRow, cacheChatRoster, readCachedChatRoster, cacheRemoteResourceHome, cacheRemoteResourceItems, cachedTaskFollowers, clearRemoteResourceCache, dismissAllRemoteGroupFailures, dismissRemoteGroupFailureKeys, filterPendingRemoteGroupFailures, forgetRemoteResource, isRemoteResourceUnread, markRemoteResourceRead, pinRemoteGroupFailureBaseline, readRemoteResourceSnapshot, remoteResourceCacheRevision, resolveRemoteGroupFailureBaseline, subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { chatReadAt, chatRoomRow, type ChatSnapshot } from '@/chat/chatServerClient';
const rows = (deviceId: string, lastReplyAt: number) => [{
  key: `${deviceId}:bot:writer`, host: { deviceId, deviceName: deviceId },
  item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, display: { title: 'Writer', lastReplyAt }, revision: '1', links: [] },
}];
beforeEach(async () => { await clearRemoteResourceCache(); disk.clear(); });
it('restores the same collection-qualified row identity used by live lists', async () => {
  const live = rows('home', 100)[0];
  live.key = JSON.stringify(['home', 'teammates', 'bot', 'writer']);
  disk.set('cindy.remoteResources.v1.alice', JSON.stringify({ items: { teammates: [live] } }));
  expect((await readRemoteResourceSnapshot('alice')).items.teammates[0].key).toBe(live.key);
});
it('does not restore routines from an old offline snapshot while retaining companions', async () => {
  const home = [
    { id: 'routines', title: '例行任务', resourceKind: 'routine', targets: [{ deviceId: 'home', deviceName: 'Home' }] },
    { id: 'teammates', title: 'Companions', resourceKind: 'bot', targets: [{ deviceId: 'home', deviceName: 'Home' }] },
  ];
  disk.set('cindy.remoteResources.v1.alice', JSON.stringify({
    home,
    items: { teammates: rows('home', 100), routines: [{
      ...rows('home', 100)[0],
      item: { ref: { collectionId: 'routines', kind: 'routine', id: 'daily' }, display: { title: 'Daily' }, revision: '1', links: [] },
    }] },
    read: {},
  }));
  const snapshot = await readRemoteResourceSnapshot('alice');
  expect(snapshot.home.map((item) => item.id)).toEqual(['teammates']);
  expect(snapshot.items.routines).toBeUndefined();
  expect(snapshot.items.teammates).toHaveLength(1);
  await cacheRemoteResourceHome('alice', home);
  expect((await readRemoteResourceSnapshot('alice')).home.map((item) => item.id)).toEqual(['teammates']);
});
it('finds the teammates following a task on its own computer, by name, and drops withdrawn links', async () => {
  const follower = (deviceId: string, id: string, title: string, sessionIds: string[]) => ({
    key: JSON.stringify([deviceId, 'teammates', 'bot', id]), host: { deviceId, deviceName: deviceId },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id }, display: { title }, revision: '1',
      links: sessionIds.map((sessionId) => ({ rel: 'following', target: { kind: 'session' as const, sessionId } })) },
  });
  await cacheRemoteResourceItems('alice', 'teammates', [
    follower('home', 'lizi', 'LiZi', ['task']), follower('home', 'cindy', 'Cindy', ['task']), follower('office', 'dash', 'Dash', ['other']),
  ]);
  expect(cachedTaskFollowers('alice', 'home', 'task').map((row) => row.item.ref.id)).toEqual(['cindy', 'lizi']);
  expect(cachedTaskFollowers('alice', 'office', 'task')).toEqual([]);
  expect(cachedTaskFollowers('bob', 'home', 'task')).toEqual([]);
  await cacheRemoteResourceItems('alice', 'teammates', [follower('home', 'lizi', 'LiZi', []), follower('home', 'cindy', 'Cindy', ['task'])]);
  expect(cachedTaskFollowers('alice', 'home', 'task').map((row) => row.item.ref.id)).toEqual(['cindy']);
});
it('tells rows that read before the saved roster loaded once it arrives', async () => {
  disk.set('cindy.remoteResources.v1.alice', JSON.stringify({ items: { teammates: [{
    key: JSON.stringify(['home', 'teammates', 'bot', 'cindy']), host: { deviceId: 'home', deviceName: 'home' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'cindy' }, display: { title: 'Cindy' }, revision: '1',
      links: [{ rel: 'following', target: { kind: 'session', sessionId: 'task' } }] },
  }] } }));
  expect(cachedTaskFollowers('alice', 'home', 'task')).toEqual([]);
  const listener = vi.fn();
  const unsubscribe = subscribeRemoteResourceCache(listener);
  try {
    await readRemoteResourceSnapshot('alice');
    expect(listener).toHaveBeenCalledOnce();
    expect(cachedTaskFollowers('alice', 'home', 'task').map((row) => row.item.ref.id)).toEqual(['cindy']);
  } finally {
    unsubscribe();
  }
});
it('keeps device-qualified read positions and treats only later host replies as unread', async () => {
  await cacheRemoteResourceItems('alice', 'teammates', [...rows('home', 100), ...rows('office', 100)]);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 100)).toBe(false);
  await cacheRemoteResourceItems('alice', 'teammates', [...rows('home', 200), ...rows('office', 100)]);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(true);
  expect(isRemoteResourceUnread('alice', 'office', 'writer', 100)).toBe(false);
  await markRemoteResourceRead('alice', 'home', 'writer', 200);
  await markRemoteResourceRead('alice', 'home', 'writer', 100);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(false);
  expect((await readRemoteResourceSnapshot('bob')).items).toEqual({});
});
it('clears a reply read on the computer from the host read position, never rewinding', async () => {
  const withHostRead = (lastReplyAt: number, lastReadAt: number) => rows('home', lastReplyAt)
    .map(row => ({ ...row, item: { ...row.item, display: { ...row.item.display, lastReadAt } } }));
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 100));
  await cacheRemoteResourceItems('alice', 'teammates', withHostRead(200, 100));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(true);
  await cacheRemoteResourceItems('alice', 'teammates', withHostRead(200, 200));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(false);
  await markRemoteResourceRead('alice', 'home', 'writer', 300);
  await cacheRemoteResourceItems('alice', 'teammates', withHostRead(300, 200));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 300)).toBe(false);
});
it('preserves unread replies in the same millisecond using exact server sequences', async () => {
  const first = '9007199254740992', second = '9007199254740993';
  const data: ChatSnapshot = { room: { id: 'group', name: 'Discussion', kind: 'group', archived: false, revision: 1,
    created_at: '2026-10-09', updated_at: '2026-10-09', response_mode: 'all', speaking_mode: 'auto' }, cursor: second,
    reads: [{ thread_key: 'main', read_seq: first }], members: [], messages: [first, second].map((seq, index) => ({
      id: `incoming-${index}`, seq, authorId: 'other', author: { kind: 'human', name: 'Other' },
      createdAt: '2026-10-09T10:00:00.123Z', deleted: false, threadRootId: null, content: [{ type: 'text', text: 'hello' }],
    })) };
  const row = chatRoomRow(data.room, data, 'self');
  await markRemoteResourceRead('alice', '', 'group', chatReadAt(data, 'self'), first);
  expect(isRemoteResourceUnread('alice', '', 'group', row.item.display.lastReplyAt, second)).toBe(true);
  await markRemoteResourceRead('alice', '', 'group', row.item.display.lastReplyAt!, second);
  await markRemoteResourceRead('alice', '', 'group', chatReadAt(data, 'self'), first);
  expect(isRemoteResourceUnread('alice', '', 'group', row.item.display.lastReplyAt, second)).toBe(false);
  expect(isRemoteResourceUnread('bob', '', 'group', row.item.display.lastReplyAt, second)).toBe(true);
  vi.resetModules();
  const restored = await import('@/device-link/remoteResourceCache');
  await restored.readRemoteResourceSnapshot('alice');
  expect(restored.isRemoteResourceUnread('alice', '', 'group', row.item.display.lastReplyAt, second)).toBe(false);
});
it('stays silent when a read mark or roster refresh leaves the cache unchanged', async () => {
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 100));
  const listener = vi.fn();
  const unsubscribe = subscribeRemoteResourceCache(listener);
  const revision = remoteResourceCacheRevision();
  vi.mocked(storage.setItem).mockClear();
  try {
    await markRemoteResourceRead('alice', 'home', 'writer', 100);
    await markRemoteResourceRead('alice', 'home', 'writer', 50);
    await cacheRemoteResourceItems('alice', 'teammates', rows('home', 100));
    expect(listener).not.toHaveBeenCalled();
    expect(remoteResourceCacheRevision()).toBe(revision);
    expect(storage.setItem).not.toHaveBeenCalled();

    await cacheRemoteResourceItems('alice', 'teammates', rows('home', 200));
    expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(true);
    await markRemoteResourceRead('alice', 'home', 'writer', 200);
    expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});
it('retries a failed cache write on the next unchanged update without notifying', async () => {
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  const persistedRead = () => JSON.parse(disk.get('cindy.remoteResources.v1.alice') ?? '{}').read?.['["home","writer"]'];
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 100));
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 200));
  vi.mocked(storage.setItem).mockRejectedValueOnce(new Error('disk full'));
  await markRemoteResourceRead('alice', 'home', 'writer', 200);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(false);
  expect(persistedRead()).toBe(100);
  const listener = vi.fn();
  const unsubscribe = subscribeRemoteResourceCache(listener);
  try {
    await markRemoteResourceRead('alice', 'home', 'writer', 200);
    expect(persistedRead()).toBe(200);
    expect(listener).not.toHaveBeenCalled();
    vi.mocked(storage.setItem).mockClear();
    await cacheRemoteResourceItems('alice', 'teammates', rows('home', 200));
    expect(storage.setItem).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});
it('restores portable roster data after process restart and never persists runtime facts', async () => {
  await cacheRemoteResourceHome('alice', [{ id: 'teammates', title: 'Companions', resourceKind: 'bot', targets: [{ deviceId: 'home', deviceName: 'Home' }] }]);
  const items = rows('home', 100);
  Object.assign(items[0].item, { permissionSnapshot: { secret: 'private' }, online: true });
  await cacheRemoteResourceItems('alice', 'teammates', items);
  vi.resetModules();
  const fresh = await import('@/device-link/remoteResourceCache');
  const restored = await fresh.readRemoteResourceSnapshot('alice');
  expect(restored.home[0].targets[0].deviceId).toBe('home');
  expect(restored.items.teammates[0].item.display.title).toBe('Writer');
  expect(JSON.stringify(restored)).not.toContain('permissionSnapshot');
  expect(JSON.stringify(restored)).not.toContain('online');
  await fresh.clearRemoteResourceCache();
  expect(disk.size).toBe(0);
});

it('reprojects each cached failure from its own read position after restarting offline', async () => {
  const room: ChatSnapshot['room'] = { id: 'group', name: 'Group', kind: 'group', archived: false,
    created_at: '2026-10-01', updated_at: '2026-10-02', revision: 1, response_mode: 'all', speaking_mode: 'auto' };
  const at = '2026-10-02T12:00:00Z';
  const row = { ...chatRoomRow(room, undefined, undefined, { phase: 'error' }),
    failureActivity: { phase: 'error' as const, otherwise: 'idle' as const,
      failures: [1, 2].map(epoch => ({ id: 'run', epoch, updated_at: at })) } };
  await cacheChatRoster('alice', 'global', [row], [room.id]);
  const mark = (epoch: number) => markRemoteResourceRead('alice', failureReadScope('global'), `thread:failure.group.run.${epoch}`, Date.parse('2026-10-01T00:00:00Z'));
  await mark(1);
  expect(projectChatRosterRow('alice', 'global', row).item.display.teammateActivity?.phase).toBe('error');
  await mark(2);
  await Promise.all(Array.from({ length: 2001 }, (_, i) => markRemoteResourceRead('alice', 'home', 'resource-' + i, i + 1)));
  await Promise.all(Array.from({ length: 2001 }, (_, i) =>
    markRemoteResourceRead('alice', failureReadScope('global'), 'thread:failure.another.run' + i + '.1', i + 1)));
  const saved = new Map(disk);
  await clearRemoteResourceCache();
  for (const [key, value] of saved) disk.set(key, value);
  const restored = (await readCachedChatRoster('alice', 'global'))!.items[0]!;
  expect(projectChatRosterRow('alice', 'global', restored).item.display.teammateActivity?.phase).toBe('idle');
  expect(projectChatRosterRow('alice', 'cn', restored).item.display.teammateActivity?.phase).toBe('error');
});

it('resolves cached join notices in the current language without fetching the roster again', async () => {
  const language = i18n.language;
  await i18n.changeLanguage('zh-CN');
  try {
    const room: ChatSnapshot['room'] = { id: 'group', name: 'Group', kind: 'group', archived: false,
      created_at: '2026-10-01', updated_at: '2026-10-02', revision: 1, response_mode: 'all', speaking_mode: 'auto' };
    const row = chatRoomRow(room, { room, members: [], cursor: '1', messages: [{
      id: 'join', seq: '1', authorId: 'member', author: { kind: 'human', name: 'Taylor' },
      createdAt: '2026-10-02', deleted: false, threadRootId: null, origin: 'system',
      content: [{ type: 'card', namespace: 'cindy.membership', schemaRevision: 1,
        fallback: 'Taylor joined the group', data: { type: 'member.joined', displayName: 'Taylor' } }],
    }] });
    await cacheChatRoster('alice', 'global', [row], [room.id]);
    const saved = disk.get('cindy.remoteResources.v1.alice')!;
    await clearRemoteResourceCache(); disk.set('cindy.remoteResources.v1.alice', saved);
    const restored = (await readCachedChatRoster('alice', 'global'))!.items[0];
    for (const [locale, expected] of [
      ['en', 'Taylor joined the group'], ['ja', 'Taylorさんがグループに参加しました'],
      ['ko', 'Taylor 님이 그룹에 참여했습니다'], ['zh-TW', 'Taylor 加入了群聊'], ['zh-CN', 'Taylor 加入了群聊'],
    ]) {
      await i18n.changeLanguage(locale);
      expect(resolveRemoteText(row.item.display.preview!, i18n.language)).toBe(expected);
      expect(resolveRemoteText(restored.item.display.preview!, i18n.language)).toBe(expected);
    }
  } finally {
    await i18n.changeLanguage(language);
  }
});

it('persists a bounded recent roster when group avatars exceed the disk budget', async () => {
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 1000));
  const groups = Array.from({ length: 100 }, (_, index) => ({
    key: `chat:group-${index}`, host: { deviceId: '', deviceName: '' },
    item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: `group-${index}` },
      display: { title: `Group ${index}`, lastReplyAt: index, preview: 'Known summary' }, revision: '1', links: [] },
    groupMembers: Array.from({ length: 20 }, (_, member) => ({ botId: `member-${member}`, name: `Member ${member}`,
      avatar: '', avatarColor: '', avatarUrl: `https://avatars.example.invalid/${'a'.repeat(700)}/${member}.png` })),
  }));
  await cacheChatRoster('alice', 'global', groups, groups.map(row => row.item.ref.id));
  expect((await readCachedChatRoster('alice', 'global'))?.items).toHaveLength(100);
  const saved = disk.get('cindy.remoteResources.v1.alice')!;
  expect(saved.length).toBeLessThanOrEqual(256 * 1024);
  await clearRemoteResourceCache(); disk.set('cindy.remoteResources.v1.alice', saved);
  const restored = await readCachedChatRoster('alice', 'global');
  expect(restored?.items.length).toBeGreaterThan(0);
  expect(restored?.items.at(-1)).toMatchObject({ item: { ref: { id: 'group-99' }, display: { preview: 'Known summary' } }, groupMembers: groups[99].groupMembers.slice(0, 5) });
  expect(restored?.ids).toHaveLength(100);
  expect((await readRemoteResourceSnapshot('alice')).items.teammates).toHaveLength(1);
  await cacheChatRoster('alice', 'global', [], groups.map(row => row.item.ref.id));
  expect(JSON.parse(disk.get('cindy.remoteResources.v1.alice')!).chatRosters.global.items).toEqual([]);
});

it('coalesces concurrent updates queued while a disk write is in flight into one trailing write', async () => {
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 100));
  vi.mocked(storage.setItem).mockClear();
  let finishFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  vi.mocked(storage.setItem).mockImplementationOnce((key, value) => new Promise<void>((resolve) => {
    disk.set(key, value);
    firstStarted();
    finishFirst = resolve;
  }));
  const first = cacheRemoteResourceItems('alice', 'teammates', rows('home', 200));
  await started;
  const second = cacheRemoteResourceItems('alice', 'teammates', rows('home', 300));
  const third = cacheRemoteResourceItems('alice', 'teammates', rows('home', 400));
  const fourth = markRemoteResourceRead('alice', 'home', 'writer', 400);
  finishFirst();
  await Promise.all([first, second, third, fourth]);
  expect(storage.setItem).toHaveBeenCalledTimes(2);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 400)).toBe(false);
  expect((await readRemoteResourceSnapshot('alice')).items.teammates[0].item.display.lastReplyAt).toBe(400);
});

it('trims oversized plugin icon caches for disk without JSON.parse round-tripping or mutating live rows', async () => {
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  const plugins = Array.from({ length: 8 }, (_, index) => ({
    key: JSON.stringify(['home', 'plugins', 'plugin', `plugin-${index}`]),
    host: { deviceId: 'home', deviceName: 'Home' },
    item: {
      ref: { collectionId: 'plugins', kind: 'plugin', id: `plugin-${index}` },
      display: {
        title: `Plugin ${index}`,
        avatar: { kind: 'asset', value: `data:image/png;base64,${'A'.repeat(60_000)}`, fallbackText: 'P' },
      },
      revision: '1',
      links: [],
    },
  }));
  await cacheRemoteResourceItems('alice', 'teammates', rows('home', 1_000));
  await cacheRemoteResourceItems('alice', 'plugins', plugins);

  const savedInitial = disk.get('cindy.remoteResources.v1.alice')!;
  expect(savedInitial.length).toBeLessThanOrEqual(256 * 1024);
  expect((await readRemoteResourceSnapshot('alice')).items.plugins).toHaveLength(8);
  expect(JSON.parse(savedInitial).items.teammates).toHaveLength(1);

  const parseSpy = vi.spyOn(JSON, 'parse');
  const stringifySpy = vi.spyOn(JSON, 'stringify');
  vi.mocked(storage.setItem).mockClear();
  try {
    await markRemoteResourceRead('alice', 'home', 'writer', 500);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();

    stringifySpy.mockClear();
    await markRemoteResourceRead('alice', 'home', 'writer', 2_000);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(parseSpy).not.toHaveBeenCalled();
    const serializedOversizedSnapshot = stringifySpy.mock.results.some(
      result => result.type === 'return' && typeof result.value === 'string' && result.value.length > 256 * 1024,
    );
    expect(serializedOversizedSnapshot).toBe(false);
    expect(stringifySpy.mock.calls.some(([arg]) => (arg as { item?: { ref?: { collectionId?: string } } })?.item?.ref?.collectionId === 'plugins')).toBe(false);
    const savedAfter = disk.get('cindy.remoteResources.v1.alice')!;
    expect(savedAfter.length).toBeLessThanOrEqual(256 * 1024);
    expect(JSON.parse(savedAfter).read['["home","writer"]']).toBe(2_000);
  } finally {
    parseSpy.mockRestore();
    stringifySpy.mockRestore();
  }
});

it('filters and persists dismissed in-chat group failure alerts and clears them when forgotten', async () => {
  const alerts = [
    { key: 'exec-old:1', executionId: 'exec-old', epoch: 1, sourceMessageId: 'm0', threadRootId: null, botId: 'b1', botName: 'Cindy', code: 'RUNTIME_ERROR' as const, planId: null, updatedAt: 1_000 },
    { key: 'exec-1:1', executionId: 'exec-1', epoch: 1, sourceMessageId: 'm1', threadRootId: null, botId: 'b1', botName: 'Cindy', code: 'AUTH_REQUIRED' as const, planId: null, updatedAt: 2_000 },
    { key: 'exec-2:1', executionId: 'exec-2', epoch: 1, sourceMessageId: 'm2', threadRootId: 'root-1', botId: 'b2', botName: 'Dash', code: 'RATE_LIMITED' as const, planId: null, updatedAt: 2_500 },
  ];
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-1', alerts, 2_000).map(item => item.key)).toEqual(['exec-1:1', 'exec-2:1']);

  await dismissRemoteGroupFailureKeys('alice', '', 'group-1', ['exec-1:1'], 1_999);
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-1', alerts, 2_000).map(item => item.key)).toEqual(['exec-2:1']);

  const saved = disk.get('cindy.remoteResources.v1.alice')!;
  await clearRemoteResourceCache();
  disk.set('cindy.remoteResources.v1.alice', saved);
  await readRemoteResourceSnapshot('alice');
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-1', alerts, 2_000).map(item => item.key)).toEqual(['exec-2:1']);

  await dismissAllRemoteGroupFailures('alice', '', 'group-1', alerts.slice(1), 1_999);
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-1', alerts, 2_000)).toEqual([]);

  await forgetRemoteResource('alice', 'group-1');
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-1', alerts, 2_000).map(item => item.key)).toEqual(['exec-1:1', 'exec-2:1']);

  const pinnedBaseline = resolveRemoteGroupFailureBaseline('alice', '', 'group-pin', 2_000);
  expect(pinnedBaseline).toBe(1_999);
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-pin', alerts, 2_000).map(item => item.key)).toEqual(['exec-1:1', 'exec-2:1']);
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-pin', alerts, 5_000).map(item => item.key)).toEqual(['exec-1:1', 'exec-2:1']);
  await pinRemoteGroupFailureBaseline('alice', '', 'group-pin', pinnedBaseline);
  const pinnedSaved = disk.get('cindy.remoteResources.v1.alice')!;
  await clearRemoteResourceCache();
  disk.set('cindy.remoteResources.v1.alice', pinnedSaved);
  await readRemoteResourceSnapshot('alice');
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-pin', alerts, 9_000).map(item => item.key)).toEqual(['exec-1:1', 'exec-2:1']);

  await dismissRemoteGroupFailureKeys('alice', '', 'group-trim', ['exec-1:1'], 1_999);
  const bigRows = Array.from({ length: 8 }, (_, idx) => ({
    key: `mac-1:plugin:p-${idx}`,
    host: { deviceId: 'mac-1', deviceName: 'Mac' },
    item: {
      ref: { collectionId: 'plugins', kind: 'plugin', id: `p-${idx}` },
      display: { title: `Plugin ${idx}`, subtitle: 'x'.repeat(60 * 1024), lastReplyAt: idx + 1 },
      revision: '1',
      links: [],
    },
  }));
  await cacheRemoteResourceItems('alice', 'plugins', bigRows as never);
  const trimmedSaved = disk.get('cindy.remoteResources.v1.alice')!;
  expect(trimmedSaved.length).toBeLessThanOrEqual(256 * 1024);
  await clearRemoteResourceCache();
  disk.set('cindy.remoteResources.v1.alice', trimmedSaved);
  await readRemoteResourceSnapshot('alice');
  expect(filterPendingRemoteGroupFailures('alice', '', 'group-trim', alerts, 2_000).map(item => item.key)).toEqual(['exec-2:1']);
});
