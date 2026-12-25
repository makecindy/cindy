type StorageCleanup = typeof window.electronAPI.cindyMediaStorage.cleanup;
type StorageCleanupParams = Parameters<StorageCleanup>[0];
type StorageCleanupResult = Awaited<ReturnType<StorageCleanup>>;
type Removal = StorageCleanupResult['zeroRef'];

export const STORAGE_CLEANUP_HASH_LIMIT = 10_000;

export interface StorageCleanupRequest extends Omit<StorageCleanupParams, 'draftUrls'> {
  readDraftUrls(): string[];
  isCurrent(): boolean;
}

const addRemoval = (a: Removal, b: Removal, skipped = 0): Removal => ({
  deleted: a.deleted + b.deleted,
  freedBytes: a.freedBytes + b.freedBytes,
  skipped: a.skipped + b.skipped + skipped,
});

function addResult(a: StorageCleanupResult, b: StorageCleanupResult): StorageCleanupResult {
  return {
    protectionComplete: b.protectionComplete,
    zeroRef: addRemoval(a.zeroRef, b.zeroRef),
    cacheEvicted: addRemoval(a.cacheEvicted, b.cacheEvicted),
    deadDirs: {
      removed: [...a.deadDirs.removed, ...b.deadDirs.removed],
      skipped: [...a.deadDirs.skipped, ...b.deadDirs.skipped],
      freedBytes: a.deadDirs.freedBytes + b.deadDirs.freedBytes,
    },
    tmpFilesRemoved: a.tmpFilesRemoved + b.tmpFilesRemoved,
    tmpFilesSkipped: (a.tmpFilesSkipped ?? 0) + (b.tmpFilesSkipped ?? 0),
    freedBytes: a.freedBytes + b.freedBytes,
  };
}

export async function cleanupStorageInBatches(
  cleanup: StorageCleanup,
  { readDraftUrls, isCurrent, zeroRefHashes, evictCacheHashes, deadDirNames, cleanTmpFiles, ...rest }: StorageCleanupRequest,
  limit = STORAGE_CLEANUP_HASH_LIMIT,
): Promise<StorageCleanupResult> {
  const batches = Math.max(1, Math.ceil(zeroRefHashes.length / limit), Math.ceil(evictCacheHashes.length / limit));
  let total: StorageCleanupResult | undefined;
  for (let batch = 0; batch < batches; batch += 1) {
    if (!isCurrent()) throw new Error('Storage cleanup stopped because the account changed');
    const start = batch * limit;
    const end = start + limit;
    const result = await cleanup({
      ...rest,
      draftUrls: readDraftUrls(),
      zeroRefHashes: zeroRefHashes.slice(start, end),
      evictCacheHashes: evictCacheHashes.slice(start, end),
      deadDirNames: batch === 0 ? deadDirNames : [],
      cleanTmpFiles: batch === 0 && cleanTmpFiles,
    });
    total = total ? addResult(total, result) : result;
    if (result.protectionComplete === false) {
      return {
        ...total,
        zeroRef: addRemoval(total.zeroRef, { deleted: 0, freedBytes: 0, skipped: 0 }, Math.max(0, zeroRefHashes.length - end)),
        cacheEvicted: addRemoval(total.cacheEvicted, { deleted: 0, freedBytes: 0, skipped: 0 }, Math.max(0, evictCacheHashes.length - end)),
      };
    }
  }
  return total!;
}
