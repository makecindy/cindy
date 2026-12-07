import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import {
  createSqliteExclusiveFileLock,
  type SqliteExclusiveFileLock,
} from '@cindy/maker-core/runtime-owner-lock';

export interface HostRuntimeLease {
  held: true;
  lockPath: string;
  release(): void;
}

export interface HostRuntimeLeaseBusy {
  held: false;
  lockPath: string;
  reason: 'held-by-other-process' | 'unavailable';
}

export type HostRuntimeLeaseResult = HostRuntimeLease | HostRuntimeLeaseBusy;

const SERVICE_LEASE_NAME = 'cindy-host-service.lock.db';
const RUNTIME_LEASE_PREFIX = 'cindy-host-runtime-';
const RUNTIME_LEASE_SUFFIX = '.lock.db';
const knownLeaseFiles = new Map<string, { stat: fs.BigIntStats; state: 'held' | 'released' }>();

export function isHostLeaseDatabaseName(name: string): boolean {
  return name === SERVICE_LEASE_NAME
    || (name.startsWith(RUNTIME_LEASE_PREFIX) && name.endsWith(RUNTIME_LEASE_SUFFIX));
}

function matchesLeaseFile(stat: fs.BigIntStats, held: fs.BigIntStats): boolean {
  return stat.isFile() && stat.nlink === 1n
    && stat.ino !== 0n && stat.dev === held.dev && stat.ino === held.ino
    && stat.birthtimeNs === held.birthtimeNs;
}

function statLeaseFile(file: string): fs.BigIntStats | undefined | null {
  try {
    return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  } catch { return null; }
}

function matchesLeaseRevision(stat: fs.BigIntStats, expected: fs.BigIntStats): boolean {
  return matchesLeaseFile(stat, expected) && stat.size === expected.size
    && stat.mtimeNs === expected.mtimeNs && stat.ctimeNs === expected.ctimeNs;
}

/** Media reconciliation trusts a lock-only database only while its observed revision is unchanged. */
export function knownHostLeaseFileState(file: string, stat: fs.BigIntStats): 'held' | 'released' | undefined {
  const known = knownLeaseFiles.get(file);
  return known && matchesLeaseRevision(stat, known.stat) ? known.state : undefined;
}

/**
 * One runtime writer per profile. SQLite's OS-level exclusive lock releases on
 * process death, so a crash cannot leave the profile permanently owned — and a
 * second host, whatever port it picks, cannot start a competing runtime.
 */
export function acquireHostRuntimeLease(userDataDir: string, ownerId: string): HostRuntimeLeaseResult {
  const lockPath = path.join(userDataDir, `${RUNTIME_LEASE_PREFIX}${ownerId}${RUNTIME_LEASE_SUFFIX}`);
  return acquireLease(lockPath);
}

/** The endpoint and account vault belong to the whole Host, even before login.
 * Acquire this before listening so a second process cannot replace discovery. */
export function acquireHostServiceLease(userDataDir: string): HostRuntimeLeaseResult {
  return acquireLease(path.join(userDataDir, SERVICE_LEASE_NAME));
}

function acquireLease(lockPath: string): HostRuntimeLeaseResult {
  let openedFile: fs.BigIntStats | undefined;
  let database: Database.Database | undefined;
  const lock: SqliteExclusiveFileLock = createSqliteExclusiveFileLock(
    lockPath,
    (file) => {
      const before = statLeaseFile(file);
      database = new Database(file, { timeout: 0 });
      const after = statLeaseFile(file);
      if (after?.isFile() && before !== null && (!before || (before.isFile() && matchesLeaseFile(after, before)))) {
        openedFile = after;
      }
      return database;
    },
  );
  try {
    if (!lock.tryAcquire()) {
      return { held: false, lockPath, reason: 'held-by-other-process' };
    }
  } catch {
    return { held: false, lockPath, reason: 'unavailable' };
  }
  let leasedFile: { stat: fs.BigIntStats; state: 'held' } | undefined;
  try {
    if (openedFile?.isFile() && database) {
      const otherObject = database.prepare("SELECT 1 FROM sqlite_schema WHERE NOT (type = 'table' AND name = 'ownership_lock') LIMIT 1").get();
      const stat = fs.lstatSync(lockPath, { bigint: true });
      if (!otherObject && matchesLeaseFile(stat, openedFile)) {
        leasedFile = { stat, state: 'held' };
        knownLeaseFiles.set(lockPath, leasedFile);
      }
    }
  } catch {
    // The lease remains usable. Without its file identity, readers give no verdict.
  }
  return {
    held: true,
    lockPath,
    release() {
      lock.release();
      if (leasedFile && knownLeaseFiles.get(lockPath) === leasedFile) {
        const after = statLeaseFile(lockPath);
        if (after?.size && matchesLeaseRevision(after, leasedFile.stat)) {
          knownLeaseFiles.set(lockPath, { stat: after, state: 'released' });
        } else {
          knownLeaseFiles.delete(lockPath);
        }
      }
    },
  };
}
