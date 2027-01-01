import { cleanupStorageInBatches } from '@/components/settings/storageCleanupBatches';
import { getAllDraftAttachmentUrls } from '@/lib/composerDraftStore';

type MediaStorageScan = Awaited<ReturnType<typeof window.electronAPI.cindyMediaStorage.scan>>;
type MediaStorageScope = 'remote-media';

export function scanMediaStorage(scope?: MediaStorageScope): Promise<MediaStorageScan> {
  return window.electronAPI.cindyMediaStorage.scan({ draftUrls: getAllDraftAttachmentUrls(), ...(scope ? { scope } : {}) });
}

export function isLocalProtectionUnavailable(scan: MediaStorageScan): boolean {
  return scan.protectionComplete === false && window.electronAPI.hostClientMode !== true;
}

export function cleanableMediaBytes(scan: MediaStorageScan): number {
  return scan.zeroRef.bytes +
    scan.cache.evictable.reduce((sum, entry) => sum + entry.bytes, 0) +
    scan.deadDirs.filter((dir) => dir.eligible).reduce((sum, dir) => sum + dir.bytes, 0);
}

export function cleanScannedMedia(scan: MediaStorageScan, isCurrent: () => boolean, scope?: MediaStorageScope) {
  return cleanupStorageInBatches((params) => window.electronAPI.cindyMediaStorage.cleanup(params), {
    ...(scope ? { scope } : {}),
    readDraftUrls: getAllDraftAttachmentUrls,
    isCurrent,
    evictCacheHashes: scan.cache.evictable.map((entry) => entry.hash),
    zeroRefHashes: scope ? [] : scan.zeroRef.hashes,
    deadDirNames: scope ? [] : scan.deadDirs.filter((dir) => dir.eligible).map((dir) => dir.name),
    cleanTmpFiles: !scope && scan.tmpFileCount > 0,
  });
}
