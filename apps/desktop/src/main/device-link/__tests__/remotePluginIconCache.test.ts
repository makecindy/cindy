import { describe, expect, it, vi } from 'vitest';
import {
  createRemotePluginIconCache,
  normalizeRemotePluginIconCacheData,
  REMOTE_PLUGIN_ICON_TOUCH_INTERVAL_MS,
  type RemotePluginIconCacheData,
} from '../remotePluginIconCache.js';

describe('createRemotePluginIconCache', () => {
  const refA = 'a'.repeat(32);
  const refB = 'b'.repeat(32);
  const iconA = 'data:image/png;base64,iVBORw0KGgo=';
  const iconB = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';

  function createMemoryStore() {
    let state: RemotePluginIconCacheData = { icons: {}, deviceRefs: {} };
    return {
      read: () => state,
      update: async (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData) => {
        state = normalizeRemotePluginIconCacheData(mutator(state));
      },
    };
  }

  it('persists iconRef mappings across restarts and drops invalid refs or data URLs', async () => {
    const store = createMemoryStore();
    let nowMs = 1_000;
    const first = createRemotePluginIconCache(store, () => nowMs);
    await first.putForDevice('mac-1', [refA, 'bad-ref'], {
      [refA]: iconA,
      'bad-ref': iconA,
      [refB]: 'javascript:alert(1)',
    });

    const restarted = createRemotePluginIconCache(store, () => nowMs + 5_000);
    expect(restarted.getForDevice('mac-1')).toEqual({
      refs: [refA],
      icons: { [refA]: iconA },
    });
  });

  it('clears only unreferenced icons when removing one device and wipes everything on clearAll', async () => {
    const store = createMemoryStore();
    const cache = createRemotePluginIconCache(store, () => 1_000);
    await cache.putForDevice('mac-1', [refA, refB], { [refA]: iconA, [refB]: iconB });
    await cache.putForDevice('mac-2', [refA], { [refA]: iconA });

    await cache.clearDevice('mac-1');
    expect(cache.getForDevice('mac-1')).toEqual({ refs: [], icons: {} });
    expect(cache.getForDevice('mac-2')).toEqual({ refs: [refA], icons: { [refA]: iconA } });
    expect(store.read().icons).not.toHaveProperty(refB);

    await cache.clearAll();
    expect(cache.getForDevice('mac-2')).toEqual({ refs: [], icons: {} });
  });

  it('remembers icon refs from different project catalogs on the same device', async () => {
    const store = createMemoryStore();
    const cache = createRemotePluginIconCache(store, () => 1_000);
    await cache.putForDevice('mac-1', [refA], { [refA]: iconA });
    await cache.putForDevice('mac-1', [refB], { [refB]: iconB });
    expect(createRemotePluginIconCache(store).getForDevice('mac-1')).toEqual({
      refs: [refB, refA], icons: { [refA]: iconA, [refB]: iconB },
    });
  });

  it('skips rewriting disk when refs and icons are unchanged within the touch interval', async () => {
    const store = createMemoryStore();
    const updateSpy = vi.spyOn(store, 'update');
    let nowMs = 10_000;
    const cache = createRemotePluginIconCache(store, () => nowMs);

    await cache.putForDevice('mac-1', [refA, refB], { [refA]: iconA, [refB]: iconB });
    expect(updateSpy).toHaveBeenCalledTimes(1);

    nowMs += 5_000;
    await cache.putForDevice('mac-1', [refA, refB], {});
    await cache.putForDevice('mac-1', [refB], { [refB]: iconB });
    expect(updateSpy).toHaveBeenCalledTimes(1);

    await cache.clearDevice('unknown-device');
    expect(updateSpy).toHaveBeenCalledTimes(1);

    nowMs += REMOTE_PLUGIN_ICON_TOUCH_INTERVAL_MS;
    await cache.putForDevice('mac-1', [refA], {});
    expect(updateSpy).toHaveBeenCalledTimes(2);
  });

  it('serializes clearDevice and clearAll behind an in-flight putForDevice so cleared icons do not survive', async () => {
    let state: RemotePluginIconCacheData = { icons: {}, deviceRefs: {} };
    let queue: Promise<void> = Promise.resolve();
    let releaseFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let allowCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      allowCommit = resolve;
    });
    let first = true;
    const store = {
      read: () => state,
      update: async (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData) => {
        const run = queue.then(async () => {
          if (first) {
            first = false;
            releaseFirstWrite();
            await commitGate;
          }
          state = normalizeRemotePluginIconCacheData(mutator(state));
        });
        queue = run;
        await run;
      },
    };

    const cache = createRemotePluginIconCache(store, () => 1_000);
    const pendingPut = cache.putForDevice('mac-1', [refA], { [refA]: iconA });
    await firstWriteStarted;

    const pendingClear = cache.clearDevice('mac-1');
    allowCommit();
    await Promise.all([pendingPut, pendingClear]);

    expect(cache.getForDevice('mac-1')).toEqual({ refs: [], icons: {} });
    expect(store.read().icons).toEqual({});

    first = true;
    let releaseSecondWrite!: () => void;
    const secondWriteStarted = new Promise<void>((resolve) => {
      releaseSecondWrite = resolve;
    });
    let allowSecondCommit!: () => void;
    const secondCommitGate = new Promise<void>((resolve) => {
      allowSecondCommit = resolve;
    });
    const storeAll = {
      read: () => state,
      update: async (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData) => {
        const run = queue.then(async () => {
          if (first) {
            first = false;
            releaseSecondWrite();
            await secondCommitGate;
          }
          state = normalizeRemotePluginIconCacheData(mutator(state));
        });
        queue = run;
        await run;
      },
    };
    const cacheAll = createRemotePluginIconCache(storeAll, () => 2_000);
    const pendingPutAll = cacheAll.putForDevice('mac-2', [refB], { [refB]: iconB });
    await secondWriteStarted;
    const pendingClearAll = cacheAll.clearAll();
    allowSecondCommit();
    await Promise.all([pendingPutAll, pendingClearAll]);

    expect(cacheAll.getForDevice('mac-2')).toEqual({ refs: [], icons: {} });
    expect(storeAll.read().icons).toEqual({});
  });

  it('queues clearDevice and clearAll strictly behind an earlier putForDevice even when store.update acquires its lock asynchronously', async () => {
    let state: RemotePluginIconCacheData = { icons: {}, deviceRefs: {} };
    let releaseFirstLock!: () => void;
    const firstLockGate = new Promise<void>((resolve) => {
      releaseFirstLock = resolve;
    });
    let firstLockEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      firstLockEntered = resolve;
    });
    let calls = 0;
    const unserializedStore = {
      read: () => state,
      update: async (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData) => {
        calls += 1;
        if (calls === 1) {
          firstLockEntered();
          await firstLockGate;
        }
        state = normalizeRemotePluginIconCacheData(mutator(state));
      },
    };
    const cache = createRemotePluginIconCache(unserializedStore, () => 3_000);
    const pendingPut = cache.putForDevice('mac-async', [refA], { [refA]: iconA });
    await firstEntered;
    const pendingClear = cache.clearDevice('mac-async');
    await Promise.resolve();
    expect(calls).toBe(1);
    releaseFirstLock();
    await Promise.all([pendingPut, pendingClear]);
    expect(calls).toBe(2);
    expect(cache.getForDevice('mac-async')).toEqual({ refs: [], icons: {} });
    expect(state.icons).toEqual({});
  });

  it('rejects queued updates if the owner scope changes before they reach store.update', async () => {
    let currentOwner = 'owner-a';
    const states: Record<string, RemotePluginIconCacheData> = {
      'owner-a': { icons: {}, deviceRefs: {} },
      'owner-b': {
        icons: { [refB]: { dataUrl: iconB, lastUsedAt: 1_000 } },
        deviceRefs: { 'mac-shared': [refB] },
      },
    };
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let firstWriteEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      firstWriteEntered = resolve;
    });
    let firstCall = true;
    const store = {
      scopeKey: () => currentOwner,
      read: () => states[currentOwner]!,
      update: async (mutator: (current: RemotePluginIconCacheData) => RemotePluginIconCacheData) => {
        const ownerAtStart = currentOwner;
        if (firstCall) {
          firstCall = false;
          firstWriteEntered();
          await firstWriteGate;
          if (currentOwner !== ownerAtStart) {
            throw new Error('owner scope changed');
          }
        }
        states[ownerAtStart] = normalizeRemotePluginIconCacheData(mutator(states[ownerAtStart]!));
      },
    };

    const cache = createRemotePluginIconCache(store, () => 4_000);
    const pendingPut = cache.putForDevice('mac-shared', [refA], { [refA]: iconA });
    await firstEntered;

    const queuedClear = cache.clearDevice('mac-shared');
    const queuedPut = cache.putForDevice('mac-other', [refA], { [refA]: iconA });
    currentOwner = 'owner-b';
    releaseFirstWrite();

    await expect(pendingPut).rejects.toThrow('owner scope changed');
    await expect(queuedClear).rejects.toThrow('settings scope changed');
    await expect(queuedPut).rejects.toThrow('settings scope changed');

    expect(states['owner-b']).toEqual({
      icons: { [refB]: { dataUrl: iconB, lastUsedAt: 1_000 } },
      deviceRefs: { 'mac-shared': [refB] },
    });
  });
});
