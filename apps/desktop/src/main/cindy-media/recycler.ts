import { createLogger } from '../logger';
import * as blobStore from './blobStore.desktop';
import * as ledger from './ledger';
import { filterOutboxCandidates } from './outboxProtection.js';
import type { LedgerDb } from './ledger';
import { reconcileBlobs, type ReconcileReport } from './storageReadCore';
export type { ReconcileReport } from './storageReadCore';

const log = createLogger('cindy-media-recycler');

export async function recycleClientWallpapers(keepUrls: string[], ext: '.webp' | '.mp4'): Promise<void> {
  const keep = new Set(keepUrls.map((url) => blobStore.parseClientWallpaperUrl(url)?.hash).filter(Boolean));
  const { entries } = await blobStore.listBlobFiles('client-wallpaper');
  for (const entry of entries) {
    if (entry.ext === ext && !keep.has(entry.hash))
      await blobStore.deleteBlobFile(entry.hash, entry.ext, 'client-wallpaper');
  }
  await blobStore.cleanupTmpFiles(TMP_FILE_MAX_AGE_MS, 'client-wallpaper');
}

export async function recycleOrgSplashFiles(keepUrls: string[]): Promise<void> {
  const keep = new Set(
    keepUrls
      .map((url) => blobStore.parseOrgSplashUrl(url))
      .filter((parsed): parsed is { hash: string; ext: string } => parsed !== null)
      .map((parsed) => `${parsed.hash}${parsed.ext}`),
  );
  const { entries } = await blobStore.listBlobFiles('org-splash');
  for (const entry of entries) {
    if (!keep.has(`${entry.hash}${entry.ext}`)) {
      await blobStore.deleteBlobFile(entry.hash, entry.ext, 'org-splash');
    }
  }
  await blobStore.cleanupTmpFiles(TMP_FILE_MAX_AGE_MS, 'org-splash');
}

export const ZERO_REF_BUFFER_MS = 72 * 60 * 60 * 1000;
export const CACHE_LIMIT_BYTES = 512 * 1024 * 1024;
export const TMP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const CINDY_BLOB_HASH_RE = /\bcindy-media:\/\/blobs\/([0-9a-f]{64})\.[a-z0-9]+/g;

export function extractBlobHashes(text: string, into: Set<string> = new Set()): Set<string> {
  for (const m of text.matchAll(CINDY_BLOB_HASH_RE)) into.add(m[1]);
  return into;
}

export interface LiveHashSources {
  draftUrls?: string[];
  inMemoryQueueTexts?: () => string[];
  snapshotPayloads?: () => Promise<string[]>;
}

export async function collectLiveHashes(sources: LiveHashSources): Promise<Set<string>> {
  const live = new Set<string>();
  for (const url of sources.draftUrls ?? []) extractBlobHashes(url, live);
  for (const text of sources.inMemoryQueueTexts?.() ?? []) extractBlobHashes(text, live);
  for (const payload of (await sources.snapshotPayloads?.()) ?? []) extractBlobHashes(payload, live);
  return live;
}

export interface ZeroRefScan {
  count: number;
  bytes: number;
  hashes: string[];
  protectedCount: number;
}

export async function scanZeroRef(
  params: { live: Set<string>; bufferMs?: number },
  db?: LedgerDb,
): Promise<ZeroRefScan> {
  const cutoff = Date.now() - (params.bufferMs ?? ZERO_REF_BUFFER_MS);
  const rows = await ledger.listZeroRefBlobs(cutoff, db);
  const scan: ZeroRefScan = { count: 0, bytes: 0, hashes: [], protectedCount: 0 };
  for (const row of rows) {
    if (params.live.has(row.hash)) {
      scan.protectedCount++;
      continue;
    }
    scan.count++;
    scan.bytes += row.bytes;
    scan.hashes.push(row.hash);
  }
  return scan;
}

export interface DeleteResult {
  deleted: number;
  freedBytes: number;
  skipped: number;
}

export async function deleteZeroRefBlobs(
  params: { hashes: string[]; live: Set<string>; bufferMs?: number },
  db?: LedgerDb,
): Promise<DeleteResult> {
  const cutoff = Date.now() - (params.bufferMs ?? ZERO_REF_BUFFER_MS);
  return deleteZeroRefBefore(params.hashes, params.live, cutoff, db);
}

export async function recycleRolledBackBlob(hash: string, db: LedgerDb): Promise<void> {
  // The unaccepted attachment has no grace period. Include writes from this millisecond.
  await deleteZeroRefBefore([hash], new Set(), Date.now() + 1, db);
}

async function deleteZeroRefBefore(
  hashes: string[], live: Set<string>, cutoff: number, db?: LedgerDb,
): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: 0, freedBytes: 0, skipped: 0 };
  const protectedCount = await filterOutboxCandidates(hashes, async hash => {
    try {
      if (live.has(hash)) {
        result.skipped++;
        return;
      }
      const info = await ledger.getBlobInfo(hash, db);
      if (!info) {
        result.skipped++;
        return;
      }
      const removed = await ledger.deleteZeroRefBlobRecord(hash, cutoff, db);
      if (!removed) {
        result.skipped++;
        return;
      }
      if (await ledger.getBlobInfo(hash, db)) {
        result.skipped++;
        return;
      }
      await blobStore.deleteBlobFile(hash, info.ext);
      result.deleted++;
      result.freedBytes += info.bytes;
    } catch (err) {
      result.skipped++;
      log.warn('zero-ref delete failed for one blob', {
        hash,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  result.skipped += protectedCount;
  return result;
}

export interface CacheScan {
  totalBytes: number;
  count: number;
  limitBytes: number;
  excessBytes: number;
  evictable: Array<{ hash: string; ext: string; bytes: number }>;
}

export async function scanCache(
  params: { live: Set<string>; limitBytes?: number; integration?: string },
  db?: LedgerDb,
): Promise<CacheScan> {
  const limitBytes = params.limitBytes ?? CACHE_LIMIT_BYTES;
  const rows = await ledger.listCacheBlobsByLru(db, params.integration);
  const { cacheBytes: totalBytes, cacheCount: count } = params.integration
    ? await ledger.getStorageStats(db)
    : { cacheBytes: rows.reduce((sum, r) => sum + r.bytes, 0), cacheCount: rows.length };
  const scan: CacheScan = {
    totalBytes,
    count,
    limitBytes,
    excessBytes: totalBytes - limitBytes,
    evictable: [],
  };
  if (scan.excessBytes <= 0) return scan;
  let planned = 0;
  for (const row of rows) {
    if (planned >= scan.excessBytes) break;
    if (params.live.has(row.hash)) continue;
    scan.evictable.push({ hash: row.hash, ext: row.ext, bytes: row.bytes });
    planned += row.bytes;
  }
  return scan;
}

export async function evictCacheBlobs(
  params: { hashes: string[]; live: Set<string>; integration?: string; assertStillValid?: () => void },
  db?: LedgerDb,
): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: 0, freedBytes: 0, skipped: 0 };
  const protectedCount = await filterOutboxCandidates(params.hashes, async hash => {
    try {
      params.assertStillValid?.();
      if (params.live.has(hash)) {
        result.skipped++;
        return;
      }
      const info = await ledger.getBlobInfo(hash, db);
      if (!info) {
        result.skipped++;
        return;
      }
      const removed = await ledger.deleteCacheBlobRecord(hash, db, params.integration);
      if (!removed) {
        if (params.integration === 'remote-media') {
          params.assertStillValid?.();
          await ledger.removeIntegrationCacheRefs(hash, params.integration, db);
        }
        result.skipped++;
        return;
      }
      if (await ledger.getBlobInfo(hash, db)) {
        result.skipped++;
        return;
      }
      params.assertStillValid?.();
      await blobStore.deleteBlobFile(hash, info.ext);
      result.deleted++;
      result.freedBytes += info.bytes;
    } catch (err) {
      result.skipped++;
      log.warn('cache evict failed for one blob', {
        hash,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  result.skipped += protectedCount;
  return result;
}

export function reconcile(db?: LedgerDb): Promise<ReconcileReport> {
  return reconcileBlobs(blobStore, db);
}
