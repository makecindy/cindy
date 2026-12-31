import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { withMaintenanceAnchor } from '../../../desktop/src/main/utils/maintenanceDirectory.js';
import { readToLength } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { createWallpaperAssets, type WallpaperAssetPorts } from '../../../desktop/src/main/wallpaperAssetCore.js';
import { createCompanionWallpaperCommands, withProfileWallpaperLock } from '../../../desktop/src/main/companionWallpaperCommandsCore.js';
import { createChatAttachmentStageHandler, type ChatAttachmentStageDeps } from '../../../desktop/src/main/chatAttachmentStage.js';
import { cleanupStagedAttachments, stagePinnedAttachment } from '../../../desktop/src/main/cindy-media/stagedAttachmentCore.js';
import { clearPinnedOwnerChatAttachments } from '../../../desktop/src/main/cindy-media/fixedDirectoryClearCore.js';
import { createDraftProtection, createStorageMaintenance, removeMediaCandidates, scanCache, scanZeroRef } from '../../../desktop/src/main/cindy-media/storageMaintenanceCore.js';
import { chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { createChatAttachments } from '../../../desktop/src/main/cindy-media/chatAttachmentsCore.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import * as records from '../../../desktop/src/main/cindy-media/ledger.js';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import type { LedgerDb } from '../../../desktop/src/main/cindy-media/ledger.js';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';

type Check = () => void;
type MaintenancePorts = Parameters<typeof createStorageMaintenance>[0];
interface MediaRequest {
  check: Check;
  owner: string;
  profile: string;
  database: LedgerDb;
  wallpaper: WallpaperAssetPorts;
  companion: Omit<Parameters<typeof createCompanionWallpaperCommands>[0], 'lock'>;
  clearGlobalWallpaper(check: Check): Promise<void>;
  clearCustomSelectionUnlessPlaylistActive(check: Check): Promise<void>;
  appearance(): unknown;
  progress: Parameters<ReturnType<typeof createWallpaperAssets>['ensureWallpaperAsset']>[2];
  source: Pick<ChatAttachmentStageDeps, 'isPathAllowed' | 'openSource' | 'stat' | 'realpath'>;
  openGrantedImage(path: string): Promise<FileHandle>;
  canDiscard(file: string): boolean;
  ownsSession(session: string): boolean;
  reportDraft(urls: unknown): void;
  maintenance(check: Check): Omit<MaintenancePorts, 'database' | 'recycler'>;
  captureProtection(): Promise<{ complete: boolean; hashes: ReadonlySet<string>; assertCurrent: Check }>;
}

export { createDraftProtection };
export function createMediaMaintenanceBindings(capture: (ctx: HostIpcHandlerContext) => MediaRequest) {
  const assetsByPorts = new WeakMap<WallpaperAssetPorts, ReturnType<typeof createWallpaperAssets>>();
  const bindings: Record<string, HostIpcBinding> = {};
  function bind(key: string, run: (scope: MediaRequest, args: readonly unknown[], check: Check, physical: string) => Promise<unknown> | unknown) {
    bindings[key] = async (args, ctx) => {
      const scope = capture(ctx);
      scope.check();
      const pin = pinDirectory(scope.profile, scope.profile, { allowChildChanges: true });
      const check = () => {
        ctx.signal.throwIfAborted();
        scope.check();
        const current = pinDirectory(scope.profile, scope.profile, { allowChildChanges: true });
        try {
          if (current.stat.dev !== pin.stat.dev || current.stat.ino !== pin.stat.ino) throw new Error('Media profile changed');
        } finally { current.close(); }
      };
      try {
        check();
        ctx.registerReplyCheck?.(() => { try { check(); return true; } catch { return false; } });
        const result = await withMaintenanceAnchor(pin.path, scope.profile, () => run(scope, args, check, pin.path));
        check();
        return result;
      } finally { pin.close(); }
    };
  }
  for (const kind of ['image', 'video'] as const) {
    bind('appearance-settings:ensure-wallpaper-' + kind, (s, [id], check) => {
      const { wallpaper, profile } = s;
      const assets = assetsByPorts.get(wallpaper) ?? createWallpaperAssets({ ...wallpaper,
        publish: (bytes, kind, ext, guard) => withProfileWallpaperLock(profile, () => wallpaper.publish(bytes, kind, ext, guard), guard),
      });
      assetsByPorts.set(s.wallpaper, assets);
      return assets.ensureWallpaperAsset(id, kind, s.progress, check);
    });
  }
  bind('appearance-settings:remove-wallpaper', (s, _args, check, physical) => withProfileWallpaperLock(physical, async () => {
    await s.clearGlobalWallpaper(check);
    check();
    await s.clearCustomSelectionUnlessPlaylistActive(check);
    check();
    await s.companion.recycle(check);
    check();
    return s.appearance();
  }, check));
  for (const action of ['reset', 'set-patch', 'delete-entry', 'remove-wallpaper'] as const) {
    bind('companion-wallpapers:' + action, async (s, [key, raw], check, physical) => {
      const map = await createCompanionWallpaperCommands({ ...s.companion, lock: (work, guard) => withProfileWallpaperLock(physical, work, guard) })(action, key, raw, check);
      return action === 'delete-entry' ? undefined : map;
    });
  }
  bind('chat-attachment:stage', (s, [raw], check) => createChatAttachmentStageHandler({
    ...s.source, capture: () => check, stageCopy: input => stagePinnedAttachment(s.profile,
      chatAttachmentOwnerCacheRoot(s.profile, s.owner), path.basename(input.suggestedName), input),
  })(raw as Parameters<ReturnType<typeof createChatAttachmentStageHandler>>[0]));
  bind('chat-attachment:cleanup', (s, [paths], check) => Array.isArray(paths) && cleanupStagedAttachments(s.profile,
    chatAttachmentOwnerCacheRoot(s.profile, s.owner), paths, file => { check(); return s.canDiscard(file); }));
  bind('cindy-media:chat-attachments-clear', async (s, _args, check) => {
    await clearPinnedOwnerChatAttachments(s.profile, s.owner, check);
    return { cleared: true };
  });
  for (const kind of ['from-path', 'from-buffer'] as const) {
    bind('image-cache:' + kind, async (s, [raw], check) => {
      const image = createChatAttachments({ blobStore: createBlobStore({ pinnedMaintenance: true, getUserDataDir: () => s.profile }) });
      const input = raw as { buffer: Uint8Array; mimeType: string; sourcePath: string; originalName?: string };
      if (kind === 'from-buffer') return image.ingestChatImageBuffer({ buffer: input.buffer, mimeType: input.mimeType, assertStillValid: check }, s.database);
      return image.ingestChatImageFromPath({ sourcePath: input.sourcePath, originalName: input.originalName, assertStillValid: check,
        readAuthorized: async () => {
          const handle = await s.openGrantedImage(input.sourcePath);
          try {
            check();
            const stat = await handle.stat({ bigint: true });
            if (!stat.isFile() || stat.size > 100n * 1024n * 1024n) throw new Error('Invalid media source');
            const bytes = await readToLength(handle, Number(stat.size));
            if (BigInt(bytes.length) !== stat.size || (await handle.stat({ bigint: true })).ctimeNs !== stat.ctimeNs) throw new Error('Media source changed');
            return bytes;
          } finally { await handle.close(); }
        } }, s.database);
    });
  }
  bind('image-cache:cleanup-session', (s, [session], check) => {
    if (typeof session !== 'string' || !s.ownsSession(session)) throw new Error('Unknown session');
    return createImageCacheStore(() => s.profile).removeSession(session, () => { check(); if (!s.ownsSession(session)) throw new Error('Unknown session'); });
  });
  bind('image-cache:cleanup-files', async (s, [urls], check) => {
    const image = createImageCacheStore(() => s.profile);
    if (!Array.isArray(urls)) return;
    for (const url of urls) {
      check();
      const session = image.parseSessionImageUrl(url)?.sessionId;
      if (!session) continue;
      if (s.ownsSession(session)) await image.removeFile(url, () => { check(); if (!s.ownsSession(session)) throw new Error('Unknown session'); });
    }
  });
  bind('cindy-media:report-draft-urls', (s, [urls]) => s.reportDraft(urls));
  for (const action of ['scan', 'cleanup'] as const) {
    bind('cindy-media:storage-' + action, (s, [raw], check, physical) => {
      const base = s.maintenance(check);
      const store = createBlobStore({ pinnedMaintenance: true, getUserDataDir: () => s.profile });
      const lock = createMediaPublicationLock(() => physical);
      let checkProtection: Check = check;
      const remove = async (hashes: string[], live: Set<string>, mode: { cutoff: number } | { integration?: string }, owner?: Check) => {
        const snapshot = await s.captureProtection().catch(() => null);
        if (!snapshot) { check(); return { deleted: 0, freedBytes: 0, skipped: hashes.length }; }
        const verify = () => { checkProtection(); snapshot.assertCurrent(); owner?.(); };
        return removeMediaCandidates({ database: s.database, records,
          withUnprotected: async (items, consume) => {
            if (!snapshot.complete) return items.length;
            return lock.withRootLock(async () => {
              verify();
              let skipped = 0;
              for (const hash of items) {
                verify();
                if (snapshot.hashes.has(hash)) skipped++;
                else await consume(hash);
              }
              return skipped;
            });
          },
          deleteFile: (hash, ext, guard) => store.deleteBlobFile(hash, ext, 'blobs', guard),
        }, hashes, live, mode, verify);
      };
      const maintenance = createStorageMaintenance({ ...base, protection: async urls => {
        try {
          const saved = await base.protection(urls);
          const snapshot = await s.captureProtection();
          check();
          if (snapshot.complete) snapshot.assertCurrent();
          checkProtection = () => { check(); snapshot.assertCurrent(); saved.assertCurrent?.(); };
          return { assertCurrent: checkProtection, complete: saved.complete && snapshot.complete, live: new Set([...saved.live, ...snapshot.hashes]) };
        } catch { check(); return { complete: false, live: new Set<string>() }; }
      }, database: () => s.database, recycler: {
        TMP_FILE_MAX_AGE_MS: 86400000, scanCache, scanZeroRef,
        deleteZeroRefBlobs: params => remove(params.hashes, params.live, { cutoff: Date.now() - 72 * 3600000 }),
        evictCacheBlobs: params => remove(params.hashes, params.live, { integration: params.integration }, params.assertStillValid),
      } });
      return maintenance[action](raw as Parameters<typeof maintenance.cleanup>[0]);
    });
  }
  return bindings;
}
