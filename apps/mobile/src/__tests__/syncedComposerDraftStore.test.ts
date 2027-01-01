import AsyncStorage from '@react-native-async-storage/async-storage';
import { accountVaultKey } from '@cindy/auth-client';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { watchCompletedUploadScopes } from '@/session/sessionUploadDraft';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  clearSyncedComposerDrafts,
  hasSyncedComposerDraft,
  hasSyncedComposerDraftSync,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  resetSyncedComposerDraftStoreForTest,
  updateLocalComposerDraftAttachments,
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

  it.each(['revoked', 'archived', 'deleted'] as const)('releases only matching local attachment sources when %s', kind => {
    watchCompletedUploadScopes();
    const release = vi.fn();
    const otherRelease = vi.fn();
    const add = (deviceId: string, sessionKey: string, releaseSource: () => void) => {
      const name = 'plan.pdf';
      updateLocalComposerDraftAttachments(deviceId, sessionKey, () => [{
        attachment: { id: 'a', name, category: 'file', ext: '.pdf', mimeType: 'application/pdf', size: 100, path: 'peer:plan' },
        source: {
          candidate: { name, kind: 'file', uri: 'file:///plan.pdf', size: 100 },
          retain: () => releaseSource, release: releaseSource,
        },
      }]);
    };
    save('owned', 'phone');
    add('phone', 'owned', release);
    add('laptop', 'owned', otherRelease);
    if (kind === 'revoked') {
      revokedDevicesStore.markRevoked('phone');
      revokedDevicesStore.clearRevoked('phone');
    } else {
      remoteSessionStore.applySessionPatch('phone', 'owned', { status: kind });
    }
    expect(release).toHaveBeenCalledOnce();
    expect(otherRelease).not.toHaveBeenCalled();
    expect(readSyncedComposerDraftSync('phone', 'owned')).toMatchObject({ text: 'draft' });
    expect(readSyncedComposerDraftSync('phone', 'owned')?.localAttachments).toBeUndefined();
    expect(readSyncedComposerDraftSync('laptop', 'owned')?.localAttachments).toHaveLength(1);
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

  it('flushes the latest debounced draft on account switch via switching state and direct switch while isolating B', async () => {
    const storageKeyFor = (accountId: string, deviceId: string, sessionKey: string) => {
      const accountKey = accountVaultKey('global', accountId);
      return `@cindy/synced-composer-drafts:v1:${encodeURIComponent(accountKey)}:${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionKey)}`;
    };
    const indexKeyFor = (accountId: string) =>
      `@cindy/synced-composer-drafts-index:v1:${encodeURIComponent(accountVaultKey('global', accountId))}`;
    const attachment = {
      id: 'att-1',
      name: 'note.txt',
      mimeType: 'text/plain',
      size: 12,
      ext: '.txt',
      category: 'text' as const,
      addedAt: 2000,
    };

    for (const mode of ['with-switching', 'direct'] as const) {
      disk.clear();
      resetSyncedComposerDraftStoreForTest();
      vi.mocked(AsyncStorage.setItem).mockClear();
      setMobileAuthOwner(`acct-a-${mode}`);
      const acctA = `acct-a-${mode}`;
      const acctB = `acct-b-${mode}`;
      const keyA = storageKeyFor(acctA, 'mac-1', 'sess-1');
      const keyB = storageKeyFor(acctB, 'mac-1', 'sess-1');

      writeSyncedComposerDraft('mac-1', 'sess-1', {
        deviceId: 'mac-1',
        sessionKey: 'sess-1',
        text: 'draft-v1',
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      });
      await vi.advanceTimersByTimeAsync(100);
      writeSyncedComposerDraft('mac-1', 'sess-1', {
        deviceId: 'mac-1',
        sessionKey: 'sess-1',
        text: 'draft-v2',
        attachments: [attachment],
        revision: 4,
        updatedAt: 2000,
        dirtyText: true,
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(disk.has(keyA)).toBe(false);

      if (mode === 'with-switching') {
        invalidateMobileAuthOwnerForSwitch();
      }
      setMobileAuthOwner(acctB);

      expect(readSyncedComposerDraftSync('mac-1', 'sess-1')).toBeUndefined();
      expect(hasSyncedComposerDraftSync('sess-1')).toBe(false);
      expect(await readSyncedComposerDraft('mac-1', 'sess-1')).toBeUndefined();
      expect(await hasSyncedComposerDraft('sess-1')).toBe(false);

      writeSyncedComposerDraft('mac-1', 'sess-1', {
        deviceId: 'mac-1',
        sessionKey: 'sess-1',
        text: 'draft-b-only',
        attachments: [],
        revision: 2,
        updatedAt: 3000,
      }, { immediate: true });

      await vi.advanceTimersByTimeAsync(0);

      const writesToKeyA = vi.mocked(AsyncStorage.setItem).mock.calls.filter(([k]) => k === keyA);
      expect(writesToKeyA).toHaveLength(1);
      expect(JSON.parse(disk.get(keyA) ?? 'null')).toMatchObject({
        text: 'draft-v2',
        dirtyText: true,
        revision: 4,
        attachments: [attachment],
      });
      expect(JSON.parse(disk.get(keyB) ?? 'null')).toMatchObject({
        text: 'draft-b-only',
        revision: 2,
      });
      expect(JSON.parse(disk.get(indexKeyFor(acctA)) ?? '[]')).toEqual(['mac-1\u0000sess-1']);
      expect(JSON.parse(disk.get(indexKeyFor(acctB)) ?? '[]')).toEqual(['mac-1\u0000sess-1']);

      resetSyncedComposerDraftStoreForTest();
      setMobileAuthOwner(acctA);
      const recovered = await readSyncedComposerDraft('mac-1', 'sess-1');
      expect(recovered).toMatchObject({
        text: 'draft-v2',
        dirtyText: true,
        revision: 4,
        attachments: [attachment],
      });
      resetSyncedComposerDraftStoreForTest();
      expect(await hasSyncedComposerDraft('sess-1')).toBe(true);
    }
  });

  it('serializes same-key removeItem and immediate setItem so a delayed or failing removal never wipes a newer draft', async () => {
    const accountKey = accountVaultKey('global', 'first');
    const sKey = `@cindy/synced-composer-drafts:v1:${encodeURIComponent(accountKey)}:${encodeURIComponent('phone')}:${encodeURIComponent('race-s')}`;
    const idxKey = `@cindy/synced-composer-drafts-index:v1:${encodeURIComponent(accountKey)}`;

    for (const mode of ['delayed-resolve', 'delayed-reject'] as const) {
      disk.clear();
      resetSyncedComposerDraftStoreForTest();
      setMobileAuthOwner('first');
      writeSyncedComposerDraft('phone', 'race-s', {
        deviceId: 'phone',
        sessionKey: 'race-s',
        text: 'old-draft',
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      }, { immediate: true });
      await reload();

      let markRemoveEntered!: () => void;
      const removeEntered = new Promise<void>((resolve) => { markRemoveEntered = resolve; });
      let releaseRemove!: () => void;
      let rejectRemove!: (err: Error) => void;
      const removeGate = new Promise<void>((resolve, reject) => {
        releaseRemove = resolve;
        rejectRemove = reject;
      });
      vi.mocked(AsyncStorage.removeItem).mockImplementationOnce(async (key: string) => {
        markRemoveEntered();
        await removeGate;
        disk.delete(key);
      });

      writeSyncedComposerDraft('phone', 'race-s', null);
      await removeEntered;

      writeSyncedComposerDraft('phone', 'race-s', {
        deviceId: 'phone',
        sessionKey: 'race-s',
        text: `new-draft-${mode}`,
        attachments: [],
        revision: 2,
        updatedAt: 2000,
      }, { immediate: true });

      await Promise.resolve();
      await Promise.resolve();

      if (mode === 'delayed-resolve') {
        releaseRemove();
      } else {
        rejectRemove(new Error('storage busy'));
      }

      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();

      expect(JSON.parse(disk.get(sKey) ?? 'null')).toMatchObject({
        text: `new-draft-${mode}`,
        revision: 2,
      });
      expect(JSON.parse(disk.get(idxKey) ?? '[]')).toEqual(['phone\u0000race-s']);

      resetSyncedComposerDraftStoreForTest();
      expect((await readSyncedComposerDraft('phone', 'race-s'))?.text).toBe(`new-draft-${mode}`);
      resetSyncedComposerDraftStoreForTest();
      expect(await hasSyncedComposerDraft('race-s')).toBe(true);
    }
  });

  it('never resurrects an unsaved private draft on direct logout and prevents pre-logout clears from clobbering a post-relogin draft', async () => {
    const accountKey = accountVaultKey('global', 'logout-a');
    const sKey = `@cindy/synced-composer-drafts:v1:${encodeURIComponent(accountKey)}:${encodeURIComponent('phone')}:${encodeURIComponent('priv-1')}`;
    const idxKey = `@cindy/synced-composer-drafts-index:v1:${encodeURIComponent(accountKey)}`;

    setMobileAuthOwner('logout-a');
    writeSyncedComposerDraft('phone', 'priv-1', {
      deviceId: 'phone',
      sessionKey: 'priv-1',
      text: 'private-unsaved',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
      dirtyText: true,
    });
    await vi.advanceTimersByTimeAsync(249);
    setMobileAuthOwner(null);
    disk.delete(sKey);
    disk.delete(idxKey);

    await vi.advanceTimersByTimeAsync(300);
    await Promise.resolve();
    await Promise.resolve();

    expect(disk.has(sKey)).toBe(false);
    expect(disk.has(idxKey)).toBe(false);

    setMobileAuthOwner('logout-a');
    expect(await readSyncedComposerDraft('phone', 'priv-1')).toBeUndefined();
    expect(await hasSyncedComposerDraft('priv-1')).toBe(false);

    writeSyncedComposerDraft('phone', 'priv-1', {
      deviceId: 'phone',
      sessionKey: 'priv-1',
      text: 'before-clear',
      attachments: [],
      revision: 1,
      updatedAt: 1500,
    });
    await vi.advanceTimersByTimeAsync(100);

    let markClearEntered!: () => void;
    const clearEntered = new Promise<void>((resolve) => { markClearEntered = resolve; });
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => { releaseClear = resolve; });
    vi.mocked(AsyncStorage.removeItem).mockImplementationOnce(async (key: string) => {
      markClearEntered();
      await clearGate;
      disk.delete(key);
    });

    writeSyncedComposerDraft('phone', 'priv-1', null);
    await clearEntered;
    setMobileAuthOwner(null);
    setMobileAuthOwner('logout-a');

    writeSyncedComposerDraft('phone', 'priv-1', {
      deviceId: 'phone',
      sessionKey: 'priv-1',
      text: 'after-relogin',
      attachments: [],
      revision: 3,
      updatedAt: 3000,
    }, { immediate: true });

    await Promise.resolve();
    releaseClear();
    await vi.advanceTimersByTimeAsync(300);
    await Promise.resolve();
    await Promise.resolve();

    expect(JSON.parse(disk.get(sKey) ?? 'null')).toMatchObject({
      text: 'after-relogin',
      revision: 3,
    });
    expect(JSON.parse(disk.get(idxKey) ?? '[]')).toEqual(['phone\u0000priv-1']);

    resetSyncedComposerDraftStoreForTest();
    expect((await readSyncedComposerDraft('phone', 'priv-1'))?.text).toBe('after-relogin');
    resetSyncedComposerDraftStoreForTest();
    expect(await hasSyncedComposerDraft('priv-1')).toBe(true);
  });

  it('waits for an in-flight owner index write on device-less hasSyncedComposerDraft while isolating B and guarding account switch', async () => {
    const indexKeyFor = (accountId: string) =>
      `@cindy/synced-composer-drafts-index:v1:${encodeURIComponent(accountVaultKey('global', accountId))}`;
    const idxKeyA = indexKeyFor('idx-wait-a');

    let markIdxEntered!: () => void;
    const idxEntered = new Promise<void>((resolve) => { markIdxEntered = resolve; });
    let releaseIdx!: () => void;
    const idxGate = new Promise<void>((resolve) => { releaseIdx = resolve; });
    let gatedOnce = false;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (!gatedOnce && key === idxKeyA) {
        gatedOnce = true;
        markIdxEntered();
        await idxGate;
      }
      disk.set(key, value);
    });

    try {
      setMobileAuthOwner('idx-wait-a');
      writeSyncedComposerDraft('mac-1', 'shared-sess', {
        deviceId: 'mac-1',
        sessionKey: 'shared-sess',
        text: 'pending-index-draft',
        attachments: [],
        revision: 1,
        updatedAt: 1000,
        dirtyText: true,
      });
      await vi.advanceTimersByTimeAsync(249);
      setMobileAuthOwner('idx-wait-b');
      await idxEntered;

      expect(await hasSyncedComposerDraft('shared-sess')).toBe(false);

      setMobileAuthOwner('idx-wait-a');
      const queryA = hasSyncedComposerDraft('shared-sess');
      await Promise.resolve();
      releaseIdx();
      expect(await queryA).toBe(true);

      const idxKeyA2 = indexKeyFor('idx-wait-a2');
      let markIdx2Entered!: () => void;
      const idx2Entered = new Promise<void>((resolve) => { markIdx2Entered = resolve; });
      let releaseIdx2!: () => void;
      const idx2Gate = new Promise<void>((resolve) => { releaseIdx2 = resolve; });
      let gatedSecond = false;
      vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
        if (!gatedSecond && key === idxKeyA2) {
          gatedSecond = true;
          markIdx2Entered();
          await idx2Gate;
        }
        disk.set(key, value);
      });

      try {
        setMobileAuthOwner('idx-wait-a2');
        writeSyncedComposerDraft('mac-1', 'shared-sess-2', {
          deviceId: 'mac-1',
          sessionKey: 'shared-sess-2',
          text: 'must-not-leak-to-b2',
          attachments: [],
          revision: 1,
          updatedAt: 2000,
        });
        await vi.advanceTimersByTimeAsync(249);
        setMobileAuthOwner('idx-wait-b2');
        await idx2Entered;

        setMobileAuthOwner('idx-wait-a2');
        const staleQueryA2 = hasSyncedComposerDraft('shared-sess-2');
        await Promise.resolve();
        setMobileAuthOwner('idx-wait-b2');
        releaseIdx2();

        expect(await staleQueryA2).toBe(false);
        expect(await hasSyncedComposerDraft('shared-sess-2')).toBe(false);
        expect(readSyncedComposerDraftSync('mac-1', 'shared-sess-2')).toBeUndefined();
      } finally {
        releaseIdx2();
      }
    } finally {
      releaseIdx();
      vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
        disk.set(key, value);
      });
    }
  });
});
