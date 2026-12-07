import type { createBlobStore } from './blobStore.js';
import type { FixedDirectoryStats } from './fixedDirectory.js';
import * as ledger from './ledger.js';
import * as legacyDeadDirs from './legacyDeadDirs.js';
import { REMOTE_MEDIA_INTEGRATION } from '../device-link/persistentImageCacheCore.js';

export interface StorageStatsResult {
  success: boolean;
  error?: string;
  blobs: ledger.MediaStorageStats;
  remoteMedia?: FixedDirectoryStats;
  legacy: { bytes: number; fileCount: number };
  fixedCaches: {
    legacyImages: FixedDirectoryStats;
    chatAttachments: FixedDirectoryStats;
  };
  deadDirs: legacyDeadDirs.DeadDirStatus[];
}

export interface StorageReconcileResult {
  success: boolean;
  error?: string;
  orphanCount: number;
  orphanBytes: number;
  orphanScanIncomplete?: boolean;
  missingCount: number;
  strayCount: number;
  tmpFileCount: number;
  /** 前若干条样例路径/指纹,给人看的线索(全量进日志)。 */
  orphanSamples: string[];
  missingSamples: string[];
}

const EMPTY_DIRECTORY = { bytes: 0, fileCount: 0 };

export async function readStorageStats(deps: {
  db: ledger.LedgerDb;
  legacyRootDir: string;
  getLegacyImagesDirStats?: () => Promise<FixedDirectoryStats>;
  getChatAttachmentsDirStats?: () => Promise<FixedDirectoryStats>;
}): Promise<StorageStatsResult> {
  const [blobs, deadDirs, legacyImages, chatAttachments, remoteMedia] = await Promise.all([
    ledger.getStorageStats(deps.db),
    legacyDeadDirs.scanDeadDirs(deps.legacyRootDir),
    deps.getLegacyImagesDirStats?.() ?? EMPTY_DIRECTORY,
    deps.getChatAttachmentsDirStats?.() ?? EMPTY_DIRECTORY,
    ledger.listCacheBlobsByLru(deps.db, REMOTE_MEDIA_INTEGRATION),
  ]);
  return {
    success: true,
    blobs,
    remoteMedia: { bytes: remoteMedia.reduce((sum, row) => sum + row.bytes, 0), fileCount: remoteMedia.length },
    legacy: EMPTY_DIRECTORY,
    fixedCaches: { legacyImages, chatAttachments },
    deadDirs,
  };
}

export function summarizeReconciliation(
  report: ReconcileReport,
  sampleName?: (orphan: ReconcileReport['orphanFiles'][number]) => string,
): StorageReconcileResult {
  return {
    success: true,
    orphanCount: report.orphanFiles.length,
    orphanBytes: report.orphanFiles.reduce((sum, orphan) => sum + orphan.bytes, 0),
    missingCount: report.missingFiles.length,
    strayCount: report.strayPaths.length,
    tmpFileCount: report.tmpFileCount,
    orphanSamples: sampleName ? report.orphanFiles.slice(0, 5).map(sampleName) : [],
    missingSamples: report.missingFiles.slice(0, 5).map(record => record.hash + record.ext),
  };
}

export interface ReconcileReport {
  /** 盘上有、账上无(孤魂文件)。刚写入未记账的在途件按 mtime 1h 内豁免。 */
  orphanFiles: Array<{ absPath: string; bytes: number; hardlinked?: true }>;
  /** 账上有、盘上无(坏账:引用它的消息会缺图)。 */
  missingFiles: Array<{ hash: string; ext: string; bytes: number }>;
  /** 命名不合内容寻址形状的文件/目录。 */
  strayPaths: string[];
  /** 写入崩溃残留的 .tmp-* 文件数。 */
  tmpFileCount: number;
}

/** 在途写入豁免窗口:writeBlob 与 recordBlob 之间的新文件不算孤魂。 */
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

/** 字节仓 × 账本全量互 diff。任何结论都不动数据(账本是命脉,回收必须保守)。 */
export async function reconcileBlobs(
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'listBlobFiles'>,
  db?: ledger.LedgerDb,
): Promise<ReconcileReport> {
  const [listing, records] = await Promise.all([
    blobStore.listBlobFiles(),
    ledger.listAllBlobRecords(db),
  ]);
  const onDisk = new Map(listing.entries.map((e) => [`${e.hash}${e.ext}`, e]));
  const inLedger = new Map(records.map((r) => [`${r.hash}${r.ext}`, r]));
  const now = Date.now();
  const report: ReconcileReport = {
    orphanFiles: [],
    missingFiles: [],
    strayPaths: listing.strayPaths,
    tmpFileCount: listing.tmpFiles.length,
  };
  for (const [key, entry] of onDisk) {
    if (inLedger.has(key)) continue;
    if (now - entry.mtimeMs < ORPHAN_MIN_AGE_MS) continue;
    report.orphanFiles.push({ absPath: entry.absPath, bytes: entry.bytes,
      ...(entry.hardlinked && { hardlinked: true }) });
  }
  for (const [key, record] of inLedger) {
    if (onDisk.has(key)) continue;
    report.missingFiles.push(record);
  }
  return report;
}
