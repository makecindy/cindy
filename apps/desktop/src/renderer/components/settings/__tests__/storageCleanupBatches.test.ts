import { describe, expect, it, vi } from 'vitest';
import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  cleanupStorageInBatches,
  STORAGE_CLEANUP_HASH_LIMIT,
  STORAGE_CLEANUP_MAX_PAYLOAD_BYTES,
} from '../storageCleanupBatches';

type StorageCleanup = typeof window.electronAPI.cindyMediaStorage.cleanup;
type CleanupParams = Parameters<StorageCleanup>[0];

const HOST_MAX_BODY_BYTES = 1024 * 1024;
const entry = findHostIpcEntry('cindy-media:storage-cleanup')!;
const hashes = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
const sha256Hashes = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index.toString(16).padStart(64 - prefix.length, '0')}`);
const utf8Bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const removal = (deleted: number, skipped = 0) => ({ deleted, freedBytes: deleted * 10, skipped });

function fakeHost(fail?: (batch: number) => unknown) {
  const calls: CleanupParams[] = [];
  const cleanup = vi.fn(async (params: CleanupParams) => {
    calls.push(params);
    expect(checkHostIpcArgs(entry, [params])).toBeNull();
    const failure = fail?.(calls.length);
    if (failure instanceof Error) throw failure;
    const complete = failure !== 'incomplete';
    return {
      protectionComplete: complete,
      zeroRef: complete ? removal(params.zeroRefHashes.length) : removal(0, params.zeroRefHashes.length),
      cacheEvicted: complete ? removal(params.evictCacheHashes.length) : removal(0, params.evictCacheHashes.length),
      deadDirs: { removed: complete ? params.deadDirNames : [], skipped: complete ? [] : params.deadDirNames, freedBytes: 0 },
      tmpFilesRemoved: complete && params.cleanTmpFiles ? 2 : 0,
      tmpFilesSkipped: 0,
      freedBytes: complete ? (params.zeroRefHashes.length + params.evictCacheHashes.length) * 10 : 0,
    };
  }) as unknown as StorageCleanup & ReturnType<typeof vi.fn>;
  return { calls, cleanup };
}

const request = (zeroRef: number, evict: number, extra: Partial<Parameters<typeof cleanupStorageInBatches>[1]> = {}) => ({
  zeroRefHashes: hashes('zero', zeroRef), evictCacheHashes: hashes('cache', evict),
  deadDirNames: ['images'], cleanTmpFiles: true, readDraftUrls: () => [], isCurrent: () => true, ...extra,
});

describe('cleanupStorageInBatches', () => {
  it('matches the Host contract limit, which rejects a single request one hash over it', () => {
    const over = { draftUrls: [], zeroRefHashes: hashes('zero', STORAGE_CLEANUP_HASH_LIMIT + 1), evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false };
    expect(checkHostIpcArgs(entry, [over])).toMatch(/zeroRefHashes/);
    expect(checkHostIpcArgs(entry, [{ ...over, zeroRefHashes: hashes('zero', STORAGE_CLEANUP_HASH_LIMIT) }])).toBeNull();
  });

  it('sends exactly the limit in one request', async () => {
    const host = fakeHost();
    const result = await cleanupStorageInBatches(host.cleanup, request(STORAGE_CLEANUP_HASH_LIMIT, STORAGE_CLEANUP_HASH_LIMIT));
    expect(host.calls).toHaveLength(1);
    expect(result.zeroRef.deleted).toBe(STORAGE_CLEANUP_HASH_LIMIT);
    expect(result.cacheEvicted.deleted).toBe(STORAGE_CLEANUP_HASH_LIMIT);
    expect(result.deadDirs.removed).toEqual(['images']);
    expect(result.tmpFilesRemoved).toBe(2);
  });

  it('splits candidates over the limit into contract-sized requests and adds the results', async () => {
    const host = fakeHost();
    let drafts = 0;
    const result = await cleanupStorageInBatches(host.cleanup, request(STORAGE_CLEANUP_HASH_LIMIT + 1, 3, {
      scope: 'remote-media', readDraftUrls: () => [`cindy-media://draft-${++drafts}`],
    }));
    expect(host.calls.map(call => [call.zeroRefHashes.length, call.evictCacheHashes.length])).toEqual([[STORAGE_CLEANUP_HASH_LIMIT, 3], [1, 0]]);
    expect(host.calls[1]).toMatchObject({ scope: 'remote-media', zeroRefHashes: [`zero-${STORAGE_CLEANUP_HASH_LIMIT}`],
      deadDirNames: [], cleanTmpFiles: false });
    expect(host.calls.map(call => call.draftUrls)).toEqual([['cindy-media://draft-1'], ['cindy-media://draft-2']]);
    expect(new Set(host.calls.flatMap(call => call.zeroRefHashes)).size).toBe(STORAGE_CLEANUP_HASH_LIMIT + 1);
    expect(result).toMatchObject({ zeroRef: removal(STORAGE_CLEANUP_HASH_LIMIT + 1), cacheEvicted: removal(3),
      deadDirs: { removed: ['images'], skipped: [] }, tmpFilesRemoved: 2, freedBytes: (STORAGE_CLEANUP_HASH_LIMIT + 4) * 10 });
  });

  it('still sends one request for folder and temporary-file cleanup without hashes', async () => {
    const host = fakeHost();
    await cleanupStorageInBatches(host.cleanup, request(0, 0));
    expect(host.calls).toEqual([{ draftUrls: [], zeroRefHashes: [], evictCacheHashes: [], deadDirNames: ['images'], cleanTmpFiles: true }]);
  });

  it('stops at the first rejected request and never sends the later ones', async () => {
    const host = fakeHost(batch => batch === 2 ? new Error('[HOST_HOLD] storage is paused') : undefined);
    await expect(cleanupStorageInBatches(host.cleanup, request(STORAGE_CLEANUP_HASH_LIMIT * 2 + 5, 0)))
      .rejects.toThrow('[HOST_HOLD] storage is paused');
    expect(host.calls).toHaveLength(2);
  });

  it('stops when a request cannot protect drafts, counting every unsent hash as skipped', async () => {
    const host = fakeHost(batch => batch === 1 ? 'incomplete' : undefined);
    const result = await cleanupStorageInBatches(host.cleanup, request(STORAGE_CLEANUP_HASH_LIMIT + 7, 4));
    expect(host.calls).toHaveLength(1);
    expect(result).toMatchObject({ protectionComplete: false, zeroRef: removal(0, STORAGE_CLEANUP_HASH_LIMIT + 7),
      cacheEvicted: removal(0, 4), freedBytes: 0 });
  });

  it('stops before the next request once the account changes', async () => {
    const host = fakeHost();
    let current = true;
    host.cleanup.mockImplementationOnce(async (params: CleanupParams) => {
      host.calls.push(params);
      current = false;
      return { protectionComplete: true, zeroRef: removal(params.zeroRefHashes.length), cacheEvicted: removal(0),
        deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0, freedBytes: 0 };
    });
    await expect(cleanupStorageInBatches(host.cleanup, request(STORAGE_CLEANUP_HASH_LIMIT + 1, 0, { isCurrent: () => current })))
      .rejects.toThrow(/account changed/);
    expect(host.calls).toHaveLength(1);
    current = false;
    const untouched = fakeHost();
    await expect(cleanupStorageInBatches(untouched.cleanup, request(1, 0, { isCurrent: () => current }))).rejects.toThrow(/account changed/);
    expect(untouched.calls).toHaveLength(0);
  });

  it('splits 64-char SHA-256 dual-array batches so every wrapped Host request stays within 1 MiB', async () => {
    const host = fakeHost();
    const zeroRefHashes = sha256Hashes('a', STORAGE_CLEANUP_HASH_LIMIT);
    const evictCacheHashes = sha256Hashes('b', STORAGE_CLEANUP_HASH_LIMIT);
    const result = await cleanupStorageInBatches(host.cleanup, {
      zeroRefHashes,
      evictCacheHashes,
      deadDirNames: ['images'],
      cleanTmpFiles: true,
      readDraftUrls: () => ['cindy-media://blobs/' + 'c'.repeat(64) + '.png'],
      isCurrent: () => true,
    });
    expect(host.calls.length).toBeGreaterThan(1);
    for (const [index, params] of host.calls.entries()) {
      expect(utf8Bytes(params)).toBeLessThanOrEqual(STORAGE_CLEANUP_MAX_PAYLOAD_BYTES);
      expect(utf8Bytes({
        downloadId: '00000000-0000-0000-0000-000000000000',
        documentTicket: '00000000-0000-0000-0000-000000000000',
        args: [params],
        owner: { dataOwnerId: 'x'.repeat(256), ownerGeneration: 1 },
      })).toBeLessThanOrEqual(HOST_MAX_BODY_BYTES);
      expect(params.deadDirNames).toEqual(index === 0 ? ['images'] : []);
      expect(params.cleanTmpFiles).toBe(index === 0);
    }
    expect(host.calls.flatMap(call => call.zeroRefHashes)).toEqual(zeroRefHashes);
    expect(host.calls.flatMap(call => call.evictCacheHashes)).toEqual(evictCacheHashes);
    expect(result).toMatchObject({
      zeroRef: removal(STORAGE_CLEANUP_HASH_LIMIT),
      cacheEvicted: removal(STORAGE_CLEANUP_HASH_LIMIT),
      deadDirs: { removed: ['images'], skipped: [] },
      tmpFilesRemoved: 2,
      freedBytes: STORAGE_CLEANUP_HASH_LIMIT * 2 * 10,
    });
  });

  it('keeps a single-array 10,000 SHA-256 cleanup with realistic draft URLs in one request', async () => {
    const host = fakeHost();
    const draftUrls = Array.from({ length: 100 }, (_, index) =>
      `cindy-media://blobs/${index.toString(16).padStart(64, '0')}.png`,
    );
    const result = await cleanupStorageInBatches(host.cleanup, {
      scope: 'remote-media',
      zeroRefHashes: [],
      evictCacheHashes: sha256Hashes('d', STORAGE_CLEANUP_HASH_LIMIT),
      deadDirNames: [],
      cleanTmpFiles: false,
      readDraftUrls: () => draftUrls,
      isCurrent: () => true,
    });
    expect(host.calls).toHaveLength(1);
    expect(utf8Bytes(host.calls[0])).toBeLessThanOrEqual(STORAGE_CLEANUP_MAX_PAYLOAD_BYTES);
    expect(result.cacheEvicted.deleted).toBe(STORAGE_CLEANUP_HASH_LIMIT);
  });

  it('recomputes UTF-8 JSON byte budget per batch when draftUrls grow or contain multi-byte escapes', async () => {
    const host = fakeHost();
    const zeroRefHashes = sha256Hashes('e', 6);
    const evictCacheHashes = sha256Hashes('f', 6);
    let readCount = 0;
    const maxPayloadBytes = 420;
    const result = await cleanupStorageInBatches(host.cleanup, {
      zeroRefHashes,
      evictCacheHashes,
      deadDirNames: [],
      cleanTmpFiles: false,
      readDraftUrls: () => {
        readCount += 1;
        return readCount === 1
          ? ['cindy-media://a']
          : ['cindy-media://中文\\"转义\\"' + '字'.repeat(40)];
      },
      isCurrent: () => true,
    }, STORAGE_CLEANUP_HASH_LIMIT, maxPayloadBytes);
    expect(host.calls.length).toBeGreaterThan(2);
    expect(host.calls[0].zeroRefHashes.length).toBeGreaterThan(host.calls[1].zeroRefHashes.length);
    for (const params of host.calls) {
      expect(utf8Bytes(params)).toBeLessThanOrEqual(maxPayloadBytes);
    }
    expect(host.calls.flatMap(call => call.zeroRefHashes)).toEqual(zeroRefHashes);
    expect(host.calls.flatMap(call => call.evictCacheHashes)).toEqual(evictCacheHashes);
    expect(result.zeroRef.deleted).toBe(6);
    expect(result.cacheEvicted.deleted).toBe(6);
  });

  it('counts unsent hashes independently when protectionComplete is false on unevenly split batches', async () => {
    const firstBatchHost = fakeHost(batch => batch === 1 ? 'incomplete' : undefined);
    const firstBatchResult = await cleanupStorageInBatches(firstBatchHost.cleanup, {
      zeroRefHashes: sha256Hashes('a', 5),
      evictCacheHashes: sha256Hashes('b', 4),
      deadDirNames: ['images'],
      cleanTmpFiles: true,
      readDraftUrls: () => [],
      isCurrent: () => true,
    }, STORAGE_CLEANUP_HASH_LIMIT, 320);
    expect(firstBatchHost.calls).toHaveLength(1);
    expect(firstBatchHost.calls[0].zeroRefHashes.length).toBeLessThan(5);
    expect(firstBatchHost.calls[0].evictCacheHashes).toHaveLength(0);
    expect(firstBatchResult).toMatchObject({
      protectionComplete: false,
      zeroRef: removal(0, 5),
      cacheEvicted: removal(0, 4),
      freedBytes: 0,
    });

    const secondBatchHost = fakeHost(batch => batch === 2 ? 'incomplete' : undefined);
    const secondBatchResult = await cleanupStorageInBatches(secondBatchHost.cleanup, {
      zeroRefHashes: sha256Hashes('a', 2),
      evictCacheHashes: sha256Hashes('b', 6),
      deadDirNames: [],
      cleanTmpFiles: false,
      readDraftUrls: () => [],
      isCurrent: () => true,
    }, STORAGE_CLEANUP_HASH_LIMIT, 360);
    expect(secondBatchHost.calls).toHaveLength(2);
    const sentEvictInFirst = secondBatchHost.calls[0].evictCacheHashes.length;
    expect(secondBatchHost.calls[0].zeroRefHashes).toHaveLength(2);
    expect(sentEvictInFirst).toBeGreaterThan(0);
    expect(sentEvictInFirst).toBeLessThan(6);
    expect(secondBatchResult).toMatchObject({
      protectionComplete: false,
      zeroRef: removal(2, 0),
      cacheEvicted: { deleted: sentEvictInFirst, skipped: 6 - sentEvictInFirst, freedBytes: sentEvictInFirst * 10 },
      freedBytes: (2 + sentEvictInFirst) * 10,
    });
  });

  it('packs large draftUrls plus hashes in one request when they fit within the Host body budget', async () => {
    const host = fakeHost();
    const draftUrls = Array.from({ length: 1000 }, (_, index) =>
      `https://example.org/${String(index).padStart(3, '0')}${'x'.repeat(960)}`,
    );
    const zeroRefHashes = sha256Hashes('a', 500);
    const result = await cleanupStorageInBatches(host.cleanup, {
      zeroRefHashes,
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
      readDraftUrls: () => draftUrls,
      isCurrent: () => true,
    });
    expect(host.calls).toHaveLength(1);
    expect(utf8Bytes(host.calls[0])).toBeLessThanOrEqual(STORAGE_CLEANUP_MAX_PAYLOAD_BYTES);
    expect(utf8Bytes({
      downloadId: '00000000-0000-0000-0000-000000000000',
      documentTicket: '00000000-0000-0000-0000-000000000000',
      args: [host.calls[0]],
      owner: { dataOwnerId: 'x'.repeat(256), ownerGeneration: 1 },
    })).toBeLessThanOrEqual(HOST_MAX_BODY_BYTES);
    expect(result.zeroRef.deleted).toBe(500);
  });

  it('rejects locally without sending oversized batches when base metadata leaves no room for a single hash', async () => {
    const host = fakeHost();
    await expect(cleanupStorageInBatches(host.cleanup, {
      zeroRefHashes: sha256Hashes('a', 2),
      evictCacheHashes: sha256Hashes('b', 2),
      deadDirNames: [],
      cleanTmpFiles: false,
      readDraftUrls: () => ['cindy-media://oversized'],
      isCurrent: () => true,
    }, STORAGE_CLEANUP_HASH_LIMIT, 120)).rejects.toThrow(/batch byte limit/);
    expect(host.calls).toHaveLength(0);
  });

  it('rejects non-positive or non-integer batch limits and non-positive byte budgets', async () => {
    const host = fakeHost();
    for (const invalidLimit of [0, -1, 1.5, Number.NaN]) {
      await expect(cleanupStorageInBatches(host.cleanup, request(1, 0), invalidLimit)).rejects.toThrow(RangeError);
    }
    for (const invalidBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(cleanupStorageInBatches(host.cleanup, request(1, 0), STORAGE_CLEANUP_HASH_LIMIT, invalidBytes)).rejects.toThrow(RangeError);
    }
    expect(host.calls).toHaveLength(0);
  });
});
