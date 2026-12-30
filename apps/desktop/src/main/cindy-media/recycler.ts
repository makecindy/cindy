import { removeMediaCandidates } from './storageMaintenanceCore.js';
import { createLogger } from '../logger';
import { isStagedBlobHashRetained, withBlobDeleteExclusive } from './blobIngestGate.js';
import * as blobStore from './blobStore.desktop';
import * as ledger from './ledger';
import { assertActiveOutboxWriterFence, filterOutboxCandidates, getEnrolledOutboxRootAssertion } from './outboxProtection.js';
import type { LedgerDb } from './ledger';
import { reconcileBlobs, type ReconcileReport } from './storageReadCore';
export type { ReconcileReport } from './storageReadCore';

const log = createLogger('cindy-media-recycler');

export async function recycleClientWallpapers(keepUrls: string[], ext: '.webp' | '.mp4', assertWritable?: () => void): Promise<void> {
  const keep = new Set(keepUrls.map((url) => blobStore.parseClientWallpaperUrl(url)?.hash).filter(Boolean));
  const { entries } = await blobStore.listBlobFiles('client-wallpaper');
  for (const entry of entries) {
    if (entry.ext === ext && !keep.has(entry.hash))
      await blobStore.deleteBlobFile(entry.hash, entry.ext, 'client-wallpaper', assertWritable);
  }
  assertWritable?.();
  await blobStore.cleanupTmpFiles(TMP_FILE_MAX_AGE_MS, 'client-wallpaper', assertWritable);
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

export { scanZeroRef } from './storageMaintenanceCore.js';

export interface DeleteResult {
  deleted: number;
  freedBytes: number;
  skipped: number;
}

export async function deleteZeroRefBlobs(
  params: { hashes: string[]; live: Set<string>; bufferMs?: number; assertStillValid?: () => void },
  db?: LedgerDb,
): Promise<DeleteResult> {
  const cutoff = Date.now() - (params.bufferMs ?? ZERO_REF_BUFFER_MS);
  return deleteZeroRefBefore(params.hashes, params.live, cutoff, db, params.assertStillValid);
}

export async function recycleRolledBackBlob(hash: string, db: LedgerDb): Promise<void> {
  await deleteZeroRefBefore([hash], new Set(), Date.now() + 1, db);
}

async function deleteZeroRefBefore(
  hashes: string[], live: Set<string>, cutoff: number, db?: LedgerDb, assertStillValid?: () => void,
): Promise<DeleteResult> {
  const assertEnrolled = getEnrolledOutboxRootAssertion(db);
  let activeHash: string | undefined;
  return removeMediaCandidates({
    records: ledger, database: db,
    withUnprotected: (items, consume) => filterOutboxCandidates(
      items,
      (hash) => withBlobDeleteExclusive(async () => {
        activeHash = hash;
        try {
          await consume(hash);
        } finally {
          activeHash = undefined;
        }
      }),
      assertEnrolled,
    ),
    deleteFile: (hash, ext, check) => blobStore.deleteBlobFile(hash, ext, 'blobs', () => {
      check();
      assertEnrolled?.(blobStore.getBlobsRoot());
    }, true),
  }, hashes, live, { cutoff }, () => {
    assertStillValid?.();
    assertActiveOutboxWriterFence();
    if (activeHash && isStagedBlobHashRetained(activeHash)) {
      throw new Error('Media is staged for commit');
    }
  });
}

export interface CacheScan {
  totalBytes: number;
  count: number;
  limitBytes: number;
  excessBytes: number;
  evictable: Array<{ hash: string; ext: string; bytes: number }>;
}

export { scanCache } from './storageMaintenanceCore.js';

export async function evictCacheBlobs(
  params: { hashes: string[]; live: Set<string>; integration?: string; assertStillValid?: () => void },
  db?: LedgerDb,
): Promise<DeleteResult> {
  const assertEnrolled = getEnrolledOutboxRootAssertion(db);
  let activeHash: string | undefined;
  return removeMediaCandidates({
    records: ledger, database: db,
    withUnprotected: (items, consume) => filterOutboxCandidates(
      items,
      (hash) => withBlobDeleteExclusive(async () => {
        activeHash = hash;
        try {
          await consume(hash);
        } finally {
          activeHash = undefined;
        }
      }),
      assertEnrolled,
    ),
    deleteFile: (hash, ext, check) => blobStore.deleteBlobFile(hash, ext, 'blobs', () => {
      check();
      assertEnrolled?.(blobStore.getBlobsRoot());
    }, true),
  }, params.hashes, params.live, { integration: params.integration }, () => {
    params.assertStillValid?.();
    assertActiveOutboxWriterFence();
    if (activeHash && isStagedBlobHashRetained(activeHash)) {
      throw new Error('Media is staged for commit');
    }
  });
}

export function reconcile(db?: LedgerDb): Promise<ReconcileReport> {
  return reconcileBlobs(blobStore, db);
}
