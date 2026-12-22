import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createProjectIconDiskCache,
  MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS,
  MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS,
  type ProjectIconDiskCacheIO,
} from '@/session/projectIconDiskCache';
import {
  clearProjectIconDiskCache,
  openMobileProjectIconDiskCache,
  setProjectIconDiskCacheFactoryForTests,
} from '@/session/projectIconDiskCacheExpo';

vi.mock('expo-file-system', () => ({
  Directory: class {},
  File: class {},
  Paths: { cache: 'file:///cache' },
}));

const PNG_A = 'data:image/png;base64,iVBORw0KGgo=';
const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

function imageHash(dataUrl: string): string {
  return createHash('sha256').update(Buffer.from(dataUrl.split(',')[1], 'base64')).digest('hex');
}

function createMemoryDiskIO(): { io: ProjectIconDiskCacheIO; files: Map<string, string>; index: () => string | null } {
  const files = new Map<string, string>();
  let indexText: string | null = null;
  const io: ProjectIconDiskCacheIO = {
    ensureDir: () => undefined,
    readIndexText: async () => indexText,
    writeIndexText: (text) => {
      indexText = text;
    },
    fileExists: (name) => files.has(name),
    fileUri: (name) => `file:///cache/project-icons/${name}`,
    deleteFile: (name) => {
      files.delete(name);
    },
    writeFileBase64: (name, base64) => {
      files.set(name, base64);
      return Math.floor((base64.length * 3) / 4);
    },
    listFiles: () => [...files.keys()],
  };
  return { io, files, index: () => indexText };
}

describe('createProjectIconDiskCache', () => {
  it('shares one Expo disk cache instance across concurrent opens for each account', async () => {
    const [first, second, other] = await Promise.all([
      openMobileProjectIconDiskCache({ accountKey: 'same' }),
      openMobileProjectIconDiskCache({ accountKey: 'same' }),
      openMobileProjectIconDiskCache({ accountKey: 'other' }),
    ]);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(other).not.toBe(first);
  });

  it('waits for account cleanup before opening and persisting icons for the next account', async () => {
    const previous = createMemoryDiskIO();
    const next = createMemoryDiskIO();
    const clearStarted = Promise.withResolvers<void>();
    const finishClear = Promise.withResolvers<void>();
    const previousCache = createProjectIconDiskCache({ ...previous.io, async deleteFile(name) {
      clearStarted.resolve();
      await finishClear.promise;
      await previous.io.deleteFile(name);
    } });
    const factory = vi.fn((key: string) => key === 'previous'
      ? previousCache
      : createProjectIconDiskCache(next.io));
    setProjectIconDiskCacheFactoryForTests(factory);
    try {
      await openMobileProjectIconDiskCache({ accountKey: 'previous' });
      const sha = imageHash(PNG_A);
      expect(await previousCache.storeManual('mac-1', sha, PNG_A)).not.toBeNull();
      const clearing = clearProjectIconDiskCache();
      await clearStarted.promise;
      const owner = { accountKey: 'next' };
      const first = openMobileProjectIconDiskCache(owner);
      const second = openMobileProjectIconDiskCache(owner);
      await Promise.resolve();
      expect(factory.mock.calls).toEqual([['previous']]);
      finishClear.resolve();
      await clearing;
      expect(previous.files.size).toBe(0);
      const cache = await first;
      expect(cache).not.toBeNull();
      expect(await second).toBe(cache);
      expect(factory.mock.calls).toEqual([['previous'], ['next']]);
      const uri = await cache!.storeManual('mac-1', sha, PNG_A);
      expect(uri).not.toBeNull();
      expect(await createProjectIconDiskCache(next.io).lookupManual('mac-1', sha)).toBe(uri);
    } finally {
      finishClear.resolve();
      setProjectIconDiskCacheFactoryForTests(null);
    }
  });

  it('preserves cached icons after a failed index read and retries on the next lookup', async () => {
    const { io, files } = createMemoryDiskIO();
    const sha = imageHash(PNG_A);
    const uri = await createProjectIconDiskCache(io).storeManual('device', sha, PNG_A);
    expect(uri).not.toBeNull();
    const readIndexText = vi.fn(io.readIndexText).mockRejectedValueOnce(Error('busy'));
    const listFiles = vi.fn(io.listFiles);
    const cache = createProjectIconDiskCache({ ...io, readIndexText, listFiles });
    expect(await cache.lookupManual('device', sha)).toBeNull();
    expect(listFiles).not.toHaveBeenCalled();
    expect(files.size).toBe(1);
    expect(await cache.lookupManual('device', sha)).toBe(uri);
    expect(readIndexText).toHaveBeenCalledTimes(2);
  });

  it('cleans orphaned icons when the index was read but contains invalid JSON', async () => {
    const { io, files } = createMemoryDiskIO();
    files.set('orphan.png', 'AAAA');
    await io.writeIndexText('{');
    const cache = createProjectIconDiskCache(io);
    expect(await cache.lookupAuto('device', 'project')).toBeNull();
    expect(files.size).toBe(0);
  });

  it('persists manual blob icons across restarts with no TTL expiry and self-heals missing files', async () => {
    const disk = createMemoryDiskIO();
    let nowMs = 1_000;
    const sha = imageHash(PNG_A);
    const cache1 = createProjectIconDiskCache(disk.io, { now: () => nowMs });

    expect(await cache1.storeManual('mac-1', sha, PNG_B)).toBeNull();
    expect(disk.files.size).toBe(0);
    const uri = await cache1.storeManual('mac-1', sha, PNG_A);
    expect(uri).toMatch(/^file:\/\/\/cache\/project-icons\/m-[0-9a-f]{32}\.png$/);

    nowMs += 30 * 24 * 60 * 60_000;
    const cache2 = createProjectIconDiskCache(disk.io, { now: () => nowMs });
    expect(await cache2.lookupManual('mac-1', sha)).toBe(uri);

    disk.files.clear();
    expect(await cache2.lookupManual('mac-1', sha)).toBeNull();
  });

  it('persists auto icons across restarts with 24h hit freshness, 60s empty freshness, and orphan cleanup', async () => {
    const disk = createMemoryDiskIO();
    disk.files.set('orphan-stray.png', 'AAAA');
    let nowMs = 10_000;
    const cache1 = createProjectIconDiskCache(disk.io, { now: () => nowMs });

    const stored = await cache1.storeAuto('mac-1', 'local:/repo', {
      image: PNG_A,
      source: 'local',
      kind: 'local',
      candidate: false,
    });
    expect(stored.image).toMatch(/^file:\/\/\/cache\/project-icons\/a-[0-9a-f]{32}\.png$/);
    expect(disk.files.has('orphan-stray.png')).toBe(false);

    nowMs += 20 * 60 * 60_000;
    const cache2 = createProjectIconDiskCache(disk.io, { now: () => nowMs });
    const freshHit = await cache2.lookupAuto('mac-1', 'local:/repo');
    expect(freshHit?.fresh).toBe(true);
    expect(freshHit?.result.image).toBe(stored.image);

    nowMs += MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS;
    const staleHit = await cache2.lookupAuto('mac-1', 'local:/repo');
    expect(staleHit?.fresh).toBe(false);
    expect(staleHit?.result.image).toBe(stored.image);

    await cache2.storeAuto('mac-1', 'local:/empty', {
      image: null,
      source: '',
      kind: 'none',
      candidate: false,
    });
    expect((await cache2.lookupAuto('mac-1', 'local:/empty'))?.fresh).toBe(true);
    nowMs += MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS + 1;
    expect((await cache2.lookupAuto('mac-1', 'local:/empty'))?.fresh).toBe(false);
  });

  it('evicts oldest entries under LRU budget and clears single devices or entire account', async () => {
    const disk = createMemoryDiskIO();
    let nowMs = 1_000;
    const cache = createProjectIconDiskCache(disk.io, {
      maxEntries: 2,
      now: () => nowMs,
    });
    const sha1 = imageHash(PNG_A);
    const sha2 = imageHash(PNG_B);
    const sha3 = sha1;

    await cache.storeManual('mac-1', sha1, PNG_A);
    nowMs += 100;
    await cache.storeManual('mac-1', sha2, PNG_B);
    nowMs += 100;
    expect(await cache.lookupManual('mac-1', sha1)).not.toBeNull();
    nowMs += 100;
    await cache.storeManual('mac-2', sha3, PNG_A);

    expect(await cache.lookupManual('mac-1', sha2)).toBeNull();
    expect(await cache.lookupManual('mac-1', sha1)).not.toBeNull();
    expect(await cache.lookupManual('mac-2', sha3)).not.toBeNull();

    await cache.clearDevice('mac-1');
    expect(await cache.lookupManual('mac-1', sha1)).toBeNull();
    expect(await cache.lookupManual('mac-2', sha3)).not.toBeNull();

    await cache.clearAll();
    expect(await cache.lookupManual('mac-2', sha3)).toBeNull();
    expect(disk.files.size).toBe(0);
  });

  it('preserves file extensions for jpeg and webp data URLs', async () => {
    const disk = createMemoryDiskIO();
    const cache = createProjectIconDiskCache(disk.io);
    const jpegData = 'data:image/jpeg;base64,/9j/4AAQ';
    const webpData = 'data:image/webp;base64,UklGRg==';
    const jpeg = await cache.storeManual('mac-1', imageHash(jpegData), jpegData);
    const webp = await cache.storeManual('mac-1', imageHash(webpData), webpData);
    expect(jpeg).toMatch(/\.jpg$/);
    expect(webp).toMatch(/\.webp$/);
  });
});
