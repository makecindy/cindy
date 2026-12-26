import AsyncStorage from '@react-native-async-storage/async-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBackgroundCacheFlushers } from '@/session/backgroundCacheFlushRegistry';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  hasSyncedComposerDraft,
  readSyncedComposerDraft,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
  },
}));

function save(sessionKey: string, deviceId = 'phone') {
  writeSyncedComposerDraft(deviceId, sessionKey, {
    deviceId, sessionKey, text: 'draft', attachments: [], revision: 1, updatedAt: 1000,
  }, { immediate: true });
}

function typeDraft(sessionKey: string, text: string) {
  writeSyncedComposerDraft('phone', sessionKey, {
    deviceId: 'phone', sessionKey, text, attachments: [], dirtyText: true, revision: 1, updatedAt: Date.now(),
  });
}

const flushBackground = () => Promise.all(listBackgroundCacheFlushers().map(flush => flush()));

async function reload() {
  await vi.advanceTimersByTimeAsync(0);
  resetSyncedComposerDraftStoreForTest();
}

describe('synced draft presence after a cold load', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    disk.clear();
    setMobileAuthOwner('first');
  });

  afterEach(() => {
    resetSyncedComposerDraftStoreForTest();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('persists the latest debounced text and every session index before suspension', async () => {
    typeDraft('new', 'first');
    typeDraft('existing', 'other draft');
    typeDraft('new', 'latest');
    await vi.advanceTimersByTimeAsync(50);
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
    await flushBackground();
    await reload();
    expect(await hasSyncedComposerDraft('new')).toBe(true);
    expect(await hasSyncedComposerDraft('existing')).toBe(true);
    expect(await readSyncedComposerDraft('phone', 'new')).toMatchObject({ text: 'latest', dirtyText: true });
  });

  it.each(['entry', 'index'])('keeps the background pass open for an in-flight %s write', async part => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const write = vi.mocked(AsyncStorage.setItem);
    if (part === 'index') write.mockImplementationOnce(async (key, value) => { disk.set(key, value); });
    write.mockImplementationOnce(async (key, value) => { await gate; disk.set(key, value); });
    save('saving');
    await vi.advanceTimersByTimeAsync(0);
    const finished = vi.fn();
    const pending = flushBackground().then(finished);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
    }
    await reload();
    expect(await hasSyncedComposerDraft('saving')).toBe(true);
  });

  it('does not replay timers across repeated background events or resurrect a cleared draft', async () => {
    typeDraft('kept', 'keep');
    typeDraft('cleared', 'remove');
    writeSyncedComposerDraft('phone', 'cleared', null);
    await flushBackground();
    expect(await readSyncedComposerDraft('phone', 'kept')).toMatchObject({ text: 'keep' });
    const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;
    await flushBackground();
    await vi.advanceTimersByTimeAsync(500);
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes);
    await reload();
    expect(await hasSyncedComposerDraft('kept')).toBe(true);
    expect(await hasSyncedComposerDraft('cleared')).toBe(false);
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
});
