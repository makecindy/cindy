import path from 'node:path';

import { createLogger } from './logger.js';
import { readProcessIdentities, type ProcessIdentitySnapshot } from './processIdentity.js';

export interface ConcurrentInstanceScanDeps {
  readFile(file: string): Promise<string>;
  lstat(file: string): Promise<{
    isDirectory(): boolean;
    isFile?: () => boolean;
    isSymbolicLink?: () => boolean;
    mtimeMs?: number;
  }>;
  readdir(dir: string): Promise<string[]>;
  readlink(file: string): Promise<string>;
  selfPid(): number;
  isPidAlive(pid: number): boolean;
  readProcessIdentity?(pid: number): ProcessIdentitySnapshot | null;
  samePhysicalDirectory?(left: string, right: string): Promise<boolean>;
  unlink?(file: string): Promise<void>;
}

interface RegisteredInstanceRecord {
  pid?: number;
  userDataDir?: string;
  startedAtMs?: number;
  rootDir?: string;
}

interface RegisteredInstanceCandidate {
  pid: number;
  userDataDir: string | undefined;
  recordedAtMs: number | undefined;
  rootDir: string | undefined;
}

export type ProcessIdentityReader = (pid: number) => ProcessIdentitySnapshot | null;

const log = createLogger('ownerNamespaceMigration');
const PID_REUSE_TOLERANCE_MS = 2_000;
const STALE_PROCESS_PROOF_TTL_MS = 60_000;
const MAX_TRACKED_STALE_PROOFS = 256;
const staleProcessProofs = new Map<string, number>();
const loggedStaleProcessProofs = new Set<string>();

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function looksLikeCindyRuntime(command: string, rootDir?: string): boolean {
  const normalizedCommand = command.replaceAll('\\', '/').toLowerCase();
  const normalizedRoot = rootDir?.replaceAll('\\', '/').toLowerCase();
  if (normalizedRoot && normalizedCommand.includes(normalizedRoot)) return true;

  const resourcesMarker = '/contents/resources/';
  const resourcesIndex = normalizedRoot?.indexOf(resourcesMarker) ?? -1;
  if (
    normalizedRoot &&
    resourcesIndex > 0 &&
    normalizedCommand.includes(normalizedRoot.slice(0, resourcesIndex))
  ) {
    return true;
  }

  return (
    normalizedCommand.includes('/cindy.app/') ||
    normalizedCommand.includes('/electron.app/') ||
    /(^|[\s/])cindy(?:\.exe)?(?:\s|$)/.test(normalizedCommand) ||
    /(^|[\s/])electron(?:\.exe)?(?:\s|$)/.test(normalizedCommand)
  );
}

export function readProcessIdentitySafely(
  reader: ProcessIdentityReader,
  pid: number,
): ProcessIdentitySnapshot | null {
  try {
    return reader(pid);
  } catch {
    return null;
  }
}

async function readProcessIdentitiesForPids(
  pids: readonly number[],
  reader?: ProcessIdentityReader,
): Promise<ReadonlyMap<number, ProcessIdentitySnapshot | null>> {
  if (!reader) return readProcessIdentities(pids);
  return new Map(pids.map((pid) => [pid, readProcessIdentitySafely(reader, pid)] as const));
}

export function processProofKey(
  userDataDir: string,
  kind: 'registry' | 'singleton-lock',
  fingerprint: string,
): string {
  return `${path.resolve(userDataDir)}\u0000${kind}\u0000${fingerprint}`;
}

function pruneExpiredStaleProcessProofs(now: number): void {
  for (const [key, expiresAt] of staleProcessProofs) {
    if (expiresAt <= now) staleProcessProofs.delete(key);
  }
}

function rememberStaleProcessProof(key: string): boolean {
  const now = Date.now();
  pruneExpiredStaleProcessProofs(now);
  staleProcessProofs.delete(key);
  staleProcessProofs.set(key, now + STALE_PROCESS_PROOF_TTL_MS);
  while (staleProcessProofs.size > MAX_TRACKED_STALE_PROOFS) {
    const oldest = staleProcessProofs.keys().next().value;
    if (oldest === undefined) break;
    staleProcessProofs.delete(oldest);
    loggedStaleProcessProofs.delete(oldest);
  }
  if (loggedStaleProcessProofs.has(key)) return false;
  loggedStaleProcessProofs.add(key);
  while (loggedStaleProcessProofs.size > MAX_TRACKED_STALE_PROOFS) {
    const oldest = loggedStaleProcessProofs.keys().next().value;
    if (oldest === undefined) break;
    loggedStaleProcessProofs.delete(oldest);
  }
  return true;
}

function forgetStaleProcessProof(key: string, observedLiveIdentity: boolean): void {
  staleProcessProofs.delete(key);
  if (observedLiveIdentity) loggedStaleProcessProofs.delete(key);
}

export function hasFreshStaleProcessProof(key: string): boolean {
  const expiresAt = staleProcessProofs.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    staleProcessProofs.delete(key);
    return false;
  }
  return true;
}

function isCindyInstanceRecord(raw: string, fileName: string, pid: number): boolean {
  if (fileName !== `${pid}.json`) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object') return false;
  const record = parsed as { schemaVersion?: unknown; instanceId?: unknown };
  if (typeof record.schemaVersion !== 'number' || record.schemaVersion < 1) return false;
  return typeof record.instanceId === 'string' && record.instanceId.length > 0;
}

async function cleanupStaleRegistryRecord(
  deps: ConcurrentInstanceScanDeps,
  registryDir: string,
  fileName: string,
  staleRaw: string,
  pid: number,
): Promise<void> {
  const unlink = deps.unlink;
  if (!unlink) return;
  if (!isCindyInstanceRecord(staleRaw, fileName, pid)) return;
  for (const name of [fileName, `${fileName}.bak`]) {
    const filePath = path.join(registryDir, name);
    let current: string;
    try {
      current = await deps.readFile(filePath);
    } catch {
      continue;
    }
    if (current !== staleRaw) continue;
    try {
      await unlink(filePath);
    } catch {
    }
  }
}

export function recordedPidMayStillBeLive(
  recordedAtMs: number | undefined,
  rootDir: string | undefined,
  identity: ProcessIdentitySnapshot | null,
): boolean {
  if (
    typeof recordedAtMs !== 'number' ||
    !Number.isFinite(recordedAtMs) ||
    recordedAtMs <= 0 ||
    identity === null
  ) {
    return true;
  }
  if (identity.startedAtMs <= recordedAtMs + PID_REUSE_TOLERANCE_MS) return true;
  return looksLikeCindyRuntime(identity.command, rootDir);
}

export function isSameUserDataDir(a: string, b: string, platform: NodeJS.Platform): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return platform === 'win32' || platform === 'darwin'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

export function instancePidFromRecordName(name: string): number | null {
  const match = /^(\d+)\.json$/.exec(name);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export function parseRegisteredInstanceCandidate(
  raw: string,
  fileName: string,
): RegisteredInstanceCandidate | null {
  const filePid = instancePidFromRecordName(fileName);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as RegisteredInstanceRecord;
      if (typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0) {
        if (filePid !== null && record.pid !== filePid) {
          return {
            pid: filePid,
            userDataDir: undefined,
            recordedAtMs: undefined,
            rootDir: undefined,
          };
        }
        return {
          pid: record.pid,
          userDataDir: typeof record.userDataDir === 'string' ? record.userDataDir : undefined,
          recordedAtMs:
            typeof record.startedAtMs === 'number' ? record.startedAtMs : undefined,
          rootDir: typeof record.rootDir === 'string' ? record.rootDir : undefined,
        };
      }
    }
  } catch {
  }

  return filePid === null
    ? null
    : { pid: filePid, userDataDir: undefined, recordedAtMs: undefined, rootDir: undefined };
}

export async function findConcurrentLiveInstancePids(
  deps: ConcurrentInstanceScanDeps,
  userDataDir: string,
): Promise<number[]> {
  const registryDir = path.join(userDataDir, '.dev-instances');
  let names: string[];
  try {
    names = await deps.readdir(registryDir);
  } catch (error) {
    if (!isMissing(error)) throw error;
    names = [];
  }
  const selfPid = deps.selfPid();
  const candidates: Array<{
    raw: string;
    fileName: string;
    pid: number;
    recordedAtMs: number | undefined;
    rootDir: string | undefined;
  }> = [];
  const recordNames = new Set(
    names.flatMap((name) => {
      if (name.endsWith('.json')) return [name];
      if (name.endsWith('.json.bak')) return [name.slice(0, -'.bak'.length)];
      return [];
    }),
  );
  for (const name of recordNames) {
    const recordPath = path.join(registryDir, name);
    let raw: string | null = null;
    for (let attempt = 0; attempt < 2 && raw === null; attempt += 1) {
      try {
        raw = await deps.readFile(recordPath);
      } catch (error) {
        if (!isMissing(error)) throw error;
        try {
          raw = await deps.readFile(`${recordPath}.bak`);
        } catch (backupError) {
          if (!isMissing(backupError)) throw backupError;
        }
      }
    }
    if (raw === null) continue;
    const candidate = parseRegisteredInstanceCandidate(raw, name);
    if (candidate === null || candidate.pid === selfPid) continue;
    if (
      candidate.userDataDir !== undefined &&
      !isSameUserDataDir(candidate.userDataDir, userDataDir, process.platform) &&
      !(await deps.samePhysicalDirectory?.(candidate.userDataDir, userDataDir))
    ) {
      continue;
    }
    if (!deps.isPidAlive(candidate.pid)) continue;
    candidates.push({
      raw,
      fileName: name,
      pid: candidate.pid,
      recordedAtMs: candidate.recordedAtMs,
      rootDir: candidate.rootDir,
    });
  }

  const readProcessIdentity = deps.readProcessIdentity;
  const identities = await readProcessIdentitiesForPids(
    candidates.map(({ pid }) => pid),
    readProcessIdentity,
  );
  const pids: number[] = [];
  for (const candidate of candidates) {
    const identity = identities.get(candidate.pid) ?? null;
    const proofKey = processProofKey(userDataDir, 'registry', `${candidate.fileName}\u0000${candidate.raw}`);
    if (recordedPidMayStillBeLive(candidate.recordedAtMs, candidate.rootDir, identity)) {
      forgetStaleProcessProof(proofKey, identity !== null);
      pids.push(candidate.pid);
      continue;
    }
    if (rememberStaleProcessProof(proofKey)) {
      log.info('ignoring stale instance registry record after PID reuse', { pid: candidate.pid });
    }
    await cleanupStaleRegistryRecord(deps, registryDir, candidate.fileName, candidate.raw, candidate.pid);
  }

  try {
    const lockPath = path.join(userDataDir, 'SingletonLock');
    const lockTarget = await deps.readlink(lockPath);
    const match = /-(\d+)$/.exec(lockTarget);
    const lockPid = match ? Number(match[1]) : null;
    if (
      lockPid !== null &&
      Number.isInteger(lockPid) &&
      lockPid > 0 &&
      lockPid !== selfPid &&
      !pids.includes(lockPid) &&
      deps.isPidAlive(lockPid)
    ) {
      let lockMtimeMs: number | undefined;
      try {
        lockMtimeMs = (await deps.lstat(lockPath)).mtimeMs;
      } catch {
      }
      const identity =
        (await readProcessIdentitiesForPids([lockPid], readProcessIdentity)).get(lockPid) ?? null;
      const proofKey = processProofKey(userDataDir, 'singleton-lock', `${lockTarget}\u0000${lockMtimeMs}`);
      if (recordedPidMayStillBeLive(lockMtimeMs, undefined, identity)) {
        forgetStaleProcessProof(proofKey, identity !== null);
        pids.push(lockPid);
      } else if (rememberStaleProcessProof(proofKey)) {
        log.info('ignoring stale SingletonLock after PID reuse', { pid: lockPid });
      }
    }
  } catch {
  }
  return pids;
}
