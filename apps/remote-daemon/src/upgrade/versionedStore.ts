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

export interface StartupLaunchDecision {
  rolledBack: boolean;
  restoredVersion: string | null;
  activeVersion: string | null;
  rollbackUnavailable: boolean;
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

type ActivationRollbackStage = 'restore_current_link' | 'restore_upgrade_record';

const SAFE_ROLLBACK_ERROR_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EEXIST',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'ENOTEMPTY',
  'EPERM',
  'EROFS',
  'EXDEV',
]);
const ROLLBACK_WARN_THROTTLE_MS = 60_000;
const ROLLBACK_WARN_MAX_KEYS = 64;
const rollbackWarnTimestamps = new Map<string, number>();

function toSafeRollbackErrorCode(error: unknown): string {
  try {
    if (error && typeof error === 'object') {
      const code = (error as NodeJS.ErrnoException).code;
      if (typeof code === 'string' && SAFE_ROLLBACK_ERROR_CODES.has(code)) {
        return code;
      }
    }
  } catch {
  }
  return 'UNKNOWN';
}

function warnActivationRollbackFailure(stage: ActivationRollbackStage, error: unknown): void {
  const code = toSafeRollbackErrorCode(error);
  const key = `${stage}:${code}`;
  let now = 0;
  try {
    now = Date.now();
  } catch {
    now = 0;
  }
  const last = rollbackWarnTimestamps.get(key);
  if (last !== undefined && now >= last && now - last < ROLLBACK_WARN_THROTTLE_MS) {
    return;
  }
  if (rollbackWarnTimestamps.size >= ROLLBACK_WARN_MAX_KEYS && !rollbackWarnTimestamps.has(key)) {
    const oldestKey = rollbackWarnTimestamps.keys().next().value;
    if (oldestKey !== undefined) rollbackWarnTimestamps.delete(oldestKey);
  }
  rollbackWarnTimestamps.set(key, now);
  try {
    console.warn('[cindy-remote-daemon] activation rollback step failed', { stage, code });
  } catch {
  }
}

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
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function removeLinkIfExists(linkPath: string): Promise<void> {
  try {
    await fs.unlink(linkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return;
    if (process.platform === 'win32') {
      try {
        await fs.rmdir(linkPath);
        return;
      } catch (rmdirErr) {
        if ((rmdirErr as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
        throw rmdirErr;
      }
    }
    throw err;
  }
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

type PointerReadOutcome =
  | { kind: 'ok'; version: string }
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'error'; code: string };

export class VersionedDaemonStore {
  readonly paths: RemoteDaemonPaths;

  constructor(root: string) {
    this.paths = buildRemoteDaemonPaths(root);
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

  private async readPointerStateDetailed(): Promise<{
    json: PointerReadOutcome;
    link: PointerReadOutcome;
  }> {
    let json: PointerReadOutcome;
    try {
      const raw = await fs.readFile(this.paths.currentPointerFile, 'utf8');
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          typeof (parsed as { version?: unknown }).version === 'string' &&
          isSafeVersionString((parsed as { version: string }).version)
        ) {
          json = { kind: 'ok', version: (parsed as { version: string }).version };
        } else {
          json = { kind: 'invalid' };
        }
      } catch {
        json = { kind: 'invalid' };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        json = { kind: 'missing' };
      } else if (code === 'EISDIR') {
        json = { kind: 'invalid' };
      } else {
        json = { kind: 'error', code: typeof code === 'string' ? code : 'UNKNOWN' };
      }
    }

    let link: PointerReadOutcome;
    try {
      const resolved = await fs.readlink(this.paths.currentLink);
      const base = path.basename(resolved);
      link = isSafeVersionString(base) ? { kind: 'ok', version: base } : { kind: 'invalid' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        link = { kind: 'missing' };
      } else if (code === 'EINVAL') {
        link = { kind: 'invalid' };
      } else {
        link = { kind: 'error', code: typeof code === 'string' ? code : 'UNKNOWN' };
      }
    }

    return { json, link };
  }

  async readPointerState(): Promise<{ jsonVersion: string | null; linkVersion: string | null }> {
    const { json, link } = await this.readPointerStateDetailed();
    return {
      jsonVersion: json.kind === 'ok' ? json.version : null,
      linkVersion: link.kind === 'ok' ? link.version : null,
    };
  }

  async readActiveVersion(): Promise<string | null> {
    const { jsonVersion, linkVersion } = await this.readPointerState();
    return jsonVersion ?? linkVersion;
  }

  async stageVersion(params: {
    version: string;
    sourceDir: string;
    expectedSha256: string;
    runningVersion: string;
    allowSameOrOlder?: boolean;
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
      const existing = await fs
        .stat(targetDir)
        .then(() => true)
        .catch(() => false);
      if (existing) {
        const existingSha = await computeDirectorySha256(targetDir).catch(() => '');
        if (existingSha !== expectedSha) {
          await fs.rm(targetDir, { recursive: true, force: true });
          await fs.rename(stagingDir, targetDir);
        } else {
          await fs.rm(stagingDir, { recursive: true, force: true });
        }
      } else {
        await fs.rename(stagingDir, targetDir);
      }
    } catch (err) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    const next: PersistedUpgradeRecord = {
      ...record,
      activeVersion: record.activeVersion ?? runningVersion,
      stagedVersion: version,
      stagedSha256: expectedSha,
      stagedAt: params.nowMs ?? Date.now(),
      applyAttempts: 0,
    };
    await this.writeUpgradeRecord(next);
    return next;
  }

  async activateStagedVersion(
    runningVersion: string,
    canActivate?: () => boolean,
  ): Promise<{
    activatedVersion: string;
    previousVersion: string;
    activeDir: string;
  }> {
    const record = await this.readUpgradeRecord();
    const targetVersion = record.stagedVersion;
    if (!targetVersion || !isSafeVersionString(targetVersion)) {
      throw new Error('NO_STAGED_VERSION');
    }
    const targetDir = versionDirectoryFor(this.paths, targetVersion);
    if (record.stagedSha256) {
      const actual = await computeDirectorySha256(targetDir);
      if (actual !== record.stagedSha256) {
        throw new Error('STAGED_VERSION_CORRUPTED');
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

    const priorCurrentTarget = prevExists
      ? prevDir
      : await fs.readlink(this.paths.currentLink).catch(() => null);

    const next: PersistedUpgradeRecord = {
      ...record,
      activeVersion: targetVersion,
      previousVersion: prevExists ? prevVersion : record.previousVersion,
      pendingCommitVersion: targetVersion,
      applyAttempts: 0,
    };
    await this.writeUpgradeRecord(next);

    try {
      await swapSymlinkAtomic(this.paths.currentLink, targetDir);
      await writeAtomicJson(this.paths.currentPointerFile, { version: targetVersion }, 0o600);
    } catch (err) {
      let linkRestored = false;
      try {
        if (priorCurrentTarget !== null) {
          await swapSymlinkAtomic(this.paths.currentLink, priorCurrentTarget);
        } else {
          await removeLinkIfExists(this.paths.currentLink);
        }
        linkRestored = true;
      } catch (restoreErr) {
        warnActivationRollbackFailure('restore_current_link', restoreErr);
      }
      if (linkRestored) {
        try {
          await this.writeUpgradeRecord(record);
        } catch (recordErr) {
          warnActivationRollbackFailure('restore_upgrade_record', recordErr);
        }
      }
      throw err;
    }

    return {
      activatedVersion: targetVersion,
      previousVersion: prevVersion,
      activeDir: targetDir,
    };
  }

  async revertPendingActivation(runningVersion: string): Promise<void> {
    if (!isSafeVersionString(runningVersion)) return;
    const runningDir = versionDirectoryFor(this.paths, runningVersion);
    const exists = await fs
      .stat(runningDir)
      .then(() => true)
      .catch(() => false);
    if (!exists) return;
    const record = await this.readUpgradeRecord();
    await swapSymlinkAtomic(this.paths.currentLink, runningDir);
    await writeAtomicJson(this.paths.currentPointerFile, { version: runningVersion }, 0o600);
    await this.writeUpgradeRecord({
      ...record,
      activeVersion: runningVersion,
      pendingCommitVersion: null,
      applyAttempts: 0,
    });
  }

  async commitRunningVersion(runningVersion: string): Promise<PersistedUpgradeRecord> {
    const record = await this.readUpgradeRecord();
    const next: PersistedUpgradeRecord = {
      ...record,
      activeVersion: runningVersion,
      stagedVersion: record.stagedVersion === runningVersion ? null : record.stagedVersion,
      stagedSha256: record.stagedVersion === runningVersion ? null : record.stagedSha256,
      stagedAt: record.stagedVersion === runningVersion ? null : record.stagedAt,
      pendingCommitVersion: null,
      applyAttempts: 0,
    };
    await this.writeUpgradeRecord(next);
    await this.pruneOldVersions([
      runningVersion,
      next.previousVersion,
      next.stagedVersion,
    ].filter((v): v is string => Boolean(v)));
    return next;
  }

  async prepareStartupLaunch(params: {
    maxAttempts?: number;
    nowMs?: number;
    launchingVersion?: string;
  } = {}): Promise<StartupLaunchDecision> {
    const maxAttempts = params.maxAttempts ?? 2;
    const record = await this.readUpgradeRecord();
    const pointers = await this.readPointerStateDetailed();
    const jsonVersion = pointers.json.kind === 'ok' ? pointers.json.version : null;
    const linkVersion = pointers.link.kind === 'ok' ? pointers.link.version : null;
    const pointerSelected = jsonVersion ?? linkVersion;
    const selected = params.launchingVersion ?? pointerSelected;
    const pending = record.pendingCommitVersion;

    if (!pending) {
      return {
        rolledBack: false,
        restoredVersion: null,
        activeVersion: selected,
        rollbackUnavailable: false,
      };
    }

    const jsonUncertain = pointers.json.kind === 'error';
    const linkUncertain =
      pointers.link.kind === 'error' && (pointers.json.kind !== 'ok' || pointers.json.version !== pending);
    if (jsonUncertain || linkUncertain) {
      throw new Error('REMOTE_DAEMON_POINTER_READ_FAILED');
    }

    if (
      params.launchingVersion !== undefined &&
      params.launchingVersion !== pending &&
      pointerSelected === pending
    ) {
      throw new Error('REMOTE_DAEMON_PENDING_ACTIVATION_VERSION_MISMATCH');
    }

    let effectiveLinkVersion = linkVersion;
    if (
      jsonVersion !== null &&
      jsonVersion !== pending &&
      linkVersion === pending
    ) {
      const activeDir = versionDirectoryFor(this.paths, jsonVersion);
      const activeExists = await fs
        .stat(activeDir)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!activeExists) {
        throw new Error('REMOTE_DAEMON_ACTIVE_VERSION_MISSING');
      }
      await swapSymlinkAtomic(this.paths.currentLink, activeDir);
      effectiveLinkVersion = jsonVersion;
    }

    if (selected === null) {
      return {
        rolledBack: false,
        restoredVersion: null,
        activeVersion: null,
        rollbackUnavailable: false,
      };
    }

    if (selected !== pending) {
      const dualConfirmedOld =
        jsonVersion === selected &&
        effectiveLinkVersion === selected &&
        pointerSelected === selected &&
        (selected === record.previousVersion || selected === record.activeVersion);
      if (record.applyAttempts >= maxAttempts && dualConfirmedOld) {
        const selectedDir = versionDirectoryFor(this.paths, selected);
        const selectedExists = await fs
          .stat(selectedDir)
          .then((s) => s.isDirectory())
          .catch(() => false);
        if (selectedExists) {
          await this.writeUpgradeRecord({
            ...record,
            activeVersion: selected,
            stagedVersion: record.stagedVersion === pending ? null : record.stagedVersion,
            stagedSha256: record.stagedVersion === pending ? null : record.stagedSha256,
            stagedAt: record.stagedVersion === pending ? null : record.stagedAt,
            pendingCommitVersion: null,
            applyAttempts: 0,
          });
        }
      }
      return {
        rolledBack: false,
        restoredVersion: null,
        activeVersion: selected,
        rollbackUnavailable: false,
      };
    }

    if (record.applyAttempts < maxAttempts) {
      await this.writeUpgradeRecord({
        ...record,
        applyAttempts: record.applyAttempts + 1,
      });
      return {
        rolledBack: false,
        restoredVersion: null,
        activeVersion: pending,
        rollbackUnavailable: false,
      };
    }

    const fallback = record.previousVersion;
    if (!fallback || !isSafeVersionString(fallback)) {
      return {
        rolledBack: false,
        restoredVersion: null,
        activeVersion: pending,
        rollbackUnavailable: true,
      };
    }
    const fallbackDir = versionDirectoryFor(this.paths, fallback);
    const exists = await fs
      .stat(fallbackDir)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!exists) {
      return {
        rolledBack: false,
        restoredVersion: null,
        activeVersion: pending,
        rollbackUnavailable: true,
      };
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
      rolledBackRelease: record.stagedVersion === pending && record.stagedSha256
        ? { version: pending, sha256: record.stagedSha256 }
        : null,
    });
    return {
      rolledBack: true,
      restoredVersion: fallback,
      activeVersion: fallback,
      rollbackUnavailable: false,
    };
  }

  async evaluateStartupRollback(params: {
    maxAttempts?: number;
    nowMs?: number;
    launchingVersion?: string;
  } = {}): Promise<{ rolledBack: boolean; restoredVersion: string | null }> {
    const { rolledBack, restoredVersion } = await this.prepareStartupLaunch(params);
    return { rolledBack, restoredVersion };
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
