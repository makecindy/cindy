import { getUserDataDir } from './userDataPath.js';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { dataOwnerStorageKey, type AppSessionMode } from './appSessionState.js';
import { isHostClientMode } from './host-client-mode.js';
import { createLogger } from './logger.js';
import {
  GHOST_MANIFEST_FILE,
  isOfficialGhostId,
  isValidGhostId,
} from '../shared/ghost.js';
import { parseInstalledGhostManifest } from './installedGhostManifest.js';
import {
  NO_LEGACY_GHOST_RECOVERY,
  type LegacyGhostRecoveryStatus,
} from '../shared/legacyGhostRecovery.js';
import { readLegacyGhostApprovalProjection } from './cindy-brain/GhostManager.js';
import { withGhostInstallLock } from './cindy-brain/ghostInstallLock.js';
import {
  GHOST_MANIFEST_MAX_BYTES,
  readBoundedFileNoFollow,
  readBoundedFileNoFollowSync,
} from './utils/readBoundedFile.js';
import { readAtomicFileSync } from './utils/atomicWriteFile.js';
import { sharedLegacyGhostRootDirs } from './ownerProjectionRoots.js';
import { OWNER_NAMESPACE_CLAIM_MARKER as CLAIM_MARKER, parseOwnerNamespaceClaim, type ClaimMarker } from './legacyOwnerMarkersCore.js';
import {
  findConcurrentLiveInstancePids,
  hasFreshStaleProcessProof,
  instancePidFromRecordName,
  isMissing,
  isSameUserDataDir,
  parseRegisteredInstanceCandidate,
  processProofKey,
  readProcessIdentitySafely,
  recordedPidMayStillBeLive,
  type ConcurrentInstanceScanDeps,
  type ProcessIdentityReader,
} from './concurrentInstanceScan.js';

const LEGACY_GHOST_RECOVERY_MARKER = '.legacy-ghost-recovery-v1.json';
const BUILTIN_PROVISIONING_STATE_FILE = '.builtin-provisioning.json';
const LEGACY_PATHS = [
  'ghost-kv',
  'ghost-fs',
  'ghost-cindy-prefs.json',
  'ghost-workdir-prefs.json',
  'ghost-recent-usage.json',
  'dialogues',
  'learn',
  'maker-memory',
  'cindy-brain',
  'brain',
  'builtin-tools-settings.json',
  'slack-hook.json',
  'hook-bindings.json',
  'hook-connections.json',
  'voice-input-models.json',
  'voice-input-data.v1.json',
  'model-access-credentials.json',
  'memory-settings.json',
  'contacts-settings.json',
  'maker-contacts',
  'compaction-settings.json',
  'subagent-model-settings.json',
] as const;

interface MigrationSessionState {
  mode: AppSessionMode;
  dataOwnerId: string | null;
  user: { id: string } | null;
}

interface LegacyGhostRecoveryMarker {
  version: 1 | 2;
  ownerKey: string;
  pendingIds: string[];
  failedIds?: string[];
  approvalProjectionSha256ById?: Record<string, string>;
}

type LegacyGhostRecoveryMarkerRead =
  | { kind: 'ready'; marker: LegacyGhostRecoveryMarker }
  | { kind: 'missing' }
  | { kind: 'deferred' }
  | { kind: 'invalid' };

interface MigrationDeps extends ConcurrentInstanceScanDeps {
  userDataDir(): string;
  writeFileExclusive(file: string, text: string): Promise<void>;
  writeFile(file: string, text: string): Promise<void>;
  unlink(file: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
  rename(source: string, target: string): Promise<void>;
  rmdir(dir: string): Promise<void>;
  passiveSharedUserData(): boolean;
}

export type OwnerNamespaceClaimDeferredReason =
  | 'passive-shared-user-data'
  | 'concurrent-live-instances'
  | 'legacy-discovery-incomplete';

export interface OwnerNamespaceMigrationResult {
  status: 'skipped' | 'deferred' | 'claimed-by-other-owner' | 'migrated' | 'partial';
  moved: number;
  conflicts: number;
  provisioningStateMoved?: boolean;
  deferredReason?: OwnerNamespaceClaimDeferredReason;
  recoveredIds?: string[];
  recoveredApprovalProjectionSha256ById?: Record<string, string>;
}

const log = createLogger('ownerNamespaceMigration');
const legacyGhostMigrationResults = new Map<
  string,
  OwnerNamespaceMigrationResult['status']
>();
const staleProcessProofRefreshes = new Map<string, Promise<void>>();

const productionDeps: MigrationDeps = {
  userDataDir: () => getUserDataDir(),
  readFile: (file) => fs.readFile(file, 'utf-8'),
  writeFileExclusive: (file, text) => fs.writeFile(file, text, { encoding: 'utf-8', flag: 'wx' }),
  writeFile: (file, text) => fs.writeFile(file, text, 'utf-8'),
  unlink: (file) => fs.unlink(file),
  lstat: (file) => fs.lstat(file),
  readdir: (dir) => fs.readdir(dir),
  mkdir: async (dir) => {
    await fs.mkdir(dir, { recursive: true });
  },
  rename: (source, target) => fs.rename(source, target),
  rmdir: (dir) => fs.rmdir(dir),
  readlink: (file) => fs.readlink(file),
  passiveSharedUserData: () => process.env.XDT_PASSIVE_SHARED_USER_DATA === '1',
  selfPid: () => process.pid,
  isPidAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  readProcessIdentity: undefined,
};

export function scopedPluginMigrationDeps(profile: string, check: () => void): MigrationDeps {
  const guard = <A extends string[], R>(op: (...args: A) => R) => (...args: A) => {
    check();
    return op(...args);
  };
  return {
    ...productionDeps, userDataDir: () => profile,
    rename: guard(productionDeps.rename), mkdir: guard(productionDeps.mkdir), rmdir: guard(productionDeps.rmdir),
    writeFile: guard(productionDeps.writeFile), writeFileExclusive: guard(productionDeps.writeFileExclusive),
    unlink: guard(productionDeps.unlink),
  };
}


function verifiedCloudOwner(state: MigrationSessionState): string | null {
  if (state.mode !== 'cloud') return null;
  if (!state.dataOwnerId || !state.user || state.user.id !== state.dataOwnerId) {
    throw new Error('owner namespace migration requires a verified cloud membership');
  }
  return state.user.id;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function normalizeLegacyApprovalProjectionDigests(
  value: unknown,
  pendingIds: readonly string[],
): { ok: true; digests?: Record<string, string> } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const pending = new Set(pendingIds);
  const entries = Object.entries(value as Record<string, unknown>);
  if (
    entries.some(
      ([id, digest]) =>
        !pending.has(id) || typeof digest !== 'string' || !SHA256_HEX_RE.test(digest),
    )
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    digests: Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right))) as Record<
      string,
      string
    >,
  };
}

async function readMarker(deps: MigrationDeps, markerPath: string): Promise<ClaimMarker | null> {
  try {
    const parsed = JSON.parse(await deps.readFile(markerPath)) as Partial<ClaimMarker>;
    if (
      parsed.version === 1 &&
      typeof parsed.ownerKey === 'string' &&
      typeof parsed.complete === 'boolean'
    ) {
      return parsed as ClaimMarker;
    }
    throw new Error('invalid owner namespace claim marker');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readLegacyGhostRecoveryMarker(
  deps: MigrationDeps,
  markerPath: string,
): Promise<LegacyGhostRecoveryMarkerRead> {
  const ownerRoot = path.dirname(markerPath);
  let ownerRealPath: string;
  try {
    ownerRealPath = await fs.realpath(ownerRoot);
  } catch (error) {
    return isMissing(error) ? { kind: 'missing' } : { kind: 'deferred' };
  }
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(markerPath, 64 * 1024, {
      containWithin: ownerRealPath,
      nonBlocking: true,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { kind: 'missing' };
    if (code === 'ELOOP') return { kind: 'invalid' };
    return { kind: 'deferred' };
  }
  if (bytes === null) return { kind: 'invalid' };
  const text = bytes.toString('utf8');
  try {
    const parsed = JSON.parse(text) as Partial<LegacyGhostRecoveryMarker>;
    const failedIds = parsed.failedIds ?? [];
    const projections = normalizeLegacyApprovalProjectionDigests(
      parsed.approvalProjectionSha256ById,
      parsed.pendingIds ?? [],
    );
    if (
      (parsed.version === 1 || parsed.version === 2) &&
      typeof parsed.ownerKey === 'string' &&
      Array.isArray(parsed.pendingIds) &&
      parsed.pendingIds.every((id) => typeof id === 'string' && isValidGhostId(id)) &&
      Array.isArray(failedIds) &&
      failedIds.every((id) => typeof id === 'string' && isValidGhostId(id)) &&
      failedIds.every((id) => parsed.pendingIds?.includes(id)) &&
      projections.ok
    ) {
      if (parsed.pendingIds.length === 0) return { kind: 'missing' };
      const marker: LegacyGhostRecoveryMarker = {
        version: parsed.version,
        ownerKey: parsed.ownerKey,
        pendingIds: [...new Set(parsed.pendingIds)],
        ...(failedIds.length > 0 ? { failedIds: [...new Set(failedIds)] } : {}),
        ...(projections.digests
          ? { approvalProjectionSha256ById: projections.digests }
          : {}),
      };
      return { kind: 'ready', marker };
    }
    return { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

async function writeLegacyGhostRecoveryMarker(
  deps: MigrationDeps,
  markerPath: string,
  marker: LegacyGhostRecoveryMarker,
): Promise<void> {
  await writeJsonAtomically(deps, markerPath, marker);
}

async function writeJsonAtomically(
  deps: MigrationDeps,
  targetPath: string,
  value: unknown,
): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  await deps.writeFile(tempPath, JSON.stringify(value));
  await deps.rename(tempPath, targetPath);
}

function isPidAliveDefault(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function refreshStaleProcessProofs(userDataDir: string): void {
  const key = path.resolve(userDataDir);
  if (staleProcessProofRefreshes.has(key)) return;
  const refresh: Promise<void> = findConcurrentLiveInstancePids(productionDeps, userDataDir)
    .then(() => undefined)
    .catch((error) => {
      log.debug('stale process provenance refresh failed closed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  staleProcessProofRefreshes.set(key, refresh);
  void refresh.then(() => {
    if (staleProcessProofRefreshes.get(key) === refresh) staleProcessProofRefreshes.delete(key);
  });
}

export async function warmStaleProcessProvenance(
  userDataDir = getUserDataDir(),
): Promise<void> {
  if (isHostClientMode()) return;
  try {
    await findConcurrentLiveInstancePids(productionDeps, userDataDir);
  } catch (error) {
    log.debug('startup stale process provenance warmup failed closed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface FileStatStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface StatProbeResult {
  exists: boolean;
  stamp?: FileStatStamp;
}

interface StaleProvenRecordSnapshot {
  recordPath: string;
  stamp: FileStatStamp;
  proofKey: string;
}

interface BlockingRecordSnapshot {
  recordPath: string;
  stamp: FileStatStamp;
}

interface ConcurrentInstanceCacheEntry {
  checkedAtMs: number;
  result: boolean;
  registryDir: StatProbeResult;
  singletonLock: StatProbeResult;
  staleProvenRecords: StaleProvenRecordSnapshot[];
  singletonLockProofKey: string | null;
  blockingPid: number | null;
  blockingProofKey: string | null;
  blockingRecord: BlockingRecordSnapshot | null;
}

interface ClaimMarkerCacheEntry {
  stamp: FileStatStamp;
  result: { marker: ClaimMarker | null; invalid: boolean };
}

const RACY_STAT_MTIME_GUARD_MS = 50;
const CONCURRENT_INSTANCE_CACHE_TTL_MS = 2_000;
const MAX_SYNC_CACHE_ENTRIES = 16;

const concurrentInstanceCache = new Map<string, ConcurrentInstanceCacheEntry>();
const claimMarkerCache = new Map<string, ClaimMarkerCacheEntry>();

function toFileStatStamp(stat: fsSync.BigIntStats): FileStatStamp {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

function sameFileStatStamp(left: FileStatStamp, right: FileStatStamp): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function isStampPastRacyWindow(stamp: FileStatStamp, nowMs: number): boolean {
  const mtimeMs = Number(stamp.mtimeNs / 1_000_000n);
  const ctimeMs = Number(stamp.ctimeNs / 1_000_000n);
  return nowMs - Math.max(mtimeMs, ctimeMs) > RACY_STAT_MTIME_GUARD_MS;
}

function isProbePastRacyWindow(probe: StatProbeResult, nowMs: number): boolean {
  return !probe.exists || (probe.stamp !== undefined && isStampPastRacyWindow(probe.stamp, nowMs));
}

function sameStatProbe(left: StatProbeResult, right: StatProbeResult): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists) return true;
  return left.stamp !== undefined && right.stamp !== undefined && sameFileStatStamp(left.stamp, right.stamp);
}

function probeStatSync(
  filePath: string,
  mode: 'stat' | 'lstat',
): StatProbeResult | null {
  try {
    const stat =
      mode === 'stat'
        ? fsSync.statSync(filePath, { bigint: true })
        : fsSync.lstatSync(filePath, { bigint: true });
    return { exists: true, stamp: toFileStatStamp(stat) };
  } catch (error) {
    return isMissing(error) ? { exists: false } : null;
  }
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= MAX_SYNC_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function invalidateClaimMarkerCache(userDataDir: string): void {
  claimMarkerCache.delete(path.resolve(userDataDir));
}

function readRegistryRecordSync(
  recordPath: string,
  hasPrimary: boolean,
  repair: boolean,
): { raw: string | null; usedFallbackRecovery: boolean } {
  if (hasPrimary) {
    try {
      return { raw: fsSync.readFileSync(recordPath, 'utf-8'), usedFallbackRecovery: false };
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return { raw: readAtomicFileSync(recordPath, { repair }), usedFallbackRecovery: true };
}

function tryReadConcurrentInstanceCache(
  cacheKey: string,
  registryDir: string,
  lockPath: string,
  nowMs: number,
): boolean | null {
  const cached = concurrentInstanceCache.get(cacheKey);
  if (!cached) return null;
  const ageMs = nowMs - cached.checkedAtMs;
  if (ageMs < 0 || ageMs >= CONCURRENT_INSTANCE_CACHE_TTL_MS) {
    return null;
  }
  const currentRegistryDir = probeStatSync(registryDir, 'stat');
  if (!currentRegistryDir || !sameStatProbe(cached.registryDir, currentRegistryDir)) {
    return null;
  }
  if (!isProbePastRacyWindow(currentRegistryDir, nowMs)) {
    return null;
  }
  const currentLock = probeStatSync(lockPath, 'lstat');
  if (!currentLock || !sameStatProbe(cached.singletonLock, currentLock)) {
    return null;
  }
  if (!isProbePastRacyWindow(currentLock, nowMs)) {
    return null;
  }

  if (cached.result === false) {
    for (const record of cached.staleProvenRecords) {
      if (!hasFreshStaleProcessProof(record.proofKey)) return null;
      const currentRecord = probeStatSync(record.recordPath, 'lstat');
      if (
        !currentRecord ||
        !currentRecord.exists ||
        !currentRecord.stamp ||
        !sameFileStatStamp(record.stamp, currentRecord.stamp) ||
        !isStampPastRacyWindow(currentRecord.stamp, nowMs)
      ) {
        return null;
      }
    }
    if (cached.singletonLockProofKey && !hasFreshStaleProcessProof(cached.singletonLockProofKey)) {
      return null;
    }
    return false;
  }

  if (cached.blockingPid === null || !isPidAliveDefault(cached.blockingPid)) {
    return null;
  }
  if (cached.blockingRecord !== null) {
    const currentRecord = probeStatSync(cached.blockingRecord.recordPath, 'lstat');
    if (
      !currentRecord ||
      !currentRecord.exists ||
      !currentRecord.stamp ||
      !sameFileStatStamp(cached.blockingRecord.stamp, currentRecord.stamp) ||
      !isStampPastRacyWindow(currentRecord.stamp, nowMs)
    ) {
      return null;
    }
  }
  if (cached.blockingProofKey && hasFreshStaleProcessProof(cached.blockingProofKey)) {
    return null;
  }
  return true;
}

function hasConcurrentLiveInstanceSync(
  userDataDir: string,
  isPidAlive: (pid: number) => boolean,
  readProcessIdentity?: ProcessIdentityReader,
  readOnly = false,
): boolean {
  if (isHostClientMode()) return true;
  const selfPid = process.pid;
  const registryDir = path.join(userDataDir, '.dev-instances');
  const lockPath = path.join(userDataDir, 'SingletonLock');
  const useCache = !readOnly && isPidAlive === isPidAliveDefault && readProcessIdentity === undefined;
  const cacheKey = useCache ? path.resolve(userDataDir) : '';
  const scanStartedAtMs = useCache ? Date.now() : 0;

  if (useCache) {
    const cached = tryReadConcurrentInstanceCache(cacheKey, registryDir, lockPath, scanStartedAtMs);
    if (cached !== null) return cached;
  }

  const registryDirBefore = useCache ? probeStatSync(registryDir, 'stat') : null;
  let names: string[] = [];
  try {
    names = fsSync.readdirSync(registryDir);
  } catch (error) {
    if (!isMissing(error)) {
      if (useCache) concurrentInstanceCache.delete(cacheKey);
      return true;
    }
  }
  const candidates: Array<{
    raw: string;
    fileName: string;
    pid: number;
    recordedAtMs: number | undefined;
    rootDir: string | undefined;
    preReadStamp: FileStatStamp | null;
  }> = [];
  const primaryNames = new Set(names);
  const recordNames = new Set<string>();
  for (const name of names) {
    if (name.endsWith('.json')) recordNames.add(name);
    else if (name.endsWith('.json.bak')) recordNames.add(name.slice(0, -'.bak'.length));
  }
  let hasNonNumericRecord = false;
  let hasSkippedLiveRecord = false;
  for (const name of recordNames) {
    const filePid = instancePidFromRecordName(name);
    if (filePid === null) {
      hasNonNumericRecord = true;
    } else if (filePid === selfPid && primaryNames.has(name)) {
      continue;
    } else if (filePid !== selfPid && !isPidAlive(filePid)) {
      continue;
    }
    const recordPath = path.join(registryDir, name);
    const hasPrimary = primaryNames.has(name);
    const preReadProbe = useCache && hasPrimary ? probeStatSync(recordPath, 'lstat') : null;
    let raw: string;
    let usedFallbackRecovery = false;
    try {
      const readResult = readRegistryRecordSync(recordPath, hasPrimary, !readOnly);
      if (readResult.raw === null) {
        hasSkippedLiveRecord = true;
        continue;
      }
      raw = readResult.raw;
      usedFallbackRecovery = readResult.usedFallbackRecovery;
    } catch (error) {
      if (isMissing(error)) {
        hasSkippedLiveRecord = true;
        continue;
      }
      if (useCache) concurrentInstanceCache.delete(cacheKey);
      return true;
    }
    const candidate = parseRegisteredInstanceCandidate(raw, name);
    if (candidate === null || candidate.pid === selfPid) {
      hasSkippedLiveRecord = true;
      continue;
    }
    if (
      candidate.userDataDir !== undefined &&
      !isSameUserDataDir(candidate.userDataDir, userDataDir, process.platform)
    ) {
      hasSkippedLiveRecord = true;
      continue;
    }
    if (!isPidAlive(candidate.pid)) continue;
    candidates.push({
      raw,
      fileName: name,
      pid: candidate.pid,
      recordedAtMs: candidate.recordedAtMs,
      rootDir: candidate.rootDir,
      preReadStamp:
        !usedFallbackRecovery && preReadProbe?.exists && preReadProbe.stamp
          ? preReadProbe.stamp
          : null,
    });
  }
  const staleProvenRecords: StaleProvenRecordSnapshot[] = [];
  let cacheable =
    useCache &&
    !hasNonNumericRecord &&
    !hasSkippedLiveRecord &&
    registryDirBefore !== null &&
    isProbePastRacyWindow(registryDirBefore, scanStartedAtMs);
  if (readProcessIdentity) {
    for (const candidate of candidates) {
      const identity = readProcessIdentitySafely(readProcessIdentity, candidate.pid);
      if (recordedPidMayStillBeLive(candidate.recordedAtMs, candidate.rootDir, identity)) {
        return true;
      }
    }
  } else {
    for (const candidate of candidates) {
      const proofKey = processProofKey(
        userDataDir,
        'registry',
        `${candidate.fileName}\u0000${candidate.raw}`,
      );
      if (!hasFreshStaleProcessProof(proofKey)) {
        if (!readOnly && isPidAlive === isPidAliveDefault) refreshStaleProcessProofs(userDataDir);
        if (
          cacheable &&
          registryDirBefore &&
          candidate.preReadStamp &&
          isStampPastRacyWindow(candidate.preReadStamp, scanStartedAtMs)
        ) {
          const lockSnap = probeStatSync(lockPath, 'lstat');
          if (lockSnap && isProbePastRacyWindow(lockSnap, scanStartedAtMs)) {
            setBoundedMapEntry(concurrentInstanceCache, cacheKey, {
              checkedAtMs: scanStartedAtMs,
              result: true,
              registryDir: registryDirBefore,
              singletonLock: lockSnap,
              staleProvenRecords: [],
              singletonLockProofKey: null,
              blockingPid: candidate.pid,
              blockingProofKey: proofKey,
              blockingRecord: {
                recordPath: path.join(registryDir, candidate.fileName),
                stamp: candidate.preReadStamp,
              },
            });
          } else {
            concurrentInstanceCache.delete(cacheKey);
          }
        } else if (useCache) {
          concurrentInstanceCache.delete(cacheKey);
        }
        return true;
      }
      if (cacheable) {
        if (
          candidate.preReadStamp &&
          isStampPastRacyWindow(candidate.preReadStamp, scanStartedAtMs)
        ) {
          staleProvenRecords.push({
            recordPath: path.join(registryDir, candidate.fileName),
            stamp: candidate.preReadStamp,
            proofKey,
          });
        } else {
          cacheable = false;
        }
      }
    }
  }
  const lockBefore = cacheable ? probeStatSync(lockPath, 'lstat') : null;
  if (lockBefore && !isProbePastRacyWindow(lockBefore, scanStartedAtMs)) {
    cacheable = false;
  }
  let singletonLockProofKey: string | null = null;
  try {
    const lockTarget = fsSync.readlinkSync(lockPath);
    const match = /-(\d+)$/.exec(lockTarget);
    const lockPid = match ? Number(match[1]) : null;
    if (
      lockPid !== null &&
      Number.isInteger(lockPid) &&
      lockPid > 0 &&
      lockPid !== selfPid &&
      isPidAlive(lockPid)
    ) {
      let lockMtimeMs: number;
      try {
        lockMtimeMs = fsSync.lstatSync(lockPath).mtimeMs;
      } catch {
        if (useCache) concurrentInstanceCache.delete(cacheKey);
        return true;
      }
      if (readProcessIdentity) {
        const identity = readProcessIdentitySafely(readProcessIdentity, lockPid);
        if (recordedPidMayStillBeLive(lockMtimeMs, undefined, identity)) return true;
      } else {
        const fingerprint = `${lockTarget}\u0000${lockMtimeMs}`;
        const proofKey = processProofKey(userDataDir, 'singleton-lock', fingerprint);
        if (!hasFreshStaleProcessProof(proofKey)) {
          if (!readOnly && isPidAlive === isPidAliveDefault) refreshStaleProcessProofs(userDataDir);
          if (cacheable && registryDirBefore && lockBefore?.exists && lockBefore.stamp) {
            setBoundedMapEntry(concurrentInstanceCache, cacheKey, {
              checkedAtMs: scanStartedAtMs,
              result: true,
              registryDir: registryDirBefore,
              singletonLock: lockBefore,
              staleProvenRecords: [],
              singletonLockProofKey: null,
              blockingPid: lockPid,
              blockingProofKey: proofKey,
              blockingRecord: null,
            });
          } else if (useCache) {
            concurrentInstanceCache.delete(cacheKey);
          }
          return true;
        }
        singletonLockProofKey = proofKey;
      }
    }
  } catch {
  }
  if (cacheable && registryDirBefore && lockBefore) {
    setBoundedMapEntry(concurrentInstanceCache, cacheKey, {
      checkedAtMs: scanStartedAtMs,
      result: false,
      registryDir: registryDirBefore,
      singletonLock: lockBefore,
      staleProvenRecords,
      singletonLockProofKey,
      blockingPid: null,
      blockingProofKey: null,
      blockingRecord: null,
    });
  } else if (useCache) {
    concurrentInstanceCache.delete(cacheKey);
  }
  return false;
}

export function hasExclusiveSharedLegacyUserDataAccess(
  userDataDir = getUserDataDir(),
  isPidAlive: (pid: number) => boolean = isPidAliveDefault,
  readProcessIdentity?: ProcessIdentityReader,
): boolean {
  return (
    process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1' &&
    !hasConcurrentLiveInstanceSync(userDataDir, isPidAlive, readProcessIdentity)
  );
}

export function hasLegacyOwnerNamespaceClaim(
  ownerId: string,
  userDataDir = getUserDataDir(),
  isPidAlive: (pid: number) => boolean = isPidAliveDefault,
  readProcessIdentity?: ProcessIdentityReader,
): boolean {
  if (!hasExclusiveSharedLegacyUserDataAccess(userDataDir, isPidAlive, readProcessIdentity)) {
    return false;
  }
  const { marker, invalid } = readMarkerSync(userDataDir);
  return (
    !invalid &&
    marker !== null &&
    marker.ownerKey === dataOwnerStorageKey(ownerId) &&
    marker.complete === true
  );
}

function readMarkerSync(
  userDataDir: string,
): { marker: ClaimMarker | null; invalid: boolean } {
  const markerPath = path.join(userDataDir, CLAIM_MARKER);
  const cacheKey = path.resolve(userDataDir);
  let stamp: FileStatStamp;
  try {
    stamp = toFileStatStamp(fsSync.statSync(markerPath, { bigint: true }));
  } catch (error) {
    claimMarkerCache.delete(cacheKey);
    return isMissing(error)
      ? { marker: null, invalid: false }
      : { marker: null, invalid: true };
  }
  const statTimeMs = Date.now();
  const pastRacyWindow = isStampPastRacyWindow(stamp, statTimeMs);
  const cached = claimMarkerCache.get(cacheKey);
  if (cached && sameFileStatStamp(cached.stamp, stamp) && pastRacyWindow) {
    return cached.result;
  }
  try {
    const marker = parseOwnerNamespaceClaim(JSON.parse(
      fsSync.readFileSync(markerPath, 'utf-8'),
    ));
    const result = { marker, invalid: marker === null };
    if (pastRacyWindow) {
      setBoundedMapEntry(claimMarkerCache, cacheKey, { stamp, result });
    } else {
      claimMarkerCache.delete(cacheKey);
    }
    return result;
  } catch (error) {
    claimMarkerCache.delete(cacheKey);
    return isMissing(error)
      ? { marker: null, invalid: false }
      : { marker: null, invalid: true };
  }
}

export function isLegacyOwnerNamespaceClaimedByOtherOwner(
  ownerId: string,
  userDataDir = getUserDataDir(),
): boolean {
  const { marker, invalid } = readMarkerSync(userDataDir);
  return !invalid && marker !== null && marker.ownerKey !== dataOwnerStorageKey(ownerId);
}

export function isLegacyOwnerNamespaceClaimOwnedBy(
  ownerId: string,
  userDataDir = getUserDataDir(),
): boolean {
  const { marker, invalid } = readMarkerSync(userDataDir);
  return (
    !invalid &&
    marker !== null &&
    marker.ownerKey === dataOwnerStorageKey(ownerId)
  );
}

interface LegacyGhostDir {
  root: string;
  id: string;
  dir: string;
  command: string | null;
  rootStats: fsSync.Stats;
  dirStats: fsSync.Stats;
  rootRealPath: string;
  dirRealPath: string;
}

interface LegacyGhostDiscovery {
  ghosts: LegacyGhostDir[];
  deferredRoots: string[];
  deferredIds: string[];
  invalidIds: string[];
}

type LegacyGhostManifestRead =
  | { kind: 'ready'; command: string | null }
  | { kind: 'deferred' }
  | { kind: 'invalid' };

function sameLegacyDirectoryIdentity(expected: fsSync.Stats, current: fsSync.Stats): boolean {
  if (!current.isDirectory() || current.isSymbolicLink()) return false;
  if (expected.dev !== 0 || expected.ino !== 0 || current.dev !== 0 || current.ino !== 0) {
    return expected.dev === current.dev && expected.ino === current.ino;
  }
  return expected.birthtimeMs === current.birthtimeMs && expected.ctimeMs === current.ctimeMs;
}

function sameLegacyCanonicalPath(left: string, right: string): boolean {
  const fold = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  return fold(path.resolve(left)) === fold(path.resolve(right));
}

function isLegacyPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !path.isAbsolute(relative) &&
    relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function readLegacyGhostManifest(
  dir: string,
  expectedId: string,
): LegacyGhostManifestRead {
  const manifestPath = path.join(dir, GHOST_MANIFEST_FILE);
  let containWithin: string;
  try {
    containWithin = fsSync.realpathSync(dir);
  } catch (error) {
    return isMissing(error) ? { kind: 'invalid' } : { kind: 'deferred' };
  }
  let bytes: Buffer | null;
  try {
    bytes = readBoundedFileNoFollowSync(manifestPath, GHOST_MANIFEST_MAX_BYTES, {
      containWithin,
    });
  } catch (error) {
    return isMissing(error) ? { kind: 'invalid' } : { kind: 'deferred' };
  }
  if (bytes === null) return { kind: 'invalid' };
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return { kind: 'invalid' };
  }
  const parsed = parseInstalledGhostManifest(raw);
  if (!parsed.ok || parsed.manifest.id !== expectedId) return { kind: 'invalid' };
  return { kind: 'ready', command: parsed.manifest.command ?? null };
}

function pathExistsNoFollowSync(
  file: string,
  lstat: (path: string) => fsSync.Stats = fsSync.lstatSync,
): boolean {
  try {
    lstat(file);
    return true;
  } catch (error) {
    return !isMissing(error);
  }
}

function hasBlockingProvisioningStateSync(legacyRoot: string, targetRoot: string): boolean {
  const sourceState = path.join(legacyRoot, BUILTIN_PROVISIONING_STATE_FILE);
  let sourceStateStats: fsSync.Stats;
  try {
    sourceStateStats = fsSync.lstatSync(sourceState);
  } catch (error) {
    return !isMissing(error);
  }
  if (!sourceStateStats.isFile() || sourceStateStats.isSymbolicLink()) return true;
  return pathExistsNoFollowSync(path.join(targetRoot, BUILTIN_PROVISIONING_STATE_FILE));
}


function ownerScopedLegacyGhostRootDir(userDataDir: string, ownerKey: string): string {
  return path.join(userDataDir, 'owners', ownerKey, 'brain');
}

export { listLegacyOwnerProjectionRoots } from './ownerProjectionRoots.js';

function scanLegacyGhostDirsInRoots(
  roots: string[],
): LegacyGhostDiscovery {
  const result: LegacyGhostDiscovery = {
    ghosts: [],
    deferredRoots: [],
    deferredIds: [],
    invalidIds: [],
  };
  for (const root of roots) {
    let rootStats: fsSync.Stats;
    let rootRealPath: string;
    try {
      rootStats = fsSync.lstatSync(root);
      if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
        result.invalidIds.push(root);
        continue;
      }
      rootRealPath = fsSync.realpathSync.native(root);
    } catch (error) {
      if (!isMissing(error)) result.deferredRoots.push(root);
      continue;
    }
    let entries: fsSync.Dirent[];
    try {
      entries = fsSync.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) result.deferredRoots.push(root);
      continue;
    }
    try {
      const rootAfterRead = fsSync.lstatSync(root);
      const rootRealAfterRead = fsSync.realpathSync.native(root);
      if (!sameLegacyDirectoryIdentity(rootStats, rootAfterRead) ||
          !sameLegacyCanonicalPath(rootRealPath, rootRealAfterRead)) {
        result.deferredRoots.push(root);
        continue;
      }
    } catch {
      result.deferredRoots.push(root);
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const dir = path.join(root, entry.name);
      let dirStats: fsSync.Stats;
      try {
        dirStats = fsSync.lstatSync(dir);
      } catch (error) {
        if (!isMissing(error)) result.deferredIds.push(entry.name);
        continue;
      }
      if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
        result.invalidIds.push(entry.name);
        continue;
      }
      let dirRealPath: string;
      try {
        dirRealPath = fsSync.realpathSync.native(dir);
        if (!isLegacyPathInside(rootRealPath, dirRealPath)) {
          result.invalidIds.push(entry.name);
          continue;
        }
      } catch (error) {
        if (!isMissing(error)) result.deferredIds.push(entry.name);
        continue;
      }
      const manifest = readLegacyGhostManifest(dir, entry.name);
      if (manifest.kind === 'deferred') {
        result.deferredIds.push(entry.name);
      } else if (manifest.kind === 'invalid') {
        result.invalidIds.push(entry.name);
      } else {
        try {
          const rootAfterManifest = fsSync.lstatSync(root);
          const dirAfterManifest = fsSync.lstatSync(dir);
          const rootRealAfterManifest = fsSync.realpathSync.native(root);
          const dirRealAfterManifest = fsSync.realpathSync.native(dir);
          if (!sameLegacyDirectoryIdentity(rootStats, rootAfterManifest) ||
              !sameLegacyDirectoryIdentity(dirStats, dirAfterManifest) ||
              !sameLegacyCanonicalPath(rootRealPath, rootRealAfterManifest) ||
              !sameLegacyCanonicalPath(dirRealPath, dirRealAfterManifest) ||
              !isLegacyPathInside(rootRealAfterManifest, dirRealAfterManifest)) {
            result.deferredIds.push(entry.name);
            continue;
          }
        } catch {
          result.deferredIds.push(entry.name);
          continue;
        }
        result.ghosts.push({
          root,
          id: entry.name,
          dir,
          command: manifest.command,
          rootStats,
          dirStats,
          rootRealPath,
          dirRealPath,
        });
      }
    }
  }
  return result;
}

function listLegacyGhostDirsInRoots(roots: string[]): LegacyGhostDir[] {
  return scanLegacyGhostDirsInRoots(roots).ghosts;
}

function hasStableLegacyGhostSourceSync(legacy: LegacyGhostDir): boolean {
  try {
    const currentRoot = fsSync.lstatSync(legacy.root);
    const currentDir = fsSync.lstatSync(legacy.dir);
    const currentRootReal = fsSync.realpathSync.native(legacy.root);
    const currentDirReal = fsSync.realpathSync.native(legacy.dir);
    return sameLegacyDirectoryIdentity(legacy.rootStats, currentRoot) &&
      sameLegacyDirectoryIdentity(legacy.dirStats, currentDir) &&
      sameLegacyCanonicalPath(legacy.rootRealPath, currentRootReal) &&
      sameLegacyCanonicalPath(legacy.dirRealPath, currentDirReal) &&
      isLegacyPathInside(currentRootReal, currentDirReal);
  } catch {
    return false;
  }
}

function listSharedLegacyGhostDirs(
  userDataDir: string,
): LegacyGhostDir[] {
  return listLegacyGhostDirsInRoots(sharedLegacyGhostRootDirs(userDataDir));
}

function listOwnerScopedLegacyGhostDirs(
  userDataDir: string,
  ownerKey: string,
): LegacyGhostDir[] {
  return listLegacyGhostDirsInRoots([
    ownerScopedLegacyGhostRootDir(userDataDir, ownerKey),
  ]);
}

function listLegacyGhostDirs(
  userDataDir: string,
  ownerKey?: string,
): LegacyGhostDir[] {
  const shared = listSharedLegacyGhostDirs(userDataDir);
  return ownerKey
    ? [...shared, ...listOwnerScopedLegacyGhostDirs(userDataDir, ownerKey)]
    : shared;
}

export function countLegacyGhostPlugins(
  userDataDir = getUserDataDir(),
  ownerKey?: string,
): number {
  return listLegacyGhostDirs(userDataDir, ownerKey).length;
}

export function listLegacyGhostPluginSources(
  ownerId: string,
  userDataDir = getUserDataDir(),
): Array<{ id: string; dir: string }> {
  const ownerKey = dataOwnerStorageKey(ownerId);
  return listLegacyGhostDirs(userDataDir, ownerKey).map(({ id, dir }) => ({ id, dir }));
}

export function listLegacyGhostTombstoneRoots(
  ownerId: string,
  userDataDir = getUserDataDir(),
): string[] {
  const ownerKey = dataOwnerStorageKey(ownerId);
  const targetRoot = path.join(userDataDir, 'owners', ownerKey, 'cindy-brain');
  const sharedDiscovery = scanLegacyGhostDirsInRoots(sharedLegacyGhostRootDirs(userDataDir));
  const scopedDiscovery = scanLegacyGhostDirsInRoots([
    ownerScopedLegacyGhostRootDir(userDataDir, ownerKey),
  ]);
  if (
    sharedDiscovery.deferredRoots.length > 0 ||
    sharedDiscovery.deferredIds.length > 0 ||
    scopedDiscovery.deferredRoots.length > 0 ||
    scopedDiscovery.deferredIds.length > 0
  ) {
    return [];
  }
  const sharedLegacyGhosts = sharedDiscovery.ghosts;
  const scopedLegacyGhosts = scopedDiscovery.ghosts;
  const markerRead = readMarkerSync(userDataDir);
  const sharedRecoveryBlocked =
    sharedLegacyGhosts.length > 0 &&
    (markerRead.invalid ||
      (markerRead.marker !== null && markerRead.marker.ownerKey !== ownerKey));
  const eligible = sharedRecoveryBlocked
    ? scopedLegacyGhosts
    : [...sharedLegacyGhosts, ...scopedLegacyGhosts];
  const blockedRoots = new Set(
    eligible
      .map((legacy) => legacy.root)
      .filter((legacyRoot) => hasBlockingProvisioningStateSync(legacyRoot, targetRoot)),
  );
  return [...new Set(eligible.map((legacy) => legacy.root))].filter(
    (legacyRoot) => !blockedRoots.has(legacyRoot),
  );
}

function hasSafeRecoveryTargetChainSync(userDataDir: string, targetRoot: string): boolean {
  const relative = path.relative(userDataDir, targetRoot);
  if (
    relative.length === 0 ||
    path.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`)
  ) {
    return false;
  }
  let current = userDataDir;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      const stats = fsSync.lstatSync(current);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
    } catch (error) {
      if (isMissing(error)) continue;
      return false;
    }
  }
  return true;
}

export function recordLegacyGhostMigrationResult(
  ownerId: string,
  result: OwnerNamespaceMigrationResult,
  userDataDir = getUserDataDir(),
): void {
  const ownerKey = dataOwnerStorageKey(ownerId);
  let status = result.status;
  if (
    status === 'migrated' &&
    result.conflicts > 0 &&
    countLegacyGhostPlugins(userDataDir, ownerKey) > 0
  ) {
    status = 'partial';
  }
  legacyGhostMigrationResults.set(ownerKey, status);
}

export function getLegacyGhostRecoveryStatus(
  session: MigrationSessionState,
  userDataDir?: string,
  boundaryPending = false,
  options: {
    reservedCommands?: ReadonlySet<string>;
    rejectReservedIds?: boolean;
    readOnly?: boolean;
  } = {},
  isPidAlive: (pid: number) => boolean = isPidAliveDefault,
  readProcessIdentity?: ProcessIdentityReader,
): LegacyGhostRecoveryStatus {
  if (boundaryPending || session.mode !== 'cloud' || !session.dataOwnerId || !session.user) {
    return NO_LEGACY_GHOST_RECOVERY;
  }
  if (session.user.id !== session.dataOwnerId) return NO_LEGACY_GHOST_RECOVERY;

  const root = userDataDir ?? getUserDataDir();
  const ownerKey = dataOwnerStorageKey(session.dataOwnerId);
  const sharedDiscovery = scanLegacyGhostDirsInRoots(sharedLegacyGhostRootDirs(root));
  const scopedDiscovery = scanLegacyGhostDirsInRoots([
    ownerScopedLegacyGhostRootDir(root, ownerKey),
  ]);
  const targetRoot = path.join(root, 'owners', ownerKey, 'cindy-brain');
  const sharedLegacyGhosts = sharedDiscovery.ghosts;
  const scopedLegacyGhosts = scopedDiscovery.ghosts;
  const legacyGhosts = options.rejectReservedIds
    ? [...sharedLegacyGhosts, ...scopedLegacyGhosts].filter((ghost) => !isOfficialGhostId(ghost.id))
    : [...sharedLegacyGhosts, ...scopedLegacyGhosts];
  const recoveryMarkerRead = readLegacyGhostRecoveryMarkerSync(root, ownerKey);
  const recoveryMarker = recoveryMarkerRead.kind === 'ready'
    ? recoveryMarkerRead.marker
    : null;
  const hasRecoveryCandidates =
    legacyGhosts.length > 0 || (recoveryMarker?.pendingIds?.length ?? 0) > 0;
  const targetDiscovery = hasRecoveryCandidates
    ? scanLegacyGhostDirsInRoots([targetRoot])
    : { ghosts: [], deferredIds: [], invalidIds: [], deferredRoots: [] };
  const sourceDiscoveryProblemIds = new Set(
    [
      ...sharedDiscovery.deferredIds,
      ...sharedDiscovery.invalidIds,
      ...scopedDiscovery.deferredIds,
      ...scopedDiscovery.invalidIds,
    ].filter((id) => !options.rejectReservedIds || !isOfficialGhostId(id)),
  );
  const visiblePendingIds = options.rejectReservedIds
    ? (recoveryMarker?.pendingIds ?? []).filter((id) => !isOfficialGhostId(id))
    : (recoveryMarker?.pendingIds ?? []);
  const hasVisibleFrozenWhitelist = recoveryMarker !== null && visiblePendingIds.length > 0;
  const targetInvalidIds = new Set(
    targetDiscovery.invalidIds.filter((id) => visiblePendingIds.includes(id)),
  );
  const sourceDeferredIds = options.rejectReservedIds
    ? [...sharedDiscovery.deferredIds, ...scopedDiscovery.deferredIds]
      .filter((id) => !isOfficialGhostId(id))
    : [...sharedDiscovery.deferredIds, ...scopedDiscovery.deferredIds];
  const discoveryDeferred =
    sharedDiscovery.deferredRoots.length > 0 ||
    scopedDiscovery.deferredRoots.length > 0 ||
    targetDiscovery.deferredRoots.length > 0 ||
    sourceDeferredIds.length > 0 ||
    targetDiscovery.deferredIds.some((id) => visiblePendingIds.includes(id));
  const discoveryHasInvalid =
    sourceDiscoveryProblemIds.size > 0 || targetInvalidIds.size > 0;
  const installedTargetIds = new Set(targetDiscovery.ghosts.map((ghost) => ghost.id));
  const legacySourceIds = new Set(legacyGhosts.map((ghost) => ghost.id));
  const knownDiscoveryIds = new Set([
    ...legacySourceIds,
    ...sourceDiscoveryProblemIds,
    ...targetInvalidIds,
    ...visiblePendingIds,
  ]);
  const deferredRootCount =
    sharedDiscovery.deferredRoots.length +
    scopedDiscovery.deferredRoots.length +
    targetDiscovery.deferredRoots.length;
  const knownDiscoveryCount = knownDiscoveryIds.size + deferredRootCount;
  if (recoveryMarkerRead.kind === 'invalid') {
    return {
      state: 'partial',
      legacyPluginCount: Math.max(1, knownDiscoveryCount),
      canRetry: false,
    };
  }
  if (recoveryMarkerRead.kind === 'deferred' || discoveryDeferred) {
    return {
      state: 'deferred',
      legacyPluginCount: Math.max(1, knownDiscoveryCount),
      canRetry: process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1',
      deferredReason: 'legacy-discovery-incomplete',
    };
  }
  const recoveredIds = (recoveryMarker?.pendingIds ?? []).filter((id) =>
    installedTargetIds.has(id) &&
    !legacySourceIds.has(id) &&
    recoveryMarker?.approvalProjectionSha256ById?.[id] !== undefined &&
    (!options.rejectReservedIds || !isOfficialGhostId(id)),
  );
  const unexpectedFrozenIds = recoveryMarker
    ? (hasVisibleFrozenWhitelist
      ? legacyGhosts.map((ghost) => ghost.id).filter((id) => !visiblePendingIds.includes(id))
      : [])
    : [];
  const legacyPluginCount = new Set([
    ...legacyGhosts.map((ghost) => ghost.id),
    ...sourceDiscoveryProblemIds,
    ...targetInvalidIds,
    ...recoveredIds,
    ...visiblePendingIds,
  ]).size;
  if (discoveryHasInvalid && targetInvalidIds.size > 0) {
    return { state: 'partial', legacyPluginCount: Math.max(1, legacyPluginCount), canRetry: false };
  }
  if (legacyPluginCount === 0) return NO_LEGACY_GHOST_RECOVERY;
  if (process.env.XDT_PASSIVE_SHARED_USER_DATA === '1') {
    return { state: 'deferred', legacyPluginCount, canRetry: false };
  }
  if (hasConcurrentLiveInstanceSync(root, isPidAlive, readProcessIdentity, options.readOnly)) {
    return { state: 'deferred', legacyPluginCount, canRetry: false };
  }
  if (recoveredIds.length > 0) {
    if (hasConcurrentLiveInstanceSync(root, isPidAlive, readProcessIdentity, options.readOnly)) {
      return { state: 'deferred', legacyPluginCount, canRetry: false };
    }
    return { state: 'partial', legacyPluginCount, canRetry: true };
  }
  if (unexpectedFrozenIds.length > 0) {
    return { state: 'partial', legacyPluginCount, canRetry: false };
  }

  if (discoveryHasInvalid && legacyGhosts.length === 0) {
    return { state: 'partial', legacyPluginCount, canRetry: false };
  }
  const markerRead = readMarkerSync(root);
  const sharedRecoveryBlocked =
    sharedLegacyGhosts.length > 0 &&
    (markerRead.invalid ||
      (markerRead.marker !== null && markerRead.marker.ownerKey !== ownerKey));
  if (sharedRecoveryBlocked && scopedLegacyGhosts.length === 0) {
    if (markerRead.marker && markerRead.marker.ownerKey !== ownerKey) {
      return { state: 'claimed-by-other-owner', legacyPluginCount, canRetry: false };
    }
    return { state: 'partial', legacyPluginCount, canRetry: false };
  }

  const eligibleLegacyGhosts = (sharedRecoveryBlocked ? scopedLegacyGhosts : legacyGhosts)
    .filter((ghost) => !hasVisibleFrozenWhitelist || visiblePendingIds.includes(ghost.id));
  if (!hasSafeRecoveryTargetChainSync(root, targetRoot)) {
    return { state: 'partial', legacyPluginCount, canRetry: false };
  }
  const occupiedCommands = new Set(
    targetDiscovery.ghosts
      .map((legacy) => legacy.command?.toLowerCase() ?? null)
      .filter((command): command is string => command !== null),
  );
  for (const command of options.reservedCommands ?? []) {
    occupiedCommands.add(command.toLowerCase());
  }
  const blockedRoots = new Set(
    eligibleLegacyGhosts
      .map((legacy) => legacy.root)
      .filter((legacyRoot) => hasBlockingProvisioningStateSync(legacyRoot, targetRoot)),
  );
  const canRetry = eligibleLegacyGhosts.some((legacy) => {
    if (blockedRoots.has(legacy.root)) return false;
    if (pathExistsNoFollowSync(path.join(targetRoot, legacy.id))) return false;
    const command = legacy.command?.toLowerCase() ?? null;
    return command === null || !occupiedCommands.has(command);
  });
  if (!canRetry) {
    return { state: 'partial', legacyPluginCount, canRetry: false };
  }

  const marker = markerRead.marker;
  const last = legacyGhostMigrationResults.get(ownerKey);
  if (last === 'deferred') return { state: 'deferred', legacyPluginCount, canRetry: true };
  if (last === 'partial') return { state: 'partial', legacyPluginCount, canRetry: true };
  if (marker && !marker.complete) return { state: 'partial', legacyPluginCount, canRetry: true };
  return { state: 'partial', legacyPluginCount, canRetry: true };
}

export async function recoverLegacyGhostPlugins(
  state: MigrationSessionState,
  deps: MigrationDeps = productionDeps,
  options: {
    shouldAbort?: () => boolean;
    reservedCommands?: ReadonlySet<string>;
    rejectReservedIds?: boolean;
  } = {},
): Promise<OwnerNamespaceMigrationResult> {
  const ownerId = verifiedCloudOwner(state);
  if (!ownerId) return { status: 'skipped', moved: 0, conflicts: 0 };
  if (options.shouldAbort?.()) return { status: 'deferred', moved: 0, conflicts: 0 };

  const userDataDir = deps.userDataDir();
  const ownerKey = dataOwnerStorageKey(ownerId);
  const markerPath = path.join(userDataDir, CLAIM_MARKER);
  const recoveryMarkerPath = path.join(
    userDataDir,
    'owners',
    ownerKey,
    LEGACY_GHOST_RECOVERY_MARKER,
  );
  const sharedDiscovery = scanLegacyGhostDirsInRoots(sharedLegacyGhostRootDirs(userDataDir));
  const scopedDiscovery = scanLegacyGhostDirsInRoots([
    ownerScopedLegacyGhostRootDir(userDataDir, ownerKey),
  ]);
  const sharedLegacyGhosts = sharedDiscovery.ghosts;
  const scopedLegacyGhosts = scopedDiscovery.ghosts;
  const targetRoot = path.join(userDataDir, 'owners', ownerKey, 'cindy-brain');
  const earlyRecoveryMarkerRead = readLegacyGhostRecoveryMarkerSync(
    userDataDir,
    ownerKey,
  );
  const hasRecoveryCandidates =
    sharedLegacyGhosts.length > 0 ||
    scopedLegacyGhosts.length > 0 ||
    (earlyRecoveryMarkerRead.kind === 'ready' &&
      (earlyRecoveryMarkerRead.marker?.pendingIds?.length ?? 0) > 0);
  const targetDiscovery = hasRecoveryCandidates
    ? scanLegacyGhostDirsInRoots([targetRoot])
    : { ghosts: [], deferredIds: [], invalidIds: [], deferredRoots: [] };
  const discoveryDeferred =
    sharedDiscovery.deferredRoots.length > 0 ||
    scopedDiscovery.deferredRoots.length > 0 ||
    targetDiscovery.deferredRoots.length > 0 ||
    [...sharedDiscovery.deferredIds, ...scopedDiscovery.deferredIds]
      .some((id) => !options.rejectReservedIds || !isOfficialGhostId(id)) ||
    targetDiscovery.deferredIds.some((id) =>
      (!options.rejectReservedIds || !isOfficialGhostId(id)) &&
      (earlyRecoveryMarkerRead.kind === 'ready' &&
        earlyRecoveryMarkerRead.marker?.pendingIds?.includes(id)),
    );
  const discoveryInvalidCount = new Set([
    ...sharedDiscovery.invalidIds,
    ...scopedDiscovery.invalidIds,
  ]).size;
  if (discoveryDeferred) {
    const result: OwnerNamespaceMigrationResult = {
      status: 'deferred',
      moved: 0,
      conflicts: discoveryInvalidCount,
      deferredReason: 'legacy-discovery-incomplete',
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  let marker: ClaimMarker | null = null;
  let eligibleSharedGhosts = sharedLegacyGhosts;
  let sharedRecoveryBlocked = false;
  if (sharedLegacyGhosts.length > 0) {
    try {
      marker = await readMarker(deps, markerPath);
      if (marker && marker.ownerKey !== ownerKey) {
        eligibleSharedGhosts = [];
        sharedRecoveryBlocked = true;
      }
    } catch (error) {
      eligibleSharedGhosts = [];
      sharedRecoveryBlocked = true;
      log.warn('legacy ghost recovery blocked: claim marker unreadable', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const recoveryMarkerRead = await readLegacyGhostRecoveryMarker(deps, recoveryMarkerPath);
  if (recoveryMarkerRead.kind === 'deferred') {
    log.warn('legacy ghost recovery deferred: durable recovery marker temporarily unreadable');
    const result: OwnerNamespaceMigrationResult = {
      status: 'deferred',
      moved: 0,
      conflicts: 0,
      deferredReason: 'legacy-discovery-incomplete',
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  if (recoveryMarkerRead.kind === 'invalid') {
    log.warn('legacy ghost recovery blocked: durable recovery marker is invalid');
    const result: OwnerNamespaceMigrationResult = {
      status: 'partial',
      moved: 0,
      conflicts: sharedLegacyGhosts.length + scopedLegacyGhosts.length,
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  const recoveryMarker = recoveryMarkerRead.kind === 'ready'
    ? recoveryMarkerRead.marker
    : null;
  let recoveryMarkerPersisted = recoveryMarker !== null;
  const recoveryMarkerNeedsVersionUpgrade = recoveryMarker?.version === 1;
  if (recoveryMarker && recoveryMarker.ownerKey !== ownerKey) {
    log.warn('legacy ghost recovery blocked: durable recovery marker owner mismatch', {
      expectedOwnerKey: ownerKey,
      actualOwnerKey: recoveryMarker.ownerKey,
    });
    const result: OwnerNamespaceMigrationResult = {
      status: 'partial',
      moved: 0,
      conflicts: sharedLegacyGhosts.length + scopedLegacyGhosts.length,
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  const discoveredSourceIds = new Set([
    ...sharedLegacyGhosts.map((ghost) => ghost.id),
    ...scopedLegacyGhosts.map((ghost) => ghost.id),
    ...[...sharedDiscovery.invalidIds, ...scopedDiscovery.invalidIds]
      .filter((id) => isValidGhostId(id)),
  ]);
  const isRecoverableId = (id: string): boolean =>
    !options.rejectReservedIds || !isOfficialGhostId(id);
  const sourceDiscoveryIds = new Set([...discoveredSourceIds].filter(isRecoverableId));
  const targetDiscoveryIds = new Set(targetDiscovery.ghosts.map((ghost) => ghost.id));
  const visiblePendingIds = (recoveryMarker?.pendingIds ?? []).filter(isRecoverableId);
  const hasVisibleFrozenWhitelist = recoveryMarker !== null && visiblePendingIds.length > 0;
  const pendingRecoveryIds = new Set(
    [...(hasVisibleFrozenWhitelist ? visiblePendingIds : sourceDiscoveryIds)],
  );
  const approvalProjectionSha256ById = new Map<string, string>(
    Object.entries(recoveryMarker?.approvalProjectionSha256ById ?? {})
      .filter(([id]) => isRecoverableId(id)),
  );
  const failedRecoveryIds = new Set(
    (recoveryMarker?.failedIds ??
      [...sourceDiscoveryIds].filter((id) =>
        [...sharedDiscovery.invalidIds, ...scopedDiscovery.invalidIds].includes(id),
      )).filter(isRecoverableId),
  );
  const recoveryMarkerNeedsPolicyCleanup = recoveryMarker !== null && (
    recoveryMarker.pendingIds.some((id) => !isRecoverableId(id))
    || recoveryMarker.failedIds?.some((id) => !isRecoverableId(id)) === true
    || Object.keys(recoveryMarker.approvalProjectionSha256ById ?? {})
      .some((id) => !isRecoverableId(id))
  );
  for (const id of [...sharedDiscovery.invalidIds, ...scopedDiscovery.invalidIds]) {
    if (isValidGhostId(id) && pendingRecoveryIds.has(id)) failedRecoveryIds.add(id);
  }
  const movedThisRun = new Set<string>();
  const recoveredTargetIds = (): string[] => [...pendingRecoveryIds]
    .filter((id) =>
      (movedThisRun.has(id) || (targetDiscoveryIds.has(id) && !sourceDiscoveryIds.has(id)))
    )
    .sort();
  const targetOnlyPendingIdsWithoutFrozenDigest = (): string[] => [...pendingRecoveryIds]
    .filter((id) =>
      targetDiscoveryIds.has(id) &&
      !sourceDiscoveryIds.has(id) &&
      !approvalProjectionSha256ById.has(id)
    )
    .sort();
  const recoveredApprovalProjectionDigests = (): Record<string, string> => {
    const recovered: Record<string, string> = {};
    for (const id of recoveredTargetIds()) {
      const frozenDigest = approvalProjectionSha256ById.get(id);
      if (frozenDigest !== undefined) {
        recovered[id] = frozenDigest;
      }
    }
    return Object.fromEntries(Object.entries(recovered).sort(([left], [right]) =>
      left.localeCompare(right),
    ));
  };
  if (
    sharedRecoveryBlocked &&
    scopedLegacyGhosts.length === 0 &&
    marker &&
    marker.ownerKey !== ownerKey
  ) {
    const result: OwnerNamespaceMigrationResult = {
      status: 'claimed-by-other-owner',
      moved: 0,
      conflicts: 0,
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  let movableLegacyGhosts: ReturnType<typeof listLegacyGhostDirs> = [];
  const unexpectedFrozenIds = hasVisibleFrozenWhitelist
    ? [...sourceDiscoveryIds].filter((id) => !pendingRecoveryIds.has(id))
    : [];
  let conflicts = (sharedRecoveryBlocked ? sharedLegacyGhosts.length : 0) +
    discoveryInvalidCount + unexpectedFrozenIds.length;
  const movableById = new Map<string, ReturnType<typeof listLegacyGhostDirs>>();
  for (const legacy of [...eligibleSharedGhosts, ...scopedLegacyGhosts]) {
    if (options.rejectReservedIds && isOfficialGhostId(legacy.id)) {
      conflicts += 1;
      continue;
    }
    if (hasVisibleFrozenWhitelist && !pendingRecoveryIds.has(legacy.id)) {
      continue;
    }
    if (failedRecoveryIds.has(legacy.id)) {
      failedRecoveryIds.delete(legacy.id);
    }
    if ((await pathType(deps, path.join(targetRoot, legacy.id))) === 'missing') {
      const siblings = movableById.get(legacy.id) ?? [];
      siblings.push(legacy);
      movableById.set(legacy.id, siblings);
    } else {
      conflicts += 1;
    }
  }
  for (const siblings of movableById.values()) {
    if (siblings.length === 1) {
      movableLegacyGhosts.push(siblings[0]);
    } else {
      conflicts += siblings.length;
    }
  }
  const activePendingIds = new Set([
    ...pendingRecoveryIds,
  ].filter((id) => sourceDiscoveryIds.has(id) || recoveredTargetIds().includes(id)));
  if (activePendingIds.size > 0) {
    movableLegacyGhosts = movableLegacyGhosts.filter((legacy) =>
      activePendingIds.has(legacy.id),
    );
  }
  const buildNoMoveResult = (): OwnerNamespaceMigrationResult => {
    const recoveredApprovalProjectionSha256ById = recoveredApprovalProjectionDigests();
    const recoveredIds = Object.keys(recoveredApprovalProjectionSha256ById);
    const effectiveConflicts = conflicts + targetOnlyPendingIdsWithoutFrozenDigest().length;
    return {
      status: effectiveConflicts > 0 || recoveredIds.length > 0 ? 'partial' : 'skipped',
      moved: 0,
      conflicts: effectiveConflicts,
      ...(recoveredIds.length > 0
        ? {
            recoveredIds,
            recoveredApprovalProjectionSha256ById,
          }
        : {}),
    };
  };
  if (
    movableLegacyGhosts.length === 0
    && !recoveryMarkerNeedsVersionUpgrade
    && !recoveryMarkerNeedsPolicyCleanup
  ) {
    const result = buildNoMoveResult();
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }

  if (deps.passiveSharedUserData()) {
    const result: OwnerNamespaceMigrationResult = {
      status: 'deferred',
      moved: 0,
      conflicts: 0,
      deferredReason: 'passive-shared-user-data',
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  try {
    const pids = await findConcurrentLiveInstancePids(deps, userDataDir);
    if (pids.length > 0) {
      const result: OwnerNamespaceMigrationResult = {
        status: 'deferred',
        moved: 0,
        conflicts: 0,
        deferredReason: 'concurrent-live-instances',
      };
      recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
      return result;
    }
  } catch (error) {
    log.warn('legacy ghost recovery deferred: instance registry unreadable', {
      error: error instanceof Error ? error.message : String(error),
    });
    const result: OwnerNamespaceMigrationResult = {
      status: 'deferred',
      moved: 0,
      conflicts: 0,
      deferredReason: 'concurrent-live-instances',
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }

  if (
    recoveryMarkerNeedsPolicyCleanup
    && pendingRecoveryIds.size === 0
    && !sharedRecoveryBlocked
  ) {
    try {
      await deps.unlink(recoveryMarkerPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    recoveryMarkerPersisted = false;
  }

  let approvalProjectionDigestsChanged = false;
  const projectionReadyLegacyGhosts: typeof movableLegacyGhosts = [];
  for (const legacy of movableLegacyGhosts) {
    try {
      const frozen = await readLegacyGhostApprovalProjection(legacy.dir, legacy.id);
      if (approvalProjectionSha256ById.get(legacy.id) !== frozen.sha256) {
        approvalProjectionSha256ById.set(legacy.id, frozen.sha256);
        approvalProjectionDigestsChanged = true;
      }
    } catch (error) {
      conflicts += 1;
      log.warn('legacy ghost recovery could not freeze approval projection', {
        id: legacy.id,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    projectionReadyLegacyGhosts.push(legacy);
  }
  movableLegacyGhosts = projectionReadyLegacyGhosts;

  if (
    (!recoveryMarkerPersisted ||
      approvalProjectionDigestsChanged ||
      recoveryMarkerNeedsVersionUpgrade ||
      recoveryMarkerNeedsPolicyCleanup) &&
    pendingRecoveryIds.size > 0 &&
    !sharedRecoveryBlocked
  ) {
    await deps.mkdir(path.dirname(recoveryMarkerPath));
    await writeLegacyGhostRecoveryMarker(deps, recoveryMarkerPath, {
      version: 2,
      ownerKey,
      pendingIds: [...pendingRecoveryIds].sort(),
      ...(failedRecoveryIds.size > 0 ? { failedIds: [...failedRecoveryIds].sort() } : {}),
      ...(approvalProjectionSha256ById.size > 0
        ? {
            approvalProjectionSha256ById: Object.fromEntries(
              [...approvalProjectionSha256ById.entries()].sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            ),
          }
        : {}),
    });
    recoveryMarkerPersisted = true;
  }

  if (movableLegacyGhosts.length === 0) {
    const result = buildNoMoveResult();
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }

  if (options.shouldAbort?.()) return { status: 'deferred', moved: 0, conflicts: 0 };
  await deps.mkdir(userDataDir);
  const sharedDirs = new Set(sharedLegacyGhosts.map((legacy) => legacy.dir));

  let moved = 0;
  let provisioningStateMoved = false;
  let failed = false;
  let concurrentRecoveryInterrupted = false;
  if (!hasSafeRecoveryTargetChainSync(userDataDir, targetRoot)) {
    const result: OwnerNamespaceMigrationResult = {
      status: 'partial',
      moved: 0,
      conflicts: conflicts + movableLegacyGhosts.length,
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  const preflightBlockedRoots = new Set(
    movableLegacyGhosts
      .map((legacy) => legacy.root)
      .filter((legacyRoot) => hasBlockingProvisioningStateSync(legacyRoot, targetRoot)),
  );
  if (preflightBlockedRoots.size > 0) {
    const blockedCount = movableLegacyGhosts.filter((legacy) =>
      preflightBlockedRoots.has(legacy.root)
    ).length;
    conflicts += blockedCount;
    failed = true;
    movableLegacyGhosts = movableLegacyGhosts.filter(
      (legacy) => !preflightBlockedRoots.has(legacy.root),
    );
  }
  if (movableLegacyGhosts.length === 0) {
    const result = buildNoMoveResult();
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  const occupiedCommands = new Set(
    targetDiscovery.ghosts
      .map((legacy) => legacy.command?.toLowerCase() ?? null)
      .filter((command): command is string => command !== null),
  );
  for (const command of options.reservedCommands ?? []) {
    occupiedCommands.add(command.toLowerCase());
  }
  const commandSafeLegacyGhosts: typeof movableLegacyGhosts = [];
  for (const legacy of movableLegacyGhosts) {
    const command = legacy.command?.toLowerCase() ?? null;
    if (command !== null && occupiedCommands.has(command)) {
      conflicts += 1;
      continue;
    }
    if (command !== null) occupiedCommands.add(command);
    commandSafeLegacyGhosts.push(legacy);
  }
  movableLegacyGhosts = commandSafeLegacyGhosts;
  if (movableLegacyGhosts.length === 0) {
    const result = buildNoMoveResult();
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  if (options.shouldAbort?.()) return { status: 'deferred', moved: 0, conflicts: 0 };
  const needsSharedClaim = movableLegacyGhosts.some((legacy) => sharedDirs.has(legacy.dir));
  if (needsSharedClaim && !marker) {
    marker = { version: 1, ownerKey, complete: false };
    try {
      await deps.writeFileExclusive(markerPath, JSON.stringify(marker));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      marker = await readMarker(deps, markerPath);
      if (!marker) throw new Error('owner namespace claim marker disappeared');
      if (marker.ownerKey !== ownerKey) {
        const scopedMovableGhosts = movableLegacyGhosts.filter(
          (legacy) => !sharedDirs.has(legacy.dir),
        );
        if (scopedMovableGhosts.length === 0) {
          const result: OwnerNamespaceMigrationResult = {
            status: 'claimed-by-other-owner',
            moved: 0,
            conflicts: 0,
          };
          recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
          return result;
        }
        conflicts += movableLegacyGhosts.length - scopedMovableGhosts.length;
        movableLegacyGhosts = scopedMovableGhosts;
      }
    } finally {
      invalidateClaimMarkerCache(userDataDir);
    }
  }
  if (pendingRecoveryIds.size > 0) {
    if (!hasSafeRecoveryTargetChainSync(userDataDir, targetRoot)) {
      const result: OwnerNamespaceMigrationResult = {
        status: 'partial',
        moved: 0,
        conflicts: conflicts + movableLegacyGhosts.length,
      };
      recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
      return result;
    }
    await deps.mkdir(path.dirname(recoveryMarkerPath));
    const nextRecoveryMarker: LegacyGhostRecoveryMarker = {
      version: 2,
      ownerKey,
      pendingIds: [...pendingRecoveryIds].sort(),
      ...(failedRecoveryIds.size > 0 ? { failedIds: [...failedRecoveryIds].sort() } : {}),
      ...(approvalProjectionSha256ById.size > 0
        ? {
            approvalProjectionSha256ById: Object.fromEntries(
              [...approvalProjectionSha256ById.entries()].sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            ),
          }
        : {}),
    };
    await writeLegacyGhostRecoveryMarker(deps, recoveryMarkerPath, nextRecoveryMarker);
    recoveryMarkerPersisted = true;
  }
  const targetRootWasMissing = (await pathType(deps, targetRoot)) === 'missing';
  await deps.mkdir(targetRoot);
  if (!hasSafeRecoveryTargetChainSync(userDataDir, targetRoot)) {
    const result: OwnerNamespaceMigrationResult = {
      status: 'partial',
      moved: 0,
      conflicts: conflicts + movableLegacyGhosts.length,
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  const blockedRoots = new Set<string>();
  for (const legacyRoot of new Set(movableLegacyGhosts.map((legacy) => legacy.root))) {
    const sourceState = path.join(legacyRoot, BUILTIN_PROVISIONING_STATE_FILE);
    let sourceStateStats: fsSync.Stats;
    try {
      sourceStateStats = fsSync.lstatSync(sourceState);
    } catch (error) {
      if (isMissing(error)) continue;
      blockedRoots.add(legacyRoot);
      failed = true;
      log.warn('legacy ghost recovery blocked: provisioning state unreadable', {
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!sourceStateStats.isFile() || sourceStateStats.isSymbolicLink()) {
      blockedRoots.add(legacyRoot);
      failed = true;
      log.warn('legacy ghost recovery blocked: provisioning state is not a regular file');
      continue;
    }
    const targetState = path.join(targetRoot, BUILTIN_PROVISIONING_STATE_FILE);
    if (pathExistsNoFollowSync(targetState)) {
      blockedRoots.add(legacyRoot);
      failed = true;
      log.warn('legacy ghost recovery blocked: provisioning state target already exists');
      continue;
    }
    let racedPids: number[];
    try {
      racedPids = await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      blockedRoots.add(legacyRoot);
      failed = true;
      concurrentRecoveryInterrupted = true;
      log.warn('legacy ghost recovery blocked: instance registry unreadable before state move', {
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (racedPids.length > 0) {
      blockedRoots.add(legacyRoot);
      failed = true;
      concurrentRecoveryInterrupted = true;
      log.info('legacy ghost recovery blocked: instance started before state move', {
        racedPids,
      });
      continue;
    }
    if (options.shouldAbort?.()) {
      blockedRoots.add(legacyRoot);
      failed = true;
      continue;
    }
    try {
      await deps.rename(sourceState, targetState);
      if (options.shouldAbort?.()) {
        let rollbackAllowed = false;
        try {
          const rollbackPeers = await findConcurrentLiveInstancePids(deps, userDataDir);
          rollbackAllowed = rollbackPeers.length === 0;
          if (!rollbackAllowed) {
            concurrentRecoveryInterrupted = true;
            log.info('legacy ghost recovery skipped provisioning rollback: instance started', {
              racedPids: rollbackPeers,
            });
          }
        } catch (error) {
          concurrentRecoveryInterrupted = true;
          log.warn('legacy ghost recovery skipped provisioning rollback: registry unreadable', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (rollbackAllowed) {
          try {
            await deps.rename(targetState, sourceState);
          } catch (rollbackError) {
            provisioningStateMoved = true;
            log.warn('legacy ghost recovery could not roll back provisioning state', {
              error:
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
            });
          }
        } else {
          provisioningStateMoved = true;
        }
        blockedRoots.add(legacyRoot);
        failed = true;
        continue;
      }
      provisioningStateMoved = true;
    } catch (error) {
      blockedRoots.add(legacyRoot);
      failed = true;
      log.warn('legacy ghost recovery failed to move provisioning state', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (blockedRoots.size > 0) {
    const blockedCount = movableLegacyGhosts.filter((legacy) =>
      blockedRoots.has(legacy.root)
    ).length;
    conflicts += blockedCount;
    movableLegacyGhosts = movableLegacyGhosts.filter(
      (legacy) => !blockedRoots.has(legacy.root),
    );
  }
  for (const legacy of movableLegacyGhosts) {
    if (options.shouldAbort?.()) {
      failed = true;
      break;
    }
    const target = path.join(targetRoot, legacy.id);
    if ((await pathType(deps, target)) !== 'missing') {
      conflicts += 1;
      continue;
    }
    let racedPids: number[];
    try {
      racedPids = await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      failed = true;
      concurrentRecoveryInterrupted = true;
      log.warn('legacy ghost recovery interrupted: registry unreadable mid-recovery', {
        id: legacy.id,
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
    if (racedPids.length > 0) {
      failed = true;
      concurrentRecoveryInterrupted = true;
      log.info('legacy ghost recovery interrupted: instance started mid-recovery', {
        id: legacy.id,
        racedPids,
      });
      break;
    }
    if (!hasStableLegacyGhostSourceSync(legacy)) {
      failed = true;
      conflicts += 1;
      log.warn('legacy ghost recovery refused source whose root or directory changed', {
        id: legacy.id,
      });
      continue;
    }
    const expectedApprovalProjectionSha256 = approvalProjectionSha256ById.get(legacy.id);
    if (!expectedApprovalProjectionSha256) {
      failed = true;
      conflicts += 1;
      log.warn('legacy ghost recovery refused source without a frozen approval projection', {
        id: legacy.id,
      });
      continue;
    }
    try {
      const current = await readLegacyGhostApprovalProjection(legacy.dir, legacy.id);
      if (current.sha256 !== expectedApprovalProjectionSha256) {
        failed = true;
        conflicts += 1;
        log.warn('legacy ghost recovery refused source whose approval projection changed', {
          id: legacy.id,
        });
        continue;
      }
    } catch (error) {
      failed = true;
      conflicts += 1;
      log.warn('legacy ghost recovery could not re-read the frozen approval projection', {
        id: legacy.id,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    try {
      await withGhostInstallLock(legacy.id, async () => {
        await deps.rename(legacy.dir, target);
      });
      moved += 1;
      movedThisRun.add(legacy.id);
    } catch (error) {
      failed = true;
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        conflicts += 1;
        continue;
      }
      log.warn('legacy ghost recovery failed to move plugin', {
        id: legacy.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (const legacyRoot of new Set(movableLegacyGhosts.map((legacy) => legacy.root))) {
    if (options.shouldAbort?.()) {
      failed = true;
      break;
    }
    let cleanupPids: number[];
    try {
      cleanupPids = await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      failed = true;
      concurrentRecoveryInterrupted = true;
      log.warn('legacy ghost recovery kept old root: registry unreadable before cleanup', {
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
    if (cleanupPids.length > 0) {
      failed = true;
      concurrentRecoveryInterrupted = true;
      log.info('legacy ghost recovery kept old root: instance started before cleanup', {
        racedPids: cleanupPids,
      });
      break;
    }
    try {
      await deps.rmdir(legacyRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && !isMissing(error)) {
        log.warn('legacy ghost recovery could not remove an empty root', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  if (targetRootWasMissing && moved === 0 && !provisioningStateMoved) {
    let canRemoveTargetRoot = false;
    try {
      canRemoveTargetRoot =
        (await findConcurrentLiveInstancePids(deps, userDataDir)).length === 0;
    } catch (error) {
      log.warn('legacy ghost recovery kept empty target: instance registry unreadable', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (canRemoveTargetRoot && hasSafeRecoveryTargetChainSync(userDataDir, targetRoot)) {
      try {
        await deps.rmdir(targetRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && !isMissing(error)) {
          log.warn('legacy ghost recovery could not remove empty target root', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  const recoveredApprovalProjectionSha256ById = recoveredApprovalProjectionDigests();
  const recoveredIds = Object.keys(recoveredApprovalProjectionSha256ById);
  const effectiveConflicts = conflicts + targetOnlyPendingIdsWithoutFrozenDigest().length;
  const result: OwnerNamespaceMigrationResult = {
    status: failed || effectiveConflicts > 0 ? 'partial' : 'migrated',
    moved,
    conflicts: effectiveConflicts,
    ...(provisioningStateMoved ? { provisioningStateMoved: true } : {}),
    ...(concurrentRecoveryInterrupted
      ? { deferredReason: 'concurrent-live-instances' as const }
      : {}),
    ...(recoveredIds.length > 0
      ? {
          recoveredIds,
          recoveredApprovalProjectionSha256ById,
        }
      : {}),
  };
  recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
  return result;
}

function readLegacyGhostRecoveryMarkerSync(
  userDataDir: string,
  ownerKey: string,
): LegacyGhostRecoveryMarkerRead {
  const markerPath = path.join(
    userDataDir,
    'owners',
    ownerKey,
    LEGACY_GHOST_RECOVERY_MARKER,
  );
  let ownerRoot: string;
  try {
    ownerRoot = fsSync.realpathSync(path.join(userDataDir, 'owners', ownerKey));
  } catch (error) {
    return isMissing(error) ? { kind: 'missing' } : { kind: 'deferred' };
  }
  let bytes: Buffer | null;
  try {
    bytes = readBoundedFileNoFollowSync(markerPath, 64 * 1024, {
      containWithin: ownerRoot,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { kind: 'missing' };
    if (code === 'ELOOP') return { kind: 'invalid' };
    return { kind: 'deferred' };
  }
  if (bytes === null) return { kind: 'invalid' };
  const text = bytes.toString('utf8');
  try {
    const parsed = JSON.parse(text) as Partial<LegacyGhostRecoveryMarker>;
    const failedIds = parsed.failedIds ?? [];
    const projections = normalizeLegacyApprovalProjectionDigests(
      parsed.approvalProjectionSha256ById,
      parsed.pendingIds ?? [],
    );
    if (
      (parsed.version === 1 || parsed.version === 2) &&
      parsed.ownerKey === ownerKey &&
      Array.isArray(parsed.pendingIds) &&
      parsed.pendingIds.every((id) => typeof id === 'string' && isValidGhostId(id)) &&
      Array.isArray(failedIds) &&
      failedIds.every((id) => typeof id === 'string' && isValidGhostId(id)) &&
      failedIds.every((id) => parsed.pendingIds?.includes(id)) &&
      projections.ok
    ) {
      if (parsed.pendingIds.length === 0) return { kind: 'missing' };
      return { kind: 'ready', marker: {
          version: parsed.version,
          ownerKey,
          pendingIds: [...new Set(parsed.pendingIds)],
          ...(failedIds.length > 0 ? { failedIds: [...new Set(failedIds)] } : {}),
          ...(projections.digests
            ? { approvalProjectionSha256ById: projections.digests }
            : {}),
        } };
    }
    return { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

export async function acknowledgeRecoveredLegacyGhosts(
  ownerId: string,
  ids: readonly string[],
  deps: MigrationDeps = productionDeps,
): Promise<void> {
  if (ids.length === 0) return;
  const ownerKey = dataOwnerStorageKey(ownerId);
  const markerPath = path.join(
    deps.userDataDir(),
    'owners',
    ownerKey,
    LEGACY_GHOST_RECOVERY_MARKER,
  );
  const markerRead = await readLegacyGhostRecoveryMarker(deps, markerPath);
  if (markerRead.kind === 'missing') return;
  if (markerRead.kind === 'deferred') {
    throw new Error('legacy ghost recovery marker temporarily unreadable');
  }
  if (markerRead.kind === 'invalid') {
    throw new Error('invalid legacy ghost recovery marker');
  }
  const marker = markerRead.marker;
  if (marker.ownerKey !== ownerKey) {
    throw new Error('legacy ghost recovery marker owner mismatch');
  }
  const acknowledged = new Set(ids);
  const pendingIds = marker.pendingIds.filter((id) => !acknowledged.has(id));
  if (pendingIds.length === marker.pendingIds.length) return;
  if (pendingIds.length === 0) {
    try {
      await deps.unlink(markerPath);
    } catch (error) {
      if (isMissing(error)) return;
      await writeLegacyGhostRecoveryMarker(deps, markerPath, {
        version: 2,
        ownerKey,
        pendingIds: [],
      });
    }
    return;
  }
  await writeLegacyGhostRecoveryMarker(deps, markerPath, {
    version: 2,
    ownerKey,
    pendingIds,
    ...(marker.failedIds?.length
      ? { failedIds: marker.failedIds.filter((id) => !acknowledged.has(id)) }
      : {}),
    ...(marker.approvalProjectionSha256ById
      ? {
          approvalProjectionSha256ById: Object.fromEntries(
            Object.entries(marker.approvalProjectionSha256ById).filter(
              ([id]) => !acknowledged.has(id),
            ),
          ),
        }
      : {}),
  });
}

async function pathType(
  deps: MigrationDeps,
  file: string,
): Promise<'missing' | 'directory' | 'file' | 'link' | 'other'> {
  try {
    const stat = await deps.lstat(file);
    if (stat.isSymbolicLink?.()) return 'link';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile?.()) return 'file';
    return 'other';
  } catch (error) {
    if (isMissing(error)) return 'missing';
    throw error;
  }
}

class ClaimInterruptedError extends Error {
  constructor(
    public readonly racedPids: number[],
    public readonly cause?: unknown,
  ) {
    super(
      cause
        ? 'owner namespace claim interrupted: registry unreadable mid-move'
        : 'owner namespace claim interrupted by a concurrent instance',
    );
  }
}

async function moveWithoutOverwrite(
  deps: MigrationDeps,
  source: string,
  target: string,
  abortCheck?: () => Promise<void>,
  assertTargetChain?: () => void,
): Promise<{ moved: number; conflicts: number }> {
  const sourceType = await pathType(deps, source);
  if (sourceType === 'missing') return { moved: 0, conflicts: 0 };
  if (sourceType === 'link' || sourceType === 'other') {
    return { moved: 0, conflicts: 1 };
  }

  const targetType = await pathType(deps, target);
  if (targetType === 'missing') {
    assertTargetChain?.();
    await deps.mkdir(path.dirname(target));
    assertTargetChain?.();
    try {
      await deps.rename(source, target);
      return { moved: 1, conflicts: 0 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  if (sourceType !== 'directory' || (await pathType(deps, target)) !== 'directory') {
    return { moved: 0, conflicts: 1 };
  }

  let moved = 0;
  let conflicts = 0;
  for (const name of await deps.readdir(source)) {
    await abortCheck?.();
    const result = await moveWithoutOverwrite(
      deps,
      path.join(source, name),
      path.join(target, name),
      abortCheck,
      assertTargetChain,
    );
    moved += result.moved;
    conflicts += result.conflicts;
  }
  try {
    await deps.rmdir(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && !isMissing(error)) throw error;
  }
  return { moved, conflicts };
}

export async function claimLegacyOwnerNamespace(
  state: MigrationSessionState,
  deps: MigrationDeps = productionDeps,
): Promise<OwnerNamespaceMigrationResult> {
  const ownerId = verifiedCloudOwner(state);
  if (!ownerId) return { status: 'skipped', moved: 0, conflicts: 0 };

  const userDataDir = deps.userDataDir();
  const ownerKey = dataOwnerStorageKey(ownerId);
  const markerPath = path.join(userDataDir, CLAIM_MARKER);
  const targetRoot = path.join(userDataDir, 'owners', ownerKey);

  const existingMarker = await readMarker(deps, markerPath);
  if (existingMarker && existingMarker.ownerKey !== ownerKey) {
    return { status: 'claimed-by-other-owner', moved: 0, conflicts: 0 };
  }
  if (existingMarker?.complete) {
    try {
      await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      log.debug('completed owner namespace claim provenance warmup failed closed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { status: 'migrated', moved: 0, conflicts: 0 };
  }

  if (deps.passiveSharedUserData()) {
    log.info('owner namespace claim deferred: passive shared-userData instance stays read-only');
    return {
      status: 'deferred',
      moved: 0,
      conflicts: 0,
      deferredReason: 'passive-shared-user-data',
    };
  }

  let concurrentPids: number[];
  try {
    concurrentPids = await findConcurrentLiveInstancePids(deps, userDataDir);
  } catch (error) {
    log.warn('owner namespace claim deferred: instance registry unreadable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      status: 'deferred',
      moved: 0,
      conflicts: 0,
      deferredReason: 'concurrent-live-instances',
    };
  }
  if (concurrentPids.length > 0) {
    log.info('owner namespace claim deferred: other live instances share this userData', {
      concurrentPids,
    });
    return {
      status: 'deferred',
      moved: 0,
      conflicts: 0,
      deferredReason: 'concurrent-live-instances',
    };
  }

  await deps.mkdir(userDataDir);
  if (!hasSafeRecoveryTargetChainSync(userDataDir, targetRoot)) {
    const existingLegacyPathCount = (
      await Promise.all(
        LEGACY_PATHS.map(async (relativePath) =>
          (await pathType(deps, path.join(userDataDir, relativePath))) !== 'missing',
        ),
      )
    ).filter(Boolean).length;
    const result: OwnerNamespaceMigrationResult = {
      status: 'partial',
      moved: 0,
      conflicts: existingLegacyPathCount,
    };
    recordLegacyGhostMigrationResult(ownerId, result, userDataDir);
    return result;
  }
  let marker = existingMarker;
  if (!marker) {
    marker = { version: 1, ownerKey, complete: false };
    try {
      await deps.writeFileExclusive(markerPath, JSON.stringify(marker));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      marker = await readMarker(deps, markerPath);
      if (!marker) throw new Error('owner namespace claim marker disappeared');
    } finally {
      invalidateClaimMarkerCache(userDataDir);
    }
  }
  if (marker.ownerKey !== ownerKey) {
    return { status: 'claimed-by-other-owner', moved: 0, conflicts: 0 };
  }
  if (marker.complete) {
    return { status: 'migrated', moved: 0, conflicts: 0 };
  }

  let moved = 0;
  let conflicts = 0;
  let failed = false;
  let lastAbortScanMs = 0;
  const throttledAbortCheck = async (): Promise<void> => {
    const now = Date.now();
    if (now - lastAbortScanMs < 500) return;
    lastAbortScanMs = now;
    let racedPids: number[];
    try {
      racedPids = await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      throw new ClaimInterruptedError([], error);
    }
    if (racedPids.length > 0) throw new ClaimInterruptedError(racedPids);
  };
  for (const relativePath of LEGACY_PATHS) {
    try {
      const source = path.join(userDataDir, relativePath);
      if ((await pathType(deps, source)) === 'missing') continue;
      let racedPids: number[];
      try {
        racedPids = await findConcurrentLiveInstancePids(deps, userDataDir);
        lastAbortScanMs = Date.now();
      } catch (error) {
        failed = true;
        log.warn('legacy owner path migration interrupted: registry unreadable mid-claim', {
          relativePath,
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      if (racedPids.length > 0) {
        failed = true;
        log.info('legacy owner path migration interrupted: instance started mid-claim', {
          relativePath,
          racedPids,
        });
        break;
      }
      const result = await moveWithoutOverwrite(
        deps,
        source,
        path.join(targetRoot, relativePath),
        throttledAbortCheck,
        () => {
          if (!hasSafeRecoveryTargetChainSync(userDataDir, targetRoot)) {
            throw new Error('owner namespace claim target chain is not link-free');
          }
        },
      );
      moved += result.moved;
      conflicts += result.conflicts;
    } catch (error) {
      failed = true;
      if (error instanceof ClaimInterruptedError) {
        log.info('legacy owner path migration interrupted mid-directory-merge', {
          relativePath,
          racedPids: error.racedPids,
          ...(error.cause
            ? {
                registryError:
                  error.cause instanceof Error ? error.cause.message : String(error.cause),
              }
            : {}),
        });
        break;
      }
      log.warn('legacy owner path migration failed', {
        relativePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!failed) {
    try {
      const finalPids = await findConcurrentLiveInstancePids(deps, userDataDir);
      if (finalPids.length > 0) {
        failed = true;
        log.info('owner namespace claim left incomplete: instance registered before completion', {
          finalPids,
        });
      }
    } catch (error) {
      failed = true;
      log.warn('owner namespace claim left incomplete: registry unreadable at completion', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!failed) {
    await writeJsonAtomically(deps, markerPath, { ...marker, complete: true });
    invalidateClaimMarkerCache(userDataDir);
  }
  log.info('legacy owner namespace claim completed', {
    ownerKey,
    moved,
    conflicts,
    failed,
  });
  return { status: failed ? 'partial' : 'migrated', moved, conflicts };
}

export const __testing = {
  CLAIM_MARKER,
  LEGACY_GHOST_RECOVERY_MARKER,
  LEGACY_PATHS,
  isSameUserDataDir,
  pathExistsNoFollowSync,
  warmStaleProcessProvenance: (
    userDataDir: string,
    deps: MigrationDeps,
  ): Promise<void> =>
    findConcurrentLiveInstancePids(deps, userDataDir).then(() => undefined).catch(() => undefined),
  resetLegacyGhostRecoveryState: () => {
    legacyGhostMigrationResults.clear();
    concurrentInstanceCache.clear();
    claimMarkerCache.clear();
  },
};
