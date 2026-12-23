import { describe, expect, it, vi } from 'vitest';
import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { cleanupStorageInBatches, STORAGE_CLEANUP_HASH_LIMIT } from '../storageCleanupBatches';

type StorageCleanup = typeof window.electronAPI.cindyMediaStorage.cleanup;
type CleanupParams = Parameters<StorageCleanup>[0];

const entry = findHostIpcEntry('cindy-media:storage-cleanup')!;
const hashes = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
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
});
