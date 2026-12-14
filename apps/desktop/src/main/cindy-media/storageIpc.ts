import { createStorageMaintenance } from './storageMaintenanceCore.js';
import { app } from 'electron';
import { findClaudeSessionJsonl } from '@cindy/maker-core';
import { createLogger } from '../logger';
import { throwIpcError } from '../utils/ipcValidate';
import * as blobStore from './blobStore.desktop';
import * as ledger from './ledger';
import * as recycler from './recycler';
import * as legacyDeadDirs from './legacyDeadDirs';
import type { FixedDirectoryStats } from './fixedDirectory';
import type { LiveHashSources } from './recycler';
import {
  emptyEngineSessionUsage,
  readEngineSessionUsage,
  type EngineSessionUsageResult,
} from './engineSessionUsageCore';
export type { EngineSessionUsageResult, EngineSessionUsageRow } from './engineSessionUsageCore';
import { readStorageStats, summarizeReconciliation, type StorageStatsResult, type StorageReconcileResult } from './storageReadCore';
export type { StorageStatsResult, StorageReconcileResult } from './storageReadCore';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current';
import { beginRemoteMediaCacheCleanup, captureRemoteMediaOwner } from '../device-link/remoteMediaPersistentCache';
import { readCodexThreadStorageReadOnly } from '../maker-host/codex-thread-storage';
import { defaultClaudeConfigDirCandidates } from '../maker-orchestration/claudeTranscriptAnchors';
import { readBoundClaudeConfigDir } from '../subscription-accounts/store';

const log = createLogger('cindy-media-storage-ipc');

export interface StorageIpcDeps {
  getQueueScanTexts: () => string[];
  loadSnapshotPayloads: () => Promise<string[]>;
  getRegisteredDraftUrls?: () => string[];
  draftRevision?: () => number;
  db?: ledger.LedgerDb;
  legacyRootDir?: string;
  openLegacyImagesDir?: () => Promise<boolean>;
  clearLegacyImagesDir?: () => Promise<void>;
  openChatAttachmentsDir?: () => Promise<boolean>;
  clearChatAttachmentsDir?: () => Promise<void>;
  getLegacyImagesDirStats?: () => Promise<FixedDirectoryStats>;
  getChatAttachmentsDirStats?: () => Promise<FixedDirectoryStats>;
  getCurrentDbPath?: () => string | null;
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

async function collectLive(deps: StorageIpcDeps, draftUrls: string[]): Promise<{ live: Set<string>; complete: boolean; assertCurrent: () => void }> {
  let registered: string[] = [];
  let complete = true;
  const revision = deps.draftRevision?.();
  const assertCurrent = () => {
    if (deps.draftRevision && deps.draftRevision() !== revision) throw new Error('Draft media protection changed');
  };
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
  return { live: await recycler.collectLiveHashes(sources), complete, assertCurrent };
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

    async engineSessionUsage(): Promise<EngineSessionUsageResult> {
      const snapshot = getCurrentDbClientSnapshot();
      const ownerId = getActiveAppSession().dataOwnerId;
      if (!snapshot || !ownerId || snapshot.userId !== ownerId || isAppSessionBoundaryPending()) {
        return emptyEngineSessionUsage('engine session usage unavailable');
      }
      const assertCurrent = () => {
        if (
          isAppSessionBoundaryPending() ||
          getActiveAppSession().dataOwnerId !== ownerId ||
          getCurrentDbClientSnapshot() !== snapshot
        ) {
          throwIpcError('OWNER_CHANGED', 'The active storage owner changed');
        }
      };
      try {
        return await readEngineSessionUsage({
          db: snapshot.client,
          userDataDir: app.getPath('userData'),
          ownerId,
          dbFilePath: deps.getCurrentDbPath?.() ?? null,
          findClaudeSessionJsonl,
          defaultClaudeConfigDirCandidates,
          readBoundClaudeConfigDir,
          locateCodexRolloutPath: async (threadId) => {
            try {
              const storage = await readCodexThreadStorageReadOnly(threadId);
              assertCurrent();
              return storage?.rolloutPath ?? null;
            } catch {
              assertCurrent();
              return null;
            }
          },
          assertCurrent,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('engine session usage scan failed', { error: message });
        return emptyEngineSessionUsage('engine session usage unavailable');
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

    ...createStorageMaintenance({
      database: () => deps.db ?? getDbClient().drizzle,
      protection: urls => collectLive(deps, urls), legacyRoot, recycler, blobStore, legacyDeadDirs, log,
      captureRemoteMediaOwner, beginRemoteMediaCacheCleanup, clearRemoteMediaMemory: deps.clearRemoteMediaMemory,
    }),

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
