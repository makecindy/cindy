import { findClaudeSessionJsonl } from '@cindy/maker-core';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { getProfileFixedDirectoryStats, type FixedDirectoryStats } from '../../../desktop/src/main/cindy-media/fixedDirectory.js';
import { chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { legacyMediaRoot, type DeadDirStatus } from '../../../desktop/src/main/cindy-media/legacyDeadDirs.js';
import type { LedgerDb } from '../../../desktop/src/main/cindy-media/ledger.js';
import { legacyImageCacheRoot } from '../../../desktop/src/main/imageCacheStore.js';
import {
  readEngineSessionUsage,
  type EngineSessionUsageResult,
  type EngineSessionUsageRow,
} from '../../../desktop/src/main/cindy-media/engineSessionUsageCore.js';
import {
  readStorageStats,
  type StorageStatsResult, type StorageReconcileResult,
} from '../../../desktop/src/main/cindy-media/storageReadCore.js';
import { legacyCodexAccountHome } from '../../../desktop/src/main/maker-host/codex-account-path.js';
import { defaultClaudeConfigDirCandidates } from '../../../desktop/src/main/maker-orchestration/claudeTranscriptAnchors.js';
import { readBoundClaudeConfigDir } from '../../../desktop/src/main/subscription-accounts/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readOwnerCachedImage } from '../../../desktop/src/main/cindy-media/ownerCachedImage.js';
import { createHostCodexThreadStorage } from '../agent/codex-thread-storage.js';
import { reconcileHostMedia } from '../media-reconciliation.js';
import { ownerDatabasePath } from '../profile-path.mjs';
import { MediaDirectoryChangedError } from '../../../desktop/src/main/cindy-media/mediaDirectory.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

export interface CindyMediaDeps {
  getUserDataDir(): string;
  isOwnerCurrent?(stamp: HostIpcHandlerContext['owner']): boolean;
  isOwnerBoundaryPending?(): boolean;
}

const DIRECTORY_FIELDS = { bytes: 'required', fileCount: 'required' } as const satisfies ResultFields<FixedDirectoryStats>;

export const CINDY_MEDIA_RESULT_FIELDS = {
  'cindy-media:engine-session-usage': {
    result: {
      success: 'required', error: 'optional', totalBytes: 'required', reclaimableBytes: 'required',
      sharedOrAmbiguousBytes: 'required', totalFiles: 'required', sessionCount: 'required',
      backups: 'required', sessions: 'required',
    } satisfies ResultFields<EngineSessionUsageResult>,
    'result.backups': DIRECTORY_FIELDS,
    'result.sessions[]': {
      sessionId: 'required', title: 'required', agentKind: 'required', status: 'required',
      lastActivityAt: 'required', bytes: 'required', fileCount: 'required', hasSharedFiles: 'required',
    } satisfies ResultFields<EngineSessionUsageRow>,
  },
  'image-cache:read-base64': { result: { base64: 'required', mimeType: 'required' } },
  'cindy-media:storage-reconcile': {
    result: {
      success: 'required', error: 'optional', orphanCount: 'required', orphanBytes: 'required',
      orphanScanIncomplete: 'optional',
      missingCount: 'required', strayCount: 'required', tmpFileCount: 'required',
      orphanSamples: 'required', missingSamples: 'required',
    } satisfies ResultFields<StorageReconcileResult>,
  },
  'cindy-media:storage-stats': {
    result: {
      success: 'required', error: 'optional', blobs: 'required', remoteMedia: 'optional',
      legacy: 'required', fixedCaches: 'required', deadDirs: 'required',
    } satisfies ResultFields<StorageStatsResult>,
    'result.blobs': {
      totalCount: 'required', totalBytes: 'required', cacheCount: 'required', cacheBytes: 'required',
    } satisfies ResultFields<StorageStatsResult['blobs']>,
    'result.remoteMedia': DIRECTORY_FIELDS,
    'result.legacy': DIRECTORY_FIELDS,
    'result.fixedCaches': {
      legacyImages: 'required', chatAttachments: 'required',
    } satisfies ResultFields<StorageStatsResult['fixedCaches']>,
    'result.fixedCaches.legacyImages': DIRECTORY_FIELDS,
    'result.fixedCaches.chatAttachments': DIRECTORY_FIELDS,
    'result.deadDirs[]': {
      name: 'required', exists: 'required', bytes: 'required', fileCount: 'required',
      newestMtimeMs: 'required', eligible: 'required',
    } satisfies ResultFields<DeadDirStatus>,
  },
} as const satisfies HostIpcResultFields;

export function cindyMediaIpcBindings(deps: CindyMediaDeps): Record<string, HostIpcBinding> {
  const isOwnerCurrent = deps.isOwnerCurrent ?? (stamp => {
    const current = getActiveDataOwnerPushStamp();
    return stamp.dataOwnerId === current.dataOwnerId && stamp.ownerGeneration === current.ownerGeneration;
  });
  const isOwnerBoundaryPending = deps.isOwnerBoundaryPending ?? isAppSessionBoundaryPending;

  return {
    'cindy-media:engine-session-usage': (_args, ctx) => withOwnerMediaRead(ctx, (_db, ownerId, check, client) => {
      const profileDir = deps.getUserDataDir();
      let codexStorage: ReturnType<typeof createHostCodexThreadStorage> | null = null;
      const getCodexStorage = () => {
        if (!codexStorage) {
          codexStorage = createHostCodexThreadStorage({
            profileDir,
            accounts: { codexAccountHome: (providerId) => legacyCodexAccountHome(profileDir, ownerId, providerId) },
            check,
          });
        }
        return codexStorage;
      };
      return readEngineSessionUsage({
        db: client,
        userDataDir: profileDir,
        ownerId,
        dbFilePath: ownerDatabasePath(profileDir, ownerId),
        findClaudeSessionJsonl,
        defaultClaudeConfigDirCandidates,
        readBoundClaudeConfigDir,
        locateCodexRolloutPath: async (threadId) => {
          try {
            const storage = await getCodexStorage().readCodexThreadStorageReadOnly(threadId);
            check();
            return storage?.rolloutPath ?? null;
          } catch {
            check();
            return null;
          }
        },
        assertCurrent: check,
      });
    }),
    'image-cache:read-base64': ([input], ctx) => withOwnerMediaRead(ctx, (db, _owner, check) =>
      readOwnerCachedImage(db, deps.getUserDataDir(), (input as { url: string }).url, check)),
    'cindy-media:storage-stats': (_args, ctx) => withOwnerMediaRead(ctx, (db, ownerId) => {
      const profileDir = deps.getUserDataDir();
      return readStorageStats({
        db,
        legacyRootDir: legacyMediaRoot(profileDir),
        getLegacyImagesDirStats: () => getProfileFixedDirectoryStats(profileDir, legacyImageCacheRoot(profileDir)),
        getChatAttachmentsDirStats: () => getProfileFixedDirectoryStats(profileDir, chatAttachmentOwnerCacheRoot(profileDir, ownerId)),
      });
    }),
    'cindy-media:storage-reconcile': (_args, ctx) => withOwnerMediaRead(ctx, (db, ownerId) =>
      reconcileHostMedia(deps.getUserDataDir(), ownerId, db)),
  };

  async function withOwnerMediaRead<T>(
    ctx: HostIpcHandlerContext,
    read: (db: LedgerDb, ownerId: string, check: () => void, client: DbClient) => Promise<T>,
  ): Promise<T> {
    const { dataOwnerId } = ctx.owner;
    const snapshot = getCurrentDbClientSnapshot();
    assertCurrent();
    if (!snapshot) throwIpcError('PRECONDITION_FAILED', 'Media storage is not ready');
    if (!dataOwnerId || snapshot.userId !== dataOwnerId) {
      throwIpcError('OWNER_CHANGED', 'Media storage belongs to an inactive account');
    }

    try {
      return await read(snapshot.client.drizzle, dataOwnerId, assertCurrent, snapshot.client);
    } catch (error) {
      if (error instanceof MediaDirectoryChangedError || (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throwIpcError('PRECONDITION_FAILED', 'Media directory changed during inspection');
      }
      throw error;
    } finally {
      assertCurrent();
    }

    function assertCurrent() {
      ctx.signal.throwIfAborted();
      if (!isOwnerCurrent(ctx.owner) || isOwnerBoundaryPending() || getCurrentDbClientSnapshot() !== snapshot) {
        throwIpcError('OWNER_CHANGED', 'The active media owner changed');
      }
    }
  }
}
