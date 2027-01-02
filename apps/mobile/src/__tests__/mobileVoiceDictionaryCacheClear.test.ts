import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = new Map<string, string>();
const INDEX = 'xdt.mobileVoiceDictionary.v2.hosts';
const faults = {
  list: false,
  remove: new Set<string>(),
  holdEnumeration: false,
  holdWrite: '',
  waiters: [] as Array<() => void>,
  historyHosts: [] as string[],
};

function hold(): Promise<void> {
  return new Promise<void>((resolve) => {
    faults.waiters.push(resolve);
  });
}

function release(): void {
  for (const resolve of faults.waiters.splice(0)) resolve();
}

async function holdOnce(): Promise<void> {
  if (!faults.holdEnumeration) return;
  faults.holdEnumeration = false;
  await hold();
}

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => {
      await holdOnce();
      if (faults.list) throw new Error('LIST_FAILED');
      return [...storage.keys()];
    },
    getItem: async (key: string) => {
      if (key === INDEX) await holdOnce();
      return storage.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      if (faults.holdWrite === key) {
        faults.holdWrite = '';
        await hold();
      }
      storage.set(key, value);
    },
    removeItem: async (key: string) => {
      if (faults.remove.has(key)) throw new Error('REMOVE_FAILED');
      storage.delete(key);
    },
  },
}));

vi.mock('@/session/mobileVoiceHistoryStore', () => ({
  listMobileVoiceHistoryHosts: async () => faults.historyHosts,
}));

const HOST = 'desktop-1';
const key = (scope: string, host = HOST) => `xdt.mobileVoiceDictionary.v2.${scope}.${host}`;
const dictionaryKeys = () =>
  [...storage.keys()].filter((item) => /^xdt\.mobileVoiceDictionary\.v[12]\./.test(item)).sort();
const snapshot = (text: string) => ({ ok: true as const, entries: [{ text }] });
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function startApp() {
  // reset-modules: each test starts the app anew, so account scopes seen earlier are unknown
  vi.resetModules();
  return import('@/session/mobileVoiceDictionaryCache');
}

function seedPreviousRun(): void {
  storage.set(INDEX, JSON.stringify([HOST]));
  storage.set(key('user-a'), '{"entries":[{"text":"a"}],"fetchedAt":1}');
  storage.set(key('user-a', 'desktop-unindexed'), '{}');
  storage.set(key('anonymous'), '{}');
  storage.set('xdt.mobileVoiceDictionary.v1.desktop-1', '{}');
  storage.set('xdt.mobileVoiceDictionary.v1.hosts', '["desktop-1"]');
}

beforeEach(() => {
  storage.clear();
  faults.list = false;
  faults.remove.clear();
  faults.holdEnumeration = false;
  faults.holdWrite = '';
  faults.historyHosts = [];
  release();
});

describe('mobile voice dictionary logout cleanup', () => {
  it('clears every dictionary key left on disk when logging out right after a cold start', async () => {
    seedPreviousRun();
    const cache = await startApp();

    await cache.clearAllMobileVoiceDictionaryCaches();

    expect(dictionaryKeys()).toEqual([]);
  });

  it('keeps the next account dictionary written while the logout cleanup is still pending', async () => {
    const cache = await startApp();
    cache.setMobileVoiceDictionaryAccountScope('user-a');
    await cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('a'));
    cache.setMobileVoiceDictionaryAccountScope('');

    faults.holdEnumeration = true;
    const cleanup = cache.clearAllMobileVoiceDictionaryCaches();
    await flush();
    cache.setMobileVoiceDictionaryAccountScope('user-b');
    const write = cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('b'));
    await flush();
    release();
    await Promise.all([cleanup, write]);

    expect(dictionaryKeys()).toEqual([INDEX, key('user-b')].sort());
    expect(cache.readCachedMobileVoiceDictionary(HOST)[0].text).toBe('b');
  });

  it('does not let an old account write that is still in flight come back after cleanup', async () => {
    const cache = await startApp();
    cache.setMobileVoiceDictionaryAccountScope('user-a');
    faults.holdWrite = key('user-a');
    const write = cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('a'));
    await flush();
    let cleaned = false;
    const cleanup = cache.clearAllMobileVoiceDictionaryCaches().then(() => {
      cleaned = true;
    });
    await flush();
    expect(cleaned).toBe(false);
    release();
    await cleanup;

    expect(dictionaryKeys()).toEqual([]);
    await write;
    expect(dictionaryKeys()).toEqual([]);
  });

  it('keeps clearing other keys when listing storage fails', async () => {
    const cache = await startApp();
    cache.setMobileVoiceDictionaryAccountScope('user-a');
    await cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('a'));
    storage.set('xdt.mobileVoiceDictionary.v1.desktop-1', '{}');
    faults.list = true;

    await expect(cache.clearAllMobileVoiceDictionaryCaches()).resolves.toBeUndefined();

    expect(storage.has(key('user-a'))).toBe(false);
    expect(storage.has('xdt.mobileVoiceDictionary.v1.desktop-1')).toBe(false);
    expect(storage.has(INDEX)).toBe(true);
  });

  it('keeps clearing other keys and keeps the host index when one removal fails', async () => {
    seedPreviousRun();
    faults.remove.add(key('user-a'));
    const cache = await startApp();

    await expect(cache.clearAllMobileVoiceDictionaryCaches()).resolves.toBeUndefined();

    expect(dictionaryKeys()).toEqual(
      [INDEX, 'xdt.mobileVoiceDictionary.v1.hosts', key('user-a')].sort(),
    );

    faults.remove.clear();
    await cache.clearAllMobileVoiceDictionaryCaches();
    expect(dictionaryKeys()).toEqual([]);
  });

  it('keeps a dictionary written after the same account signs in again', async () => {
    const cache = await startApp();
    cache.setMobileVoiceDictionaryAccountScope('user-a');
    await cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('old'));
    const cleanup = cache.clearAllMobileVoiceDictionaryCaches();
    cache.setMobileVoiceDictionaryAccountScope('');
    cache.setMobileVoiceDictionaryAccountScope('user-a');
    const write = cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('new'));
    await Promise.all([cleanup, write]);

    expect(JSON.parse(storage.get(key('user-a')) ?? '{}').entries[0].text).toBe('new');
  });

  it('accepts repeated cleanup with nothing stored', async () => {
    const cache = await startApp();

    await cache.clearAllMobileVoiceDictionaryCaches();
    await cache.clearAllMobileVoiceDictionaryCaches();

    expect([...storage.keys()]).toEqual([]);
  });

  it('leaves keys that do not belong to the dictionary', async () => {
    seedPreviousRun();
    const others = [
      'xdt.mobileVoiceDictionary',
      'xdt.mobileVoiceDictionaryExtra.user-a',
      'xdt.mobileVoiceDictionary.v20.user-a.desktop-1',
      'xdt.mobileVoiceHistory.v1.desktop-1',
    ];
    for (const other of others) storage.set(other, '1');
    const cache = await startApp();

    await cache.clearAllMobileVoiceDictionaryCaches();

    for (const other of others) expect(storage.get(other)).toBe('1');
  });

  it.each(['hydrate', 'refresh'] as const)(
    'does not let %s restore the old disk value while cleanup is pending for the same account',
    async (read) => {
      const cache = await startApp();
      cache.setMobileVoiceDictionaryAccountScope('user-a');
      await cache.applyMobileVoiceDictionarySnapshot(HOST, snapshot('old'));
      faults.holdEnumeration = true;
      const cleanup = cache.clearAllMobileVoiceDictionaryCaches();
      await flush();
      cache.setMobileVoiceDictionaryAccountScope('');
      cache.setMobileVoiceDictionaryAccountScope('user-a');
      const fetchSnapshot = vi.fn(async () => snapshot('new'));
      const pending =
        read === 'hydrate'
          ? cache.hydrateMobileVoiceDictionary(HOST)
          : cache.refreshMobileVoiceDictionary(HOST, fetchSnapshot);
      await flush();
      release();
      await Promise.all([cleanup, pending]);

      expect(cache.readCachedMobileVoiceDictionary(HOST).map((entry) => entry.text)).toEqual(
        read === 'hydrate' ? [] : ['new'],
      );
      expect(fetchSnapshot).toHaveBeenCalledTimes(read === 'hydrate' ? 0 : 1);
    },
  );

  it('never treats the legacy host index as a snapshot of a host named hosts', async () => {
    storage.set('xdt.mobileVoiceDictionary.v1.hosts', '["desktop-1"]');
    faults.historyHosts = ['hosts'];
    faults.list = true;
    const cache = await startApp();

    await cache.clearAllMobileVoiceDictionaryCaches();

    expect(storage.get('xdt.mobileVoiceDictionary.v1.hosts')).toBe('["desktop-1"]');
  });

  it('still removes the snapshots and the other index when removing one index fails', async () => {
    seedPreviousRun();
    faults.remove.add(INDEX);
    const cache = await startApp();

    await expect(cache.clearAllMobileVoiceDictionaryCaches()).resolves.toBeUndefined();

    expect(dictionaryKeys()).toEqual([INDEX]);
  });
});
