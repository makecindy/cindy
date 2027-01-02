import { managedWorktreeRoot } from './managedResourcePath.js';
export { managedWorktreeRoot } from './managedResourcePath.js';
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getUserDataDir, getAppDataDir } from '../userDataPath.js';

import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths';
import { notifyWorktreeRecycleOpportunity } from './recycleEvents';
import {
  isDesktopProcessAbsent, isLaterProcessThan, isReusedDesktopInstancePid, readDesktopProcessIdentity, type DesktopProcessIdentity,
} from '../desktopProcessIdentity';
import { isGitProcessTreeAlive } from './gitExec';

function runtimeRoot(): string {
  return path.join(getUserDataDir(), 'worktree-runtime-leases');
}

function sharedRuntimeRoot(): string {
  return path.join(getAppDataDir(), 'Cindy', 'shared-worktree-runtime-leases');
}


function leaseFile(sessionId: string, directory: string): string {
  const key = createHash('sha256').update(`${sessionId}:${randomUUID()}`).digest('hex');
  return path.join(directory, `${process.pid}-${key}.json`);
}

const leaseNamePattern = /^\d+-[a-f0-9]{64}\.json$/;
const releaseRequestPattern = /^\d+-[a-f0-9]{64}\.json\.release$/;

interface RuntimeKeepSentinel {
  file?: string;
  content: string;
  identity: string;
}

export interface WorktreeRuntimeLease {
  readonly file: string;
  readonly physicalPath: string;
  readonly keepSentinel?: RuntimeKeepSentinel;
}

export async function acquireWorktreeRuntimeLease(
  sessionId: string,
  cwd: string,
  assertWriteAllowed?: () => void,
): Promise<WorktreeRuntimeLease | null> {
  const root = managedWorktreeRoot(cwd);
  if (!root) return null;
  return withWorktreeResourceLock(root, async () => {
    return publishRuntimeLease(sessionId, await physicalWorktreeKey(root), runtimeRoot(), assertWriteAllowed);
  }, undefined, assertWriteAllowed);
}

const LEASE_HEARTBEAT_MS = 5 * 60_000;
const heldLeaseFiles = new Map<string, string>();
let leaseHeartbeat: ReturnType<typeof setInterval> | null = null;

function holdLeaseFile(file: string, sessionId: string): void {
  heldLeaseFiles.set(file, sessionId);
  if (leaseHeartbeat) return;
  leaseHeartbeat = setInterval(() => {
    const now = new Date();
    for (const held of heldLeaseFiles.keys()) void fs.utimes(held, now, now).catch(() => undefined);
  }, LEASE_HEARTBEAT_MS);
  leaseHeartbeat.unref?.();
}

function dropLeaseFile(file: string): void {
  heldLeaseFiles.delete(file);
  if (heldLeaseFiles.size || !leaseHeartbeat) return;
  clearInterval(leaseHeartbeat);
  leaseHeartbeat = null;
}

const OWN_IDENTITY_WAIT_MS = 2_000;
let ownIdentity: Promise<DesktopProcessIdentity | null> | null = null;

async function ownProcessIdentity(): Promise<DesktopProcessIdentity | null> {
  ownIdentity ??= readDesktopProcessIdentity(process.pid).catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), OWN_IDENTITY_WAIT_MS); });
  try {
    return await Promise.race([ownIdentity, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function publishRuntimeLease(
  sessionId: string,
  physicalPath: string,
  directory: string,
  assertWriteAllowed?: () => void,
): Promise<WorktreeRuntimeLease> {
  assertWriteAllowed?.();
  await fs.mkdir(directory, { recursive: true });
  const lease = { file: leaseFile(sessionId, directory), physicalPath };
  const processIdentity = (await ownProcessIdentity()) ?? undefined;
  assertWriteAllowed?.();
  try {
    await fs.writeFile(lease.file, JSON.stringify({
      version: 1, pid: process.pid, path: physicalPath, heartbeatMs: LEASE_HEARTBEAT_MS, processIdentity,
    }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await fs.unlink(lease.file).catch(() => undefined);
    }
    throw error;
  }
  holdLeaseFile(lease.file, sessionId);
  return lease;
}

async function releaseRuntimeKeepSentinel(lease: WorktreeRuntimeLease): Promise<void> {
  const marker = lease.keepSentinel;
  if (!marker) return;
  const file = marker.file ?? path.join(lease.physicalPath, '.worktree-keep');
  try {
    if (marker.identity.startsWith('bigint:')) {
      const identity = await fs.lstat(file, { bigint: true });
      if (!identity.isFile() || identity.isSymbolicLink() || identity.ino === 0n
        || `bigint:${identity.dev}:${identity.ino}:${identity.birthtimeNs}` !== marker.identity) return;
    } else {
      const identity = await fs.lstat(file);
      if (!identity.isFile() || identity.isSymbolicLink()
        || !Number.isSafeInteger(identity.ino) || identity.ino <= 0
        || !Number.isSafeInteger(identity.dev)
        || `${identity.dev}:${identity.ino}:${identity.birthtimeMs}` !== marker.identity) return;
    }
    if (await fs.readFile(file, 'utf8') !== marker.content) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const directory = path.dirname(lease.file);
  for (const name of await fs.readdir(directory)) {
    if (!leaseNamePattern.test(name) || name === path.basename(lease.file)) continue;
    try {
      const other = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
      if (other.version !== 1 || typeof other.path !== 'string') throw new Error('unreadable worktree lease');
      if (other.path === lease.physicalPath) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await fs.unlink(file).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
}

export async function releaseWorktreeRuntimeLease(lease: WorktreeRuntimeLease): Promise<void> {
  dropLeaseFile(lease.file);
  await releaseRuntimeLeaseFile(lease);
}

export function recordWorktreeRuntimeLeaseChild(lease: WorktreeRuntimeLease, childPid: number): void {
  if (!Number.isInteger(childPid) || childPid <= 0) return;
  try {
    const value = JSON.parse(fsSync.readFileSync(lease.file, 'utf8')) as {
      version?: unknown;
      pid?: unknown;
      path?: unknown;
      childPid?: unknown;
      childPids?: unknown;
    };
    if (value.version !== 1 || value.pid !== process.pid || value.path !== lease.physicalPath) return;
    const childPids = [
      ...(Array.isArray(value.childPids) ? value.childPids : []),
      ...(typeof value.childPid === 'number' ? [value.childPid] : []),
      childPid,
    ].filter((pid, index, all): pid is number => Number.isInteger(pid) && pid > 0 && all.indexOf(pid) === index);
    fsSync.writeFileSync(lease.file, JSON.stringify({ ...value, childPid, childPids }), { mode: 0o600 });
  } catch {
  }
}

async function removeRuntimeLeaseFile(lease: WorktreeRuntimeLease): Promise<void> {
  if (lease.keepSentinel) {
    await withWorktreeResourceLock(lease.physicalPath, async () => {
      await releaseRuntimeKeepSentinel(lease);
      await fs.unlink(lease.file);
    });
  } else await fs.unlink(lease.file);
}

async function releaseRuntimeLeaseFile(lease: WorktreeRuntimeLease): Promise<void> {
  try { await removeRuntimeLeaseFile(lease); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.unlink(`${lease.file}.release`).catch(() => undefined);
      return;
    }
    try {
      await fs.mkdir(path.dirname(lease.file), { recursive: true });
      await fs.writeFile(`${lease.file}.release`, JSON.stringify({ version: 1, file: lease.file, path: lease.physicalPath, keepSentinel: lease.keepSentinel }), { flag: 'wx', mode: 0o600 });
    } catch { }
    notifyWorktreeRecycleOpportunity(lease.physicalPath);
    throw error;
  }
  await fs.unlink(`${lease.file}.release`).catch(() => undefined);
  notifyWorktreeRecycleOpportunity(lease.physicalPath);
}

export async function retryPendingWorktreeRuntimeLeaseReleases(): Promise<number> {
  let pending = 0;
  for (const directory of [runtimeRoot(), sharedRuntimeRoot()]) {
    pending += await retryPendingRuntimeLeaseReleasesIn(directory);
  }
  return pending;
}

async function retryPendingRuntimeLeaseReleasesIn(directory: string): Promise<number> {
  let names: string[];
  try { names = await fs.readdir(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let pending = 0;
  for (const name of names.filter((value) => releaseRequestPattern.test(value))) {
    const requestFile = path.join(directory, name);
    try {
      const request = JSON.parse(await fs.readFile(requestFile, 'utf8')) as { version?: number; file?: string; path?: string; keepSentinel?: RuntimeKeepSentinel };
      if (request.version !== 1 || typeof request.file !== 'string' || typeof request.path !== 'string'
        || path.dirname(request.file) !== directory || !leaseNamePattern.test(path.basename(request.file))
        || (request.keepSentinel !== undefined && (!request.keepSentinel
          || typeof request.keepSentinel.content !== 'string' || typeof request.keepSentinel.identity !== 'string'
          || (request.keepSentinel.file !== undefined && (typeof request.keepSentinel.file !== 'string'
            || !path.isAbsolute(request.keepSentinel.file) || path.basename(request.keepSentinel.file) !== 'locked'))))) {
        pending++;
        continue;
      }
      try {
        await removeRuntimeLeaseFile({ file: request.file, physicalPath: request.path, keepSentinel: request.keepSentinel });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { pending++; continue; }
      }
      await fs.unlink(requestFile).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      notifyWorktreeRecycleOpportunity(request.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') pending++;
    }
  }
  return pending;
}

function pidMayBeAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

const BOOT_MARGIN_MS = 10 * 60_000;
const ABANDONED_LEASE_GRACE_MS = 60 * 60_000;
const LEGACY_ABANDONED_LEASE_GRACE_MS = 24 * 60 * 60_000;

function startedBeforeBoot(timestampMs: unknown): boolean {
  return typeof timestampMs === 'number' && Number.isFinite(timestampMs)
    && timestampMs < Date.now() - os.uptime() * 1000 - BOOT_MARGIN_MS;
}

const isPid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const goneWriterCache = new Set<string>();

async function mayBeEvidenceWriter(pid: number, stampedAtMs: number, writerIdentity?: unknown): Promise<boolean> {
  if (!pidMayBeAlive(pid)) return false;
  const recorded = writerIdentity === undefined
    ? { startedAtMs: stampedAtMs }
    : { processIdentity: writerIdentity };
  const key = `${pid}:${JSON.stringify(recorded)}`;
  if (goneWriterCache.has(key)) return false;
  if (!startedBeforeBoot(stampedAtMs) || !isDesktopProcessAbsent(pid)) {
    const identity = await readDesktopProcessIdentity(pid);
    if (!pidMayBeAlive(pid)) return false;
    if (!identity || !isLaterProcessThan(recorded, identity)) return true;
  }
  if (goneWriterCache.size > 512) goneWriterCache.clear();
  goneWriterCache.add(key);
  return false;
}

async function isAbandonedLease(
  file: string,
  lease: { pid?: unknown; processIdentity?: unknown; childPid?: unknown; childPids?: unknown; heartbeatMs?: unknown },
  liveInstancePids: ReadonlySet<number>,
): Promise<boolean> {
  if (!isPid(lease.pid) || (lease.pid === process.pid && heldLeaseFiles.has(file))) return false;
  const { mtimeMs } = await fs.stat(file);
  if (lease.pid !== process.pid && liveInstancePids.has(lease.pid) && !startedBeforeBoot(mtimeMs)) return false;
  if (lease.pid !== process.pid && await mayBeEvidenceWriter(lease.pid, mtimeMs, lease.processIdentity)) return false;
  const children = [lease.childPid, ...(Array.isArray(lease.childPids) ? lease.childPids : [])];
  for (const child of children) {
    if (child == null) continue;
    if (!isPid(child) || await mayBeEvidenceWriter(child, mtimeMs)) return false;
  }
  if (startedBeforeBoot(mtimeMs)) return true;
  const grace = typeof lease.heartbeatMs === 'number' ? ABANDONED_LEASE_GRACE_MS : LEGACY_ABANDONED_LEASE_GRACE_MS;
  return Date.now() - mtimeMs > grace;
}

let hostSingletonProof: ((pid: number, profile: string) => boolean) | undefined;

export function configureWorktreeHostSingletonProof(proof: (pid: number, profile: string) => boolean): void {
  hostSingletonProof = proof;
}

async function readCompatibleInstancePids(): Promise<Set<number> | null> {
  const registry = path.join(getUserDataDir(), '.dev-instances');
  const names = new Set((await fs.readdir(registry)).map((name) => name.replace(/\.bak$/, '')));
  const compatiblePids = new Set([process.pid]);
  const reusedInstanceRecords = new Map<number, string>();
  const readRecord = async (name: string): Promise<string> => {
    try { return await fs.readFile(path.join(registry, name), 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return fs.readFile(path.join(registry, `${name}.bak`), 'utf8');
    }
  };
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || !pidMayBeAlive(pid)) continue;
    try {
      const raw = await readRecord(name);
      const record = JSON.parse(raw);
      if (!record || record.pid !== pid) return null;
      if (record.worktreeLeaseProtocol !== 1) {
        const identity = await readDesktopProcessIdentity(pid);
        if (await readRecord(name) !== raw) return null;
        if (!pidMayBeAlive(pid)) continue;
        const staleRegistration = startedBeforeBoot(record.startedAtMs)
          && (!identity || (!startedBeforeBoot(identity.startedAtMs) && isLaterProcessThan(record, identity)));
        if (staleRegistration || (identity && isReusedDesktopInstancePid(record, identity))) {
          reusedInstanceRecords.set(pid, raw);
          continue;
        }
      }
      if (record.worktreeLeaseProtocol !== 1 || record.pid !== pid) return null;
      compatiblePids.add(pid);
    } catch {
      return null;
    }
  }
  if (process.platform !== 'win32') {
    try {
      const target = await fs.readlink(path.join(getUserDataDir(), 'SingletonLock'));
      const match = /-(\d+)$/.exec(target);
      if (!match) return null;
      const pid = Number(match[1]);
      if (pidMayBeAlive(pid) && !compatiblePids.has(pid) && !hostSingletonProof?.(pid, getUserDataDir())) {
        const raw = reusedInstanceRecords.get(pid);
        if (!raw) return null;
        try {
          const identity = await readDesktopProcessIdentity(pid);
          if (!identity || !isReusedDesktopInstancePid(JSON.parse(raw), identity)
            || await readRecord(`${pid}.json`) !== raw
            || await fs.readlink(path.join(getUserDataDir(), 'SingletonLock')) !== target) return null;
        } catch {
          return null;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  return compatiblePids;
}

export interface ReadWorktreeRuntimePathsOptions {
  excludeOwnSessionId?: string;
}

function isPhysicalPathUnderRoot(candidate: string, rootKey: string): boolean {
  if (candidate === rootKey) return true;
  const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
  return candidate.startsWith(prefix);
}

export async function hasLiveWorktreeRuntimeLeaseUnderRoot(workspaceRoot: string): Promise<boolean> {
  if (!workspaceRoot) return false;
  let hasAnyLeaseFile = false;
  for (const directory of [runtimeRoot(), sharedRuntimeRoot()]) {
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (names.some((name) => leaseNamePattern.test(name))) {
      hasAnyLeaseFile = true;
      break;
    }
  }
  if (!hasAnyLeaseFile) return false;
  const rootKey = await physicalWorktreeKey(workspaceRoot);
  let runtimePaths: Set<string> | null;
  try {
    runtimePaths = await readWorktreeRuntimePaths();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    runtimePaths = null;
  }
  if (!runtimePaths) {
    for (const directory of [runtimeRoot(), sharedRuntimeRoot()]) {
      let names: string[];
      try {
        names = await fs.readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const name of names) {
        if (!leaseNamePattern.test(name)) continue;
        try {
          const lease = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')) as {
            version?: unknown;
            path?: unknown;
          };
          if (lease.version !== 1 || typeof lease.path !== 'string') return true;
          const leasePath = lease.path;
          const leaseKey = await physicalWorktreeKey(leasePath).catch(() => leasePath);
          if (isPhysicalPathUnderRoot(leasePath, rootKey) || isPhysicalPathUnderRoot(leaseKey, rootKey)) {
            return true;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
        }
      }
    }
    return false;
  }
  for (const leasePath of runtimePaths) {
    if (isPhysicalPathUnderRoot(leasePath, rootKey)) return true;
  }
  return false;
}

export async function readWorktreeRuntimePaths(
  options: ReadWorktreeRuntimePathsOptions = {},
): Promise<Set<string> | null> {
  const compatiblePids = await readCompatibleInstancePids();
  if (!compatiblePids) return null;
  const paths = new Set<string>();
  for (const directory of [runtimeRoot(), sharedRuntimeRoot()]) {
    let leases: string[];
    try {
      leases = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of leases) {
      if (!leaseNamePattern.test(name)) continue;
      try {
        const file = path.join(directory, name);
        const lease = JSON.parse(await fs.readFile(file, 'utf8'));
        if (lease.version !== 1 || typeof lease.path !== 'string') return null;
        if (options.excludeOwnSessionId !== undefined && lease.pid === process.pid
          && heldLeaseFiles.get(file) === options.excludeOwnSessionId) continue;
        if (await isAbandonedLease(file, lease, compatiblePids)) continue;
        paths.add(lease.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
    }
  }
  return paths;
}

export async function reapAbandonedWorktreeRuntimeLeases(
  worktreePath: string,
  assertWriteAllowed?: () => void,
): Promise<number> {
  let compatiblePids: Set<number> | null;
  try {
    compatiblePids = await readCompatibleInstancePids();
  } catch {
    return 0;
  }
  if (!compatiblePids) return 0;
  const target = await physicalWorktreeKey(worktreePath);
  let reaped = 0;
  for (const directory of [runtimeRoot(), sharedRuntimeRoot()]) {
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!leaseNamePattern.test(name)) continue;
      const file = path.join(directory, name);
      try {
        const lease = JSON.parse(await fs.readFile(file, 'utf8')) as {
          version?: unknown;
          pid?: unknown;
          path?: unknown;
          processIdentity?: unknown;
          childPid?: unknown;
          childPids?: unknown;
          heartbeatMs?: unknown;
        };
        if (lease.version !== 1 || typeof lease.path !== 'string') continue;
        if (lease.path !== target && await physicalWorktreeKey(lease.path) !== target) continue;
        if (!(await isAbandonedLease(file, lease, compatiblePids))) continue;
        assertWriteAllowed?.();
        await fs.unlink(file);
        reaped += 1;
      } catch {
      }
    }
  }
  return reaped;
}

export async function reclaimOrphanedWorktreeRuntimeLeases(
  worktreePath: string,
  assertWriteAllowed?: () => void,
): Promise<number> {
  const target = await physicalWorktreeKey(worktreePath);
  let reclaimed = 0;
  for (const directory of [runtimeRoot(), sharedRuntimeRoot()]) {
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      continue;
    }
    for (const name of names) {
      if (!leaseNamePattern.test(name)) continue;
      const file = path.join(directory, name);
      try {
        const value = JSON.parse(await fs.readFile(file, 'utf8')) as {
          version?: unknown;
          pid?: unknown;
          path?: unknown;
          childPid?: unknown;
          childPids?: unknown;
        };
        const childPids = Array.isArray(value.childPids)
          ? value.childPids.filter((pid): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0)
          : typeof value.childPid === 'number' && Number.isInteger(value.childPid) && value.childPid > 0
            ? [value.childPid]
            : [];
        if (value.version !== 1 || typeof value.pid !== 'number'
          || !Number.isInteger(value.pid) || value.pid <= 0
          || typeof value.path !== 'string'
          || await physicalWorktreeKey(value.path) !== target
          || pidMayBeAlive(value.pid)
          || childPids.length === 0
          || (await Promise.all(childPids.map((pid) => isGitProcessTreeAlive(pid))).then((alive) => alive.some(Boolean)))) {
          continue;
        }
        assertWriteAllowed?.();
        await fs.unlink(file);
        reclaimed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
    }
  }
  return reclaimed;
}
