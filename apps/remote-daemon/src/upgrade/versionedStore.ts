import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildRemoteDaemonPaths,
  isSafeVersionString,
  versionDirectoryFor,
  type RemoteDaemonPaths,
} from '../paths.js';

export interface PersistedUpgradeRecord {
  stagedVersion: string | null;
  stagedSha256: string | null;
  stagedAt: number | null;
  activeVersion: string | null;
  previousVersion: string | null;
  pendingCommitVersion: string | null;
  applyAttempts: number;
  lastRollbackAt: number | null;
  rolledBackRelease: { version: string; sha256: string } | null;
}

const DEFAULT_UPGRADE_RECORD: PersistedUpgradeRecord = {
  stagedVersion: null,
  stagedSha256: null,
  stagedAt: null,
  activeVersion: null,
  previousVersion: null,
  pendingCommitVersion: null,
  applyAttempts: 0,
  lastRollbackAt: null,
  rolledBackRelease: null,
};

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const split = (v: string) => {
    const [core, pre = ''] = v.trim().replace(/^v/i, '').split('-', 2);
    const nums = core.split('.').map((part) => {
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    });
    return { nums, pre };
  };
  const va = split(a);
  const vb = split(b);
  const len = Math.max(va.nums.length, vb.nums.length, 3);
  for (let i = 0; i < len; i++) {
    const na = va.nums[i] ?? 0;
    const nb = vb.nums[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre && vb.pre) return 1;
  if (va.pre && !vb.pre) return -1;
  return va.pre > vb.pre ? 1 : -1;
}

export async function computeDirectorySha256(dirPath: string): Promise<string> {
  const root = path.resolve(dirPath);
  const entries: string[] = [];

  async function walk(current: string): Promise<void> {
    const dirents = await fs.readdir(current, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      const full = path.join(current, dirent.name);
      if (dirent.isSymbolicLink()) {
        throw new Error(`STAGED_RELEASE_SYMLINK_REJECTED: ${dirent.name}`);
      }
      if (dirent.isDirectory()) {
        await walk(full);
      } else if (dirent.isFile()) {
        entries.push(full);
      }
    }
  }

  await walk(root);
  const hash = crypto.createHash('sha256');
  for (const file of entries) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    hash.update(`F:${rel}\0`);
    const bytes = await fs.readFile(file);
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\n');
  }
  return hash.digest('hex');
}

async function copyDirectoryVerified(srcDir: string, dstDir: string): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true });
  const dirents = await fs.readdir(srcDir, { withFileTypes: true });
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) {
      throw new Error(`STAGED_RELEASE_SYMLINK_REJECTED: ${dirent.name}`);
    }
    const src = path.join(srcDir, dirent.name);
    const dst = path.join(dstDir, dirent.name);
    if (dirent.isDirectory()) {
      await copyDirectoryVerified(src, dst);
    } else if (dirent.isFile()) {
      const stat = await fs.stat(src);
      await fs.copyFile(src, dst);
      await fs.chmod(dst, stat.mode & 0o777);
    }
  }
}

async function writeAtomicJson(filePath: string, value: unknown, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode });
  await fs.rename(tmp, filePath);
}

async function swapSymlinkAtomic(linkPath: string, targetPath: string): Promise<void> {
  const tmpLink = `${linkPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(targetPath, tmpLink, type);
  try {
    await fs.rename(tmpLink, linkPath);
  } catch (err) {
    if (process.platform === 'win32') {
      try {
        await fs.unlink(linkPath).catch(() => fs.rmdir(linkPath).catch(() => {}));
        await fs.rename(tmpLink, linkPath);
      } catch (retryErr) {
        await fs.unlink(tmpLink).catch(() => fs.rmdir(tmpLink).catch(() => {}));
        throw retryErr;
      }
    } else {
      await fs.rm(tmpLink, { force: true }).catch(() => {});
      throw err;
    }
  }
}

function isContentTaggedVersion(version: string): boolean {
  return /\.r[0-9a-f]+$/i.test(version);
}

function isStaleDowngradeStage(stagedVersion: string, activeVersion: string): boolean {
  if (stagedVersion === activeVersion) return false;
  const cmp = compareSemver(stagedVersion, activeVersion);
  if (cmp < 0) return true;
  return cmp === 0 && !isContentTaggedVersion(stagedVersion) && isContentTaggedVersion(activeVersion);
}

const UPGRADE_RECORD_LOCK_TIMEOUT_MS = 15_000;
const UPGRADE_RECORD_LOCK_STALE_MS = 30_000;
const UPGRADE_RECORD_RECLAIM_STALE_MS = 5_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface LockSnapshot {
  key: string;
  stale: boolean;
}

async function readLockSnapshot(lockFilePath: string, staleMs: number): Promise<LockSnapshot | null> {
  const stat = await fs.stat(lockFilePath).catch(() => null);
  if (!stat) return null;
  const raw = await fs.readFile(lockFilePath, 'utf8').catch(() => null);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const token =
        typeof parsed.token === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(parsed.token)
          ? parsed.token
          : `pid-${parsed.pid}-${Math.floor(stat.mtimeMs)}`;
      return { key: token, stale: !isProcessAlive(parsed.pid) };
    }
  } catch {
  }
  return {
    key: `corrupt-${Math.floor(stat.mtimeMs)}`,
    stale: Date.now() - stat.mtimeMs > staleMs,
  };
}

async function tryReclaimStaleLock(
  lockPath: string,
  observed: LockSnapshot,
  deadline: number,
): Promise<boolean> {
  if (!observed.stale) return false;
  for (let attempt = 0; Date.now() < deadline; attempt += 1) {
    const reclaimPath = `${lockPath}.reclaim-${observed.key}-${attempt}`;
    let reclaimHandle: fs.FileHandle | null = null;
    try {
      reclaimHandle = await fs.open(reclaimPath, 'wx', 0o600);
      await reclaimHandle.writeFile(JSON.stringify({ pid: process.pid }), 'utf8');
      await reclaimHandle.close();
      reclaimHandle = null;
    } catch (error) {
      if (reclaimHandle) {
        await reclaimHandle.close().catch(() => {});
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const reclaimSnapshot = await readLockSnapshot(reclaimPath, UPGRADE_RECORD_RECLAIM_STALE_MS);
        if (reclaimSnapshot?.stale) {
          continue;
        }
      }
      return false;
    }
    const current = await readLockSnapshot(lockPath, UPGRADE_RECORD_LOCK_STALE_MS);
    if (!current || !current.stale || current.key !== observed.key) {
      return false;
    }
    await fs.unlink(lockPath).catch(() => {});
    return true;
  }
  return false;
}

async function pruneOldReclaimTombstones(lockPath: string): Promise<void> {
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.reclaim-`;
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const cutoff = Date.now() - UPGRADE_RECORD_LOCK_STALE_MS;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const full = path.join(dir, entry);
    const stat = await fs.stat(full).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) {
      await fs.unlink(full).catch(() => {});
    }
  }
}

export class VersionedDaemonStore {
  readonly paths: RemoteDaemonPaths;

  constructor(root: string) {
    this.paths = buildRemoteDaemonPaths(root);
  }

  private async withUpgradeRecordLock<T>(operation: () => Promise<T>): Promise<T> {
    await this.ensureLayout();
    const lockPath = `${this.paths.upgradeStateFile}.lock`;
    const token = crypto.randomUUID();
    const deadline = Date.now() + UPGRADE_RECORD_LOCK_TIMEOUT_MS;
    let handle: fs.FileHandle | null = null;
    while (!handle) {
      try {
        handle = await fs.open(lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }), 'utf8');
      } catch (error) {
        if (handle) {
          await handle.close().catch(() => {});
          handle = null;
          await fs.unlink(lockPath).catch(() => {});
          throw error;
        }
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const snapshot = await readLockSnapshot(lockPath, UPGRADE_RECORD_LOCK_STALE_MS);
        if (snapshot?.stale && (await tryReclaimStaleLock(lockPath, snapshot, deadline))) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('UPGRADE_RECORD_LOCK_TIMEOUT');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      await pruneOldReclaimTombstones(lockPath);
      return await operation();
    } finally {
      const stillOwned = await fs
        .readFile(lockPath, 'utf8')
        .then((raw) => (JSON.parse(raw) as { token?: unknown }).token === token)
        .catch(() => false);
      await handle.close().catch(() => {});
      if (stillOwned) {
        await fs.unlink(lockPath).catch(() => {});
      }
    }
  }

  async ensureLayout(): Promise<void> {
    await fs.mkdir(this.paths.versionsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.paths.stateDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.paths.logsDir, { recursive: true, mode: 0o700 });
  }

  async readUpgradeRecord(): Promise<PersistedUpgradeRecord> {
    try {
      const raw = await fs.readFile(this.paths.upgradeStateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedUpgradeRecord>;
      return { ...DEFAULT_UPGRADE_RECORD, ...parsed };
    } catch {
      return { ...DEFAULT_UPGRADE_RECORD };
    }
  }

  async writeUpgradeRecord(record: PersistedUpgradeRecord): Promise<void> {
    await this.ensureLayout();
    await writeAtomicJson(this.paths.upgradeStateFile, record, 0o600);
  }

  private async clearStaleDowngradeStageLocked(
    record: PersistedUpgradeRecord,
    activeVersion: string,
  ): Promise<PersistedUpgradeRecord> {
    if (
      record.stagedVersion &&
      record.stagedVersion !== record.pendingCommitVersion &&
      isStaleDowngradeStage(record.stagedVersion, activeVersion)
    ) {
      const next: PersistedUpgradeRecord = {
        ...record,
        stagedVersion: null,
        stagedSha256: null,
        stagedAt: null,
        applyAttempts: record.pendingCommitVersion ? record.applyAttempts : 0,
      };
      await this.writeUpgradeRecord(next);
      return next;
    }
    return record;
  }

  private async commitRestoredPointerLocked(
    version: string,
    record: PersistedUpgradeRecord,
    targetDir: string,
  ): Promise<void> {
    await swapSymlinkAtomic(this.paths.currentLink, targetDir);
    await writeAtomicJson(this.paths.currentPointerFile, { version }, 0o600);
    if (
      record.stagedVersion &&
      record.stagedVersion !== record.pendingCommitVersion &&
      isStaleDowngradeStage(record.stagedVersion, version)
    ) {
      await this.writeUpgradeRecord({
        ...record,
        activeVersion: version,
        stagedVersion: null,
        stagedSha256: null,
        stagedAt: null,
        applyAttempts: record.pendingCommitVersion ? record.applyAttempts : 0,
      });
    }
  }

  async restoreActivePointer(
    version: string,
    canActivate?: () => boolean,
  ): Promise<boolean> {
    if (!isSafeVersionString(version)) return false;
    const targetDir = versionDirectoryFor(this.paths, version);
    const hasEntry = await fs
      .stat(path.join(targetDir, 'daemon.mjs'))
      .then((s) => s.isFile())
      .catch(() => false);
    if (!hasEntry) return false;
    return this.withUpgradeRecordLock(async () => {
      if (canActivate && !canActivate()) return false;
      if ((await this.readActiveVersion()) !== null) return false;
      const record = await this.readUpgradeRecord();
      if (record.activeVersion !== version) return false;
      await this.commitRestoredPointerLocked(version, record, targetDir);
      return true;
    });
  }

  async restoreLatestActivePointer(
    minVersion: string,
    canActivate?: () => boolean,
  ): Promise<{ status: 'restored' | 'already-active' | 'aborted' | 'missing'; version: string | null }> {
    return this.withUpgradeRecordLock(async () => {
      const currentActive = await this.readActiveVersion();
      if (currentActive !== null) {
        await this.clearStaleDowngradeStageLocked(await this.readUpgradeRecord(), currentActive);
        return { status: 'already-active', version: currentActive };
      }
      const record = await this.readUpgradeRecord();
      const recordedActive = record.activeVersion;
      if (
        !recordedActive ||
        !isSafeVersionString(recordedActive) ||
        compareSemver(recordedActive, minVersion) < 0
      ) {
        return { status: 'missing', version: null };
      }
      const targetDir = versionDirectoryFor(this.paths, recordedActive);
      const hasEntry = await fs
        .stat(path.join(targetDir, 'daemon.mjs'))
        .then((s) => s.isFile())
        .catch(() => false);
      if (!hasEntry) {
        return { status: 'missing', version: null };
      }
      if (canActivate && !canActivate()) {
        return { status: 'aborted', version: null };
      }
      await this.commitRestoredPointerLocked(recordedActive, record, targetDir);
      return { status: 'restored', version: recordedActive };
    });
  }

  async readActiveVersion(): Promise<string | null> {
    try {
      const raw = await fs.readFile(this.paths.currentPointerFile, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && isSafeVersionString(parsed.version)) {
        return parsed.version;
      }
    } catch {
    }
    try {
      const resolved = await fs.readlink(this.paths.currentLink);
      const base = path.basename(resolved);
      return isSafeVersionString(base) ? base : null;
    } catch {
      return null;
    }
  }

  async stageVersion(params: {
    version: string;
    sourceDir: string;
    expectedSha256: string;
    runningVersion: string;
    allowSameOrOlder?: boolean;
    requireNoActivePointer?: boolean;
    nowMs?: number;
  }): Promise<PersistedUpgradeRecord> {
    const { version, sourceDir, runningVersion, allowSameOrOlder = false } = params;
    const expectedSha = params.expectedSha256.trim().toLowerCase();
    if (!isSafeVersionString(version)) {
      throw new Error(`INVALID_DAEMON_VERSION: ${version}`);
    }
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error('INVALID_DAEMON_SHA256');
    }
    if (!allowSameOrOlder && compareSemver(version, runningVersion) <= 0) {
      throw new Error(`NON_UPGRADE_VERSION: running=${runningVersion} candidate=${version}`);
    }

    if (params.requireNoActivePointer && (await this.readActiveVersion()) !== null) {
      const adopted = await this.withUpgradeRecordLock(async () => {
        const activePointer = await this.readActiveVersion();
        if (activePointer === null) return null;
        return await this.clearStaleDowngradeStageLocked(await this.readUpgradeRecord(), activePointer);
      });
      if (adopted) return adopted;
    }

    const record = await this.readUpgradeRecord();
    const failed = record.rolledBackRelease;
    if (failed?.version === version && failed.sha256 === expectedSha) {
      throw new Error('RELEASE_PREVIOUSLY_ROLLED_BACK');
    }

    await this.ensureLayout();
    const targetDir = versionDirectoryFor(this.paths, version);

    const stagingDir = path.join(
      this.paths.versionsDir,
      `.staging-${process.pid}-${crypto.randomUUID()}`,
    );
    try {
      await copyDirectoryVerified(sourceDir, stagingDir);
      const hasEntry = await fs
        .stat(path.join(stagingDir, 'daemon.mjs'))
        .then((s) => s.isFile())
        .catch(() => false);
      if (!hasEntry) {
        throw new Error('STAGED_RELEASE_MISSING_ENTRY: daemon.mjs not found');
      }
      const actualSha = await computeDirectorySha256(stagingDir);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA256_MISMATCH: expected=${expectedSha} actual=${actualSha}`);
      }

      if (version === runningVersion) {
        throw new Error('CANNOT_OVERWRITE_RUNNING_VERSION');
      }
      return await this.withUpgradeRecordLock(async () => {
        const latest = await this.readUpgradeRecord();
        if (params.requireNoActivePointer) {
          const activePointer = await this.readActiveVersion();
          if (activePointer !== null) {
            await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
            return await this.clearStaleDowngradeStageLocked(latest, activePointer);
          }
        }
        const latestFailed = latest.rolledBackRelease;
        if (latestFailed?.version === version && latestFailed.sha256 === expectedSha) {
          throw new Error('RELEASE_PREVIOUSLY_ROLLED_BACK');
        }
        const existing = await fs
          .stat(targetDir)
          .then(() => true)
          .catch(() => false);
        if (existing) {
          const existingSha = await computeDirectorySha256(targetDir).catch(() => '');
          if (existingSha === expectedSha) {
            await fs.rm(stagingDir, { recursive: true, force: true });
          } else {
            const backupDir = `${targetDir}.replacing-${process.pid}-${crypto.randomUUID()}`;
            await fs.rename(targetDir, backupDir);
            try {
              await fs.rename(stagingDir, targetDir);
            } catch (renameErr) {
              await fs.rename(backupDir, targetDir).catch(() => {});
              throw renameErr;
            }
            await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
          }
        } else {
          await fs.rename(stagingDir, targetDir);
        }
        const next: PersistedUpgradeRecord = {
          ...latest,
          activeVersion: latest.activeVersion ?? runningVersion,
          stagedVersion: version,
          stagedSha256: expectedSha,
          stagedAt: params.nowMs ?? Date.now(),
          applyAttempts: latest.pendingCommitVersion ? latest.applyAttempts : 0,
        };
        await this.writeUpgradeRecord(next);
        return next;
      });
    } catch (err) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async activateStagedVersion(
    runningVersion: string,
    canActivate?: () => boolean,
    options?: { requireNoActivePointer?: boolean },
  ): Promise<{
    activatedVersion: string;
    previousVersion: string;
    activeDir: string;
  }> {
    const initial = await this.readUpgradeRecord();
    const initialTarget =
      initial.stagedVersion && isSafeVersionString(initial.stagedVersion)
        ? initial.stagedVersion
        : null;
    let verifiedSha: string | null = null;
    if (initialTarget && initial.stagedSha256) {
      const initialTargetDir = versionDirectoryFor(this.paths, initialTarget);
      const actual = await computeDirectorySha256(initialTargetDir).catch(() => null);
      if (actual === initial.stagedSha256) {
        verifiedSha = actual;
      }
    }
    return this.withUpgradeRecordLock(async () => {
      const record = await this.readUpgradeRecord();
      if (options?.requireNoActivePointer) {
        const currentActive = await this.readActiveVersion();
        if (currentActive !== null) {
          await this.clearStaleDowngradeStageLocked(record, currentActive);
          throw new Error('ACTIVE_POINTER_ALREADY_SET');
        }
      }
      const targetVersion = record.stagedVersion;
      if (!targetVersion || !isSafeVersionString(targetVersion)) {
        throw new Error('NO_STAGED_VERSION');
      }
      const targetDir = versionDirectoryFor(this.paths, targetVersion);
      if (record.stagedSha256) {
        if (targetVersion !== initialTarget || record.stagedSha256 !== verifiedSha) {
          const actual = await computeDirectorySha256(targetDir);
          if (actual !== record.stagedSha256) {
            throw new Error('STAGED_VERSION_CORRUPTED');
          }
        }
      }
      if (canActivate && !canActivate()) {
        throw new Error('ACTIVATION_ABORTED_BUSY');
      }

      const prevVersion =
        isSafeVersionString(runningVersion) &&
        runningVersion !== '0.0.0' &&
        runningVersion !== targetVersion
          ? runningVersion
          : record.activeVersion && record.activeVersion !== targetVersion
            ? record.activeVersion
            : runningVersion;
      const prevDir = versionDirectoryFor(this.paths, prevVersion);
      const prevExists = await fs
        .stat(prevDir)
        .then(() => true)
        .catch(() => false);

      if (prevExists) {
        await swapSymlinkAtomic(this.paths.previousLink, prevDir);
        await writeAtomicJson(this.paths.previousPointerFile, { version: prevVersion }, 0o600);
      }

      await swapSymlinkAtomic(this.paths.currentLink, targetDir);
      await writeAtomicJson(this.paths.currentPointerFile, { version: targetVersion }, 0o600);

      const next: PersistedUpgradeRecord = {
        ...record,
        activeVersion: targetVersion,
        previousVersion: prevExists ? prevVersion : record.previousVersion,
        pendingCommitVersion: targetVersion,
        applyAttempts: 0,
      };
      await this.writeUpgradeRecord(next);

      return {
        activatedVersion: targetVersion,
        previousVersion: prevVersion,
        activeDir: targetDir,
      };
    });
  }

  async revertPendingActivation(runningVersion: string): Promise<void> {
    if (!isSafeVersionString(runningVersion)) return;
    const runningDir = versionDirectoryFor(this.paths, runningVersion);
    const exists = await fs
      .stat(runningDir)
      .then(() => true)
      .catch(() => false);
    if (!exists) return;
    await this.withUpgradeRecordLock(async () => {
      const record = await this.readUpgradeRecord();
      await swapSymlinkAtomic(this.paths.currentLink, runningDir);
      await writeAtomicJson(this.paths.currentPointerFile, { version: runningVersion }, 0o600);
      await this.writeUpgradeRecord({
        ...record,
        activeVersion: runningVersion,
        pendingCommitVersion: null,
        applyAttempts: 0,
      });
    });
  }

  async commitRunningVersion(runningVersion: string): Promise<PersistedUpgradeRecord> {
    const next = await this.withUpgradeRecordLock(async () => {
      const record = await this.readUpgradeRecord();
      const updated: PersistedUpgradeRecord = {
        ...record,
        activeVersion: runningVersion,
        stagedVersion: record.stagedVersion === runningVersion ? null : record.stagedVersion,
        stagedSha256: record.stagedVersion === runningVersion ? null : record.stagedSha256,
        stagedAt: record.stagedVersion === runningVersion ? null : record.stagedAt,
        pendingCommitVersion: null,
        applyAttempts: 0,
      };
      await this.writeUpgradeRecord(updated);
      return updated;
    });
    await this.pruneOldVersions([
      runningVersion,
      next.previousVersion,
      next.stagedVersion,
    ].filter((v): v is string => Boolean(v)));
    return next;
  }

  async evaluateStartupRollback(params: {
    maxAttempts?: number;
    nowMs?: number;
  } = {}): Promise<{ rolledBack: boolean; restoredVersion: string | null }> {
    return this.withUpgradeRecordLock(async () => {
      const maxAttempts = params.maxAttempts ?? 2;
      const record = await this.readUpgradeRecord();
      if (!record.pendingCommitVersion) {
        return { rolledBack: false, restoredVersion: null };
      }
      if (record.applyAttempts < maxAttempts) {
        await this.writeUpgradeRecord({
          ...record,
          applyAttempts: record.applyAttempts + 1,
        });
        return { rolledBack: false, restoredVersion: null };
      }
      const fallback = record.previousVersion;
      if (!fallback || !isSafeVersionString(fallback)) {
        return { rolledBack: false, restoredVersion: null };
      }
      const fallbackDir = versionDirectoryFor(this.paths, fallback);
      const exists = await fs
        .stat(fallbackDir)
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        return { rolledBack: false, restoredVersion: null };
      }

      await swapSymlinkAtomic(this.paths.currentLink, fallbackDir);
      await writeAtomicJson(this.paths.currentPointerFile, { version: fallback }, 0o600);
      await this.writeUpgradeRecord({
        ...record,
        activeVersion: fallback,
        stagedVersion: null,
        stagedSha256: null,
        stagedAt: null,
        pendingCommitVersion: null,
        applyAttempts: 0,
        lastRollbackAt: params.nowMs ?? Date.now(),
        rolledBackRelease: record.stagedVersion === record.pendingCommitVersion && record.stagedSha256
          ? { version: record.pendingCommitVersion, sha256: record.stagedSha256 }
          : null,
      });
      return { rolledBack: true, restoredVersion: fallback };
    });
  }

  async pruneOldVersions(keepVersions: readonly string[]): Promise<void> {
    const keep = new Set(keepVersions);
    const entries = await fs.readdir(this.paths.versionsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (keep.has(entry.name)) continue;
      await fs.rm(path.join(this.paths.versionsDir, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }
}
