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
import { cacheChatRoster, readCachedChatRoster, cacheRemoteResourceHome, cacheRemoteResourceItems, cachedTaskFollowers, clearRemoteResourceCache, forgetRemoteResource, isRemoteResourceUnread, markRemoteResourceRead, readRemoteResourceSnapshot, remoteResourceCacheRevision, subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { keepPendingCompanionRead, readPendingCompanionRead } from '@/device-link/pendingCompanionReads';
import { chatReadAt, chatRoomRow, resolveChatRowPreview, type ChatSnapshot } from '@/chat/chatServerClient';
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

it('normalizes legacy cached failure state and strips stale error phases on bot groups', async () => {
  const room: ChatSnapshot['room'] = { id: 'group', name: 'Group', kind: 'group', archived: false,
    created_at: '2026-10-01', updated_at: '2026-10-02', revision: 1, response_mode: 'all', speaking_mode: 'auto' };
  const legacyRow = {
    ...chatRoomRow(room, undefined, undefined, { phase: 'error' }),
    failureActivity: { phase: 'error', otherwise: 'idle', failures: [{ id: 'run', epoch: 1, updated_at: '2026-10-02T12:00:00Z' }] },
  };
  disk.set('cindy.groupFailureReads.v1.alice', JSON.stringify({ '["chat-failure:global","thread:failure.group.run.1"]': 100 }));
  disk.set('cindy.remoteResources.v1.alice', JSON.stringify({
    read: { '["home","writer"]': 500, '["chat-failure:global","thread:failure.group.run.1"]': 100 },
    failureDismissed: { '["","group"]': { baselineAt: 100, keys: ['run:1'] } },
    chatRosters: { global: { items: [legacyRow], ids: [room.id] } },
  }));
  const restored = (await readCachedChatRoster('alice', 'global'))!.items[0]!;
  expect(restored.item.display.teammateActivity).toEqual({ phase: 'idle' });
  expect('failureActivity' in restored).toBe(false);
  await clearRemoteResourceCache();
  expect(disk.has('cindy.groupFailureReads.v1.alice')).toBe(false);
});

it('resolves cached localized row previews in the current language without fetching the roster again', async () => {
  const language = i18n.language;
  await i18n.changeLanguage('zh-CN');
  try {
    const room: ChatSnapshot['room'] = { id: 'group', name: 'Group', kind: 'group', archived: false,
      created_at: '2026-10-01', updated_at: '2026-10-02', revision: 1, response_mode: 'all', speaking_mode: 'auto',
      default_notification_scope: 'mentions' };
    const row = chatRoomRow(room, { room, members: [], cursor: '1', reads: [{ thread_key: 'main', read_seq: '0' }], messages: [{
      id: 'm1', seq: '1', authorId: 'self', author: { kind: 'human', name: 'Taylor' },
      createdAt: '2026-10-02', deleted: false, threadRootId: null, origin: 'human',
      content: [{ type: 'text', text: 'Hi' }],
    }] }, 'self');
    await cacheChatRoster('alice', 'global', [row], [room.id]);
    const saved = disk.get('cindy.remoteResources.v1.alice')!;
    await clearRemoteResourceCache(); disk.set('cindy.remoteResources.v1.alice', saved);
    const restored = (await readCachedChatRoster('alice', 'global'))!.items[0];
    expect(restored.notificationMode).toBe('mentions');
    expect(i18n.hasResourceBundle('ja', 'common')).toBe(false);
    expect(i18n.hasResourceBundle('ko', 'common')).toBe(false);
    for (const [locale, expected] of [
      ['en', 'You: Hi'], ['ja', 'あなた: Hi'],
      ['ko', '나: Hi'], ['zh-TW', '你：Hi'], ['zh-CN', '你：Hi'],
    ]) {
      await i18n.changeLanguage(locale);
      expect(resolveChatRowPreview(row, i18n.language)).toBe(expected);
      expect(resolveChatRowPreview(restored, i18n.language)).toBe(expected);
    }
    expect(i18n.hasResourceBundle('fr', 'common')).toBe(false);
    expect(i18n.hasResourceBundle('de', 'common')).toBe(false);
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

it('restores topic unread fields after a restart and leaves them absent in an older snapshot', async () => {
  const counted = rows('home', 100)[0];
  const topics = { unreadCount: 0, topicUnreadCount: 2, topicPreview: 'Draft two is ready', topicTimestamp: 300 };
  await cacheRemoteResourceItems('alice', 'teammates', [{ ...counted, item: { ...counted.item, display: { ...counted.item.display, ...topics } } }]);
  const saved = disk.get('cindy.remoteResources.v1.alice')!;
  await clearRemoteResourceCache();
  disk.set('cindy.remoteResources.v1.alice', saved);
  disk.set('cindy.remoteResources.v1.bob', JSON.stringify({ items: { teammates: rows('home', 100) } }));
  expect((await readRemoteResourceSnapshot('alice')).items.teammates[0].item.display).toMatchObject(topics);
  const older = (await readRemoteResourceSnapshot('bob')).items.teammates[0].item.display;
  for (const field of Object.keys(topics)) expect(older).not.toHaveProperty(field);
});

it('only moves the main chat read position forward and still raises a later reply', async () => {
  const counted = (lastReplyAt: number, lastReadAt: number, topicUnreadCount: number) => {
    const row = rows('home', lastReplyAt)[0];
    return [{ ...row, item: { ...row.item, display: { ...row.item.display, lastReadAt, unreadCount: 1, topicUnreadCount } } }];
  };
  await cacheRemoteResourceItems('alice', 'teammates', counted(200, 100, 2));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(true);
  await markRemoteResourceRead('alice', 'home', 'writer', 200);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(false);
  await cacheRemoteResourceItems('alice', 'teammates', counted(300, 100, 2));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 300)).toBe(true);
  await markRemoteResourceRead('alice', 'home', 'writer', 300);
  await cacheRemoteResourceItems('alice', 'teammates', counted(300, 100, 2));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 300)).toBe(false);
  expect((await readRemoteResourceSnapshot('alice')).items.teammates[0].item.display.topicUnreadCount).toBe(2);
  await cacheRemoteResourceItems('alice', 'teammates', counted(400, 300, 0));
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 400)).toBe(true);
});

it.each([
  { name: 'the computer’s read position when it counts unread replies', display: { lastReadAt: 100, unreadCount: 1 }, unread: true },
  { name: 'the latest reply when the computer has no read record', display: { lastReadAt: 0, unreadCount: 0 }, unread: false },
  { name: 'the latest reply when the computer counts nothing', display: { lastReadAt: 100 }, unread: false },
])('starts a new phone from $name', async ({ display, unread }) => {
  const [row] = rows('home', 200);
  await cacheRemoteResourceItems('alice', 'teammates', [{ ...row!, item: { ...row!.item, display: { ...row!.item.display, ...display } } }]);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 200)).toBe(unread);
  expect(isRemoteResourceUnread('alice', 'home', 'writer', 201)).toBe(true);
});
it('lets a read being saved finish before clearing, and drops the ones still waiting', async () => {
  const target = { storageKey: 'cindy.remoteResources.v1.alice.pendingReads', deviceId: 'home', botId: 'writer' };
  let write!: () => void;
  const held = new Promise<void>(resolve => { write = resolve; });
  vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => { await held; disk.set(key, value); });
  const saving = keepPendingCompanionRead(target, 100);
  await vi.waitFor(() => expect(AsyncStorage.setItem).toHaveBeenCalledWith(target.storageKey, expect.any(String)));
  const waiting = keepPendingCompanionRead({ ...target, botId: 'other' }, 200);
  const cleared = clearRemoteResourceCache();
  write();
  await Promise.all([saving, waiting, cleared]);
  expect(disk.has(target.storageKey)).toBe(false);
  await keepPendingCompanionRead(target, 300);
  expect(await readPendingCompanionRead(target)).toBe(300);
});
it('forgets one computer, or every computer when none is named', async () => {
  await cacheRemoteResourceItems('owner', 'teammates', [...rows('old', 100), ...rows('new', 200)]);
  await forgetRemoteResource('owner', 'writer', 'old');
  const kept = await readRemoteResourceSnapshot('owner');
  expect(kept.items.teammates!.map(row => row.host.deviceId)).toEqual(['new']);
  expect(Object.keys(kept.read)).toEqual([JSON.stringify(['new', 'writer'])]);
  await forgetRemoteResource('owner', 'writer');
  expect(kept.items.teammates).toEqual([]);
  expect(kept.read).toEqual({});
});
