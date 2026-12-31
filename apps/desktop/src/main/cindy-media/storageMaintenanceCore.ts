import { throwIpcError } from '../utils/ipcValidate.js';
import type { StorageScanParams, StorageScanResult, StorageCleanupParams, StorageCleanupResult } from './storageIpc.js';
import type { CacheScan, DeleteResult, ZeroRefScan } from './recycler.js';
import type { LedgerDb } from './ledger.js';
import * as ledger from './ledger.js';

export function createDraftProtection() {
  const windows = new Map<number, {
    owner: string; document: object; sequence: number; urls: string[]; complete: boolean; held: boolean;
  }>();
  let revision = 0;
  function enroll(windowId: number, owner: string, document: object) {
    const entry = { owner, document, sequence: -1, urls: [] as string[], complete: false, held: false };
    const hold = (held: boolean) => {
      if (windows.get(windowId) === entry && entry.held !== held) { entry.held = held; revision++; }
    };
    windows.set(windowId, entry);
    revision++;
    return {
      report(sequence: number, urls: unknown) {
        if (windows.get(windowId) !== entry || !Number.isSafeInteger(sequence) || sequence <= entry.sequence) return;
        entry.sequence = sequence;
        entry.complete = Array.isArray(urls) && urls.length <= 1000 && urls.every(url => typeof url === 'string');
        entry.urls = Array.isArray(urls) ? urls.slice(0, 1000).filter(url => typeof url === 'string') : [];
        revision++;
      },
      close() {
        if (windows.get(windowId) === entry) { windows.delete(windowId); revision++; }
      },
      suspend: () => hold(true),
      resume: () => hold(false),
    };
  }
  return {
    enroll,
    snapshot() {
      const entries = [...windows.values()];
      const stamp = revision;
      return { urls: entries.flatMap(entry => entry.urls), complete: entries.every(entry => entry.complete && !entry.held),
        isCurrent: () => revision === stamp };
    },
    clear() { windows.clear(); revision++; },
    revision: () => revision,
  };
}

export interface MaintenanceDeletePorts {
  database?: LedgerDb;
  records: Pick<typeof ledger, 'getBlobInfo' | 'deleteZeroRefBlobRecord' | 'deleteCacheBlobRecord' | 'removeIntegrationCacheRefs'>;
  withUnprotected(hashes: string[], consume: (hash: string) => Promise<void>): Promise<number>;
  deleteFile(hash: string, ext: string, check: () => void): Promise<void>;
}

export async function removeMediaCandidates(ports: MaintenanceDeletePorts, hashes: string[], live: Set<string>,
  mode: { cutoff: number } | { integration?: string }, assertCurrent: () => void): Promise<DeleteResult> {
  const result = { deleted: 0, freedBytes: 0, skipped: 0 };
  const { records, database } = ports;
  const protectedCount = await ports.withUnprotected(hashes, async hash => {
    function check() {
      assertCurrent();
      if (live.has(hash)) throw new Error('Media is still in use');
    }
    try {
      check();
      const info = await records.getBlobInfo(hash, database);
      if (!info) { result.skipped++; return; }
      check();
      const removed = 'cutoff' in mode ? await records.deleteZeroRefBlobRecord(hash, mode.cutoff, database)
        : await records.deleteCacheBlobRecord(hash, database, mode.integration);
      if (!removed) {
        if ('integration' in mode && mode.integration === 'remote-media') {
          check();
          await records.removeIntegrationCacheRefs(hash, mode.integration, database);
        }
        result.skipped++;
        return;
      }
      if (await records.getBlobInfo(hash, database)) { result.skipped++; return; }
      check();
      await ports.deleteFile(hash, info.ext, check);
      result.deleted++;
      result.freedBytes += info.bytes;
    } catch { result.skipped++; }
  });
  result.skipped += protectedCount;
  return result;
}

const EMPTY_ZERO_REF: StorageScanResult['zeroRef'] = { count: 0, bytes: 0, hashes: [], protectedCount: 0 };

const EMPTY_CACHE: CacheScan = { totalBytes: 0, count: 0, limitBytes: 512 * 1024 * 1024, excessBytes: 0, evictable: [] };

interface LiveProtection {
  assertCurrent?: () => void;
  live: Set<string>;
  complete: boolean;
}

function emptyDeletes(count: number): DeleteResult {
  return { deleted: 0, freedBytes: 0, skipped: count };
}

export function createStorageMaintenance(ports: {
  database(remote?: boolean): LedgerDb | undefined;
  protection(urls: string[]): Promise<LiveProtection>;
  legacyRoot(): string;
  recycler: Pick<typeof import('./recycler.js'), 'scanCache' | 'scanZeroRef' | 'deleteZeroRefBlobs' | 'evictCacheBlobs' | 'TMP_FILE_MAX_AGE_MS'>;
  blobStore: Pick<ReturnType<typeof import('./blobStore.js').createBlobStore>, 'listStaleTmpFiles' | 'cleanupTmpFiles'>;
  legacyDeadDirs: Pick<typeof import('./legacyDeadDirs.js'), 'cleanDeadDirs' | 'scanDeadDirs'>;
  log: Pick<Console, 'warn' | 'info' | 'error'>;
  captureRemoteMediaOwner(): () => void;
  beginRemoteMediaCacheCleanup(): (() => void) & { drain?(): Promise<void>; assertDrained?(): void };
  clearRemoteMediaMemory?: () => void | (() => void);
}) {
  const { database, protection, legacyRoot, recycler, blobStore, legacyDeadDirs, log,
    captureRemoteMediaOwner, beginRemoteMediaCacheCleanup, clearRemoteMediaMemory } = ports;
  return {
    async scan(params: StorageScanParams): Promise<StorageScanResult> {
      try {
        if (params?.scope === 'remote-media') {
          const assertCurrent = captureRemoteMediaOwner();
          const db = database(true);
          const { live, complete } = await protection(params.draftUrls ?? []);
          assertCurrent();
          const cache = await recycler.scanCache({ live, limitBytes: 0, integration: 'remote-media' }, db);
          assertCurrent();
          return { success: true, protectionComplete: complete, zeroRef: EMPTY_ZERO_REF, cache, tmpFileCount: 0, deadDirs: [] };
        }
        const db = database();
        const { live, complete } = await protection(params?.draftUrls ?? []);
        const [zeroRef, cache, staleTmp, deadDirs] = await Promise.all([
          recycler.scanZeroRef({ live }, db),
          recycler.scanCache({ live }, db),
          blobStore.listStaleTmpFiles(recycler.TMP_FILE_MAX_AGE_MS),
          legacyDeadDirs.scanDeadDirs(legacyRoot()),
        ]);
        const zeroRefSet = new Set(zeroRef.hashes);
        const cacheDeduped: CacheScan = {
          ...cache,
          evictable: cache.evictable.filter((e) => !zeroRefSet.has(e.hash)),
        };
        return {
          success: true,
          protectionComplete: complete,
          zeroRef,
          cache: cacheDeduped,
          tmpFileCount: staleTmp.length,
          deadDirs,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('storage scan failed', { error: message });
        return {
          success: false,
          error: message,
          zeroRef: EMPTY_ZERO_REF,
          cache: EMPTY_CACHE,
          tmpFileCount: 0,
          deadDirs: [],
        };
      }
    },

    async cleanup(params: StorageCleanupParams): Promise<StorageCleanupResult> {
      if (!params || typeof params !== 'object') {
        throwIpcError('INVALID_PARAMS', 'cindy-media storage cleanup: params required');
      }
      try {
        if (params.scope === 'remote-media') {
          const assertCurrent = captureRemoteMediaOwner();
          const db = database(true);
          const finishCleanup = beginRemoteMediaCacheCleanup();
          try {
            if (finishCleanup.drain) {
              if (!finishCleanup.assertDrained) throw Error('Missing media drain check');
              await finishCleanup.drain();
              finishCleanup.assertDrained();
              assertCurrent();
            }
            const verifyMemory = clearRemoteMediaMemory?.();
            verifyMemory?.();
            const protectedLive = await protection(params.draftUrls ?? []);
            const { live, complete } = protectedLive;
            let interrupted = false;
            const assertStillValid = () => {
              try {
                finishCleanup.assertDrained?.();
                verifyMemory?.();
                assertCurrent();
                protectedLive.assertCurrent?.();
              } catch (err) {
                interrupted = true;
                throw err;
              }
            };
            assertStillValid();
            const cacheEvicted = complete ? await recycler.evictCacheBlobs({
              hashes: params.evictCacheHashes ?? [], live,
              integration: 'remote-media', assertStillValid,
            }, db) : emptyDeletes(params.evictCacheHashes?.length ?? 0);
            assertCurrent();
            let protectionComplete = complete && !interrupted;
            if (protectionComplete) {
              try {
                finishCleanup.assertDrained?.();
                verifyMemory?.();
                protectedLive.assertCurrent?.();
              } catch {
                protectionComplete = false;
              }
            }
            return { protectionComplete, zeroRef: { deleted: 0, freedBytes: 0, skipped: 0 }, cacheEvicted,
              deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0, tmpFilesSkipped: 0,
              freedBytes: cacheEvicted.freedBytes };
          } finally {
            try {
              assertCurrent();
              clearRemoteMediaMemory?.()?.();
            } finally { finishCleanup(); }
          }
        }
        const db = database();
        const { live, complete, assertCurrent } = await protection(params.draftUrls ?? []);
        let tmpFiles = { removed: 0, skipped: 0, freedBytes: 0 };
        if (params.cleanTmpFiles) {
          if (complete) tmpFiles = await blobStore.cleanupTmpFiles(recycler.TMP_FILE_MAX_AGE_MS, 'blobs', assertCurrent);
          else tmpFiles.skipped = (await blobStore.listStaleTmpFiles(recycler.TMP_FILE_MAX_AGE_MS)).length;
        }
        const zeroRef = complete ? await recycler.deleteZeroRefBlobs(
          { hashes: params.zeroRefHashes ?? [], live, assertStillValid: assertCurrent },
          db,
        ) : emptyDeletes(params.zeroRefHashes?.length ?? 0);
        const cacheEvicted = complete ? await recycler.evictCacheBlobs(
          { hashes: params.evictCacheHashes ?? [], live, assertStillValid: assertCurrent },
          db,
        ) : emptyDeletes(params.evictCacheHashes?.length ?? 0);
        const deadDirs = complete
          ? await legacyDeadDirs.cleanDeadDirs(params.deadDirNames ?? [], legacyRoot(), assertCurrent)
          : { removed: [], skipped: params.deadDirNames ?? [], freedBytes: 0 };
        let protectionComplete = complete;
        if (protectionComplete) {
          try {
            assertCurrent?.();
          } catch {
            protectionComplete = false;
          }
        }
        const result: StorageCleanupResult = {
          protectionComplete,
          zeroRef,
          cacheEvicted,
          deadDirs,
          tmpFilesRemoved: tmpFiles.removed,
          tmpFilesSkipped: tmpFiles.skipped,
          freedBytes: zeroRef.freedBytes + cacheEvicted.freedBytes + deadDirs.freedBytes + tmpFiles.freedBytes,
        };
        log.info('storage cleanup done', {
          zeroRefDeleted: zeroRef.deleted,
          zeroRefSkipped: zeroRef.skipped,
          cacheEvicted: cacheEvicted.deleted,
          deadDirsRemoved: deadDirs.removed,
          tmpFilesRemoved: tmpFiles.removed,
          freedBytes: result.freedBytes,
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error('storage cleanup failed', { error: message });
        throwIpcError('INTERNAL', `storage cleanup failed: ${message}`);
      }
    },

  };
}

export async function scanZeroRef(
  params: { live: Set<string>; bufferMs?: number },
  db?: LedgerDb,
): Promise<ZeroRefScan> {
  const cutoff = Date.now() - (params.bufferMs ?? 72 * 60 * 60 * 1000);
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

export async function scanCache(
  params: { live: Set<string>; limitBytes?: number; integration?: string },
  db?: LedgerDb,
): Promise<CacheScan> {
  const limitBytes = params.limitBytes ?? 512 * 1024 * 1024;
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
