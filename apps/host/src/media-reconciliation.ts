import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { mediaRefs } from '../../desktop/src/main/localDb/schema.js';
import type { LedgerDb } from '../../desktop/src/main/cindy-media/ledger.js';
import { reconcileBlobs, summarizeReconciliation } from '../../desktop/src/main/cindy-media/storageReadCore.js';
import { hostBlobStore } from './media-store.js';
import { ownerDatabasePath } from './profile-path.mjs';
import { isHostLeaseDatabaseName, knownHostLeaseFileState } from './runtime-lock.js';

const OWNER_DB = /^(?:cindy|xdt)-.+\.db$/;
const CANDIDATE_BATCH_SIZE = 256;

function regularFile(file: string): fs.BigIntStats | undefined {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error('Unsafe media ledger path');
  return stat;
}

function revision(stat: fs.BigIntStats | undefined): string {
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '';
}

function listMediaLedgerNames(profileDir: string): Set<string> {
  const names = new Set(fs.readdirSync(profileDir));
  for (const name of names) {
    const base = name.replace(/-(?:wal|shm|journal)$/, '');
    if (name === 'profiles' || (base !== name && OWNER_DB.test(base) && !names.has(base))) {
      throw new Error('Unknown media ledger layout');
    }
  }
  return new Set([...names].filter(name => OWNER_DB.test(name)));
}

function hasWalHeader(file: string, expected: fs.BigIntStats): boolean {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    return stat.isFile() && revision(stat) === revision(expected)
      && fs.readSync(fd, header, 0, header.length, 0) === header.length
      && header.subarray(0, 16).toString('latin1') === 'SQLite format 3\0'
      && header[18] === 2 && header[19] === 2;
  } finally { fs.closeSync(fd); }
}

function readInactiveReferences(file: string, candidates: readonly string[], seen: Set<string>): void {
  // A normal read-only connection can write WAL/SHM even if preflight saw none.
  // SQLite's immutable mode also ignores WAL frames. Only use it when all
  // sidecars are absent, and discard the result if the database changes.
  const uri = pathToFileURL(file);
  uri.searchParams.set('immutable', '1');
  const source = new DatabaseSync(uri, { readOnly: true });
  try {
    for (let offset = 0; offset < candidates.length; offset += CANDIDATE_BATCH_SIZE) {
      const batch = candidates.slice(offset, offset + CANDIDATE_BATCH_SIZE).filter(hash => !seen.has(hash));
      if (!batch.length) continue;
      const values = batch.map(() => '(?)').join(', ');
      const matching = source.prepare(
        `WITH candidates(hash) AS (VALUES ${values})
         SELECT hash FROM candidates
         WHERE EXISTS (SELECT 1 FROM media_blobs WHERE media_blobs.hash = candidates.hash)
            OR EXISTS (SELECT 1 FROM media_refs WHERE media_refs.hash = candidates.hash)`,
      );
      for (const { hash } of matching.iterate(...batch)) {
        if (typeof hash === 'string') seen.add(hash);
      }
    }
  } finally { source.close(); }
}

/** Query other ledgers only to rule out orphan candidates. Never return their rows. */
function knownMediaReferences(profileDir: string, ownerId: string, db: LedgerDb, candidates: Set<string>): Set<string> | null {
  try {
    const currentPath = ownerDatabasePath(profileDir, ownerId);
    const names = listMediaLedgerNames(profileDir);
    if (!names.has(path.basename(currentPath))) return null;
    const seen = new Set<string>();
    const candidateHashes = [...candidates];
    const revisions = new Map<string, string>();
    const record = ({ hash }: { hash: unknown }) => {
      if (typeof hash === 'string' && candidates.has(hash)) seen.add(hash);
    };
    for (const name of names) {
      const file = path.join(profileDir, name);
      const main = regularFile(file);
      if (!main) return null;
      const leaseShaped = file !== currentPath && isHostLeaseDatabaseName(name);
      const leaseState = leaseShaped ? knownHostLeaseFileState(file, main) : undefined;
      if (leaseShaped ? !leaseState && main.size !== 0n : main.size === 0n) return null;
      const wal = regularFile(file + '-wal');
      revisions.set(file, revision(main));
      revisions.set(file + '-wal', revision(wal));
      if (file === currentPath) {
        for (const row of db.select({ hash: mediaRefs.hash }).from(mediaRefs).all()) record(row);
        continue;
      }
      const shm = regularFile(file + '-shm');
      const journal = regularFile(file + '-journal');
      if (wal || shm || (journal && leaseState !== 'held')) return null;
      revisions.set(file + '-shm', revision(shm));
      revisions.set(file + '-journal', revision(journal));
      if (leaseShaped) continue;
      // A rollback-mode writer can spill uncommitted pages without a sidecar.
      if (!hasWalHeader(file, main)) return null;
      readInactiveReferences(file, candidateHashes, seen);
    }
    const after = listMediaLedgerNames(profileDir);
    if (after.size !== names.size || [...names].some(name => !after.has(name))) return null;
    for (const [file, before] of revisions) {
      if (revision(regularFile(file)) !== before) return null;
    }
    return seen;
  } catch {
    // Missing schemas, inaccessible databases and unsupported layouts give no orphan evidence.
    return null;
  }
}

export async function reconcileHostMedia(profileDir: string, ownerId: string, db: LedgerDb) {
  const report = await reconcileBlobs(hostBlobStore, db);
  const hashOf = (file: { absPath: string }) => path.basename(file.absPath).slice(0, 64);
  const candidates = new Set(report.orphanFiles.map(hashOf));
  const referenced = candidates.size ? knownMediaReferences(profileDir, ownerId, db, candidates) : new Set<string>();
  const orphanFiles = referenced
    ? report.orphanFiles.filter(file => !file.hardlinked && !referenced.has(hashOf(file)))
    : [];
  const unresolved = referenced === null || report.orphanFiles.some(file => file.hardlinked && !referenced.has(hashOf(file)));
  const summary = summarizeReconciliation({ ...report, orphanFiles });
  const missing = report.missingFiles.flatMap(({ hash, ext }) => {
    try {
      // The blob store accepts only a content hash and a known media extension.
      if (typeof hash !== 'string' || !/^\.[a-z0-9]+$/.test(ext)) return [];
      hostBlobStore.resolveHashRef(hash, ext);
      return [hash + ext];
    } catch { return []; }
  });
  return {
    result: { ...summary, missingSamples: missing.slice(0, 5), ...(unresolved && { orphanScanIncomplete: true }) },
    diagnostics: {
      orphans: orphanFiles.map(file => file.absPath),
      missing,
      // Stray names have no ledger owner and may contain arbitrary user text.
      strayCount: summary.strayCount,
      missingCount: summary.missingCount,
      orphanScanIncomplete: unresolved,
    },
  };
}
