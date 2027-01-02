import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  createBetterSqliteDatabase,
  restrictDbFilePermissions,
} from './localDb/betterSqliteFactory.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from './profile/profileRegistryModel.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';
import { UnmigratedGuestCheckoutError, type GuestAdoptionWorkspace } from './guestAdoptionPaths.js';
import { ownerScopedPath } from './dataOwnerPath.js';
import { createLogger } from './logger.js';
import {
  discardUnpublishedProviderKeys,
  finishLocalProviderKeys,
  hasPendingLocalProviderKeys,
  freezeLocalProviderKeys,
} from './secrets/localProviderKeyAdoption.js';
import { recordModelVisibilityAdoption } from './localDb/modelVisibilityAdoption.js';
import {
  assertCopiedProjectScheduleBindings,
  pruneGuestAdoptionSnapshot,
  type GuestAdoptionDbSelection,
} from './localDb/guestAdoptionSnapshot.js';

export const LOCAL_PROFILE_MIGRATION_TMP_SUFFIX = '.local-profile-migration-tmp';
export const LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX = '.local-profile-migration.json';
export const LOCAL_PROFILE_MIGRATION_LOCK_DB_SUFFIX = '.mutation-lock.sqlite';
const DB_COPY_PENDING_SUFFIX = '.local-profile-copy-pending';
const DB_COPY_PENDING_VERSION = 1;

const LOCAL_PROFILE_MIGRATION_LOCK_TIMEOUT_MS = 30_000;
const LOCAL_PROFILE_MIGRATION_LOCK_RETRY_MS = 25;

const DB_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;
const BACKUP_PAGES_PER_STEP = 1_024;

export interface LocalProfileDataMigrationFs {
  pathExists(file: string): Promise<boolean>;
  readFile(file: string): Promise<string>;
  readDir(directory: string): Promise<string[]>;
  backupDatabase(source: string, target: string, onProgress?: (fraction: number) => void): Promise<void>;
  link(source: string, target: string): Promise<void>;
  copyNoReplace(source: string, target: string, providerKeyBatch?: string): Promise<void>;
  removeIfExists(file: string): Promise<void>;
  pruneDatabase?(
    file: string,
    selection: GuestAdoptionDbSelection,
    onProgress?: (fraction: number) => void,
    workspaces?: readonly GuestAdoptionWorkspace[],
    guestPartnerRoot?: string,
  ): Promise<void>;
  consolidateDatabase?(file: string): Promise<void>;
  rename?(source: string, target: string): Promise<void>;
}

export type LocalProfileDatabaseAdoptionPhase = 'copying' | 'pruning' | 'publishing';

export interface LocalProfileDatabaseAdoptionOptions {
  selection?: GuestAdoptionDbSelection;
  workspaces?: readonly GuestAdoptionWorkspace[];
  replaceEmptyTarget?: (targetDb: string) => boolean | Promise<boolean>;
  confirmSelection?: () => void;
  grantProviderKeysOnClaim?: boolean;
  onProgress?: (phase: LocalProfileDatabaseAdoptionPhase, fraction: number) => void;
}

export interface LocalProfileDataMigrationDeps {
  userDataDir: string;
  dbFilePrefix: string;
  fs: LocalProfileDataMigrationFs;
  hasExclusiveSourceAccess?: () => boolean;
  acquireSourcePublicationBarrier?: () => Promise<{
    isHeld(): boolean;
    release(): Promise<void>;
  }>;
  lockJournal?: LocalProfileMigrationLockJournal;
}

export type LocalProfileDataMigrationResult =
  | { status: 'no-local-db' }
  | { status: 'target-exists' }
  | { status: 'claimed-by-other-owner' }
  | { status: 'adopted'; sourceDb: string; targetDb: string }
  | { status: 'failed'; error: string; reason?: 'unmigrated-checkout' };

const realFs: LocalProfileDataMigrationFs = {
  pathExists: async (file) => {
    try {
      await fs.promises.access(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
      throw error;
    }
  },
  readFile: (file) => fs.promises.readFile(file, 'utf8'),
  readDir: (directory) => fs.promises.readdir(directory),
  backupDatabase: async (source, target, onProgress) => {
    const handle = fs.openSync(target, 'w', 0o600);
    fs.closeSync(handle);
    const db = createBetterSqliteDatabase(source, { readonly: true, fileMustExist: true });
    try {
      await db.backup(target, {
        progress: ({ totalPages, remainingPages }) => {
          if (totalPages > 0) onProgress?.(1 - remainingPages / totalPages);
          return BACKUP_PAGES_PER_STEP;
        },
      });
      restrictDbFilePermissions(target);
    } finally {
      db.close();
    }
  },
  link: (source, target) => fs.promises.link(source, target),
  copyNoReplace: async (source, target, providerKeyBatch) => {
    const pending = `${target}${DB_COPY_PENDING_SUFFIX}`;
    const attemptId = randomUUID();
    writePendingDatabaseCopyMarker(pending, {
      version: DB_COPY_PENDING_VERSION,
      attemptId,
      phase: 'claiming',
    });
    let sourceHandle: Awaited<ReturnType<typeof fs.promises.open>> | undefined;
    let targetHandle: Awaited<ReturnType<typeof fs.promises.open>> | undefined;
    try {
      sourceHandle = await fs.promises.open(source, 'r');
      try {
        targetHandle = await fs.promises.open(target, 'wx', 0o600);
        updatePendingDatabaseCopyMarker(pending, {
          version: DB_COPY_PENDING_VERSION,
          attemptId,
          phase: 'copying',
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
          try {
            updatePendingDatabaseCopyMarker(pending, {
              version: DB_COPY_PENDING_VERSION,
              attemptId,
              phase: 'raced',
            });
          } catch {
          }
          await removePendingDatabaseCopyMarker(pending, realFs.removeIfExists).catch(
            () => undefined,
          );
        }
        throw error;
      }
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await targetHandle.write(
            chunk,
            offset,
            bytesRead - offset,
            position + offset,
          );
          if (bytesWritten <= 0) throw new Error('short write while copying database snapshot');
          offset += bytesWritten;
        }
        position += bytesRead;
      }
      await targetHandle.sync();
      await targetHandle.close();
      targetHandle = undefined;
      await sourceHandle.close();
      sourceHandle = undefined;
      syncMarkerDirectory(target);
      recordModelVisibilityAdoption(target, target, providerKeyBatch);
      updatePendingDatabaseCopyMarker(pending, {
        version: DB_COPY_PENDING_VERSION,
        attemptId,
        phase: 'published',
      });
      await removePendingDatabaseCopyMarker(pending, realFs.removeIfExists).catch(() => undefined);
    } finally {
      await targetHandle?.close().catch(() => undefined);
      await sourceHandle?.close().catch(() => undefined);
    }
  },
  removeIfExists: (file) => fs.promises.rm(file, { force: true }),
  pruneDatabase: pruneGuestAdoptionSnapshot,
  consolidateDatabase: async (file) => {
    const db = createBetterSqliteDatabase(file, { fileMustExist: true });
    try {
      const [checkpoint] = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
      if (checkpoint && checkpoint.busy !== 0) throw new Error('database log is still in use');
      if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('database could not leave WAL mode');
      }
    } finally {
      db.close();
    }
  },
  rename: (source, target) => fs.promises.rename(source, target),
};

function dbPath(deps: LocalProfileDataMigrationDeps, ownerId: string): string {
  return localProfileDatabasePath(deps, ownerId);
}

export function localProfileDatabasePath(
  deps: Pick<LocalProfileDataMigrationDeps, 'userDataDir' | 'dbFilePrefix'>,
  ownerId: string,
): string {
  return path.join(deps.userDataDir, `${deps.dbFilePrefix}-${ownerId}.db`);
}

function migrationMarkerPath(
  deps: Pick<LocalProfileDataMigrationDeps, 'userDataDir' | 'dbFilePrefix'>,
): string {
  return path.join(
    deps.userDataDir,
    `${deps.dbFilePrefix}-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`,
  );
}

export type LocalProfileDataOwnerRead =
  | { status: 'unclaimed' }
  | { status: 'claimed'; ownerId: string }
  | { status: 'unreadable' };

export function readLocalProfileDataOwner(
  deps: Pick<LocalProfileDataMigrationDeps, 'userDataDir' | 'dbFilePrefix'>,
): LocalProfileDataOwnerRead {
  let raw: string | null;
  try {
    raw = readAtomicFileSync(migrationMarkerPath(deps), { repair: false });
  } catch {
    return { status: 'unreadable' };
  }
  if (raw === null) return { status: 'unclaimed' };
  const claim = parseLocalProfileMigrationMarker(raw);
  return claim ? { status: 'claimed', ownerId: claim.ownerId } : { status: 'unreadable' };
}

export type LocalProfileMigrationLockJournal = 'file' | 'memory';

type LocalProfileMigrationLockDb = ReturnType<typeof createBetterSqliteDatabase>;

type PendingDatabaseCopyMarker = {
  version: typeof DB_COPY_PENDING_VERSION;
  attemptId: string;
  phase: 'claiming' | 'copying' | 'raced' | 'published';
};

type LocalProfileMigrationLockAttempt =
  | { status: 'acquired'; db: LocalProfileMigrationLockDb }
  | { status: 'busy' }
  | { status: 'failed'; error: unknown };

function migrationLockPath(marker: string): string {
  return `${marker}${LOCAL_PROFILE_MIGRATION_LOCK_DB_SUFFIX}`;
}

function tryAcquireLocalProfileMigrationLock(
  marker: string,
  journal: LocalProfileMigrationLockJournal = 'file',
): LocalProfileMigrationLockAttempt {
  const lockDbPath = migrationLockPath(marker);
  let db: LocalProfileMigrationLockDb | null = null;
  try {
    fs.mkdirSync(path.dirname(lockDbPath), { recursive: true });
    db = createBetterSqliteDatabase(lockDbPath);
    db.pragma('busy_timeout = 0');
    if (journal === 'memory') db.pragma('journal_mode = MEMORY');
    db.exec('BEGIN IMMEDIATE');
    return { status: 'acquired', db };
  } catch (error) {
    try {
      db?.close();
    } catch {
    }
    const code = (error as { code?: string } | null)?.code;
    return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
      ? { status: 'busy' }
      : { status: 'failed', error };
  }
}

function releaseLocalProfileMigrationLock(db: LocalProfileMigrationLockDb): void {
  try {
    db.exec('ROLLBACK');
  } catch {
  }
  db.close();
}

function withLocalProfileMigrationLock<T>(
  marker: string,
  fallback: T,
  operation: () => T,
  journal?: LocalProfileMigrationLockJournal,
): T {
  const attempt = tryAcquireLocalProfileMigrationLock(marker, journal);
  if (attempt.status !== 'acquired') return fallback;
  try {
    return operation();
  } finally {
    releaseLocalProfileMigrationLock(attempt.db);
  }
}

async function acquireLocalProfileMigrationLock(
  marker: string,
  journal?: LocalProfileMigrationLockJournal,
): Promise<LocalProfileMigrationLockDb> {
  const deadline = performance.now() + LOCAL_PROFILE_MIGRATION_LOCK_TIMEOUT_MS;
  for (;;) {
    const attempt = tryAcquireLocalProfileMigrationLock(marker, journal);
    if (attempt.status === 'acquired') return attempt.db;
    if (attempt.status === 'failed') {
      throw new Error(
        `failed to acquire local profile migration lock: ${
          attempt.error instanceof Error ? attempt.error.message : String(attempt.error)
        }`,
      );
    }
    if (performance.now() >= deadline) {
      throw new Error('timed out acquiring local profile migration lock');
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, LOCAL_PROFILE_MIGRATION_LOCK_RETRY_MS),
    );
  }
}

export function settleLocalProfileMigrationLock(
  userDataDir: string,
  dbFilePrefix: string,
): LocalProfileMigrationLockAttempt['status'] {
  const attempt = tryAcquireLocalProfileMigrationLock(
    migrationMarkerPath({ userDataDir, dbFilePrefix }),
    'memory',
  );
  if (attempt.status === 'acquired') releaseLocalProfileMigrationLock(attempt.db);
  return attempt.status;
}

export async function withLocalProfileMigrationStartupBarrier<T>(
  userDataDir: string,
  dbFilePrefix: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  const marker = path.join(
    userDataDir,
    `${dbFilePrefix}-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`,
  );
  const lockDb = await acquireLocalProfileMigrationLock(marker);
  try {
    return await operation();
  } finally {
    releaseLocalProfileMigrationLock(lockDb);
  }
}

export type LocalProfileMigrationReservation =
  'claimed' | 'already-owned' | 'owned-by-other' | 'failed';

export interface LocalProfileMigrationReservationDetails {
  status: LocalProfileMigrationReservation;
  ownerId?: string;
  claimToken?: string;
}

export type PendingLocalProfileReservationRecovery = 'none' | 'finalized' | 'released' | 'failed';

interface LocalProfileMigrationMarker {
  adoptProviderKeys?: string;
  ownerId: string;
  claimToken?: string;
}

function parseLocalProfileMigrationMarker(raw: string): LocalProfileMigrationMarker | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LocalProfileMigrationMarker>;
    if (typeof parsed.ownerId !== 'string' || !parsed.ownerId.trim()) return null;
    if (
      parsed.claimToken !== undefined &&
      (typeof parsed.claimToken !== 'string' || !parsed.claimToken)
    ) {
      return null;
    }
    return {
      ownerId: parsed.ownerId.trim(),
      ...(typeof parsed.adoptProviderKeys === 'string' && /^[0-9a-f-]{36}$/.test(parsed.adoptProviderKeys)
        ? { adoptProviderKeys: parsed.adoptProviderKeys } : {}),
      ...(parsed.claimToken ? { claimToken: parsed.claimToken } : {}),
    };
  } catch {
    return null;
  }
}

function syncMarkerDirectory(marker: string): void {
  let dirFd: number | undefined;
  try {
    dirFd = fs.openSync(path.dirname(marker), 'r');
    fs.fsyncSync(dirFd);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  } finally {
    if (dirFd !== undefined) fs.closeSync(dirFd);
  }
}

function flushFile(file: string): void {
  const handle = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function writePendingDatabaseCopyMarker(
  pending: string,
  marker: PendingDatabaseCopyMarker,
): void {
  const handle = fs.openSync(pending, 'wx', 0o600);
  try {
    const bytes = Buffer.from(`${JSON.stringify(marker)}\n`, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(handle, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error('short write while publishing database copy marker');
      offset += written;
    }
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  syncMarkerDirectory(pending);
}

function updatePendingDatabaseCopyMarker(
  pending: string,
  marker: PendingDatabaseCopyMarker,
): void {
  atomicWriteFileSync(pending, `${JSON.stringify(marker)}\n`);
  flushFile(pending);
  syncMarkerDirectory(pending);
}

async function removePendingDatabaseCopyMarker(
  pending: string,
  removeIfExists: LocalProfileDataMigrationFs['removeIfExists'],
): Promise<void> {
  await removeIfExists(`${pending}.bak`);
  await removeIfExists(pending);
}

function parsePendingDatabaseCopyMarker(raw: string): PendingDatabaseCopyMarker | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PendingDatabaseCopyMarker>;
    if (
      parsed.version !== DB_COPY_PENDING_VERSION ||
      typeof parsed.attemptId !== 'string' ||
      !parsed.attemptId ||
      (parsed.phase !== 'claiming' &&
        parsed.phase !== 'copying' &&
        parsed.phase !== 'raced' &&
        parsed.phase !== 'published')
    ) {
      return null;
    }
    return {
      version: DB_COPY_PENDING_VERSION,
      attemptId: parsed.attemptId,
      phase: parsed.phase,
    };
  } catch {
    return null;
  }
}

function flushPublishedDatabase(targetDb: string): void {
  flushFile(targetDb);
  syncMarkerDirectory(targetDb);
}

function publishLocalProfileMigrationMarker(
  marker: string,
  contents: string,
): 'claimed' | 'exists' {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const tmp = `${marker}.${randomUUID()}.tmp`;
  let handle: number | undefined;
  try {
    handle = fs.openSync(tmp, 'wx', 0o600);
    const bytes = Buffer.from(contents, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(handle, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error('short write while publishing local profile owner marker');
      offset += written;
    }
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    handle = undefined;
    try {
      fs.linkSync(tmp, marker);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EEXIST') return 'exists';
      if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'].includes(code ?? '')) {
        throw error;
      }
      const pending = `${marker}.pending`;
      try {
        if (fs.existsSync(marker)) return 'exists';
        fs.copyFileSync(tmp, pending, fsConstants.COPYFILE_EXCL);
        flushFile(pending);
        syncMarkerDirectory(pending);
        if (fs.existsSync(marker)) return 'exists';
        fs.renameSync(pending, marker);
        const finalHandle = fs.openSync(marker, 'r+');
        try {
          fs.fsyncSync(finalHandle);
        } finally {
          fs.closeSync(finalHandle);
        }
        syncMarkerDirectory(marker);
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException | null)?.code === 'EEXIST') return 'exists';
        throw fallbackError;
      } finally {
        if (fs.existsSync(pending) && fs.existsSync(marker)) {
          try {
            fs.unlinkSync(pending);
          } catch {
          }
        }
      }
    }
    const finalHandle = fs.openSync(marker, 'r+');
    try {
      fs.fsyncSync(finalHandle);
    } finally {
      fs.closeSync(finalHandle);
    }
    syncMarkerDirectory(marker);
    return 'claimed';
  } finally {
    if (handle !== undefined) {
      try {
        fs.closeSync(handle);
      } catch {
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
    }
  }
}

function replaceLocalProfileMigrationMarker(marker: string, contents: string): void {
  atomicWriteFileSync(marker, contents);
  const finalHandle = fs.openSync(marker, 'r+');
  try {
    fs.fsyncSync(finalHandle);
  } finally {
    fs.closeSync(finalHandle);
  }
  syncMarkerDirectory(marker);
}

function restoreClaimedLocalProfileMarker(candidate: string, marker: string): boolean {
  try {
    if (fs.existsSync(marker)) return false;
    fs.renameSync(candidate, marker);
    syncMarkerDirectory(marker);
    return true;
  } catch {
    return false;
  }
}

function recoverReleasedLocalProfileMigrationMarker(
  marker: string,
  committedOwnerId: string | null,
): Exclude<PendingLocalProfileReservationRecovery, 'none'> | null {
  const candidate = `${marker}.release`;
  if (!fs.existsSync(candidate)) return null;
  if (fs.existsSync(marker) || fs.existsSync(`${marker}.pending`)) return 'failed';

  let parsed: LocalProfileMigrationMarker | null = null;
  try {
    parsed = parseLocalProfileMigrationMarker(fs.readFileSync(candidate, 'utf8'));
  } catch {
    parsed = null;
  }
  if (!parsed) return 'failed';

  if (!parsed.claimToken) {
    return restoreClaimedLocalProfileMarker(candidate, marker) ? null : 'failed';
  }
  if (parsed.ownerId === committedOwnerId) {
    if (!restoreClaimedLocalProfileMarker(candidate, marker)) return 'failed';
    replaceLocalProfileMigrationMarker(
      marker,
      `${JSON.stringify({ ownerId: parsed.ownerId, adoptProviderKeys: parsed.adoptProviderKeys, claimedAt: Date.now() })}\n`,
    );
    return 'finalized';
  }

  try {
    fs.unlinkSync(candidate);
    syncMarkerDirectory(marker);
    return 'released';
  } catch {
    return 'failed';
  }
}

function recoverPendingLocalProfileMigrationMarker(marker: string): void {
  const pending = `${marker}.pending`;
  if (!fs.existsSync(pending)) return;
  if (fs.existsSync(marker)) {
    try {
      fs.unlinkSync(pending);
      syncMarkerDirectory(marker);
    } catch {
    }
    return;
  }
  let parsed: LocalProfileMigrationMarker | null = null;
  try {
    parsed = parseLocalProfileMigrationMarker(fs.readFileSync(pending, 'utf8'));
  } catch {
    parsed = null;
  }
  if (!parsed) {
    fs.unlinkSync(pending);
    syncMarkerDirectory(marker);
    return;
  }
  flushFile(pending);
  syncMarkerDirectory(pending);
  if (fs.existsSync(marker)) return;
  fs.renameSync(pending, marker);
  const finalHandle = fs.openSync(marker, 'r+');
  try {
    fs.fsyncSync(finalHandle);
  } finally {
    fs.closeSync(finalHandle);
  }
  syncMarkerDirectory(marker);
}

function reserveLocalProfileDataOwnerWhileLocked(
  normalizedOwnerId: string,
  marker: string,
  provisional: boolean,
  adoptProviderKeys = false,
): LocalProfileMigrationReservationDetails {
  try {
    recoverPendingLocalProfileMigrationMarker(marker);
  } catch {
    return { status: 'failed' };
  }
  if (fs.existsSync(`${marker}.release`)) return { status: 'failed' };
  const claimToken = provisional ? randomUUID() : undefined;
  const contents = `${JSON.stringify({
    ownerId: normalizedOwnerId,
    ...(claimToken ? { claimToken } : {}),
    ...(adoptProviderKeys ? { adoptProviderKeys: randomUUID() } : {}),
    claimedAt: Date.now(),
  })}\n`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const raw = readAtomicFileSync(marker);
      if (raw === null) throw Object.assign(new Error('marker is absent'), { code: 'ENOENT' });
      const parsed = parseLocalProfileMigrationMarker(raw);
      if (parsed) {
        if (parsed.ownerId !== normalizedOwnerId) {
          return { status: 'owned-by-other', ownerId: parsed.ownerId };
        }
        if (!provisional && parsed.claimToken) {
          replaceLocalProfileMigrationMarker(
            marker,
            `${JSON.stringify({ ownerId: normalizedOwnerId, adoptProviderKeys: parsed.adoptProviderKeys, claimedAt: Date.now() })}\n`,
          );
        }
        return { status: 'already-owned', ownerId: normalizedOwnerId };
      }
      return { status: 'failed' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        return { status: 'failed' };
      }
    }
    try {
      if (publishLocalProfileMigrationMarker(marker, contents) === 'claimed') {
        return {
          status: 'claimed',
          ownerId: normalizedOwnerId,
          ...(claimToken ? { claimToken } : {}),
        };
      }
    } catch {
      return { status: 'failed' };
    }
  }
  return { status: 'failed' };
}

export function reserveLocalProfileDataOwnerDetailed(
  ownerId: string,
  userDataDir: string,
  dbFilePrefix: string,
  adoptProviderKeys = false,
  lockJournal?: LocalProfileMigrationLockJournal,
): LocalProfileMigrationReservationDetails {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_PROFILE_DATA_OWNER_ID) {
    return { status: 'failed' };
  }
  const marker = path.join(
    userDataDir,
    `${dbFilePrefix}-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`,
  );
  return withLocalProfileMigrationLock(
    marker,
    { status: 'failed' },
    () => reserveLocalProfileDataOwnerWhileLocked(normalizedOwnerId, marker, true, adoptProviderKeys),
    lockJournal,
  );
}

export function reserveCommittedLocalProfileDataOwnerDetailed(
  ownerId: string,
  userDataDir: string,
  dbFilePrefix: string,
): LocalProfileMigrationReservationDetails {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_PROFILE_DATA_OWNER_ID) {
    return { status: 'failed' };
  }
  const marker = path.join(
    userDataDir,
    `${dbFilePrefix}-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`,
  );
  return withLocalProfileMigrationLock<LocalProfileMigrationReservationDetails>(
    marker,
    { status: 'failed' },
    () => reserveLocalProfileDataOwnerWhileLocked(normalizedOwnerId, marker, false),
  );
}

export function reserveCommittedLocalProfileDataOwner(
  ownerId: string,
  userDataDir: string,
  dbFilePrefix: string,
): LocalProfileMigrationReservation {
  return reserveCommittedLocalProfileDataOwnerDetailed(ownerId, userDataDir, dbFilePrefix).status;
}

export function reserveLocalProfileDataOwner(
  ownerId: string,
  userDataDir: string,
  dbFilePrefix: string,
): LocalProfileMigrationReservation {
  return reserveLocalProfileDataOwnerDetailed(ownerId, userDataDir, dbFilePrefix).status;
}

export function releaseLocalProfileDataOwner(
  ownerId: string,
  userDataDir: string,
  dbFilePrefix: string,
  claimToken: string,
): boolean {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || !claimToken) return false;
  const marker = path.join(
    userDataDir,
    `${dbFilePrefix}-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`,
  );
  return withLocalProfileMigrationLock(marker, false, () => {
    const candidate = `${marker}.release`;
    try {
      fs.renameSync(marker, candidate);
      const parsed = parseLocalProfileMigrationMarker(fs.readFileSync(candidate, 'utf8'));
      if (!parsed || parsed.ownerId !== normalizedOwnerId || parsed.claimToken !== claimToken) {
        restoreClaimedLocalProfileMarker(candidate, marker);
        return false;
      }
      fs.unlinkSync(candidate);
      syncMarkerDirectory(marker);
      return true;
    } catch {
      if (fs.existsSync(candidate)) restoreClaimedLocalProfileMarker(candidate, marker);
      return false;
    }
  });
}

export function recoverPendingLocalProfileDataOwner(
  committedOwnerId: string | null,
  userDataDir: string,
  dbFilePrefix: string,
): PendingLocalProfileReservationRecovery {
  const normalizedCommittedOwnerId = committedOwnerId?.trim() || null;
  const marker = path.join(
    userDataDir,
    `${dbFilePrefix}-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`,
  );
  return withLocalProfileMigrationLock<PendingLocalProfileReservationRecovery>(
    marker,
    'failed',
    () => {
      try {
        const releasedMarkerRecovery = recoverReleasedLocalProfileMigrationMarker(
          marker,
          normalizedCommittedOwnerId,
        );
        if (releasedMarkerRecovery) return releasedMarkerRecovery;
        recoverPendingLocalProfileMigrationMarker(marker);
        const raw = readAtomicFileSync(marker);
        if (raw === null) return 'none';
        const parsed = parseLocalProfileMigrationMarker(raw);
        if (!parsed) return 'failed';
        if (!parsed.claimToken) return 'none';
        if (parsed.ownerId === normalizedCommittedOwnerId) {
          replaceLocalProfileMigrationMarker(
            marker,
            `${JSON.stringify({ ownerId: parsed.ownerId, adoptProviderKeys: parsed.adoptProviderKeys, claimedAt: Date.now() })}\n`,
          );
          return 'finalized';
        }
        fs.unlinkSync(marker);
        syncMarkerDirectory(marker);
        return 'released';
      } catch {
        return 'failed';
      }
    },
  );
}

async function cleanupTemps(deps: LocalProfileDataMigrationDeps, targetDb: string): Promise<void> {
  const directory = path.dirname(targetDb);
  const targetName = path.basename(targetDb);
  const prefixes = [
    `${targetName}${LOCAL_PROFILE_MIGRATION_TMP_SUFFIX}`,
    ...DB_SIDECAR_SUFFIXES.map(
      (suffix) => `${targetName}${suffix}${LOCAL_PROFILE_MIGRATION_TMP_SUFFIX}`,
    ),
  ];
  const entries = await deps.fs.readDir(directory);
  for (const entry of entries) {
    if (prefixes.some((prefix) => entry === prefix || entry.startsWith(`${prefix}.`))) {
      await deps.fs.removeIfExists(path.join(directory, entry));
    }
  }
}

async function databaseFileGroupState(
  deps: LocalProfileDataMigrationDeps,
  database: string,
): Promise<{ mainExists: boolean; sidecarExists: boolean }> {
  const [mainExists, ...sidecarResults] = await Promise.all([
    deps.fs.pathExists(database),
    ...DB_SIDECAR_SUFFIXES.map((suffix) => deps.fs.pathExists(`${database}${suffix}`)),
  ]);
  return { mainExists, sidecarExists: sidecarResults.some(Boolean) };
}

type DatabasePublicationRecovery = 'clean' | 'ambiguous';

type PassivePendingDatabaseCopyMarkerRead =
  | { status: 'absent' }
  | { status: 'present'; raw: string }
  | { status: 'recovery-required' };

function readPendingDatabaseCopyMarkerForPassivePreflight(
  pending: string,
): PassivePendingDatabaseCopyMarkerRead {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return { status: 'present', raw: fs.readFileSync(pending, 'utf8') };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
      if (fs.existsSync(`${pending}.bak`)) return { status: 'recovery-required' };
      if (attempt === 1) return { status: 'absent' };
    }
  }
  return { status: 'absent' };
}

async function recoverIncompleteDatabasePublication(
  deps: LocalProfileDataMigrationDeps,
  targetDb: string,
): Promise<DatabasePublicationRecovery> {
  const pending = `${targetDb}${DB_COPY_PENDING_SUFFIX}`;
  const removePending = (): Promise<void> =>
    removePendingDatabaseCopyMarker(pending, deps.fs.removeIfExists);
  const raw = readAtomicFileSync(pending);
  if (raw === null) return 'clean';
  const marker = parsePendingDatabaseCopyMarker(raw);
  if (!marker) throw new Error('database copy pending marker is malformed');

  const targetState = await databaseFileGroupState(deps, targetDb);
  if (marker.phase === 'claiming') {
    if (targetState.mainExists || targetState.sidecarExists) return 'ambiguous';
    await removePending();
    return 'clean';
  }
  if (marker.phase === 'published') {
    if (!targetState.mainExists) {
      for (const suffix of DB_SIDECAR_SUFFIXES) {
        await deps.fs.removeIfExists(`${targetDb}${suffix}`);
      }
    }
    await removePending();
    return 'clean';
  }

  if (marker.phase === 'raced') {
    await removePending().catch(() => undefined);
    return 'clean';
  }

  await deps.fs.removeIfExists(targetDb);
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    await deps.fs.removeIfExists(`${targetDb}${suffix}`);
  }
  await removePending();
  return 'clean';
}

export function hasPendingLocalProfileDatabasePublication(
  ownerId: string,
  deps: Pick<LocalProfileDataMigrationDeps, 'userDataDir' | 'dbFilePrefix'>,
): boolean {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_PROFILE_DATA_OWNER_ID) return false;
  const pending = `${localProfileDatabasePath(deps, normalizedOwnerId)}${DB_COPY_PENDING_SUFFIX}`;
  return fs.existsSync(pending) || fs.existsSync(`${pending}.bak`);
}

export async function recoverLocalProfileDatabasePublication(
  ownerId: string,
  deps: LocalProfileDataMigrationDeps,
): Promise<boolean> {
  const lockDb = await acquireLocalProfileMigrationLock(migrationMarkerPath(deps), deps.lockJournal);
  try {
    return (await recoverIncompleteDatabasePublication(deps, dbPath(deps, ownerId.trim()))) === 'clean';
  } finally {
    releaseLocalProfileMigrationLock(lockDb);
  }
}

export type PassiveLocalProfileAdoptionPreflight =
  | { status: 'not-required'; reason: 'no-local-db' | 'target-exists' | 'claimed-by-other-owner' }
  | { status: 'required' }
  | { status: 'failed'; error: string };

export async function inspectPassiveLocalProfileAdoption(
  ownerId: string,
  deps: LocalProfileDataMigrationDeps,
): Promise<PassiveLocalProfileAdoptionPreflight> {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_PROFILE_DATA_OWNER_ID) {
    return { status: 'failed', error: 'invalid cloud owner for local profile adoption' };
  }

  const sourceDb = dbPath(deps, LOCAL_PROFILE_DATA_OWNER_ID);
  const targetDb = dbPath(deps, normalizedOwnerId);
  try {
    const targetState = await databaseFileGroupState(deps, targetDb);
    if (targetState.sidecarExists && !targetState.mainExists) {
      return {
        status: 'failed',
        error: 'target database sidecar exists without its main database',
      };
    }
    if (targetState.mainExists) {
      const pendingMarker = readPendingDatabaseCopyMarkerForPassivePreflight(
        `${targetDb}${DB_COPY_PENDING_SUFFIX}`,
      );
      if (pendingMarker.status === 'recovery-required') {
        return {
          status: 'failed',
          error: 'database copy pending marker recovery requires migration lock',
        };
      }
      if (pendingMarker.status === 'present') {
        const pending = parsePendingDatabaseCopyMarker(pendingMarker.raw);
        if (!pending) {
          return { status: 'failed', error: 'database copy pending marker is malformed' };
        }
        if (pending.phase === 'claiming') {
          return {
            status: 'failed',
            error: 'database copy publication has an unproven target owner',
          };
        }
        if (pending.phase === 'copying') {
          return { status: 'failed', error: 'target database copy is incomplete' };
        }
      }
      return { status: 'not-required', reason: 'target-exists' };
    }
    const sourceState = await databaseFileGroupState(deps, sourceDb);
    if (sourceState.sidecarExists && !sourceState.mainExists) {
      return {
        status: 'failed',
        error: 'source database sidecar exists without its main database',
      };
    }
    if (!sourceState.mainExists) {
      if (deps.hasExclusiveSourceAccess && !deps.hasExclusiveSourceAccess()) {
        return {
          status: 'failed',
          error: 'local profile database adoption deferred: concurrent live instance',
        };
      }
      return { status: 'not-required', reason: 'no-local-db' };
    }

    try {
      const parsed = parseLocalProfileMigrationMarker(
        await deps.fs.readFile(migrationMarkerPath(deps)),
      );
      if (!parsed) {
        return { status: 'failed', error: 'local profile owner marker is malformed' };
      }
      if (parsed.ownerId !== normalizedOwnerId) {
        return { status: 'not-required', reason: 'claimed-by-other-owner' };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
    }
    return { status: 'required' };
  } catch (error) {
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function providerKeyGrant(marker: string, owner: string, consume = false): string | undefined {
  const raw = readAtomicFileSync(marker);
  const claim = raw && parseLocalProfileMigrationMarker(raw);
  if (!claim || claim.ownerId !== owner || claim.claimToken || !claim.adoptProviderKeys) return;
  if (!consume) return claim.adoptProviderKeys;
  const remaining = JSON.parse(raw);
  delete remaining.adoptProviderKeys;
  replaceLocalProfileMigrationMarker(marker, JSON.stringify(remaining));
  return claim.adoptProviderKeys;
}

function discardProviderKeyGrant(marker: string, owner: string): void {
  try {
    providerKeyGrant(marker, owner, true);
  } catch {
    createLogger('localProfileDataMigration').warn('could not retire custom provider key adoption grant');
  }
}

async function copyDatabaseAtomically(
  deps: LocalProfileDataMigrationDeps,
  sourceDb: string,
  targetDb: string,
  owner: string,
  options: LocalProfileDatabaseAdoptionOptions = {},
  preparePublication?: () => Promise<void>,
): Promise<boolean> {
  const { selection, onProgress } = options;
  await cleanupTemps(deps, targetDb);
  const attemptId = randomUUID();
  const dbTmp = `${targetDb}${LOCAL_PROFILE_MIGRATION_TMP_SUFFIX}.${attemptId}`;
  let published = false;
  let providerKeyBatch: string | undefined;
  try {
    onProgress?.('copying', 0);
    await deps.fs.backupDatabase(sourceDb, dbTmp, (fraction) => onProgress?.('copying', fraction));
    if (deps.hasExclusiveSourceAccess && !deps.hasExclusiveSourceAccess()) {
      throw new Error('local profile database adoption deferred: concurrent live instance');
    }
    if (selection) {
      if (!deps.fs.pruneDatabase) throw new Error('guest adoption snapshot pruning is unavailable');
      const reportPruning = (fraction: number) => onProgress?.('pruning', fraction);
      if (selection.schedules || selection.partners) {
        const guestPartnerRoot = ownerScopedPath(deps.userDataDir, LOCAL_PROFILE_DATA_OWNER_ID, 'bots');
        await deps.fs.pruneDatabase(dbTmp, selection, reportPruning, options.workspaces, guestPartnerRoot);
      } else if (options.workspaces?.length) await deps.fs.pruneDatabase(dbTmp, selection, reportPruning, options.workspaces);
      else await deps.fs.pruneDatabase(dbTmp, selection, reportPruning);
    }
    await preparePublication?.();
    onProgress?.('publishing', 0);
    try {
      const grant = selection?.customProviders === false
        ? undefined
        : providerKeyGrant(migrationMarkerPath(deps), owner);
      if (selection?.customProviders === false) discardProviderKeyGrant(migrationMarkerPath(deps), owner);
      if (grant) {
        providerKeyBatch = freezeLocalProviderKeys(dbTmp, targetDb, owner, grant);
        if (!providerKeyBatch) discardProviderKeyGrant(migrationMarkerPath(deps), owner);
      }
    } catch {
      discardProviderKeyGrant(migrationMarkerPath(deps), owner);
      createLogger('localProfileDataMigration').warn('custom provider snapshot unavailable');
    }
    recordModelVisibilityAdoption(targetDb, dbTmp, providerKeyBatch);
    const linked = await claimDatabaseTargetWithoutReplacement(deps, dbTmp, targetDb, providerKeyBatch);
    if (!linked) {
      discardProviderKeyGrant(migrationMarkerPath(deps), owner);
      if (providerKeyBatch) {
        try { discardUnpublishedProviderKeys(targetDb, owner, providerKeyBatch); }
        catch { createLogger('localProfileDataMigration').warn('could not retire unpublished provider key snapshot'); }
      }
      return false;
    }
    published = true;
    flushPublishedDatabase(targetDb);
    if (deps.hasExclusiveSourceAccess && !deps.hasExclusiveSourceAccess()) {
      throw new Error('local profile database adoption deferred: concurrent live instance');
    }
    try {
      discardProviderKeyGrant(migrationMarkerPath(deps), owner);
      if (providerKeyBatch) finishLocalProviderKeys(targetDb, owner);
    } catch {
      createLogger('localProfileDataMigration').warn('custom provider key adoption incomplete');
    }
    return true;
  } catch (error) {
    if (published) await deps.fs.removeIfExists(targetDb);
    throw error;
  } finally {
    await deps.fs.removeIfExists(dbTmp);
  }
}

async function claimDatabaseTargetWithoutReplacement(
  deps: LocalProfileDataMigrationDeps,
  dbTmp: string,
  targetDb: string,
  providerKeyBatch?: string,
): Promise<boolean> {
  try {
    await deps.fs.link(dbTmp, targetDb);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'EEXIST') return false;
    if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'].includes(code ?? '')) {
      throw error;
    }
    try {
      await deps.fs.copyNoReplace(dbTmp, targetDb, providerKeyBatch);
      return true;
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException | null)?.code === 'EEXIST') return false;
      throw fallbackError;
    }
  }
}

async function setAsideEmptyTargetDatabase(
  deps: LocalProfileDataMigrationDeps,
  targetDb: string,
): Promise<void> {
  if (!deps.fs.rename || !deps.fs.consolidateDatabase) {
    throw new Error('empty target database replacement is unavailable');
  }
  await deps.fs.consolidateDatabase(targetDb);
  if (await deps.fs.pathExists(`${targetDb}-wal`)) {
    throw new Error('empty target database still has a write-ahead log');
  }
  await deps.fs.removeIfExists(`${targetDb}-shm`);
  const backup = `${targetDb}.before-guest-adoption-${Date.now()}-${randomUUID().slice(0, 8)}`;
  await deps.fs.rename(targetDb, backup);
  syncMarkerDirectory(targetDb);
}

export async function adoptLocalProfileDatabase(
  ownerId: string,
  deps: LocalProfileDataMigrationDeps,
  options: LocalProfileDatabaseAdoptionOptions = {},
): Promise<LocalProfileDataMigrationResult> {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_PROFILE_DATA_OWNER_ID) {
    return { status: 'no-local-db' };
  }

  const sourceDb = dbPath(deps, LOCAL_PROFILE_DATA_OWNER_ID);
  const targetDb = dbPath(deps, normalizedOwnerId);
  const marker = migrationMarkerPath(deps);
  let lockDb: LocalProfileMigrationLockDb | null = null;
  let sourcePublicationBarrier: Awaited<
    ReturnType<NonNullable<LocalProfileDataMigrationDeps['acquireSourcePublicationBarrier']>>
  > | null = null;
  try {
    lockDb = await acquireLocalProfileMigrationLock(marker, deps.lockJournal);
    const reserve = () => reserveLocalProfileDataOwnerWhileLocked(
      normalizedOwnerId, marker, false, options.grantProviderKeysOnClaim,
    );
    if (options.confirmSelection) {
      recoverPendingLocalProfileMigrationMarker(marker);
      const claim = readLocalProfileDataOwner(deps);
      if (claim.status === 'claimed' && claim.ownerId !== normalizedOwnerId) return { status: 'claimed-by-other-owner' };
      if (claim.status === 'unreadable' || fs.existsSync(`${marker}.release`)) {
        throw new Error('failed to verify local profile owner before guest adoption');
      }
    } else {
      const reservation = reserve();
      if (reservation.status === 'owned-by-other') return { status: 'claimed-by-other-owner' };
      if (reservation.status === 'failed') throw new Error('failed to reserve local profile owner');
    }
    const recovery = await recoverIncompleteDatabasePublication(deps, targetDb);
    if (recovery === 'ambiguous') {
      return {
        status: 'failed',
        error: 'database copy publication has an unproven target owner',
      };
    }
    if (options.workspaces?.length) {
      assertCopiedProjectScheduleBindings(options.workspaces,
        ownerScopedPath(deps.userDataDir, LOCAL_PROFILE_DATA_OWNER_ID, 'bots'));
    }
    const targetState = await databaseFileGroupState(deps, targetDb);
    if (targetState.sidecarExists && !targetState.mainExists) {
      throw new Error('target database sidecar exists without its main database');
    }
    const replaceEmptyTarget =
      targetState.mainExists &&
      options.replaceEmptyTarget !== undefined &&
      (await options.replaceEmptyTarget(targetDb));
    if (!replaceEmptyTarget && (targetState.mainExists || targetState.sidecarExists)) {
      await cleanupTemps(deps, targetDb);
      discardProviderKeyGrant(marker, normalizedOwnerId);
      try {
        if (hasPendingLocalProviderKeys(targetDb, normalizedOwnerId)) {
          sourcePublicationBarrier = (await deps.acquireSourcePublicationBarrier?.()) ?? null;
          if ((sourcePublicationBarrier?.isHeld() ?? true) && (deps.hasExclusiveSourceAccess?.() ?? true)) {
            finishLocalProviderKeys(targetDb, normalizedOwnerId);
          }
        }
      } catch {
        createLogger('localProfileDataMigration').warn('custom provider key adoption deferred');
      }
      return { status: 'target-exists' };
    }
    if (deps.acquireSourcePublicationBarrier) {
      sourcePublicationBarrier = await deps.acquireSourcePublicationBarrier();
    }
    const guardedDeps: LocalProfileDataMigrationDeps = sourcePublicationBarrier
      ? {
          ...deps,
          hasExclusiveSourceAccess: () =>
            sourcePublicationBarrier?.isHeld() === true &&
            (deps.hasExclusiveSourceAccess?.() ?? true),
        }
      : deps;
    const sourceState = await databaseFileGroupState(guardedDeps, sourceDb);
    if (sourceState.sidecarExists && !sourceState.mainExists) {
      throw new Error('source database sidecar exists without its main database');
    }
    if (!sourceState.mainExists) {
      if (guardedDeps.hasExclusiveSourceAccess && !guardedDeps.hasExclusiveSourceAccess()) {
        throw new Error('local profile database adoption deferred: concurrent live instance');
      }
      discardProviderKeyGrant(marker, normalizedOwnerId);
      return { status: 'no-local-db' };
    }
    if (guardedDeps.hasExclusiveSourceAccess && !guardedDeps.hasExclusiveSourceAccess()) {
      throw new Error('local profile database adoption deferred: concurrent live instance');
    }
    const adopted = await copyDatabaseAtomically(
      guardedDeps,
      sourceDb,
      targetDb,
      normalizedOwnerId,
      options,
      async () => {
        if (replaceEmptyTarget && !await options.replaceEmptyTarget?.(targetDb)) {
          throw new Error('target database is no longer empty');
        }
        if (guardedDeps.hasExclusiveSourceAccess && !guardedDeps.hasExclusiveSourceAccess()) {
          throw new Error('local profile database adoption deferred: concurrent live instance');
        }
        if (options.confirmSelection) {
          const reservation = reserve();
          if (reservation.status === 'failed' || reservation.status === 'owned-by-other') {
            throw new Error('failed to reserve local profile owner');
          }
          options.confirmSelection();
        }
        if (replaceEmptyTarget) await setAsideEmptyTargetDatabase(deps, targetDb);
      },
    );
    return adopted ? { status: 'adopted', sourceDb, targetDb } : { status: 'target-exists' };
  } catch (error) {
    if (lockDb) await cleanupTemps(deps, targetDb).catch(() => undefined);
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof UnmigratedGuestCheckoutError ? { reason: 'unmigrated-checkout' as const } : {}),
    };
  } finally {
    if (lockDb) releaseLocalProfileMigrationLock(lockDb);
    await sourcePublicationBarrier?.release().catch(() => undefined);
  }
}

export function createProductionLocalProfileDataMigrationDeps(
  userDataDir: string,
  dbFilePrefix: string,
  hasExclusiveSourceAccess?: () => boolean,
  acquireSourcePublicationBarrier?: LocalProfileDataMigrationDeps['acquireSourcePublicationBarrier'],
): LocalProfileDataMigrationDeps {
  return {
    userDataDir,
    dbFilePrefix,
    fs: realFs,
    ...(hasExclusiveSourceAccess ? { hasExclusiveSourceAccess } : {}),
    ...(acquireSourcePublicationBarrier ? { acquireSourcePublicationBarrier } : {}),
  };
}
