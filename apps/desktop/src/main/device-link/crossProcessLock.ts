import { realpathForContainment } from '../utils/maintenanceDirectory.js';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { createLogger } from '../logger';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const log = createLogger('device-link:cross-process-lock');

export const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;
const LOCK_RETRY_MS = 40;
const MAX_TAKEOVERS = 3;
const LOCK_HEARTBEAT_MS = 2_000;
const LEGACY_PID_REUSE_TOLERANCE_MS = 2_000;
const REMOVE_RETRY_ATTEMPTS = 3;
const EMPTY_DIR_REMOVE_RETRY_ATTEMPTS = 5;
const RELEASE_GATE_WAIT_MS = 3_000;
const execFileAsync = promisify(execFile);

type ExecFileResult = { stdout: string };
type ExecFileRunner = (
  file: string,
  args: string[],
  options: {
    encoding: 'utf8';
    timeout: number;
    windowsHide?: boolean;
    env?: NodeJS.ProcessEnv;
  },
) => Promise<ExecFileResult>;

export type LockStatus = { held: true } | { held: false; reason: 'busy' | 'unavailable' };

export type LockFailureCode =
  | 'lock-fresh'
  | 'owner-active-stale-heartbeat'
  | 'owner-liveness-unverified'
  | 'lock-record-invalid'
  | 'reclaim-in-progress'
  | 'stale-takeover-failed'
  | 'lock-state-changed'
  | 'publication-failed'
  | 'identity-unavailable'
  | 'deadline-exceeded';

export interface FileLockOptions {
  label: string;
  waitMs?: number;
  beforeAttempt?: () => void;
}

export interface SecurityBoundaryLockOptions extends FileLockOptions {
  onFailure?: (failure: { reason: 'busy' | 'unavailable'; code: LockFailureCode }) => void;
  reclaimFreshDeadOwner?: boolean;
}

interface LockRecord {
  pid: number;
  startedAt: number;
  nonce: string | null;
  processStartIdentity: string | null;
  state: 'held' | 'released';
}

type ReadLockRecord = LockRecord | 'missing' | 'malformed' | 'unreadable';
interface MalformedLockIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}
type StaleLockCandidate =
  | { kind: 'record'; record: LockRecord }
  | { kind: 'malformed'; identity: MalformedLockIdentity };
interface ProcessIdentity {
  key: string;
  startedAtMs: number | null;
}
type ProcessIdentityProbe =
  | { status: 'found'; identity: ProcessIdentity }
  | { status: 'missing' }
  | { status: 'unavailable' };
type ProcessIdentityProbeOverride = (pid: number) => Promise<ProcessIdentityProbe>;
type PublishedLock = {
  handle: Awaited<ReturnType<typeof fsp.open>>;
  nonce: string;
  record: LockRecord;
};
type AdvisoryPublishedLock = {
  nonce: string;
};
type AdvisoryLockRecord = {
  pid: number;
  nonce: string | null;
};
type AdvisoryStaleCandidate = {
  identity: MalformedLockIdentity;
  record: AdvisoryLockRecord | null;
};
type AdvisoryReclaimGate = {
  dirPath: string;
  filePath: string;
  nonce: string;
  heartbeat: ReturnType<typeof setInterval>;
};
type ReclaimGate = {
  dirPath: string;
  filePath: string;
  lock: PublishedLock;
  heartbeat: ReturnType<typeof setInterval>;
};

let currentProcessIdentityPromise: Promise<ProcessIdentity | null> | null = null;
let processIdentityProbeOverride: ProcessIdentityProbeOverride | null = null;
const pendingOwnRecordRecovery = new Map<string, string>();
const pendingAdvisoryRecovery = new Map<string, string>();
const pendingOwnGateCleanup = new Set<string>();

class AdmissionDeniedError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super('lock admission denied');
    this.original = original;
  }
}

function checkAdmission(beforeAttempt?: () => void): void {
  if (!beforeAttempt) return;
  try {
    beforeAttempt();
  } catch (error) {
    throw new AdmissionDeniedError(error);
  }
}

function gateReleaseMarkerPath(gatePath: string): string {
  return `${gatePath}.released`;
}

export async function withCrossProcessLock<T>(
  lockPath: string,
  opts: FileLockOptions,
  task: (status: LockStatus) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + (opts.waitMs ?? LOCK_WAIT_MS);
  let held = false;
  let reason: 'busy' | 'unavailable' = 'unavailable';
  let takeovers = 0;
  let ownLock: AdvisoryPublishedLock | null = null;

  for (;;) {
    const guardAttempt = () => {
      signal?.throwIfAborted();
      opts.beforeAttempt?.();
    };
    guardAttempt();
    await recoverPendingAdvisoryLock(lockPath);
    if (await ordinaryReclaimInProgress(lockPath, guardAttempt)) {
      reason = 'busy';
      if (Date.now() >= deadline) break;
      await sleep(LOCK_RETRY_MS);
      continue;
    }
    guardAttempt();
    try {
      ownLock = await publishAdvisoryLock(lockPath, guardAttempt);
    } catch (error) {
      if (error instanceof AdmissionDeniedError) throw error.original;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST' && code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') {
        reason = 'unavailable';
        break;
      }
      const stale = takeovers < MAX_TAKEOVERS
        ? await inspectStaleAdvisoryLock(lockPath)
        : null;
      if (stale) {
        guardAttempt();
        takeovers += 1;
        const takeover = await quarantineAdvisoryLock(lockPath, stale, guardAttempt);
        if (takeover === 'taken' || takeover === 'changed') continue;
        reason = 'busy';
        break;
      }
      if (Date.now() >= deadline) {
        reason = 'busy';
        break;
      }
      await sleep(LOCK_RETRY_MS);
      continue;
    }
    try {
      if (await ordinaryReclaimInProgress(lockPath, guardAttempt)) {
        await releaseAdvisoryLock(lockPath, opts.label, ownLock);
        ownLock = null;
        reason = 'busy';
        if (Date.now() >= deadline) break;
        await sleep(LOCK_RETRY_MS);
        continue;
      }
    } catch (error) {
      if (ownLock) {
        await releaseAdvisoryLock(lockPath, opts.label, ownLock).catch(() => undefined);
        ownLock = null;
      }
      throw error;
    }
    held = true;
    break;
  }

  const heartbeat = held
    ? setInterval(() => {
        const now = new Date();
        void fsp.utimes(lockPath, now, now).catch(() => undefined);
      }, LOCK_HEARTBEAT_MS)
    : null;
  heartbeat?.unref?.();

  try {
    signal?.throwIfAborted();
    opts.beforeAttempt?.();
    return await task(held ? { held: true } : { held: false, reason });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (held && ownLock) await releaseAdvisoryLock(lockPath, opts.label, ownLock);
  }
}

export async function withSecurityBoundaryLock<T>(
  lockPath: string,
  opts: SecurityBoundaryLockOptions,
  task: (status: LockStatus) => Promise<T>,
): Promise<T> {
  let held = false;
  let reason: 'busy' | 'unavailable' = 'unavailable';
  let failureCode: LockFailureCode = 'deadline-exceeded';
  let ownLock: PublishedLock | null = null;
  let takeovers = 0;
  let publishingAfterTakeover = false;
  opts.beforeAttempt?.();
  const processIdentity = await getProcessIdentity(process.pid);
  const deadline = Date.now() + (opts.waitMs ?? LOCK_WAIT_MS);
  if (!processIdentity) {
    opts.beforeAttempt?.();
    opts.onFailure?.({ reason: 'unavailable', code: 'identity-unavailable' });
    return task({ held: false, reason: 'unavailable' });
  }

  for (;;) {
    opts.beforeAttempt?.();
    await recoverPendingOwnRecord(lockPath);
    if (await reclaimInProgress(lockPath, true, opts.beforeAttempt, opts.reclaimFreshDeadOwner === true)) {
      reason = 'busy';
      failureCode = 'reclaim-in-progress';
      if (Date.now() >= deadline) break;
      await sleep(LOCK_RETRY_MS);
      continue;
    }
    opts.beforeAttempt?.();
    let publishedLock: PublishedLock | null = null;
    try {
      publishedLock = await publishLockRecord(
        lockPath,
        processIdentity?.key ?? null,
        opts.beforeAttempt,
      );
      if (!publishedLock) throw Object.assign(new Error('lock exists'), { code: 'EEXIST' });
    } catch (err) {
      if (err instanceof AdmissionDeniedError) throw err.original;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST' && code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') {
        reason = 'unavailable';
        failureCode = 'publication-failed';
        break;
      }

      if (publishingAfterTakeover && Date.now() >= deadline) {
        reason = 'busy';
        failureCode = 'stale-takeover-failed';
        break;
      }
      if (
        publishingAfterTakeover
        && takeovers >= MAX_TAKEOVERS
        && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')
        && Date.now() < deadline
      ) {
        reason = 'busy';
        failureCode = 'stale-takeover-failed';
        await sleep(LOCK_RETRY_MS);
        continue;
      }
      if (publishingAfterTakeover && takeovers >= MAX_TAKEOVERS) {
        reason = 'busy';
        failureCode = 'stale-takeover-failed';
        break;
      }
      publishingAfterTakeover = false;

      let observation: LockFailureCode | undefined;
      if (takeovers < MAX_TAKEOVERS) {
        const stale = await inspectStaleLock(
          lockPath,
          false,
          true,
          (observed) => {
            observation = observed;
          },
          opts.reclaimFreshDeadOwner === true,
        );
        if (stale) {
          opts.beforeAttempt?.();
          log.warn(`taking over stale ${opts.label} lock from a dead owner`);
          const takeover = await quarantineStaleLock(
            lockPath,
            stale,
            true,
            opts.beforeAttempt,
            opts.reclaimFreshDeadOwner === true,
          );
          if (takeover === 'taken') {
            takeovers += 1;
            publishingAfterTakeover = true;
            continue;
          }
          if (takeover === 'reclaiming' || takeover === 'changed' || takeover === 'retry') {
            reason = 'busy';
            failureCode = takeover === 'reclaiming' ? 'reclaim-in-progress' : 'lock-state-changed';
            if (Date.now() >= deadline) break;
            await sleep(LOCK_RETRY_MS);
            continue;
          }
          takeovers += 1;
          failureCode = 'stale-takeover-failed';
          if (takeovers >= MAX_TAKEOVERS) {
            reason = 'busy';
            break;
          }
          reason = 'busy';
          break;
        }
      }

      if (Date.now() >= deadline) {
        reason = 'busy';
        failureCode = observation ?? 'deadline-exceeded';
        break;
      }
      failureCode = observation ?? failureCode;
      await sleep(LOCK_RETRY_MS);
      continue;
    }
    try {
      const { nonce } = publishedLock;
      const [published, reclaiming] = await Promise.all([
        readLockRecord(lockPath, true),
        reclaimInProgress(lockPath, true, opts.beforeAttempt, opts.reclaimFreshDeadOwner === true),
      ]);
      if (reclaiming || typeof published === 'string' || published.nonce !== nonce) {
        await cleanupPublishedLock(lockPath, opts.label, publishedLock);
        reason = 'busy';
        failureCode = reclaiming ? 'reclaim-in-progress' : 'lock-state-changed';
        if (Date.now() >= deadline) break;
        await sleep(LOCK_RETRY_MS);
        continue;
      }
      ownLock = publishedLock;
      held = true;
      break;
    } catch (err) {
      await cleanupPublishedLock(lockPath, opts.label, publishedLock).catch(() => undefined);
      throw err;
    }
  }

  const heartbeat = held
    ? setInterval(() => {
        const now = new Date();
        void ownLock?.handle.utimes(now, now).catch(() => undefined);
      }, LOCK_HEARTBEAT_MS)
    : null;
  heartbeat?.unref?.();

  try {
    opts.beforeAttempt?.();
    if (!held) opts.onFailure?.({ reason, code: failureCode });
    return await task(held ? { held: true } : { held: false, reason });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (held && ownLock) await cleanupPublishedLock(lockPath, opts.label, ownLock);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function inspectStaleLock(
  lockPath: string,
  allowMalformedTakeover = false,
  requireCompleteRecord = false,
  observe?: (code: LockFailureCode) => void,
  allowFreshDeadOwner = false,
): Promise<StaleLockCandidate | null> {
  let stat: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    stat = await fsp.stat(lockPath);
  } catch {
    return null;
  }
  const record = await readLockRecord(lockPath, requireCompleteRecord);
  if (record === 'missing' || record === 'unreadable') {
    observe?.('lock-record-invalid');
    return null;
  }
  if (typeof record !== 'string' && record.state === 'released') {
    return { kind: 'record', record };
  }
  const fresh = Date.now() - stat.mtimeMs <= LOCK_STALE_MS;
  if (record === 'malformed') {
    if (fresh) {
      observe?.('lock-fresh');
      return null;
    }
    if (allowMalformedTakeover) {
      return { kind: 'malformed', identity: malformedLockIdentity(stat) };
    }
    observe?.('lock-record-invalid');
    return null;
  }
  if (fresh && !allowFreshDeadOwner) {
    observe?.('lock-fresh');
    return null;
  }
  const createdAtMs = Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
    ? stat.birthtimeMs
    : (Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? stat.mtimeMs : null);
  return (await isRecordOwnerActive(record, createdAtMs, observe))
    ? null
    : { kind: 'record', record };
}

async function inspectStaleAdvisoryLock(
  lockPath: string,
): Promise<AdvisoryStaleCandidate | null> {
  let stat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    stat = await fsp.lstat(lockPath);
  } catch {
    return null;
  }
  if (Date.now() - stat.mtimeMs <= LOCK_STALE_MS) return null;

  const record = await readAdvisoryLockRecord(lockPath);
  if (record === 'unreadable') return null;
  if (record === null) {
    return {
      identity: malformedLockIdentity(stat),
      record: null,
    };
  }
  try {
    process.kill(record.pid, 0);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ESRCH') return null;
  }
  return {
    identity: malformedLockIdentity(stat),
    record,
  };
}

async function publishAdvisoryLock(
  lockPath: string,
  beforeAttempt?: () => void,
): Promise<AdvisoryPublishedLock> {
  const nonce = crypto.randomUUID();
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  let created = false;
  try {
    handle = await fsp.open(lockPath, 'wx');
    created = true;
    checkAdmission(beforeAttempt);
    await handle.writeFile(
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce }),
      'utf8',
    );
    await handle.close();
    handle = null;
    return { nonce };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (created) await fsp.rm(lockPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readAdvisoryLockRecord(
  lockPath: string,
): Promise<AdvisoryLockRecord | null | 'unreadable'> {
  let raw: string;
  try {
    raw = await fsp.readFile(lockPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return 'unreadable';
  }
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const pid = (value as { pid?: unknown }).pid;
      const nonce = (value as { nonce?: unknown }).nonce;
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        return {
          pid,
          nonce: typeof nonce === 'string' && nonce !== '' ? nonce : null,
        };
      }
    }
  } catch {
  }
  return null;
}

function sameAdvisoryCandidate(
  left: AdvisoryStaleCandidate | null,
  right: AdvisoryStaleCandidate,
): boolean {
  if (!left) return false;
  return sameMalformedLockIdentity(left.identity, right.identity)
    && left.record?.pid === right.record?.pid
    && left.record?.nonce === right.record?.nonce;
}

async function quarantineAdvisoryLock(
  lockPath: string,
  expected: AdvisoryStaleCandidate,
  beforeAttempt?: () => void,
): Promise<'taken' | 'changed' | 'busy' | 'failed'> {
  beforeAttempt?.();
  const gate = await acquireAdvisoryReclaimGate(lockPath, 0, beforeAttempt);
  if (!gate) return 'busy';
  const quarantinePath = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    beforeAttempt?.();
    const current = await inspectStaleAdvisoryLock(lockPath);
    beforeAttempt?.();
    if (!sameAdvisoryCandidate(current, expected)) return 'changed';
    beforeAttempt?.();
    try {
      await fsp.rename(lockPath, quarantinePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'changed' : 'failed';
    }
    const moved = await inspectAdvisoryCandidate(quarantinePath);
    if (!sameAdvisoryCandidate(moved, expected)) {
      await restoreMovedPathSafely(quarantinePath, lockPath);
      return 'failed';
    }
    await removePathWithRetry(quarantinePath);
    return await pathExists(quarantinePath) ? 'failed' : 'taken';
  } finally {
    await releaseAdvisoryReclaimGate(gate);
  }
}

async function inspectAdvisoryCandidate(
  lockPath: string,
): Promise<AdvisoryStaleCandidate | null> {
  let stat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    stat = await fsp.lstat(lockPath);
  } catch {
    return null;
  }
  const record = await readAdvisoryLockRecord(lockPath);
  if (record === 'unreadable') return null;
  return {
    identity: malformedLockIdentity(stat),
    record,
  };
}

async function releaseAdvisoryLock(
  lockPath: string,
  label: string,
  lock: AdvisoryPublishedLock,
): Promise<void> {
  const gate = await acquireAdvisoryReclaimGate(lockPath);
  if (!gate) {
    pendingAdvisoryRecovery.set(lockPath, lock.nonce);
    log.warn(`${label} lock release gate is busy; leaving a recoverable owner record`);
    return;
  }
  const releasePath = `${lockPath}.release-${process.pid}-${crypto.randomUUID()}`;
  try {
    const current = await readAdvisoryLockRecord(lockPath);
    if (current === 'unreadable' || current === null || current.nonce !== lock.nonce) {
      log.warn(`${label} lock was taken over; leaving it to its new owner`);
      return;
    }
    try {
      await fsp.rename(lockPath, releasePath);
    } catch {
      pendingAdvisoryRecovery.set(lockPath, lock.nonce);
      return;
    }
    const moved = await readAdvisoryLockRecord(releasePath);
    if (moved !== 'unreadable' && moved !== null && moved.nonce === lock.nonce) {
      pendingAdvisoryRecovery.delete(lockPath);
      await removePathWithRetry(releasePath);
    } else {
      await restoreMovedPathSafely(releasePath, lockPath);
      log.warn(`${label} lock identity changed during release; preserving the isolated record`);
    }
  } finally {
    await releaseAdvisoryReclaimGate(gate);
  }
}

async function recoverPendingAdvisoryLock(lockPath: string): Promise<void> {
  const nonce = pendingAdvisoryRecovery.get(lockPath);
  if (!nonce) return;
  const current = await readAdvisoryLockRecord(lockPath);
  if (current === 'unreadable') return;
  if (current === null || current.nonce !== nonce) {
    pendingAdvisoryRecovery.delete(lockPath);
    return;
  }
  await releaseAdvisoryLock(lockPath, 'advisory recovery', { nonce });
}

async function ordinaryReclaimInProgress(
  lockPath: string,
  beforeAttempt?: () => void,
): Promise<boolean> {
  await cleanupPendingOwnGates();
  return reclaimInProgress(lockPath, true, beforeAttempt);
}

async function waitForReclaimGatePathRetry(error: unknown, deadline: number): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (
    code !== 'ENOENT'
    && code !== 'ENOTDIR'
    && code !== 'EBUSY'
    && code !== 'EPERM'
    && code !== 'EACCES'
  ) {
    return false;
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return false;
  await sleep(Math.min(LOCK_RETRY_MS, remainingMs));
  return true;
}

async function acquireAdvisoryReclaimGate(
  lockPath: string,
  waitMs = RELEASE_GATE_WAIT_MS,
  beforeAttempt?: () => void,
): Promise<AdvisoryReclaimGate | null> {
  beforeAttempt?.();
  await cleanupPendingOwnGates();
  const deadline = Date.now() + waitMs;
  const dirPath = reclaimGateDirPath(lockPath);
  do {
    beforeAttempt?.();
    if (await legacyReclaimInProgress(lockPath, beforeAttempt)) {
      if (Date.now() >= deadline) return null;
      await sleep(LOCK_RETRY_MS);
      continue;
    }
    beforeAttempt?.();
    try {
      await fsp.mkdir(dirPath, { recursive: true });
    } catch (error) {
      if (await waitForReclaimGatePathRetry(error, deadline)) continue;
      return null;
    }
    const nonce = crypto.randomUUID();
    const filePath = path.join(dirPath, `gate-${process.pid}-${nonce}.json`);
    let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
    let created = false;
    try {
      checkAdmission(beforeAttempt);
      handle = await fsp.open(filePath, 'wx');
      created = true;
      checkAdmission(beforeAttempt);
      await handle.writeFile(JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        nonce,
        processStartIdentity: estimateCurrentProcessIdentity().key,
        state: 'held',
      } satisfies LockRecord), 'utf8');
      await handle.close();
      handle = null;
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if (created) await removePathWithRetry(filePath);
      if (error instanceof AdmissionDeniedError) {
        await removeEmptyDirectoryWithRetry(dirPath);
        throw error.original;
      }
      if (await waitForReclaimGatePathRetry(error, deadline)) continue;
      return null;
    }

    const heartbeat = setInterval(() => {
      const now = new Date();
      void fsp.utimes(filePath, now, now).catch(() => undefined);
    }, LOCK_HEARTBEAT_MS);
    heartbeat.unref?.();
    const gate = { dirPath, filePath, nonce, heartbeat };
    try {
      for (;;) {
        const winner = await findActiveReclaimGate(dirPath, true, beforeAttempt);
        beforeAttempt?.();
        if (winner === filePath) return gate;
        if (winner === null || Date.now() >= deadline) {
          await releaseAdvisoryReclaimGate(gate);
          break;
        }
        await sleep(LOCK_RETRY_MS);
      }
    } catch (error) {
      await releaseAdvisoryReclaimGate(gate);
      throw error;
    }
    if (Date.now() >= deadline) return null;
  } while (true);
}

async function releaseAdvisoryReclaimGate(gate: AdvisoryReclaimGate): Promise<void> {
  clearInterval(gate.heartbeat);
  const current = await readLockRecord(gate.filePath, true);
  if (typeof current !== 'string' && current.nonce === gate.nonce) {
    await removePathWithRetry(gate.filePath);
    if (await pathExists(gate.filePath)) {
      await publishGateReleaseMarker(gate.filePath, gate.nonce).catch((error) => {
        log.warn('advisory reclaim gate release marker could not be published', error);
      });
    }
  }
  if (await pathExists(gate.filePath)) {
    pendingOwnGateCleanup.add(gate.filePath);
  } else {
    await removePathWithRetry(gateReleaseMarkerPath(gate.filePath));
  }
  await removeEmptyDirectoryWithRetry(gate.dirPath);
}

async function readLockRecord(
  lockPath: string,
  requireCompleteRecord = false,
): Promise<ReadLockRecord> {
  const lockDir = path.dirname(lockPath);
  let lockRealDir: string;
  try {
    lockRealDir = await realpathForContainment(lockDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return 'unreadable';
  }
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(lockPath, 4 * 1024, {
      containWithin: lockRealDir,
      nonBlocking: true,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return 'unreadable';
  }
  if (bytes === null) return 'unreadable';
  const raw = bytes.toString('utf8');
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'malformed';
    const value = parsed as Record<string, unknown>;
    if (
      typeof value.pid !== 'number' ||
      !Number.isInteger(value.pid) ||
      value.pid <= 0 ||
      typeof value.startedAt !== 'number' ||
      !Number.isFinite(value.startedAt)
    ) {
      return 'malformed';
    }
    const noncePresent = Object.prototype.hasOwnProperty.call(value, 'nonce');
    const identityPresent = Object.prototype.hasOwnProperty.call(value, 'processStartIdentity');
    const statePresent = Object.prototype.hasOwnProperty.call(value, 'state');
    if (
      requireCompleteRecord
      && (
        !noncePresent
        || typeof value.nonce !== 'string'
        || !isValidNonce(value.nonce)
        || !identityPresent
        || typeof value.processStartIdentity !== 'string'
        || parseRecordedProcessStartMs(value.processStartIdentity) === null
        || !statePresent
        || (value.state !== 'held' && value.state !== 'released')
      )
    ) {
      return 'malformed';
    }
    if (
      noncePresent
      && value.nonce !== null
      && (typeof value.nonce !== 'string' || value.nonce === '')
    ) {
      return 'malformed';
    }
    if (
      identityPresent
      && value.processStartIdentity !== null
      && (
        typeof value.processStartIdentity !== 'string'
        || value.processStartIdentity === ''
        || parseRecordedProcessStartMs(value.processStartIdentity) === null
      )
    ) {
      return 'malformed';
    }
    if (statePresent && value.state !== 'held' && value.state !== 'released') {
      return 'malformed';
    }
    return {
      pid: value.pid,
      startedAt: value.startedAt,
      nonce: typeof value.nonce === 'string' && value.nonce !== '' ? value.nonce : null,
      processStartIdentity:
        typeof value.processStartIdentity === 'string' && value.processStartIdentity !== ''
          ? value.processStartIdentity
          : null,
      state: value.state === 'released' ? 'released' : 'held',
    };
  } catch {
    return 'malformed';
  }
}

async function publishLockRecord(
  targetPath: string,
  processStartIdentity: string | null,
  beforeAttempt?: () => void,
): Promise<PublishedLock | null> {
  const nonce = crypto.randomUUID();
  const candidatePath = `${targetPath}.candidate-${process.pid}-${nonce}.tmp`;
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  let created = false;
  try {
    checkAdmission(beforeAttempt);
    handle = await fsp.open(candidatePath, 'wx');
    created = true;
    checkAdmission(beforeAttempt);
    const record: LockRecord = {
      pid: process.pid,
      startedAt: Date.now(),
      nonce,
      processStartIdentity,
      state: 'held',
    };
    await handle.writeFile(JSON.stringify(record), 'utf8');
    checkAdmission(beforeAttempt);
    await handle.sync();
    checkAdmission(beforeAttempt);
    try {
      await fsp.link(candidatePath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        await handle.close().catch(() => undefined);
        handle = null;
        return null;
      }
      throw error;
    }
    await fsp.rm(candidatePath, { force: true }).catch(() => undefined);
    return { handle, nonce, record };
  } catch (error) {
    await handle?.close().catch(() => undefined);
    throw error;
  } finally {
    if (created) await fsp.rm(candidatePath, { force: true }).catch(() => undefined);
  }
}

async function quarantineStaleLock(
  lockPath: string,
  expected: StaleLockCandidate,
  requireCompleteRecord = false,
  beforeAttempt?: () => void,
  allowFreshDeadOwner = false,
): Promise<'taken' | 'reclaiming' | 'changed' | 'retry' | 'failed'> {
  beforeAttempt?.();
  const gate = await acquireReclaimGate(lockPath, 0, true, beforeAttempt);
  if (!gate) return 'reclaiming';
  const quarantinePath = `${lockPath}.reclaim-${process.pid}-${crypto.randomUUID()}`;
  let quarantineMatchesExpected = false;
  try {
    beforeAttempt?.();
    const current = await inspectStaleLock(
      lockPath,
      expected.kind === 'malformed',
      requireCompleteRecord,
      undefined,
      allowFreshDeadOwner,
    );
    beforeAttempt?.();
    if (!sameStaleCandidate(current, expected)) return 'changed';
    beforeAttempt?.();
    try {
      await fsp.rename(lockPath, quarantinePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'changed' : 'failed';
    }
    if (!(await pathMatchesStaleCandidate(quarantinePath, expected, requireCompleteRecord))) {
      await restoreMovedPathSafely(quarantinePath, lockPath);
      return 'retry';
    }
    quarantineMatchesExpected = true;
    return 'taken';
  } finally {
    if (quarantineMatchesExpected) await removePathWithRetry(quarantinePath);
    await releaseReclaimGate(gate);
  }
}

async function reclaimInProgress(
  lockPath: string,
  requireProcessIdentity = true,
  beforeAttempt?: () => void,
  allowFreshDeadOwner = false,
): Promise<boolean> {
  if (await legacyReclaimInProgress(lockPath, beforeAttempt)) return true;
  return (await findActiveReclaimGate(
    reclaimGateDirPath(lockPath),
    requireProcessIdentity,
    beforeAttempt,
    allowFreshDeadOwner,
  )) !== null;
}

async function legacyReclaimInProgress(
  lockPath: string,
  beforeAttempt?: () => void,
): Promise<boolean> {
  const gatePath = `${lockPath}.reclaim`;
  let exists = true;
  try {
    await fsp.stat(gatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    exists = code !== 'ENOENT' && code !== 'ENOTDIR';
  }
  if (!exists) return false;
  const expected = await inspectStaleLock(gatePath, false);
  if (!expected) return true;
  beforeAttempt?.();

  const quarantinePath = `${gatePath}-stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fsp.rename(gatePath, quarantinePath);
  } catch {
    return true;
  }
  let result = true;
  try {
    if (!(await pathMatchesStaleCandidate(quarantinePath, expected))) {
      await restoreMovedPathSafely(quarantinePath, gatePath);
      result = true;
    } else {
      result = false;
    }
  } finally {
    if (
      await pathExists(quarantinePath)
      && await pathMatchesStaleCandidate(quarantinePath, expected)
    ) {
      await removePathWithRetry(quarantinePath);
    }
  }
  return result;
}

function reclaimGateDirPath(lockPath: string): string {
  return `${lockPath}.reclaim.d`;
}

async function cleanupPendingOwnGates(): Promise<void> {
  for (const file of [...pendingOwnGateCleanup]) {
    await removePathWithRetry(file);
    if (!(await pathExists(file))) {
      await removePathWithRetry(gateReleaseMarkerPath(file));
      pendingOwnGateCleanup.delete(file);
    }
  }
}

async function findActiveReclaimGate(
  dirPath: string,
  requireProcessIdentity = true,
  beforeAttempt?: () => void,
  allowFreshDeadOwner = false,
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await fsp.readdir(dirPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : dirPath;
  }

  const active: Array<{ filePath: string; record: LockRecord }> = [];
  for (const entry of entries) {
    if (!entry.startsWith('gate-') || !entry.endsWith('.json')) continue;
    const filePath = path.join(dirPath, entry);
    let stat: Stats;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      continue;
    }
    const record = await readLockRecord(filePath, requireProcessIdentity);
    if (record === 'missing') continue;
    const expectedNonce = typeof record !== 'string' ? (record.nonce ?? undefined) : undefined;
    if (await hasValidGateReleaseMarker(filePath, expectedNonce)) {
      beforeAttempt?.();
      await removePathWithRetry(filePath);
      if (!(await pathExists(filePath))) {
        await removePathWithRetry(gateReleaseMarkerPath(filePath));
      }
      continue;
    }
    if (typeof record === 'string') {
      const fresh = Date.now() - stat.mtimeMs <= LOCK_STALE_MS;
      if (
        fresh
        || (requireProcessIdentity && await isMalformedGateOwnerActive(filePath, stat))
      ) return filePath;
      beforeAttempt?.();
      await removePathWithRetry(filePath);
      if (await pathExists(filePath)) return filePath;
      continue;
    }
    if (record.state === 'released') {
      beforeAttempt?.();
      await removePathWithRetry(filePath);
      continue;
    }
    const fresh = Date.now() - stat.mtimeMs <= LOCK_STALE_MS;
    const createdAtMs = Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
      ? stat.birthtimeMs
      : (Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? stat.mtimeMs : null);
    if ((fresh && !allowFreshDeadOwner) || await isRecordOwnerActive(record, createdAtMs)) {
      active.push({ filePath, record });
    } else {
      beforeAttempt?.();
      await removePathWithRetry(filePath);
    }
  }
  active.sort((left, right) =>
    left.record.startedAt - right.record.startedAt
    || (left.record.nonce ?? '').localeCompare(right.record.nonce ?? '')
    || left.filePath.localeCompare(right.filePath));
  return active[0]?.filePath ?? null;
}

async function isMalformedGateOwnerActive(
  filePath: string,
  stat: Stats,
): Promise<boolean> {
  const match = /^gate-(\d+)-[0-9a-f-]+\.json$/i.exec(path.basename(filePath));
  if (!match) return true;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const createdAtMs = Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
    ? stat.birthtimeMs
    : stat.mtimeMs;
  return isRecordOwnerActive(
    {
      pid,
      startedAt: stat.mtimeMs,
      nonce: null,
      processStartIdentity: null,
      state: 'held',
    },
    createdAtMs,
  );
}

async function acquireReclaimGate(
  lockPath: string,
  waitMs = RELEASE_GATE_WAIT_MS,
  requireProcessIdentity = true,
  beforeAttempt?: () => void,
): Promise<ReclaimGate | null> {
  beforeAttempt?.();
  await cleanupPendingOwnGates();
  const deadline = Date.now() + waitMs;
  do {
    beforeAttempt?.();
    if (await legacyReclaimInProgress(lockPath, beforeAttempt)) {
      if (Date.now() >= deadline) return null;
      await sleep(LOCK_RETRY_MS);
      continue;
    }

    const ownerIdentity = requireProcessIdentity
      ? ((await getProcessIdentity(process.pid))?.key ?? null)
      : null;
    beforeAttempt?.();
    const dirPath = reclaimGateDirPath(lockPath);
    try {
      await fsp.mkdir(dirPath, { recursive: true });
    } catch (error) {
      if (await waitForReclaimGatePathRetry(error, deadline)) continue;
      return null;
    }
    const filePath = path.join(dirPath, `gate-${process.pid}-${crypto.randomUUID()}.json`);
    let lock: PublishedLock | null = null;
    try {
      lock = await publishLockRecord(filePath, ownerIdentity, beforeAttempt);
    } catch (error) {
      if (error instanceof AdmissionDeniedError) {
        await removeEmptyDirectoryWithRetry(dirPath);
        throw error.original;
      }
      if (await waitForReclaimGatePathRetry(error, deadline)) continue;
      return null;
    }
    if (!lock) return null;

    const heartbeat = setInterval(() => {
      const now = new Date();
      void lock?.handle.utimes(now, now).catch(() => undefined);
    }, LOCK_HEARTBEAT_MS);
    heartbeat.unref?.();
    const gate: ReclaimGate = { dirPath, filePath, lock, heartbeat };
    try {
      for (;;) {
        const winner = await findActiveReclaimGate(dirPath, requireProcessIdentity, beforeAttempt);
        beforeAttempt?.();
        if (winner === filePath) return gate;
        if (winner === null || Date.now() >= deadline) {
          await releaseReclaimGate(gate);
          break;
        }
        await sleep(LOCK_RETRY_MS);
      }
    } catch (error) {
      await releaseReclaimGate(gate);
      throw error;
    }
    if (Date.now() >= deadline) return null;
  } while (true);
}

function sameRecord(left: LockRecord, right: LockRecord): boolean {
  return left.pid === right.pid
    && left.startedAt === right.startedAt
    && left.nonce === right.nonce
    && left.processStartIdentity === right.processStartIdentity
    && left.state === right.state;
}

function sameLockOwner(left: LockRecord, right: LockRecord): boolean {
  return left.pid === right.pid
    && left.startedAt === right.startedAt
    && left.nonce === right.nonce
    && left.processStartIdentity === right.processStartIdentity;
}

function malformedLockIdentity(stat: {
  dev: number | bigint;
  ino: number | bigint;
  size: number | bigint;
  mtimeMs: number;
}): MalformedLockIdentity {
  return {
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    size: Number(stat.size),
    mtimeMs: stat.mtimeMs,
  };
}

function sameMalformedLockIdentity(
  left: MalformedLockIdentity,
  right: MalformedLockIdentity,
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

function sameStaleCandidate(
  left: StaleLockCandidate | null,
  right: StaleLockCandidate,
): boolean {
  if (!left || left.kind !== right.kind) return false;
  if (left.kind === 'record' && right.kind === 'record') {
    return sameRecord(left.record, right.record);
  }
  return left.kind === 'malformed'
    && right.kind === 'malformed'
    && sameMalformedLockIdentity(left.identity, right.identity);
}

async function pathMatchesStaleCandidate(
  file: string,
  expected: StaleLockCandidate,
  requireCompleteRecord = false,
): Promise<boolean> {
  if (expected.kind === 'record') {
    const moved = await readLockRecord(file, requireCompleteRecord);
    return typeof moved !== 'string' && sameRecord(moved, expected.record);
  }
  try {
    const [stat, moved] = await Promise.all([fsp.stat(file), readLockRecord(file)]);
    return moved === 'malformed'
      && sameMalformedLockIdentity(malformedLockIdentity(stat), expected.identity);
  } catch {
    return false;
  }
}

export async function verifiedLockHolder(lockPath: string) {
  const record = await readLockRecord(lockPath, true);
  if (typeof record === 'string' || record.state !== 'held' || record.pid === process.pid ||
    !record.processStartIdentity) return null;
  const probe = await (processIdentityProbeOverride ?? probeProcessIdentity)(record.pid);
  if (probe.status !== 'found' || probe.identity.startedAtMs === null ||
    !processIdentitiesMatch(record.processStartIdentity, probe.identity)) return null;
  const current = await readLockRecord(lockPath, true);
  if (typeof current === 'string' || !sameRecord(record, current)) return null;
  return { pid: record.pid, startedAtMs: probe.identity.startedAtMs, acquiredAtMs: record.startedAt };
}

async function isRecordOwnerActive(
  record: LockRecord,
  lockCreatedAtMs: number | null,
  observe?: (code: LockFailureCode) => void,
): Promise<boolean> {
  let killPermissionDenied = false;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM' || code === 'EACCES') {
      if (!record.processStartIdentity) {
        observe?.('owner-liveness-unverified');
        return true;
      }
      killPermissionDenied = true;
    }
  }
  const identityProbe = processIdentityProbeOverride
    ? await processIdentityProbeOverride(record.pid)
    : await probeProcessIdentity(record.pid);
  if (identityProbe.status === 'missing') return false;
  if (identityProbe.status === 'unavailable') {
    observe?.('owner-liveness-unverified');
    return true;
  }
  const currentIdentity = identityProbe.identity;
  if (record.processStartIdentity) {
    const active = processIdentitiesMatch(record.processStartIdentity, currentIdentity);
    if (active) observe?.('owner-active-stale-heartbeat');
    return active;
  }
  observe?.(killPermissionDenied ? 'owner-liveness-unverified' : 'owner-active-stale-heartbeat');
  if (record.pid === process.pid) return true;
  return true;
}

async function getProcessIdentity(pid: number): Promise<ProcessIdentity | null> {
  if (pid === process.pid) {
    currentProcessIdentityPromise ??= readProcessIdentity(pid);
    return currentProcessIdentityPromise;
  }
  return readProcessIdentity(pid);
}

async function readProcessIdentity(
  pid: number,
  runCommand: ExecFileRunner = execFileAsync as ExecFileRunner,
): Promise<ProcessIdentity | null> {
  const probe = await probeProcessIdentity(pid, runCommand);
  if (probe.status === 'found') return probe.identity;
  return pid === process.pid ? estimateCurrentProcessIdentity() : null;
}

async function probeProcessIdentity(
  pid: number,
  runCommand: ExecFileRunner = execFileAsync as ExecFileRunner,
): Promise<ProcessIdentityProbe> {
  if (process.platform === 'win32') {
    const fromPowershell = await readWindowsIdentityWithPowershell(pid, runCommand);
    if (fromPowershell.status !== 'unavailable') return fromPowershell;
    const fromWmic = await readWindowsIdentityWithWmic(pid, runCommand);
    return fromWmic;
  }
  try {
    const { stdout } = await runCommand(
      'ps',
      ['-p', String(pid), '-o', 'lstart='],
      {
        encoding: 'utf8',
        timeout: 5_000,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      },
    );
    const value = stdout.trim().replace(/\s+/g, ' ');
    if (!value) return { status: 'unavailable' };
    const parsed = Date.parse(`${value} UTC`);
    const identity = processIdentityFromStartMs(parsed, value);
    return identity ? { status: 'found', identity } : { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}

const missingWmicByRunner = new WeakMap<ExecFileRunner, Set<string>>();

function isMissingWmicRecorded(runCommand: ExecFileRunner, wmic: string): boolean {
  return missingWmicByRunner.get(runCommand)?.has(wmic) ?? false;
}

function recordMissingWmic(runCommand: ExecFileRunner, wmic: string): void {
  let missing = missingWmicByRunner.get(runCommand);
  if (!missing) {
    missing = new Set<string>();
    missingWmicByRunner.set(runCommand, missing);
  }
  missing.add(wmic);
}

async function readWindowsIdentityWithPowershell(
  pid: number,
  runCommand: ExecFileRunner,
): Promise<ProcessIdentityProbe> {
  try {
    const powershell = `${process.env.SystemRoot ?? 'C:\\Windows'}`
      + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const script =
      `try { [System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks } `
      + `catch [System.ArgumentException], [System.InvalidOperationException] { 'MISSING' } `
      + `catch { $p = Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\" -ErrorAction Stop; `
      + `if ($null -eq $p) { 'MISSING' } else { $p.CreationDate.ToUniversalTime().Ticks } }`;
    const { stdout } = await runCommand(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true },
    );
    const value = stdout.trim();
    if (value === 'MISSING') return { status: 'missing' };
    if (!/^\d+$/.test(value)) return { status: 'unavailable' };
    const ticks = Number(value);
    const identity = processIdentityFromStartMs(ticks / 10_000 - 62_135_596_800_000);
    return identity ? { status: 'found', identity } : { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}

async function readWindowsIdentityWithWmic(
  pid: number,
  runCommand: ExecFileRunner,
): Promise<ProcessIdentityProbe> {
  const wmic = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\wbem\\WMIC.exe`;
  if (isMissingWmicRecorded(runCommand, wmic)) {
    return { status: 'unavailable' };
  }
  if (runCommand === execFileAsync) {
    try {
      if (!fsSync.existsSync(wmic)) {
        recordMissingWmic(runCommand, wmic);
        return { status: 'unavailable' };
      }
    } catch {
    }
  }
  try {
    const { stdout } = await runCommand(
      wmic,
      ['process', 'where', `ProcessId=${pid}`, 'get', 'CreationDate', '/value'],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true },
    );
    const match = stdout.match(/CreationDate=(\d{14})\.(\d{1,6})([+-]\d{3})/i);
    if (!match) {
      return /^\s*No Instance\(s\) Available\.\s*$/i.test(stdout)
        ? { status: 'missing' }
        : { status: 'unavailable' };
    }
    const stamp = match[1];
    const micros = match[2].padEnd(6, '0');
    const offsetMinutes = Number(match[3]);
    const localMs = Date.UTC(
      Number(stamp.slice(0, 4)),
      Number(stamp.slice(4, 6)) - 1,
      Number(stamp.slice(6, 8)),
      Number(stamp.slice(8, 10)),
      Number(stamp.slice(10, 12)),
      Number(stamp.slice(12, 14)),
      Number(micros.slice(0, 3)),
    );
    const identity = processIdentityFromStartMs(localMs - offsetMinutes * 60_000);
    return identity ? { status: 'found', identity } : { status: 'unavailable' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      recordMissingWmic(runCommand, wmic);
    }
    return { status: 'unavailable' };
  }
}

function estimateCurrentProcessIdentity(): ProcessIdentity {
  return processIdentityFromStartMs(Date.now() - process.uptime() * 1_000)!;
}

function processIdentityFromStartMs(
  startedAtMs: number,
  legacyKey?: string,
): ProcessIdentity | null {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
  const normalized = Math.round(startedAtMs);
  return { key: legacyKey ?? `start-ms:${normalized}`, startedAtMs: normalized };
}

function isValidNonce(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function parseRecordedProcessStartMs(key: string): number | null {
  const normalized = /^start-ms:(\d+)$/.exec(key);
  if (normalized) {
    const value = Number(normalized[1]);
    return value > 0 && Number.isFinite(value) ? value : null;
  }
  if (/^\d{15,}$/.test(key)) {
    const ticks = Number(key);
    const value = ticks / 10_000 - 62_135_596_800_000;
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const parsed = Date.parse(`${key} UTC`);
  return Number.isFinite(parsed) ? parsed : null;
}

function processIdentitiesMatch(recordedKey: string, current: ProcessIdentity): boolean {
  if (recordedKey === current.key) return true;
  const recordedStartedAtMs = parseRecordedProcessStartMs(recordedKey);
  return recordedStartedAtMs !== null
    && current.startedAtMs !== null
    && Math.abs(recordedStartedAtMs - current.startedAtMs) <= LEGACY_PID_REUSE_TOLERANCE_MS;
}

async function markReleased(lock: PublishedLock): Promise<void> {
  const released: LockRecord = { ...lock.record, state: 'released' };
  const originalText = JSON.stringify(lock.record);
  const releasedText = JSON.stringify(released);
  try {
    await writeAllAt(lock.handle, releasedText);
    await lock.handle.truncate(Buffer.byteLength(releasedText));
    await lock.handle.sync();
    lock.record = released;
  } catch (error) {
    try {
      await writeAllAt(lock.handle, originalText);
      await lock.handle.truncate(Buffer.byteLength(originalText));
      await lock.handle.sync();
      lock.record = { ...lock.record, state: 'held' };
    } catch (restoreError) {
      log.error('lock release record could not be restored after a short write', restoreError);
    }
    throw error;
  }
}

async function writeAllAt(
  handle: Awaited<ReturnType<typeof fsp.open>>,
  text: string,
): Promise<void> {
  const bytes = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < bytes.byteLength) {
    const result = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
    if (result.bytesWritten <= 0) throw new Error('lock record write made no progress');
    offset += result.bytesWritten;
  }
}

async function cleanupPublishedLock(
  lockPath: string,
  label: string,
  lock: PublishedLock,
): Promise<void> {
  const gate = await acquireReclaimGate(lockPath);
  if (!gate) {
    pendingOwnRecordRecovery.set(lockPath, lock.nonce);
    await markReleased(lock).catch((error) => {
      log.warn(`${label} lock could not be flushed before release`, error);
    });
    await lock.handle.close().catch(() => undefined);
    log.warn(`${label} lock release gate is busy; leaving a recoverable released record`);
    return;
  }

  const releasePath = `${lockPath}.release-${process.pid}-${crypto.randomUUID()}`;
  try {
    const current = await readLockRecord(lockPath);
    if (typeof current === 'string') {
      if (current !== 'missing') {
        pendingOwnRecordRecovery.set(lockPath, lock.nonce);
      }
      await lock.handle.close().catch(() => undefined);
      log.warn(`${label} lock record ${current} before release; preserving current lock`);
      return;
    }
    if (!sameLockOwner(current, lock.record)) {
      await lock.handle.close().catch(() => undefined);
      log.warn(`${label} lock identity changed before release; preserving current lock`);
      return;
    }
    try {
      await markReleased(lock);
    } catch (error) {
      pendingOwnRecordRecovery.set(lockPath, lock.nonce);
      log.warn(`${label} lock could not be flushed before release`, error);
      await lock.handle.close().catch(() => undefined);
      return;
    }
    await lock.handle.close().catch(() => undefined);
    try {
      await fsp.rename(lockPath, releasePath);
    } catch {
      pendingOwnRecordRecovery.set(lockPath, lock.nonce);
      return;
    }
    const moved = await readLockRecord(releasePath);
    if (typeof moved !== 'string' && moved.nonce === lock.nonce) {
      await removePathWithRetry(releasePath);
    } else {
      log.warn(`${label} lock identity changed during release; preserving the isolated record`);
    }
  } finally {
    await releaseReclaimGate(gate);
  }
}

async function releaseReclaimGate(gate: ReclaimGate): Promise<void> {
  clearInterval(gate.heartbeat);
  let releasedRecordDurable = false;
  try {
    await markReleased(gate.lock);
    releasedRecordDurable = true;
  } catch (error) {
    log.warn('lock reclaim gate could not be flushed before release', error);
    await publishGateReleaseMarker(gate.filePath, gate.lock.nonce).catch((markerError) => {
      log.warn('lock reclaim gate release marker could not be published', markerError);
    });
  }
  await gate.lock.handle.close().catch(() => undefined);
  await removePathWithRetry(gate.filePath);
  if (await pathExists(gate.filePath)) {
    pendingOwnGateCleanup.add(gate.filePath);
  } else if (!releasedRecordDurable) {
    await removePathWithRetry(gateReleaseMarkerPath(gate.filePath));
  }
  await removeEmptyDirectoryWithRetry(gate.dirPath);
}

async function publishGateReleaseMarker(gatePath: string, nonce: string): Promise<void> {
  const markerPath = gateReleaseMarkerPath(gatePath);
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  try {
    handle = await fsp.open(markerPath, 'wx');
    await writeAllAt(handle, JSON.stringify({
      gateFile: path.basename(gatePath),
      nonce,
    }));
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await hasValidGateReleaseMarker(gatePath, nonce))) throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function hasValidGateReleaseMarker(gatePath: string, expectedNonce?: string): Promise<boolean> {
  const markerPath = gateReleaseMarkerPath(gatePath);
  const gateDir = path.dirname(gatePath);
  let gateRealDir: string;
  try {
    gateRealDir = await realpathForContainment(gateDir);
  } catch {
    return false;
  }
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(markerPath, 4 * 1024, {
      containWithin: gateRealDir,
      nonBlocking: true,
    });
  } catch {
    return false;
  }
  if (bytes === null) return false;
  try {
    const value = JSON.parse(bytes.toString('utf8')) as unknown;
    if (
      !value
      || typeof value !== 'object'
      || Array.isArray(value)
    ) return false;
    const obj = value as Record<string, unknown>;
    if (obj.gateFile !== path.basename(gatePath)) return false;
    if (typeof obj.nonce !== 'string' || !isValidNonce(obj.nonce)) return false;
    if (expectedNonce !== undefined && obj.nonce !== expectedNonce) return false;
    return true;
  } catch {
    return false;
  }
}

async function recoverPendingOwnRecord(file: string): Promise<void> {
  const nonce = pendingOwnRecordRecovery.get(file);
  if (!nonce) return;

  const gate = await acquireReclaimGate(file);
  if (!gate) return;
  try {
    const record = await readLockRecord(file);
    if (record === 'missing' || (typeof record !== 'string' && record.nonce !== nonce)) {
      pendingOwnRecordRecovery.delete(file);
      return;
    }
    if (
      typeof record === 'string'
      || record.pid !== process.pid
      || record.nonce !== nonce
    ) {
      return;
    }

    const recoveryPath = `${file}.recover-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fsp.rename(file, recoveryPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') pendingOwnRecordRecovery.delete(file);
      return;
    }

    const moved = await readLockRecord(recoveryPath);
    if (typeof moved !== 'string' && moved.pid === process.pid && moved.nonce === nonce) {
      pendingOwnRecordRecovery.delete(file);
      await removePathWithRetry(recoveryPath);
      return;
    }

    await restoreMovedPathSafely(recoveryPath, file);
  } finally {
    await releaseReclaimGate(gate);
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fsp.stat(file);
    return true;
  } catch {
    return false;
  }
}

async function restoreMovedPathSafely(from: string, to: string): Promise<void> {
  try {
    await fsp.link(from, to);
    await removePathWithRetry(from);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return;
  }
}

async function removePathWithRetry(file: string): Promise<void> {
  for (let attempt = 0; attempt < REMOVE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await fsp.rm(file, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') return;
      if (attempt + 1 < REMOVE_RETRY_ATTEMPTS) await sleep(LOCK_RETRY_MS * (attempt + 1));
    }
  }
}

async function removeEmptyDirectoryWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < EMPTY_DIR_REMOVE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await fsp.rmdir(dir);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOTEMPTY') {
        return;
      }
      if (attempt + 1 < EMPTY_DIR_REMOVE_RETRY_ATTEMPTS) {
        await sleep(LOCK_RETRY_MS * (attempt + 1));
      }
    }
  }
}

export const __testing = {
  staleMs: LOCK_STALE_MS,
  heartbeatMs: LOCK_HEARTBEAT_MS,
  getProcessIdentity,
  readProcessIdentity,
  probeProcessIdentity,
  readWindowsIdentityWithPowershell,
  readWindowsIdentityWithWmic,
  removeEmptyDirectoryWithRetry,
  parseRecordedProcessStartMs,
  processIdentitiesMatch,
  setProcessIdentityProbeOverride(override: ProcessIdentityProbeOverride | null): void {
    processIdentityProbeOverride = override;
  },
};
