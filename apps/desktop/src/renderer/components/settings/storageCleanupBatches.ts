type StorageCleanup = typeof window.electronAPI.cindyMediaStorage.cleanup;
type StorageCleanupParams = Parameters<StorageCleanup>[0];
type StorageCleanupResult = Awaited<ReturnType<StorageCleanup>>;
type Removal = StorageCleanupResult['zeroRef'];

export const STORAGE_CLEANUP_HASH_LIMIT = 10_000;
export const STORAGE_CLEANUP_MAX_PAYLOAD_BYTES = 1024 * 1024 - 4 * 1024;

const utf8Encoder = new TextEncoder();
const jsonByteLength = (value: unknown): number => utf8Encoder.encode(JSON.stringify(value)).byteLength;

function takeHashes(
  hashes: readonly string[],
  start: number,
  maxItems: number,
  remainingBytes: number,
): { items: string[]; nextIndex: number; usedBytes: number } {
  const end = Math.min(hashes.length, start + maxItems);
  let index = start;
  let usedBytes = 0;
  while (index < end) {
    const itemBytes = jsonByteLength(hashes[index]) + (index > start ? 1 : 0);
    if (usedBytes + itemBytes > remainingBytes) break;
    usedBytes += itemBytes;
    index += 1;
  }
  return { items: hashes.slice(start, index), nextIndex: index, usedBytes };
}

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
  maxPayloadBytes = STORAGE_CLEANUP_MAX_PAYLOAD_BYTES,
): Promise<StorageCleanupResult> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('Storage cleanup batch limit must be a positive integer');
  }
  if (!Number.isFinite(maxPayloadBytes) || maxPayloadBytes < 1) {
    throw new RangeError('Storage cleanup max payload bytes must be a positive number');
  }
  let zeroIndex = 0;
  let evictIndex = 0;
  let batch = 0;
  let total: StorageCleanupResult | undefined;
  while (batch === 0 || zeroIndex < zeroRefHashes.length || evictIndex < evictCacheHashes.length) {
    if (!isCurrent()) throw new Error('Storage cleanup stopped because the account changed');
    const base: StorageCleanupParams = {
      ...rest,
      draftUrls: readDraftUrls(),
      zeroRefHashes: [],
      evictCacheHashes: [],
      deadDirNames: batch === 0 ? deadDirNames : [],
      cleanTmpFiles: batch === 0 && cleanTmpFiles,
    };
    const remainingBytes = maxPayloadBytes - jsonByteLength(base);
    if (remainingBytes < 0) {
      throw new Error('Storage cleanup request metadata exceeds the batch byte limit');
    }
    const zero = takeHashes(zeroRefHashes, zeroIndex, limit, remainingBytes);
    const evict = takeHashes(evictCacheHashes, evictIndex, limit, remainingBytes - zero.usedBytes);
    if (zero.items.length === 0 && evict.items.length === 0 && (zeroIndex < zeroRefHashes.length || evictIndex < evictCacheHashes.length)) {
      throw new Error('Storage cleanup request metadata exceeds the batch byte limit');
    }
    const result = await cleanup({
      ...base,
      zeroRefHashes: zero.items,
      evictCacheHashes: evict.items,
    });
    zeroIndex = zero.nextIndex;
    evictIndex = evict.nextIndex;
    batch += 1;
    total = total ? addResult(total, result) : result;
    if (result.protectionComplete === false) {
      return {
        ...total,
        zeroRef: addRemoval(total.zeroRef, { deleted: 0, freedBytes: 0, skipped: 0 }, zeroRefHashes.length - zeroIndex),
        cacheEvicted: addRemoval(total.cacheEvicted, { deleted: 0, freedBytes: 0, skipped: 0 }, evictCacheHashes.length - evictIndex),
      };
    }
  }
  return total!;
}
