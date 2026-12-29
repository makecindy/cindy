import AsyncStorage from '@react-native-async-storage/async-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  clearSyncedComposerDrafts,
  hasSyncedComposerDraft,
  hasSyncedComposerDraftSync,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
    getAllKeys: vi.fn(async () => [...disk.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) disk.delete(key);
    }),
  },
}));

function save(sessionKey: string, deviceId = 'phone') {
  writeSyncedComposerDraft(deviceId, sessionKey, {
    deviceId, sessionKey, text: 'draft', attachments: [], revision: 1, updatedAt: 1000,
  }, { immediate: true });
}

async function reload() {
  await vi.advanceTimersByTimeAsync(0);
  resetSyncedComposerDraftStoreForTest();
}

describe('synced draft presence after a cold load', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    disk.clear();
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => disk.get(key) ?? null);
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => { disk.set(key, value); });
    vi.mocked(AsyncStorage.removeItem).mockImplementation(async (key: string) => { disk.delete(key); });
    vi.mocked(AsyncStorage.getAllKeys).mockImplementation(async () => [...disk.keys()]);
    vi.mocked(AsyncStorage.multiRemove).mockImplementation(async (keys: readonly string[]) => {
      for (const key of keys) disk.delete(key);
    });
    setMobileAuthOwner('first');
  });

  afterEach(() => {
    resetSyncedComposerDraftStoreForTest();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('finds drafts from concurrent saves without first knowing the device', async () => {
    save('one');
    save('two', 'laptop');
    save('three');
    await reload();
    expect(await hasSyncedComposerDraft('one')).toBe(true);
    expect(await hasSyncedComposerDraft('two')).toBe(true);
    expect(await hasSyncedComposerDraft('three')).toBe(true);
    expect(await hasSyncedComposerDraft('missing')).toBe(false);
  });

  it('keeps a new draft discoverable when another session is cleared at the same time', async () => {
    save('old');
    await reload();
    save('new');
    writeSyncedComposerDraft('phone', 'old', null);
    await reload();
    expect(await hasSyncedComposerDraft('old')).toBe(false);
    expect(await hasSyncedComposerDraft('new')).toBe(true);
  });

  it('orders a later removal after a delayed index write without blocking another account', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(AsyncStorage.setItem)
      .mockImplementationOnce(async (key, value) => { disk.set(key, value); })
      .mockImplementationOnce(async (key, value) => { await gate; disk.set(key, value); });
    save('gone');
    await vi.advanceTimersByTimeAsync(0);
    writeSyncedComposerDraft('phone', 'gone', null);
    save('kept');
    setMobileAuthOwner('second');
    save('separate');
    await reload();
    expect(await hasSyncedComposerDraft('separate')).toBe(true);
    expect(await hasSyncedComposerDraft('kept')).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    setMobileAuthOwner('first');
    expect(await hasSyncedComposerDraft('kept')).toBe(true);
    expect(await hasSyncedComposerDraft('gone')).toBe(false);
    expect(await hasSyncedComposerDraft('separate')).toBe(false);
  });

  it('batches overlapping index changes and records the last state of a repeated member', async () => {
    const sessions = Array.from({ length: 100 }, (_, i) => `burst-${i}`);
    for (const id of sessions) save(id);
    writeSyncedComposerDraft('phone', 'burst-9', null);
    writeSyncedComposerDraft('phone', 'burst-8', null);
    save('burst-8');
    await reload();
    expect(vi.mocked(AsyncStorage.getItem).mock.calls.length).toBeLessThanOrEqual(2);
    expect(vi.mocked(AsyncStorage.setItem).mock.calls.length).toBeLessThanOrEqual(103);
    const present = await Promise.all(sessions.map((id) => hasSyncedComposerDraft(id)));
    expect(present).toEqual(sessions.map((id) => id !== 'burst-9'));
  });

  it('continues updating the index after a failed read', async () => {
    vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('busy'));
    save('initial');
    save('following');
    await reload();
    expect(await hasSyncedComposerDraft('following')).toBe(true);
    expect((await readSyncedComposerDraft('phone', 'initial'))?.text).toBe('draft');
  });
  it('persists a new debounced draft even when every older cache entry is protected', async () => {
    for (let i = 0; i < 128; i += 1) {
      writeSyncedComposerDraft('phone', `dirty-${i}`, {
        deviceId: 'phone', sessionKey: `dirty-${i}`, text: 'x', attachments: [],
        revision: 1, updatedAt: 1, dirtyText: true,
      }, { immediate: true });
    }
    writeSyncedComposerDraft('phone', 'fresh', {
      deviceId: 'phone', sessionKey: 'fresh', text: 'fresh draft', attachments: [],
      revision: 1, updatedAt: 2,
    });
    await vi.advanceTimersByTimeAsync(300);
    resetSyncedComposerDraftStoreForTest();
    expect((await readSyncedComposerDraft('phone', 'fresh'))?.text).toBe('fresh draft');
  });

  it('keeps counting mutations for a key so a stale cold read cannot overwrite a newer write', async () => {
    save('racing');
    await reload();
    const pending = readSyncedComposerDraft('phone', 'racing');
    writeSyncedComposerDraft('phone', 'racing', null);
    writeSyncedComposerDraft('phone', 'racing', {
      deviceId: 'phone', sessionKey: 'racing', text: 'newer', attachments: [],
      revision: 2, updatedAt: 2000,
    }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect((await pending)?.text).toBe('newer');
  });
  it('discards a delayed cold read after the target epoch was trimmed by many other clears', async () => {
    save('target');
    await reload();
    const pending = readSyncedComposerDraft('phone', 'target');
    writeSyncedComposerDraft('phone', 'target', null);
    for (let i = 0; i < 300; i += 1) writeSyncedComposerDraft('phone', `other-${i}`, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toBeUndefined();
    expect(await readSyncedComposerDraft('phone', 'target')).toBeUndefined();
  });

  it('clears persisted drafts and indexes across accounts without removing unrelated keys', async () => {
    disk.set('unrelated.preference', 'keep');
    writeSyncedComposerDraft('desktop-b', 'session-b', {
      deviceId: 'desktop-b',
      sessionKey: 'session-b',
      text: 'offline unsent draft',
      attachments: [],
      revision: 0,
      updatedAt: 1000,
      dirtyText: true,
    }, { immediate: true });
    setMobileAuthOwner('second');
    save('session-other', 'desktop-c');
    await vi.advanceTimersByTimeAsync(0);

    await clearSyncedComposerDrafts();

    expect([...disk.keys()]).toEqual(['unrelated.preference']);
    setMobileAuthOwner('first');
    expect(readSyncedComposerDraftSync('desktop-b', 'session-b')).toBeUndefined();
    expect(hasSyncedComposerDraftSync('session-b')).toBe(false);
    expect(await readSyncedComposerDraft('desktop-b', 'session-b')).toBeUndefined();
    expect(await hasSyncedComposerDraft('session-b')).toBe(false);
    setMobileAuthOwner('second');
    expect(await readSyncedComposerDraft('desktop-c', 'session-other')).toBeUndefined();
    expect(await hasSyncedComposerDraft('session-other')).toBe(false);
  });

  it('cancels pending debounced writes when clearing drafts', async () => {
    writeSyncedComposerDraft('desktop-b', 'debounced-b', {
      deviceId: 'desktop-b',
      sessionKey: 'debounced-b',
      text: 'pending debounced draft',
      attachments: [],
      revision: 0,
      updatedAt: 1000,
      dirtyText: true,
    });

    await clearSyncedComposerDrafts();
    await vi.advanceTimersByTimeAsync(500);

    expect([...disk.keys()]).toEqual([]);
    expect(await readSyncedComposerDraft('desktop-b', 'debounced-b')).toBeUndefined();
    expect(await hasSyncedComposerDraft('debounced-b')).toBe(false);
  });

  it('drains in-flight entry and index writes so they cannot resurrect drafts after clear', async () => {
    let releaseEntryWrite!: () => void;
    let releaseIndexWrite!: () => void;
    const entryGate = new Promise<void>((resolve) => { releaseEntryWrite = resolve; });
    const indexGate = new Promise<void>((resolve) => { releaseIndexWrite = resolve; });
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      if (key.startsWith('@cindy/synced-composer-drafts:v1:')) {
        await entryGate;
      } else if (key.startsWith('@cindy/synced-composer-drafts-index:v1:')) {
        await indexGate;
      }
      disk.set(key, value);
    });

    writeSyncedComposerDraft('desktop-b', 'racing-b', {
      deviceId: 'desktop-b',
      sessionKey: 'racing-b',
      text: 'in-flight draft',
      attachments: [],
      revision: 0,
      updatedAt: 1000,
      dirtyText: true,
    }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);

    let cleared = false;
    const clearing = clearSyncedComposerDrafts().then(() => { cleared = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(cleared).toBe(false);

    releaseEntryWrite();
    releaseIndexWrite();
    await clearing;

    expect(cleared).toBe(true);
    expect([...disk.keys()]).toEqual([]);
    expect(await readSyncedComposerDraft('desktop-b', 'racing-b')).toBeUndefined();
    expect(await hasSyncedComposerDraft('racing-b')).toBe(false);
  });

  it('aborts an in-flight index read before writing after clear', async () => {
    let releaseIndexRead!: (value: string | null) => void;
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { releaseIndexRead = resolve; }),
    );

    save('index-read-race', 'desktop-b');
    const clearing = clearSyncedComposerDrafts();
    releaseIndexRead(null);
    await clearing;

    expect([...disk.keys()]).toEqual([]);
    expect(await hasSyncedComposerDraft('index-read-race')).toBe(false);
  });

  it('keeps a new draft written after clear starts while preventing stale reads', async () => {
    let releaseOldWrite!: () => void;
    const oldWriteGate = new Promise<void>((resolve) => { releaseOldWrite = resolve; });
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await oldWriteGate;
      disk.set(key, value);
    });

    save('stale-session', 'desktop-b');
    const clearing = clearSyncedComposerDrafts();
    const staleRead = readSyncedComposerDraft('desktop-b', 'stale-session');
    writeSyncedComposerDraft('desktop-b', 'fresh-session', {
      deviceId: 'desktop-b',
      sessionKey: 'fresh-session',
      text: 'after re-login',
      attachments: [],
      revision: 1,
      updatedAt: 2000,
      dirtyText: true,
    }, { immediate: true });

    releaseOldWrite();
    await clearing;
    await vi.advanceTimersByTimeAsync(0);

    expect(await staleRead).toBeUndefined();
    resetSyncedComposerDraftStoreForTest();
    expect(await readSyncedComposerDraft('desktop-b', 'stale-session')).toBeUndefined();
    expect((await readSyncedComposerDraft('desktop-b', 'fresh-session'))?.text).toBe('after re-login');
    expect(await hasSyncedComposerDraft('fresh-session')).toBe(true);
  });

  it('preserves persisted drafts across account switches', async () => {
    save('account-a-session', 'desktop-a');
    await vi.advanceTimersByTimeAsync(0);

    setMobileAuthOwner('second');
    expect(readSyncedComposerDraftSync('desktop-a', 'account-a-session')).toBeUndefined();
    expect(await hasSyncedComposerDraft('account-a-session')).toBe(false);

    setMobileAuthOwner('first');
    expect((await readSyncedComposerDraft('desktop-a', 'account-a-session'))?.text).toBe('draft');
    expect(await hasSyncedComposerDraft('account-a-session')).toBe(true);
  });

  it('orders a cold read behind a queued removal after an immediate write', async () => {
    save('reopened', 'desktop-b');
    writeSyncedComposerDraft('desktop-b', 'reopened', null);

    expect(await readSyncedComposerDraft('desktop-b', 'reopened')).toBeUndefined();
    expect(readSyncedComposerDraftSync('desktop-b', 'reopened')).toBeUndefined();
    expect(await hasSyncedComposerDraft('reopened')).toBe(false);
  });

  it('waits for a delayed entry write and queued removal before completing a cold read', async () => {
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await firstWriteGate;
      disk.set(key, value);
    });

    save('delayed-clear', 'desktop-b');
    writeSyncedComposerDraft('desktop-b', 'delayed-clear', null);
    const reading = readSyncedComposerDraft('desktop-b', 'delayed-clear');

    releaseFirstWrite();
    expect(await reading).toBeUndefined();
    expect(readSyncedComposerDraftSync('desktop-b', 'delayed-clear')).toBeUndefined();
    expect(await hasSyncedComposerDraft('delayed-clear', 'desktop-b')).toBe(false);
  });
});
