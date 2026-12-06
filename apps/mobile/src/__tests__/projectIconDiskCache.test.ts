import { describe, expect, it } from 'vitest';
import {
  createProjectIconDiskCache,
  MOBILE_PROJECT_ICON_AUTO_EMPTY_TTL_MS,
  MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS,
  type ProjectIconDiskCacheIO,
} from '@/session/projectIconDiskCache';

const PNG_A = 'data:image/png;base64,iVBORw0KGgo=';
const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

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
  it('persists manual blob icons across restarts with no TTL expiry and self-heals missing files', async () => {
    const disk = createMemoryDiskIO();
    let nowMs = 1_000;
    const sha = 'a'.repeat(64);
    const cache1 = createProjectIconDiskCache(disk.io, { now: () => nowMs });

    const uri = await cache1.storeManual('mac-1', sha, PNG_A);
    expect(uri).toMatch(/^file:\/\/\/cache\/project-icons\/m-[0-9a-f]{32}\.png$/);

    // Simulate cold restart 30 days later: fresh cache instance reads persisted index & file.
    nowMs += 30 * 24 * 60 * 60_000;
    const cache2 = createProjectIconDiskCache(disk.io, { now: () => nowMs });
    expect(await cache2.lookupManual('mac-1', sha)).toBe(uri);

    // Simulate OS purging the image file: lookup self-heals and returns null.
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

    // Restart after 20h: still fresh.
    nowMs += 20 * 60 * 60_000;
    const cache2 = createProjectIconDiskCache(disk.io, { now: () => nowMs });
    const freshHit = await cache2.lookupAuto('mac-1', 'local:/repo');
    expect(freshHit?.fresh).toBe(true);
    expect(freshHit?.result.image).toBe(stored.image);

    // After 24h: still returns cached image, marked stale for SWR.
    nowMs += MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS;
    const staleHit = await cache2.lookupAuto('mac-1', 'local:/repo');
    expect(staleHit?.fresh).toBe(false);
    expect(staleHit?.result.image).toBe(stored.image);

    // Empty auto icon expires after 60s.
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
    const sha1 = '1'.repeat(64);
    const sha2 = '2'.repeat(64);
    const sha3 = '3'.repeat(64);

    await cache.storeManual('mac-1', sha1, PNG_A);
    nowMs += 100;
    await cache.storeManual('mac-1', sha2, PNG_B);
    nowMs += 100;
    // Touch sha1 so sha2 becomes the oldest.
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
    const jpeg = await cache.storeManual('mac-1', '4'.repeat(64), 'data:image/jpeg;base64,/9j/4AAQ');
    const webp = await cache.storeManual('mac-1', '5'.repeat(64), 'data:image/webp;base64,UklGRg==');
    expect(jpeg).toMatch(/\.jpg$/);
    expect(webp).toMatch(/\.webp$/);
  });
});
