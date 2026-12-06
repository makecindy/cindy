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
const heldLeaseFiles = new Map<string, fs.BigIntStats>();

export function isHostLeaseDatabaseName(name: string): boolean {
  return name === SERVICE_LEASE_NAME
    || (name.startsWith(RUNTIME_LEASE_PREFIX) && name.endsWith(RUNTIME_LEASE_SUFFIX));
}

/** Media reconciliation can exclude only an empty file held by this process. */
export function isHeldHostLeaseFile(file: string, stat: fs.BigIntStats): boolean {
  const held = heldLeaseFiles.get(file);
  return held !== undefined && stat.isFile() && stat.size === 0n && stat.nlink === 1n
    && stat.ino !== 0n && stat.dev === held.dev && stat.ino === held.ino
    && stat.birthtimeNs === held.birthtimeNs;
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
  const lock: SqliteExclusiveFileLock = createSqliteExclusiveFileLock(
    lockPath,
    (file) => new Database(file, { timeout: 0 }),
  );
  try {
    if (!lock.tryAcquire()) {
      return { held: false, lockPath, reason: 'held-by-other-process' };
    }
  } catch {
    return { held: false, lockPath, reason: 'unavailable' };
  }
  let leasedFile: fs.BigIntStats | undefined;
  try {
    const stat = fs.lstatSync(lockPath, { bigint: true });
    if (stat.isFile() && stat.size === 0n && stat.nlink === 1n) {
      leasedFile = stat;
      heldLeaseFiles.set(lockPath, stat);
    }
  } catch {
    // The lease remains usable. Without its file identity, readers give no verdict.
  }
  return {
    held: true,
    lockPath,
    release() {
      if (heldLeaseFiles.get(lockPath) === leasedFile) heldLeaseFiles.delete(lockPath);
      lock.release();
    },
  };
}
