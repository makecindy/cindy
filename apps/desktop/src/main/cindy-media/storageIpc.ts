import { app } from 'electron';
import { createLogger } from '../logger';
import { throwIpcError } from '../utils/ipcValidate';
import * as blobStore from './blobStore.desktop';
import * as ledger from './ledger';
import * as recycler from './recycler';
import * as legacyDeadDirs from './legacyDeadDirs';
import type { FixedDirectoryStats } from './fixedDirectory';
import type { LiveHashSources } from './recycler';
import { readStorageStats, summarizeReconciliation, type StorageStatsResult, type StorageReconcileResult } from './storageReadCore';
export type { StorageStatsResult, StorageReconcileResult } from './storageReadCore';
import { getDbClient } from '../localDb/client/current';
import { beginRemoteMediaCacheCleanup, captureRemoteMediaOwner, REMOTE_MEDIA_INTEGRATION } from '../device-link/remoteMediaPersistentCache';

const log = createLogger('cindy-media-storage-ipc');

export interface StorageIpcDeps {
  getQueueScanTexts: () => string[];
  loadSnapshotPayloads: () => Promise<string[]>;
  getRegisteredDraftUrls?: () => string[];
  db?: ledger.LedgerDb;
  legacyRootDir?: string;
  openLegacyImagesDir?: () => Promise<boolean>;
  clearLegacyImagesDir?: () => Promise<void>;
  openChatAttachmentsDir?: () => Promise<boolean>;
  clearChatAttachmentsDir?: () => Promise<void>;
  getLegacyImagesDirStats?: () => Promise<FixedDirectoryStats>;
  getChatAttachmentsDirStats?: () => Promise<FixedDirectoryStats>;
  clearRemoteMediaMemory?: () => void;
}

export interface StorageScanParams {
  scope?: 'remote-media';
  draftUrls: string[];
}

export interface StorageScanResult {
  success: boolean;
  error?: string;
  protectionComplete?: boolean;
  zeroRef: recycler.ZeroRefScan;
  cache: recycler.CacheScan;
  tmpFileCount: number;
  deadDirs: legacyDeadDirs.DeadDirStatus[];
}

export interface StorageCleanupParams {
  scope?: 'remote-media';
  draftUrls: string[];
  zeroRefHashes: string[];
  evictCacheHashes: string[];
  deadDirNames: string[];
  cleanTmpFiles: boolean;
}

export interface StorageCleanupResult {
  protectionComplete?: boolean;
  zeroRef: recycler.DeleteResult;
  cacheEvicted: recycler.DeleteResult;
  deadDirs: legacyDeadDirs.DeadDirCleanResult;
  tmpFilesRemoved: number;
  tmpFilesSkipped: number;
  freedBytes: number;
}

const EMPTY_STATS: ledger.MediaStorageStats = {
  totalCount: 0,
  totalBytes: 0,
  cacheCount: 0,
  cacheBytes: 0,
};

const EMPTY_ZERO_REF: recycler.ZeroRefScan = { count: 0, bytes: 0, hashes: [], protectedCount: 0 };

const EMPTY_CACHE: recycler.CacheScan = {
  totalBytes: 0,
  count: 0,
  limitBytes: recycler.CACHE_LIMIT_BYTES,
  excessBytes: 0,
  evictable: [],
};

interface LiveProtection {
  live: Set<string>;
  complete: boolean;
}

function emptyDeletes(count: number): recycler.DeleteResult {
  return { deleted: 0, freedBytes: 0, skipped: count };
}

async function collectLive(deps: StorageIpcDeps, draftUrls: string[]): Promise<LiveProtection> {
  let registered: string[] = [];
  let complete = true;
  try {
    registered = deps.getRegisteredDraftUrls?.() ?? [];
  } catch (err) {
    complete = false;
    log.warn('draft protection unavailable; media deletion is withheld', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const sources: LiveHashSources = {
    draftUrls: [...draftUrls, ...registered],
    inMemoryQueueTexts: deps.getQueueScanTexts,
    snapshotPayloads: deps.loadSnapshotPayloads,
  };
  return { live: await recycler.collectLiveHashes(sources), complete };
}

export function createStorageIpcHandlers(deps: StorageIpcDeps) {
  const legacyRoot = () => deps.legacyRootDir ?? legacyDeadDirs.legacyMediaRoot(app.getPath('userData'));
  return {
    async openLegacyImagesDir(): Promise<{ opened: boolean }> {
      if (!deps.openLegacyImagesDir) {
        throwIpcError('INTERNAL', 'legacy image directory opener is unavailable');
      }
      try {
        return { opened: await deps.openLegacyImagesDir() };
      } catch (err) {
        log.warn('open legacy image directory failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to open legacy image directory');
      }
    },

    async clearLegacyImagesDir(): Promise<void> {
      if (!deps.clearLegacyImagesDir) {
        throwIpcError('INTERNAL', 'legacy image directory cleaner is unavailable');
      }
      try {
        await deps.clearLegacyImagesDir();
      } catch (err) {
        log.warn('clear legacy image directory failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to clear legacy image directory');
      }
    },

    async openChatAttachmentsDir(): Promise<{ opened: boolean }> {
      if (!deps.openChatAttachmentsDir) {
        throwIpcError('INTERNAL', 'chat attachment directory opener is unavailable');
      }
      try {
        return { opened: await deps.openChatAttachmentsDir() };
      } catch (err) {
        log.warn('open chat attachment directory failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to open chat attachment directory');
      }
    },

    async clearChatAttachmentsDir(): Promise<void> {
      if (!deps.clearChatAttachmentsDir) {
        throwIpcError('INTERNAL', 'chat attachment directory cleaner is unavailable');
      }
      try {
        await deps.clearChatAttachmentsDir();
      } catch (err) {
        log.warn('clear chat attachment directory failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to clear chat attachment directory');
      }
    },

    async stats(): Promise<StorageStatsResult> {
      try {
        return await readStorageStats({
          db: deps.db ?? getDbClient().drizzle,
          legacyRootDir: legacyRoot(),
          getLegacyImagesDirStats: deps.getLegacyImagesDirStats,
          getChatAttachmentsDirStats: deps.getChatAttachmentsDirStats,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('storage stats failed', { error: message });
        return {
          success: false,
          error: 'storage statistics unavailable',
          blobs: EMPTY_STATS,
          legacy: { bytes: 0, fileCount: 0 },
          fixedCaches: {
            legacyImages: { bytes: 0, fileCount: 0 },
            chatAttachments: { bytes: 0, fileCount: 0 },
          },
          deadDirs: [],
        };
      }
    },

    async scan(params: StorageScanParams): Promise<StorageScanResult> {
      try {
        if (params?.scope === 'remote-media') {
          const assertCurrent = captureRemoteMediaOwner();
          const db = deps.db ?? getDbClient().drizzle;
          const { live, complete } = await collectLive(deps, params.draftUrls ?? []);
          assertCurrent();
          const cache = await recycler.scanCache({ live, limitBytes: 0, integration: REMOTE_MEDIA_INTEGRATION }, db);
          assertCurrent();
          return { success: true, protectionComplete: complete, zeroRef: EMPTY_ZERO_REF, cache, tmpFileCount: 0, deadDirs: [] };
        }
        const { live, complete } = await collectLive(deps, params?.draftUrls ?? []);
        const [zeroRef, cache, staleTmp, deadDirs] = await Promise.all([
          recycler.scanZeroRef({ live }, deps.db),
          recycler.scanCache({ live }, deps.db),
          blobStore.listStaleTmpFiles(recycler.TMP_FILE_MAX_AGE_MS),
          legacyDeadDirs.scanDeadDirs(legacyRoot()),
        ]);
        const zeroRefSet = new Set(zeroRef.hashes);
        const cacheDeduped: recycler.CacheScan = {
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
          const db = deps.db ?? getDbClient().drizzle;
          const finishCleanup = beginRemoteMediaCacheCleanup();
          try {
            deps.clearRemoteMediaMemory?.();
            const { live, complete } = await collectLive(deps, params.draftUrls ?? []);
            assertCurrent();
            const cacheEvicted = complete ? await recycler.evictCacheBlobs({
              hashes: params.evictCacheHashes ?? [], live,
              integration: REMOTE_MEDIA_INTEGRATION, assertStillValid: assertCurrent,
            }, db) : emptyDeletes(params.evictCacheHashes?.length ?? 0);
            assertCurrent();
            return { protectionComplete: complete, zeroRef: { deleted: 0, freedBytes: 0, skipped: 0 }, cacheEvicted,
              deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0, tmpFilesSkipped: 0,
              freedBytes: cacheEvicted.freedBytes };
          } finally {
            finishCleanup();
            deps.clearRemoteMediaMemory?.();
          }
        }
        const { live, complete } = await collectLive(deps, params.draftUrls ?? []);
        const zeroRef = complete ? await recycler.deleteZeroRefBlobs(
          { hashes: params.zeroRefHashes ?? [], live },
          deps.db,
        ) : emptyDeletes(params.zeroRefHashes?.length ?? 0);
        const cacheEvicted = complete ? await recycler.evictCacheBlobs(
          { hashes: params.evictCacheHashes ?? [], live },
          deps.db,
        ) : emptyDeletes(params.evictCacheHashes?.length ?? 0);
        const deadDirs = complete
          ? await legacyDeadDirs.cleanDeadDirs(params.deadDirNames ?? [], legacyRoot())
          : { removed: [], skipped: params.deadDirNames ?? [], freedBytes: 0 };
        const tmpFilesRemoved = complete && params.cleanTmpFiles
          ? await blobStore.cleanupTmpFiles(recycler.TMP_FILE_MAX_AGE_MS)
          : 0;
        const tmpFilesSkipped = !complete && params.cleanTmpFiles
          ? (await blobStore.listStaleTmpFiles(recycler.TMP_FILE_MAX_AGE_MS)).length
          : 0;
        const result: StorageCleanupResult = {
          protectionComplete: complete,
          zeroRef,
          cacheEvicted,
          deadDirs,
          tmpFilesRemoved,
          tmpFilesSkipped,
          freedBytes: zeroRef.freedBytes + cacheEvicted.freedBytes + deadDirs.freedBytes,
        };
        log.info('storage cleanup done', {
          zeroRefDeleted: zeroRef.deleted,
          zeroRefSkipped: zeroRef.skipped,
          cacheEvicted: cacheEvicted.deleted,
          deadDirsRemoved: deadDirs.removed,
          tmpFilesRemoved,
          freedBytes: result.freedBytes,
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error('storage cleanup failed', { error: message });
        throwIpcError('INTERNAL', `storage cleanup failed: ${message}`);
      }
    },

    async reconcile(): Promise<StorageReconcileResult> {
      try {
        const report = await recycler.reconcile(deps.db);
        if (report.orphanFiles.length || report.missingFiles.length || report.strayPaths.length) {
          log.warn('reconcile found inconsistencies', {
            orphans: report.orphanFiles.map((o) => o.absPath),
            missing: report.missingFiles.map((m) => `${m.hash}${m.ext}`),
            stray: report.strayPaths,
          });
        }
        return summarizeReconciliation(report, orphan => orphan.absPath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('reconcile failed', { error: message });
        return {
          success: false,
          error: message,
          orphanCount: 0,
          orphanBytes: 0,
          missingCount: 0,
          strayCount: 0,
          tmpFileCount: 0,
          orphanSamples: [],
          missingSamples: [],
        };
      }
    },
  };
}
