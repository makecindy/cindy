import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import { remoteSessionStore } from '@/session/remoteSessionStore';

const LEGACY_SWEEP_MARKER = 'cindy.mobile.session-message-cache.legacy-swept.v1';

const store = vi.hoisted(() => new Map<string, string>());
const getAllKeys = vi.hoisted(() => vi.fn(async () => [...store.keys()]));
const asyncStore = vi.hoisted(() => new Map<string, string>());
const asyncStorage = vi.hoisted(() => ({
  getItem: vi.fn(async (key: string) => asyncStore.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { asyncStore.set(key, value); }),
  getAllKeys: async () => [...asyncStore.keys()],
  removeItem: async (key: string) => { asyncStore.delete(key); },
  multiGet: async (keys: string[]) => keys.map(key => [key, asyncStore.get(key) ?? null]),
  multiRemove: async (keys: string[]) => { keys.forEach(key => asyncStore.delete(key)); },
  multiSet: async (entries: Array<[string, string]>) => { entries.forEach(([key, value]) => asyncStore.set(key, value)); },
  clear: async () => { asyncStore.clear(); },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({ default: asyncStorage }));

vi.mock('@/session/messageCacheStorage', () => ({
  messageCacheStorage: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(async (prefix: string) => {
      for (const key of store.keys()) if (key.startsWith(`${prefix}.`)) store.delete(key);
    }),
    migrateLegacy: vi.fn(async () => {}),
    legacyKeys: vi.fn(async (prefix: string) => (await getAllKeys()).filter((key) => key.startsWith(`${prefix}.`))),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    }),
  },
}));

function makeMessage(overrides: Partial<RemoteMessage> & { createdAt: string }): RemoteMessage {
  return {
    id: overrides.id ?? `m-${overrides.createdAt}`,
    clientId: overrides.clientId ?? '',
    sessionId: overrides.sessionId ?? 'session-1',
    role: overrides.role ?? 'assistant',
    content: overrides.content ?? 'hello',
    toolUseId: overrides.toolUseId ?? null,
    agentMeta: overrides.agentMeta ?? null,
    createdAt: overrides.createdAt,
    ...(overrides.rowid !== undefined ? { rowid: overrides.rowid } : {}),
    ...(overrides.systemCardType ? { systemCardType: overrides.systemCardType } : {}),
    ...(overrides.systemCardData ? { systemCardData: overrides.systemCardData } : {}),
  };
}

function isoAt(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
}

function makeSession(id: string, patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id,
    userId: 'user-1',
    title: id,
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'claude',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: isoAt(0),
    updatedAt: isoAt(0),
    ...patch,
  };
}

describe('mobileSessionMessageCache', () => {
  it('migrates every legacy cache entry through the per-key queue, even before login', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache } = await import('@/session/mobileSessionMessageCache');
    store.set('xdt.mobileSessionMessageCache.v1.a', '[]');
    store.set('xdt.mobileSessionMessageCache.v1.b', '[]');
    store.set('unrelated', 'keep');
    vi.mocked(storage.migrateLegacy).mockClear();
    await migrateLegacySessionMessageCache();
    expect(vi.mocked(storage.migrateLegacy).mock.calls.map(([key]) => key)).toEqual([
      'xdt.mobileSessionMessageCache.v1.a', 'xdt.mobileSessionMessageCache.v1.b',
    ]);
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it('a logout clear cancels legacy migrations still waiting in the queue', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache, clearCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    store.set('xdt.mobileSessionMessageCache.v1.a', '[]');
    let release!: () => void;
    vi.mocked(storage.legacyKeys).mockImplementationOnce(async (prefix: string) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return [...store.keys()].filter((key) => key.startsWith(`${prefix}.`));
    });
    vi.mocked(storage.migrateLegacy).mockClear();
    const migration = migrateLegacySessionMessageCache();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const clearing = clearCachedSessionMessages();
    release();
    await Promise.all([migration, clearing]);
    expect(storage.migrateLegacy).not.toHaveBeenCalled();
    expect(store.has('xdt.mobileSessionMessageCache.v1.a')).toBe(false);
  });

  it('lists the whole key space once per install and afterwards reads only its marker', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache, __testing } = await import('@/session/mobileSessionMessageCache');
    expect(LEGACY_SWEEP_MARKER.startsWith(`${__testing.storageKeyPrefix}.`)).toBe(false);
    for (let index = 0; index < 2000; index += 1) store.set(`cindy.mobile.reading-position.${index}`, '{}');
    getAllKeys.mockClear();
    asyncStorage.getItem.mockClear();
    asyncStorage.setItem.mockClear();
    vi.mocked(storage.migrateLegacy).mockClear();
    await migrateLegacySessionMessageCache();
    await migrateLegacySessionMessageCache();
    expect(getAllKeys).toHaveBeenCalledTimes(1);
    expect(storage.migrateLegacy).not.toHaveBeenCalled();
    expect(asyncStorage.getItem).toHaveBeenCalledTimes(2);
    expect(asyncStorage.getItem).toHaveBeenLastCalledWith(LEGACY_SWEEP_MARKER);
    expect(asyncStorage.setItem).toHaveBeenCalledExactlyOnceWith(LEGACY_SWEEP_MARKER, '1');
  });

  it('migrates every leftover legacy entry once, and later launches never list the key space again', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache } = await import('@/session/mobileSessionMessageCache');
    for (let index = 0; index < 2000; index += 1) store.set(`cindy.mobile.reading-position.${index}`, '{}');
    const legacy = ['xdt.mobileSessionMessageCache.v1.a', 'xdt.mobileSessionMessageCache.v1.b'];
    legacy.forEach(key => store.set(key, '[]'));
    vi.mocked(storage.migrateLegacy).mockClear();
    legacy.forEach(() => vi.mocked(storage.migrateLegacy).mockImplementationOnce(async key => { store.delete(key); }));
    await migrateLegacySessionMessageCache();
    expect(vi.mocked(storage.migrateLegacy).mock.calls.map(([key]) => key)).toEqual(legacy);
    expect(store.size).toBe(2000);
    getAllKeys.mockClear();
    asyncStorage.getItem.mockClear();
    await migrateLegacySessionMessageCache();
    expect(getAllKeys).not.toHaveBeenCalled();
    expect(asyncStorage.getItem).toHaveBeenCalledExactlyOnceWith(LEGACY_SWEEP_MARKER);
    expect(storage.migrateLegacy).toHaveBeenCalledTimes(2);
  });

  it('does not remember a sweep that failed, so the next launch scans again', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache } = await import('@/session/mobileSessionMessageCache');
    store.set('xdt.mobileSessionMessageCache.v1.a', '[]');
    vi.mocked(storage.migrateLegacy).mockClear();
    asyncStorage.setItem.mockClear();
    vi.mocked(storage.legacyKeys).mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(migrateLegacySessionMessageCache()).rejects.toThrow('storage unavailable');
    expect(storage.migrateLegacy).not.toHaveBeenCalled();
    expect(asyncStorage.setItem).not.toHaveBeenCalled();
    vi.mocked(storage.migrateLegacy).mockImplementationOnce(async key => { store.delete(key); });
    await migrateLegacySessionMessageCache();
    expect(storage.migrateLegacy).toHaveBeenCalledExactlyOnceWith('xdt.mobileSessionMessageCache.v1.a');
    expect(asyncStorage.setItem).toHaveBeenCalledExactlyOnceWith(LEGACY_SWEEP_MARKER, '1');
  });

  it('does not remember a sweep that left a legacy entry behind, so the stale copy is retried', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache } = await import('@/session/mobileSessionMessageCache');
    const stale = 'xdt.mobileSessionMessageCache.v1.a';
    store.set(stale, '[]');
    vi.mocked(storage.migrateLegacy).mockClear();
    asyncStorage.setItem.mockClear();
    await migrateLegacySessionMessageCache();
    expect(storage.migrateLegacy).toHaveBeenCalledExactlyOnceWith(stale);
    expect(store.has(stale)).toBe(true);
    expect(asyncStorage.setItem).not.toHaveBeenCalled();
    vi.mocked(storage.migrateLegacy).mockImplementationOnce(async key => { store.delete(key); });
    await migrateLegacySessionMessageCache();
    expect(storage.migrateLegacy).toHaveBeenCalledTimes(2);
    expect(store.has(stale)).toBe(false);
    expect(asyncStorage.setItem).toHaveBeenCalledExactlyOnceWith(LEGACY_SWEEP_MARKER, '1');
  });

  it('does not remember a sweep that a logout clear cut short', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { migrateLegacySessionMessageCache, clearCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    store.set('xdt.mobileSessionMessageCache.v1.a', '[]');
    let finish!: () => void;
    vi.mocked(storage.clear).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.mocked(storage.migrateLegacy).mockClear();
    asyncStorage.setItem.mockClear();
    const clearing = clearCachedSessionMessages();
    for (let index = 0; index < 5 && !finish; index += 1) await Promise.resolve();
    expect(finish).toBeTypeOf('function');
    try {
      await migrateLegacySessionMessageCache();
      expect(storage.migrateLegacy).not.toHaveBeenCalled();
      expect(asyncStorage.setItem).not.toHaveBeenCalled();
    } finally {
      finish();
      await clearing;
    }
  });

  it('logout waits for a migrating read and removes its late write', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { getCachedSessionMessages, clearCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    let finish!: () => void;
    vi.mocked(storage.getItem).mockImplementationOnce(key => new Promise(resolve => {
      finish = () => {
        const text = JSON.stringify([makeMessage({ id: 'old', createdAt: isoAt(1) })]);
        store.set(key, text);
        resolve(text);
      };
    }));
    const read = getCachedSessionMessages('host-a', 'session-1');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const clear = clearCachedSessionMessages();
    finish();
    expect(await read).toEqual([]);
    await clear;
    expect(store.size).toBe(0);
  });

  it('does not deliver an old account read after switching owners', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
    setMobileAuthOwner('account-a');
    let finish!: () => void;
    vi.mocked(storage.getItem).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(JSON.stringify([makeMessage({ id: 'old', createdAt: isoAt(1) })]));
    }));
    try {
      const read = getCachedSessionMessages('host-a', 'session-1');
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      setMobileAuthOwner('account-b');
      finish();
      expect(await read).toEqual([]);
    } finally { setMobileAuthOwner(null); }
  });

  beforeEach(async () => {
    store.clear();
    asyncStore.clear();
    const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
    setMobileAuthOwner('account-a');
  });

  it('rejects failed global cleanup and permits a later retry', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { clearCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    vi.mocked(storage.clear).mockRejectedValueOnce(new Error('delete failed'));
    await expect(clearCachedSessionMessages()).rejects.toThrow('delete failed');
    await expect(clearCachedSessionMessages()).resolves.toBeUndefined();
  });

  it('does not hydrate or persist while logged out or switching accounts', async () => {
    const { setMobileAuthOwner, invalidateMobileAuthOwnerForSwitch } = await import('@/auth/authOwnerGeneration');
    const { cacheSessionMessages, getCachedSessionMessages, captureSessionMessageCacheWriteAuthority } = await import('@/session/mobileSessionMessageCache');
    const rows = [makeMessage({ id: 'old', createdAt: isoAt(1) })];
    await cacheSessionMessages('host-a', 'session-1', rows);
    for (const invalidate of [() => setMobileAuthOwner(null), invalidateMobileAuthOwnerForSwitch]) {
      invalidate();
      expect(captureSessionMessageCacheWriteAuthority('host-a', 'session-1')).toBeNull();
      expect(await getCachedSessionMessages('host-a', 'session-1')).toEqual([]);
      await cacheSessionMessages('host-a', 'new-session', rows);
      expect(store.size).toBe(1);
    }
  });

  it('round-trips cached messages for a (host, session) sorted oldest-first', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');

    await cacheSessionMessages('host-a', 'session-1', [
      makeMessage({ id: 'b', createdAt: isoAt(2), content: 'second' }),
      makeMessage({ id: 'a', createdAt: isoAt(1), content: 'first' }),
    ]);

    const cached = await getCachedSessionMessages('host-a', 'session-1');
    expect(cached.map((m) => m.id)).toEqual(['a', 'b']);
    expect(cached[0].content).toBe('first');
    expect(cached[1].content).toBe('second');
  });

  it('merges list messages without losing earlier history and serializes rapid updates', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { cacheSessionMessages, cacheSessionListMessage, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    await cacheSessionMessages('host-a', 'session-1', [makeMessage({ id: 'old', clientId: 'old', createdAt: isoAt(1) })]);
    const content = '未截断的聊天正文。'.repeat(2000);
    vi.mocked(storage.setItem).mockClear();
    await Promise.all([
      cacheSessionListMessage('host-a', 'session-1', makeMessage({ id: 'new', clientId: 'new', createdAt: isoAt(2), content: 'first' })),
      cacheSessionListMessage('host-a', 'session-1', makeMessage({ id: 'new', clientId: 'new', createdAt: isoAt(2), content })),
    ]);
    const rows = await getCachedSessionMessages('host-a', 'session-1');
    expect(rows.map(row => row.id)).toEqual(['old', 'new']);
    expect(rows[1].content).toBe(content);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('seals a batch before disk I/O and persists later arrivals in the next batch', async () => {
    const storage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { cacheSessionListMessage, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    let release!: (value: null) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(storage.getItem).mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    vi.mocked(storage.setItem).mockClear();
    const first = cacheSessionListMessage('host-a', 'disk-boundary', makeMessage({ id: 'first', createdAt: isoAt(1) }));
    await started;
    const second = cacheSessionListMessage('host-a', 'disk-boundary', makeMessage({ id: 'second', createdAt: isoAt(2) }));
    release(null);
    await Promise.all([first, second]);
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    expect((await getCachedSessionMessages('host-a', 'disk-boundary')).map(row => row.id)).toEqual(['first', 'second']);
  });

  it('keeps a queued read between two list pushes at its original position', async () => {
    const { cacheSessionListMessage, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    const first = cacheSessionListMessage('host-a', 'read-boundary', makeMessage({ id: 'first', createdAt: isoAt(1) }));
    const between = getCachedSessionMessages('host-a', 'read-boundary');
    const second = cacheSessionListMessage('host-a', 'read-boundary', makeMessage({ id: 'second', createdAt: isoAt(2) }));
    expect((await between).map(row => row.id)).toEqual(['first']);
    await Promise.all([first, second]);
    expect((await getCachedSessionMessages('host-a', 'read-boundary')).map(row => row.id)).toEqual(['first', 'second']);
  });

  it('does not merge pushes across a replacement or an owner switch', async () => {
    const { cacheSessionListMessage, getCachedSessionMessages, replaceCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    const { setMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
    const first = cacheSessionListMessage('host-a', 'replace-boundary', makeMessage({ id: 'deleted', createdAt: isoAt(1) }));
    const clear = replaceCachedSessionMessages('host-a', 'replace-boundary', []);
    const second = cacheSessionListMessage('host-a', 'replace-boundary', makeMessage({ id: 'retained', createdAt: isoAt(2) }));
    await Promise.all([first, clear, second]);
    expect((await getCachedSessionMessages('host-a', 'replace-boundary')).map(row => row.id)).toEqual(['retained']);

    const oldOwner = cacheSessionListMessage('host-a', 'owner-boundary', makeMessage({ id: 'old-owner', createdAt: isoAt(1) }));
    setMobileAuthOwner('account-b');
    const newOwner = cacheSessionListMessage('host-a', 'owner-boundary', makeMessage({ id: 'new-owner', createdAt: isoAt(2) }));
    await Promise.all([oldOwner, newOwner]);
    expect((await getCachedSessionMessages('host-a', 'owner-boundary')).map(row => row.id)).toEqual(['new-owner']);
  });

  it('preserves a later list receipt through a delayed page flush', async () => {
    const { cacheSessionMessages, cacheSessionListMessage, getCachedSessionMessages,
      captureSessionMessageCacheWriteAuthority, cacheSessionMessagesIfCurrent,
      replaceCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    const old = makeMessage({ id: 'same', clientId: 'same', createdAt: isoAt(1), content: 'old' });
    await cacheSessionMessages('host-a', 'session-1', [old]);
    const authority = captureSessionMessageCacheWriteAuthority('host-a', 'session-1')!;
    const newer = { ...old, content: 'updated', cacheReceipt: { ...authority.capturedReceipt, order: authority.capturedReceipt.order + 1 } };
    await cacheSessionListMessage('host-a', 'session-1', newer);
    await cacheSessionMessagesIfCurrent(authority, [old]);
    expect(await getCachedSessionMessages('host-a', 'session-1')).toEqual([newer]);
    await replaceCachedSessionMessages('host-a', 'session-1', []);
    await cacheSessionMessagesIfCurrent(authority, [old]);
    expect(await getCachedSessionMessages('host-a', 'session-1')).toEqual([]);
  });

  it('returns [] for missing cache or blank ids', async () => {
    const { getCachedSessionMessages, cacheSessionMessages } = await import('@/session/mobileSessionMessageCache');

    await expect(getCachedSessionMessages('host-a', 'session-x')).resolves.toEqual([]);
    await expect(getCachedSessionMessages('', 'session-1')).resolves.toEqual([]);
    await cacheSessionMessages('', 'session-1', [makeMessage({ id: 'a', createdAt: isoAt(1) })]);
    expect(store.size).toBe(0);
  });

  it('preserves every original field (incl. non-typed) so cached deep-equals fresh', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');

    const fresh = {
      ...makeMessage({ id: 'a', createdAt: isoAt(1), content: 'body text' }),
      updatedAt: isoAt(1),
      userId: 'u-1',
      extra: { nested: true },
    } as unknown as RemoteMessage;

    await cacheSessionMessages('host-a', 'session-1', [fresh]);
    const cached = await getCachedSessionMessages('host-a', 'session-1');

    expect(cached).toHaveLength(1);
    expect(JSON.stringify(cached[0])).toBe(JSON.stringify(fresh));
  });

  it('keeps local system cards and newer pushes after retiring covered raw history', async () => {
    const { cacheSessionMessages, cacheSessionListMessage, captureSessionMessageCacheWriteAuthority,
      getCachedSessionMessages, retireCoveredSessionMessages } = await import('@/session/mobileSessionMessageCache');
    const host = 'host-a';
    const session = 'card-history-handoff';
    const old = makeMessage({ id: 'old', sessionId: session, createdAt: isoAt(1) });
    await cacheSessionMessages(host, session, [old]);
    const card = remoteSessionStore.appendLocalSystemCard(session, 'learn', { content: 'local' }, new Date(isoAt(2)), host);
    const read = nextHistoryCacheReceipt();
    const newPush = { ...makeMessage({ id: 'new-push', sessionId: session, createdAt: isoAt(3) }), cacheReceipt: nextHistoryCacheReceipt() };
    await cacheSessionListMessage(host, session, newPush);
    expect((await getCachedSessionMessages(host, session)).map(row => row.id)).toEqual(['old', card, 'new-push']);
    await retireCoveredSessionMessages(captureSessionMessageCacheWriteAuthority(host, session), read);
    const cached = await getCachedSessionMessages(host, session);
    expect(cached.map(row => row.id)).toEqual([card, 'new-push']);

    remoteSessionStore.clear();
    remoteSessionStore.setMessages(session, [old]);
    remoteSessionStore.hydrateMessagesIfEmpty(session, cached);
    expect(remoteSessionStore.getMessages(session).map(row => row.id)).toEqual(['old', card]);
  });

  it('cached messages stay store-equal to fresh so no cached→fresh re-render fires', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');

    const fresh = [
      {
        ...makeMessage({ id: 'u1', clientId: 'c-u1', role: 'user', createdAt: isoAt(1) }),
        content: JSON.stringify({ text: '看下这个任务', images: [], files: [] }),
        updatedAt: isoAt(1),
        userId: 'user-1',
      },
      {
        ...makeMessage({ id: 'a1', role: 'assistant', createdAt: isoAt(2) }),
        content: { type: 'text', text: '好的,这是一段较长的普通回复内容。'.repeat(20) },
        agentMeta: { turnCostUsd: 0.0123, turnCostIsEstimate: false },
        updatedAt: isoAt(2),
      },
      {
        ...makeMessage({ id: 't1', role: 'tool_use', createdAt: isoAt(3), toolUseId: 'tool-1' }),
        content: { name: 'Read', input: { file_path: '/tmp/x.ts' } },
        updatedAt: isoAt(3),
      },
    ] as unknown as RemoteMessage[];

    await cacheSessionMessages('host-a', 'session-eq', fresh);
    const cached = await getCachedSessionMessages('host-a', 'session-eq');

    remoteSessionStore.clear();
    remoteSessionStore.hydrateMessagesIfEmpty('session-eq', cached);
    const versionAfterHydrate = remoteSessionStore.getMessageVersion();

    remoteSessionStore.setLatestMessageWindow('session-eq', fresh);
    expect(remoteSessionStore.getMessageVersion()).toBe(versionAfterHydrate);

    remoteSessionStore.setMessages('session-eq', fresh);
    expect(remoteSessionStore.getMessageVersion()).toBe(versionAfterHydrate);
  });

  it('keeps structured content verbatim when it has no heavy blobs', async () => {
    const { __testing } = await import('@/session/mobileSessionMessageCache');

    const content = {
      text: 'look at this',
      images: [{ url: 'https://cdn.example.com/a.png', name: 'a.png', mimeType: 'image/png' }],
      files: [{ name: 'doc.txt', path: '/tmp/doc.txt' }],
    };
    const sanitized = __testing.sanitizeContentForCache(content);
    expect(JSON.stringify(sanitized)).toBe(JSON.stringify(content));
  });

  it('strips base64 from image attachments but keeps url metadata', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');

    const content = {
      text: 'with image',
      images: [{
        url: 'https://cdn.example.com/big.png',
        name: 'big.png',
        mimeType: 'image/png',
        base64: 'AAAA'.repeat(5000),
      }],
    };
    await cacheSessionMessages('host-a', 'session-1', [
      makeMessage({ id: 'img', createdAt: isoAt(1), content }),
    ]);

    const cached = await getCachedSessionMessages('host-a', 'session-1');
    const cachedContent = cached[0].content as { text: string; images: Array<Record<string, unknown>> };
    expect(cachedContent.text).toBe('with image');
    expect(cachedContent.images[0].url).toBe('https://cdn.example.com/big.png');
    expect(cachedContent.images[0].name).toBe('big.png');
    expect(cachedContent.images[0].base64).toBeUndefined();
    const raw = store.get([...store.keys()][0]!)!;
    expect(raw.includes('AAAA')).toBe(false);
  });

  it('drops inline base64 data URIs from content strings', async () => {
    const { __testing } = await import('@/session/mobileSessionMessageCache');
    const dataUri = `data:image/png;base64,${'Z'.repeat(40_000)}`;
    expect(__testing.sanitizeContentForCache(dataUri)).toBe('');
    const nested = __testing.sanitizeContentForCache({ images: [{ uri: dataUri }] }) as { images: Array<Record<string, unknown>> };
    expect(nested.images[0].uri).toBe('');
  });

  it('shrinks a large base64-bearing JSON string but keeps non-base64 fields', async () => {
    const { __testing } = await import('@/session/mobileSessionMessageCache');
    const jsonString = JSON.stringify({
      text: 'hi',
      images: [{ url: 'https://cdn.example.com/x.png', base64: 'Q'.repeat(40_000) }],
    });
    const sanitized = __testing.sanitizeContentForCache(jsonString) as string;
    expect(typeof sanitized).toBe('string');
    expect(sanitized.includes('base64')).toBe(false);
    expect(sanitized.includes('https://cdn.example.com/x.png')).toBe(true);
    expect(sanitized.length).toBeLessThan(jsonString.length);
  });

  it('caps the retained messages to the newest MAX_CACHED_SESSION_MESSAGES', async () => {
    const { MAX_CACHED_SESSION_MESSAGES, cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');

    const total = MAX_CACHED_SESSION_MESSAGES + 8;
    const messages = Array.from({ length: total }, (_, index) =>
      makeMessage({ id: `m-${index}`, createdAt: isoAt(index) }));
    await cacheSessionMessages('host-a', 'session-1', messages);

    const cached = await getCachedSessionMessages('host-a', 'session-1');
    expect(cached).toHaveLength(MAX_CACHED_SESSION_MESSAGES);
    expect(cached[0].id).toBe(`m-${total - MAX_CACHED_SESSION_MESSAGES}`);
    expect(cached[cached.length - 1].id).toBe(`m-${total - 1}`);
    expect(cached.some((m) => m.id === 'm-0')).toBe(false);
  });

  it('isolates caches per (host, session) so multi-device does not bleed', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');

    await cacheSessionMessages('host-a', 'session-1', [makeMessage({ id: 'a1', createdAt: isoAt(1), content: 'A' })]);
    await cacheSessionMessages('host-b', 'session-1', [makeMessage({ id: 'b1', createdAt: isoAt(1), content: 'B' })]);

    const a = await getCachedSessionMessages('host-a', 'session-1');
    const b = await getCachedSessionMessages('host-b', 'session-1');
    expect(a.map((m) => m.id)).toEqual(['a1']);
    expect(b.map((m) => m.id)).toEqual(['b1']);
    expect(a[0].content).toBe('A');
    expect(b[0].content).toBe('B');
  });

  it('dedupes by message key (id) keeping the last occurrence', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');

    await cacheSessionMessages('host-a', 'session-1', [
      makeMessage({ id: 'dup', createdAt: isoAt(1), content: 'stale' }),
      makeMessage({ id: 'other', createdAt: isoAt(2), content: 'other' }),
      makeMessage({ id: 'dup', createdAt: isoAt(3), content: 'fresh' }),
    ]);

    const cached = await getCachedSessionMessages('host-a', 'session-1');
    expect(cached.filter((m) => m.id === 'dup')).toHaveLength(1);
    expect(cached.find((m) => m.id === 'dup')!.content).toBe('fresh');
  });

  it('writing an empty list clears the cache entry', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } = await import('@/session/mobileSessionMessageCache');

    await cacheSessionMessages('host-a', 'session-1', [makeMessage({ id: 'a', createdAt: isoAt(1) })]);
    expect(store.size).toBe(1);
    await cacheSessionMessages('host-a', 'session-1', []);
    expect(store.size).toBe(0);
    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
  });

  it('clears every cached session on logout but leaves unrelated keys', async () => {
    const { __testing, cacheSessionMessages, clearCachedSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');

    await cacheSessionMessages('host-a', 'session-1', [makeMessage({ id: 'a', createdAt: isoAt(1) })]);
    await cacheSessionMessages('host-b', 'session-2', [makeMessage({ id: 'b', createdAt: isoAt(1) })]);
    store.set('xdt.unrelated.key', 'keep-me');

    await clearCachedSessionMessages();

    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
    await expect(getCachedSessionMessages('host-b', 'session-2')).resolves.toEqual([]);
    expect([...store.keys()].some((key) => key.startsWith(`${__testing.storageKeyPrefix}.`))).toBe(false);
    expect(store.get('xdt.unrelated.key')).toBe('keep-me');
  });

  it('keeps local system cards outside the latest cache window', async () => {
    const { MAX_CACHED_SESSION_MESSAGES, cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const localCard = makeMessage({
      id: 'mobile-system-pwd-old',
      clientId: 'mobile-system-pwd-old',
      createdAt: isoAt(0),
    });
    const rows = Array.from({ length: MAX_CACHED_SESSION_MESSAGES + 5 }, (_, index) =>
      makeMessage({ id: `m-${index}`, createdAt: isoAt(index + 1) }),
    );

    await cacheSessionMessages('host-a', 'session-1', [localCard, ...rows]);
    const restored = await getCachedSessionMessages('host-a', 'session-1');

    expect(restored.some((row) => row.id === localCard.id)).toBe(true);
    expect(restored.at(-1)?.id).toBe(`m-${rows.length - 1}`);
  });

  it('serializes a schedule cache clear after an already-started regular write', async () => {
    const AsyncStorage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const { cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    let finishSetItem!: () => void;
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce((key: string, value: string) =>
      new Promise<void>((resolve) => {
        finishSetItem = () => {
          store.set(key, value);
          resolve();
        };
      }));

    const oldWrite = cacheSessionMessages('host-a', 'session-1', [
      makeMessage({ id: 'body', createdAt: isoAt(1) }),
    ]);
    for (let index = 0; index < 5 && !finishSetItem; index += 1) await Promise.resolve();
    const scheduleClear = cacheSessionMessages('host-a', 'session-1', []);
    expect(finishSetItem).toBeTypeOf('function');
    finishSetItem();
    await Promise.all([oldWrite, scheduleClear]);

    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
  });

  it('removeMessages on an unopened schedule task clears cache instead of persisting the remaining body', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('host-a', 'Mac', [
      makeSession('session-1', { source: 'scheduler' }),
    ]);
    const rows = [
      makeMessage({ id: 'a', clientId: 'a', createdAt: isoAt(1) }),
      makeMessage({ id: 'b', clientId: 'b', createdAt: isoAt(2) }),
    ];
    await cacheSessionMessages('host-a', 'session-1', rows);

    remoteSessionStore.removeMessages('session-1', ['a'], 'host-a');

    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
  });

  it('removeMessages on an opened schedule task persists the remaining body like a regular task', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('host-a', 'Mac', [
      makeSession('session-1', { source: 'scheduler' }),
    ]);
    const authority = remoteSessionStore.enterSessionMessageDetail('session-1');
    const rows = [
      makeMessage({ id: 'a', clientId: 'a', createdAt: isoAt(1) }),
      makeMessage({ id: 'b', clientId: 'b', createdAt: isoAt(2) }),
    ];
    await cacheSessionMessages('host-a', 'session-1', rows);
    remoteSessionStore.setMessages('session-1', rows, { authority });

    remoteSessionStore.removeMessages('session-1', ['a'], 'host-a');

    await vi.waitFor(async () => {
      expect((await getCachedSessionMessages('host-a', 'session-1')).map((row) => row.id)).toEqual(['b']);
    });
    expect(remoteSessionStore.getMessages('session-1').map((row) => row.id)).toEqual(['b']);
  });

  it('regular LRU eviction removes only memory and preserves the disk window', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    const sessions = Array.from({ length: 13 }, (_, index) => makeSession(`s${index}`));
    remoteSessionStore.setDeviceSessions('host-a', 'Mac', sessions);
    const cached = makeMessage({ id: 'cached-s0', sessionId: 's0', createdAt: isoAt(1) });
    await cacheSessionMessages('host-a', 's0', [cached]);

    for (const item of sessions) {
      remoteSessionStore.setMessages(
        item.id,
        Array.from({ length: 80 }, (_, index) => makeMessage({
          id: `${item.id}-${index}`,
          sessionId: item.id,
          createdAt: isoAt(index),
        })),
      );
    }

    expect(remoteSessionStore.getMessages('s0')).toEqual([]);
    await expect(getCachedSessionMessages('host-a', 's0')).resolves.toEqual([cached]);
  });

  it('an explicit cache replacement rejects a later stale debounce snapshot', async () => {
    const {
      cacheSessionMessagesIfCurrent,
      captureSessionMessageCacheWriteAuthority,
      getCachedSessionMessages,
      replaceCachedSessionMessages,
    } = await import('@/session/mobileSessionMessageCache');
    const stale = makeMessage({ id: 'stale', createdAt: isoAt(1) });
    const authority = captureSessionMessageCacheWriteAuthority('host-a', 'session-1');

    await replaceCachedSessionMessages('host-a', 'session-1', []);
    await cacheSessionMessagesIfCurrent(authority, [stale]);

    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
  });

  it('an authoritative clear rejects a cache read that started before the clear', async () => {
    const AsyncStorage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const {
      cacheSessionMessages,
      captureSessionMessageCacheWriteAuthority,
      getCachedSessionMessages,
      isSessionMessageCacheWriteAuthorityCurrent,
    } = await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('host-a', 'Mac', [makeSession('session-1')]);
    const stale = makeMessage({ id: 'stale', createdAt: isoAt(1) });
    await cacheSessionMessages('host-a', 'session-1', [stale]);

    let finishGetItem!: () => void;
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce((key: string) => {
      const snapshot = store.get(key) ?? null;
      return new Promise<string | null>((resolve) => {
        finishGetItem = () => resolve(snapshot);
      });
    });
    const pageAuthority = remoteSessionStore.enterSessionMessageDetail('session-1');
    const cacheAuthority = captureSessionMessageCacheWriteAuthority('host-a', 'session-1');
    const read = getCachedSessionMessages('host-a', 'session-1');
    for (let index = 0; index < 5 && !finishGetItem; index += 1) await Promise.resolve();
    expect(finishGetItem).toBeTypeOf('function');

    remoteSessionStore.setMessages('session-1', [], { authority: pageAuthority });
    finishGetItem();
    const cached = await read;
    if (isSessionMessageCacheWriteAuthorityCurrent(cacheAuthority)) {
      remoteSessionStore.hydrateMessagesIfEmpty('session-1', cached, { authority: pageAuthority });
    }

    expect(cached).toEqual([]);
    expect(isSessionMessageCacheWriteAuthorityCurrent(cacheAuthority)).toBe(false);
    expect(remoteSessionStore.getMessages('session-1')).toEqual([]);
  });

  it('logout waits for an in-flight cache write before deleting owned keys', async () => {
    const AsyncStorage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const {
      cacheSessionMessages,
      clearCachedSessionMessages,
      getCachedSessionMessages,
    } = await import('@/session/mobileSessionMessageCache');
    let finishSetItem!: () => void;
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce((key: string, value: string) =>
      new Promise<void>((resolve) => {
        finishSetItem = () => {
          store.set(key, value);
          resolve();
        };
      }));

    const write = cacheSessionMessages('host-a', 'session-1', [
      makeMessage({ id: 'body', createdAt: isoAt(1) }),
    ]);
    for (let index = 0; index < 5 && !finishSetItem; index += 1) await Promise.resolve();
    const clear = clearCachedSessionMessages();
    expect(finishSetItem).toBeTypeOf('function');
    finishSetItem();
    await Promise.all([write, clear]);

    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
  });

  it('logout rejects a cache write authority captured after global clear starts', async () => {
    const AsyncStorage = (await import('@/session/messageCacheStorage')).messageCacheStorage;
    const {
      cacheSessionMessagesIfCurrent,
      captureSessionMessageCacheWriteAuthority,
      clearCachedSessionMessages,
      getCachedSessionMessages,
    } = await import('@/session/mobileSessionMessageCache');
    let finishGetAllKeys!: () => void;
    vi.mocked(AsyncStorage.clear).mockImplementationOnce(() => {
      return new Promise<void>((resolve) => {
        finishGetAllKeys = () => resolve();
      });
    });

    const clear = clearCachedSessionMessages();
    for (let index = 0; index < 5 && !finishGetAllKeys; index += 1) await Promise.resolve();
    expect(finishGetAllKeys).toBeTypeOf('function');

    const lateAuthority = captureSessionMessageCacheWriteAuthority('host-a', 'session-late');
    const lateWrite = cacheSessionMessagesIfCurrent(lateAuthority, [
      makeMessage({ id: 'stale-after-logout', createdAt: isoAt(1) }),
    ]);
    finishGetAllKeys();
    await Promise.all([clear, lateWrite]);

    expect(lateAuthority).toBeNull();
    await expect(getCachedSessionMessages('host-a', 'session-late')).resolves.toEqual([]);
  });

  it('an authoritative empty window clears disk even when memory is already empty', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('host-a', 'Mac', [makeSession('session-1')]);
    await cacheSessionMessages('host-a', 'session-1', [
      makeMessage({ id: 'stale', createdAt: isoAt(1) }),
    ]);
    const authority = remoteSessionStore.enterSessionMessageDetail('session-1');

    remoteSessionStore.setMessages('session-1', [], { authority });

    await expect(getCachedSessionMessages('host-a', 'session-1')).resolves.toEqual([]);
  });

  it('a delete push clears disk after the regular in-memory window was LRU-evicted', async () => {
    const { cacheSessionMessages, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const { remoteSessionStore } = await import('@/session/remoteSessionStore');
    remoteSessionStore.clear();
    const sessions = Array.from({ length: 13 }, (_, index) => makeSession(`s${index}`));
    remoteSessionStore.setDeviceSessions('host-a', 'Mac', sessions);
    const cached = makeMessage({
      id: 'deleted-row',
      clientId: 'deleted-row',
      sessionId: 's0',
      createdAt: isoAt(1),
    });
    await cacheSessionMessages('host-a', 's0', [cached]);
    for (const item of sessions) {
      remoteSessionStore.setMessages(
        item.id,
        Array.from({ length: 80 }, (_, index) => makeMessage({
          id: `${item.id}-${index}`,
          sessionId: item.id,
          createdAt: isoAt(index),
        })),
      );
    }
    expect(remoteSessionStore.getMessages('s0')).toEqual([]);

    remoteSessionStore.removeMessages('s0', ['deleted-row'], 'host-a');

    await expect(getCachedSessionMessages('host-a', 's0')).resolves.toEqual([]);
  });

  it('orders same-millisecond cached messages by host rowid rather than arrival order', async () => {
    const { cacheSessionListMessage, getCachedSessionMessages } =
      await import('@/session/mobileSessionMessageCache');
    const sameMs = isoAt(10);
    await cacheSessionListMessage(
      'host-a',
      'same-ms-order',
      makeMessage({ id: 'reply', clientId: 'reply', role: 'assistant', createdAt: sameMs, rowid: 2 }),
    );
    await cacheSessionListMessage(
      'host-a',
      'same-ms-order',
      makeMessage({ id: 'user', clientId: 'user', role: 'user', createdAt: sameMs, rowid: 1 }),
    );
    expect((await getCachedSessionMessages('host-a', 'same-ms-order')).map((row) => row.id)).toEqual([
      'user',
      'reply',
    ]);
  });
});
