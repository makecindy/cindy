import { describe, expect, it } from 'vitest';
import {
  createRemotePluginIconCache,
  normalizeRemotePluginIconCacheData,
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

    // Simulate process restart by constructing a fresh cache instance over the same backing store.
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
});
