import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { dataOwnerStorageKey, type AppSessionMode } from './appSessionState.js';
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

const CLAIM_MARKER = '.owner-namespace-claim-v1.json';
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

interface ClaimMarker {
  version: 1;
  ownerKey: string;
  complete: boolean;
}

interface LegacyGhostRecoveryMarker {
  version: 1 | 2;
  ownerKey: string;
  pendingIds: string[];
  /** Deterministic content failures remain inside the frozen id whitelist. */
  failedIds?: string[];
  /** Complete approval-fact digest frozen before a source directory is moved. */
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
  /** 共享 userData 的 passive dev(--preserve-running / --passive 非 isolated)。 */
  passiveSharedUserData(): boolean;
}

/** claim 被推迟(而非放弃)的原因;下次独占启动时自然重试完成。 */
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
  /** Ghost directories moved before approval backfill; durable across restart. */
  recoveredIds?: string[];
  /** Expected full approval projection where the source was still available to freeze. */
  recoveredApprovalProjectionSha256ById?: Record<string, string>;
}

const log = createLogger('ownerNamespaceMigration');
const legacyGhostMigrationResults = new Map<
  string,
  OwnerNamespaceMigrationResult['status']
>();
const staleProcessProofRefreshes = new Map<string, Promise<void>>();

const productionDeps: MigrationDeps = {
  userDataDir: () => app.getPath('userData'),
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
      // EPERM = 进程存在但无权限发信号,同样算存活。
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  readProcessIdentity: undefined,
};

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
    // ELOOP: O_NOFOLLOW on a symlink — deterministic, never self-healing.
    if (code === 'ELOOP') return { kind: 'invalid' };
    return { kind: 'deferred' };
  }
  // 非普通文件 / 超过 64 KiB / containment 失败都是确定性缺陷,不会自行恢复;
  // 按 invalid 而非 deferred 处理,避免"永久重试但不收敛"的活跃性死锁。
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
    // EPERM = 进程存在但无权限发信号,同样算存活。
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

/**
 * Warm the short-lived PID-reuse proofs before synchronous legacy consumers
 * inspect a stable local profile during first-window startup. Provenance
 * failures are deliberately swallowed here; the synchronous guards remain
 * fail-closed until a complete, exact proof is available.
 */
export async function warmStaleProcessProvenance(
  userDataDir = app.getPath('userData'),
): Promise<void> {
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

// Guard against coarse OS timestamp ticks (Windows ~15.6ms) when trusting stat-based caches.
// Enforced on BOTH cache write (racy-git rule: never cache a snapshot captured inside a racy
// tick) and cache read (clock-skew defense).
const RACY_STAT_MTIME_GUARD_MS = 50;
// Cap concurrent-instance cache lifetime so OS PID reuse on an untouched file is still re-probed.
// Any new .dev-instances record or SingletonLock invalidates immediately (0ms window) via stat.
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
): { raw: string | null; usedFallbackRecovery: boolean } {
  if (hasPrimary) {
    try {
      return { raw: fsSync.readFileSync(recordPath, 'utf-8'), usedFallbackRecovery: false };
    } catch (error) {
      if (!isMissing(error)) throw error;
      // Primary vanished during atomic backup exchange; fall through to backup recovery.
    }
  }
  return { raw: readAtomicFileSync(recordPath), usedFallbackRecovery: true };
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

/**
 * Synchronous twin of findConcurrentLiveInstancePids for importer and sidebar
 * guards. It never launches an OS inspection command from these reusable main
 * thread paths. A live PID is ignored only when a recent asynchronous scan
 * proved this exact immutable registry/lock fingerprint stale; changes and
 * unreadable state keep the fail-closed behavior.
 */
function hasConcurrentLiveInstanceSync(
  userDataDir: string,
  isPidAlive: (pid: number) => boolean,
  readProcessIdentity?: ProcessIdentityReader,
): boolean {
  const selfPid = process.pid;
  const registryDir = path.join(userDataDir, '.dev-instances');
  const lockPath = path.join(userDataDir, 'SingletonLock');
  const useCache = isPidAlive === isPidAliveDefault && readProcessIdentity === undefined;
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
      // `parseRegisteredInstanceCandidate` always binds numeric `<pid>.json`
      // records to `filePid`, so a dead-PID record cannot represent a live
      // process even if its payload is corrupt or unreadable.
      continue;
    }
    const recordPath = path.join(registryDir, name);
    const hasPrimary = primaryNames.has(name);
    // Capture stat BEFORE reading content so a concurrent in-place overwrite
    // between read and stat can never bind a new stamp to an old stale proof.
    const preReadProbe = useCache && hasPrimary ? probeStatSync(recordPath, 'lstat') : null;
    let raw: string;
    let usedFallbackRecovery = false;
    try {
      const readResult = readRegistryRecordSync(recordPath, hasPrimary);
      if (readResult.raw === null) {
        hasSkippedLiveRecord = true;
        continue;
      }
      raw = readResult.raw;
      usedFallbackRecovery = readResult.usedFallbackRecovery;
    } catch (error) {
      // A backup that cannot be restored may still be the only live-process
      // record. Fail closed rather than treating the instance as gone.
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
        if (isPidAlive === isPidAliveDefault) refreshStaleProcessProofs(userDataDir);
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
          if (isPidAlive === isPidAliveDefault) refreshStaleProcessProofs(userDataDir);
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
    // ENOENT(无 packaged 实例)/EINVAL(非 symlink)——无信号。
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

/**
 * Whether this process may safely inspect or claim state from the shared,
 * pre-owner userData namespace. Unlike hasLegacyOwnerNamespaceClaim, this
 * predicate does not require a verified cloud-owner marker, so stable local
 * profiles can use it for their own one-time owner attribution.
 */
export function hasExclusiveSharedLegacyUserDataAccess(
  userDataDir = app.getPath('userData'),
  isPidAlive: (pid: number) => boolean = isPidAliveDefault,
  readProcessIdentity?: ProcessIdentityReader,
): boolean {
  return (
    process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1' &&
    !hasConcurrentLiveInstanceSync(userDataDir, isPidAlive, readProcessIdentity)
  );
}

/**
 * Legacy secrets may only be imported by the cloud owner that won the global
 * pre-namespace claim. The marker is intentionally outside owner roots so a
 * later account cannot reinterpret the same shared legacy credential files.
 *
 * True only for a COMPLETED claim: consumers (provider secrets / IM storage /
 * brain account import) move files themselves, so a partial claim must keep
 * them waiting until the deferred main migration finishes — otherwise a
 * passive or concurrent startup could still relocate legacy files out from
 * under an older live instance through these side channels. Passive
 * shared-userData instances always answer false for the same reason, and so
 * does any moment where another live instance shares this userData: a claim
 * completed long ago does not make TODAY exclusive (an older build started
 * later would still lose its legacy secret/IM files to these importers —
 * exactly the 2026-07-23 safe-storage incident shape). Importers re-run on
 * every login, so a false here only defers the import, never cancels it.
 */
export function hasLegacyOwnerNamespaceClaim(
  ownerId: string,
  userDataDir = app.getPath('userData'),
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
    const parsed = JSON.parse(
      fsSync.readFileSync(markerPath, 'utf-8'),
    ) as Partial<ClaimMarker>;
    const result: { marker: ClaimMarker | null; invalid: boolean } =
      parsed.version === 1 &&
      typeof parsed.ownerKey === 'string' &&
      typeof parsed.complete === 'boolean'
        ? { marker: parsed as ClaimMarker, invalid: false }
        : { marker: null, invalid: true };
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

/**
 * Whether the immutable shared legacy-data claim belongs to another owner.
 * Partial claims count: once a marker names an owner, later accounts must not
 * reinterpret or wait on that owner's remaining legacy files.
 */
export function isLegacyOwnerNamespaceClaimedByOtherOwner(
  ownerId: string,
  userDataDir = app.getPath('userData'),
): boolean {
  const { marker, invalid } = readMarkerSync(userDataDir);
  return !invalid && marker !== null && marker.ownerKey !== dataOwnerStorageKey(ownerId);
}

/**
 * Read-only inspection for consumers opening data that is already owner-scoped.
 * This is not permission to move shared legacy files: unlike
 * hasLegacyOwnerNamespaceClaim, it accepts partial claims and intentionally
 * ignores passive/live peers.
 */
export function isLegacyOwnerNamespaceClaimOwnedBy(
  ownerId: string,
  userDataDir = app.getPath('userData'),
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
  // Keep recovery's three-state I/O semantics at this boundary. The installed
  // manifest parser only owns the legacy-manual compatibility rule; it must
  // not collapse a transient no-follow/containment failure into an ordinary
  // invalid manifest, because recovery must defer rather than freeze it out.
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

// Moved to ownerProjectionRoots.ts (loadable without Electron, for the Node Host's owner boundary).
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
  userDataDir = app.getPath('userData'),
  ownerKey?: string,
): number {
  return listLegacyGhostDirs(userDataDir, ownerKey).length;
}

export function listLegacyGhostPluginSources(
  ownerId: string,
  userDataDir = app.getPath('userData'),
): Array<{ id: string; dir: string }> {
  const ownerKey = dataOwnerStorageKey(ownerId);
  return listLegacyGhostDirs(userDataDir, ownerKey).map(({ id, dir }) => ({ id, dir }));
}

/**
 * Return only legacy roots whose provisioning state and owner claim can move
 * into the active owner namespace. Tombstones from a foreign or blocked root
 * must not suppress built-ins that will be reconciled for the active owner.
 */
export function listLegacyGhostTombstoneRoots(
  ownerId: string,
  userDataDir = app.getPath('userData'),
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
  userDataDir = app.getPath('userData'),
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
  } = {},
  isPidAlive: (pid: number) => boolean = isPidAliveDefault,
  readProcessIdentity?: ProcessIdentityReader,
): LegacyGhostRecoveryStatus {
  if (boundaryPending || session.mode !== 'cloud' || !session.dataOwnerId || !session.user) {
    return NO_LEGACY_GHOST_RECOVERY;
  }
  if (session.user.id !== session.dataOwnerId) return NO_LEGACY_GHOST_RECOVERY;

  const root = userDataDir ?? app.getPath('userData');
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
  // Defer the target-root scan until we know there are legacy sources or
  // pending recovery ids.  Scanning beforehand wastes work in a healthy
  // profile and, worse, can block the recovery-status IPC or report a
  // spurious deferred status when an unrelated installed plugin has a
  // corrupt ghost.json (e.g. leftover FIFO after a sync conflict).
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
  // Filter reserved IDs from pending marker ids so they don't inflate
  // status counts in packaged builds (P2, PRRT_kwDOTgdRUs6YbtXr).
  const visiblePendingIds = options.rejectReservedIds
    ? (recoveryMarker?.pendingIds ?? []).filter((id) => !isOfficialGhostId(id))
    : (recoveryMarker?.pendingIds ?? []);
  // A marker containing only reserved ids has no applicable recovery
  // whitelist in packaged builds; treat it as empty for fresh legacy sources.
  const hasVisibleFrozenWhitelist = recoveryMarker !== null && visiblePendingIds.length > 0;
  const targetInvalidIds = new Set(
    targetDiscovery.invalidIds.filter((id) => visiblePendingIds.includes(id)),
  );
  // Filter reserved IDs from per-id counts so they don't report spurious
  // deferred/invalid problems for ids that can never be recovered (P2,
  // PRRT_kwDOTgdRUs6YRp62).  deferredRoots are root-level (not per-id)
  // and can't be id-filtered.
  const sourceDeferredIds = options.rejectReservedIds
    ? [...sharedDiscovery.deferredIds, ...scopedDiscovery.deferredIds]
      .filter((id) => !isOfficialGhostId(id))
    : [...sharedDiscovery.deferredIds, ...scopedDiscovery.deferredIds];
  // Filter target deferred IDs by pendingIds so an unrelated installed
  // plugin's transient read error doesn't make the status report deferred
  // (P2, PRRT_kwDOTgdRUs6YcxiJ).  Already done in recoverLegacyGhostPlugins.
  const discoveryDeferred =
    sharedDiscovery.deferredRoots.length > 0 ||
    scopedDiscovery.deferredRoots.length > 0 ||
    targetDiscovery.deferredRoots.length > 0 ||
    sourceDeferredIds.length > 0 ||
    targetDiscovery.deferredIds.some((id) => visiblePendingIds.includes(id));
  // 一个与待恢复 id 无关的 target 目录损坏（比如安装了别的插件但 ghost.json
  // 偶然坏了）不应永久卡死本 owner 的整批 legacy 恢复。用已按 pendingIds
  // 过滤的 targetInvalidIds 判定，而不是原始的 targetDiscovery.invalidIds。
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
  if (hasConcurrentLiveInstanceSync(root, isPidAlive, readProcessIdentity)) {
    return { state: 'deferred', legacyPluginCount, canRetry: false };
  }
  if (recoveredIds.length > 0) {
    // Keep the target-only retry on the same exact-process identity policy as
    // the owner-wide check above. A PID-only fallback here would let a reused
    // stale registry PID block the only backfill path for an already-moved
    // plugin.
    if (hasConcurrentLiveInstanceSync(root, isPidAlive, readProcessIdentity)) {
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
  // Defer the target-root scan until we know there are legacy sources or
  // pending recovery ids.  Scanning beforehand can block the synchronous
  // owner claim when an unrelated installed plugin has a corrupt ghost.json
  // (e.g. leftover FIFO after a sync conflict).  Pattern from
  // getLegacyGhostRecoveryStatusForActiveSession (checklist item 6.5a).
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
  // Filter reserved IDs from per-id counts so they don't force a spurious
  // deferred that blocks valid legacy plugins from being moved (P1,
  // PRRT_kwDOTgdRUs6YSU-u).  Match the filter already applied in
  // getLegacyGhostRecoveryStatus.
  // targetDiscovery scans the whole install root, so a deferred id for a
  // plugin not in the recovery marker's pendingIds must not abort recovery
  // of the ones that are pending (P2, PRRT_kwDOTgdRUs6YcrCo).  Only
  // count target-level deferred ids that are actually in pendingIds.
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
  // The durable marker is a frozen recovery capability, not merely progress
  // bookkeeping. Apply the packaged-build reserved-id policy at this queue
  // boundary so neither fresh discovery nor an older dirty marker can retain
  // an official namespace id for later recovery.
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
  // Pending ids that are only in the target root (already moved by a prior
  // run) and not in any legacy source.  These bypass the per-plugin
  // rejectReservedIds guard that only runs over source legacy entries
  // (line 1252), so reserved/official ids must be filtered here as well.
  // Match the same conditional gating as the source-side guard: only
  // reject when options.rejectReservedIds is true (packaged builds).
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
      // A formerly invalid id may be retried after its manifest is repaired,
      // but it remains inside the original frozen whitelist.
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
      // Same id in multiple legacy roots is ambiguous legacy state. Do not
      // move one copy and leave the other behind: that would create a target
      // which can never be safely backfilled or retried.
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

  // Freeze the complete approval projection only after passive/concurrent
  // ownership has been ruled out. A source that is still in the legacy root
  // can be re-frozen on every retry, but a target-only directory can never be
  // inferred from its current mutable bytes.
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

  // Freeze the recovery whitelist and its projections before any rename. A
  // deferred instance must not write durable recovery state.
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
      // Hold the per-id install lock during rename so a concurrent
      // install/update on the same id cannot write a pending journal
      // that recovery on next launch would misidentify as an uncommitted
      // install and delete.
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
    // same as sync: ELOOP = symlink → deterministic, never self-healing.
    if (code === 'ELOOP') return { kind: 'invalid' };
    return { kind: 'deferred' };
  }
  // 非普通文件 / 超过 64 KiB / containment 失败:确定性缺陷,invalid 而非 deferred。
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

/**
 * Acknowledge only Ghost ids whose approval backfill finished. Keeping the
 * marker until this point closes the rename -> receipt crash window.
 */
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

/**
 * Thrown from an abortCheck when a concurrent instance appears mid-move.
 * The claim loop turns it into a partial result (resume on next exclusive
 * start) instead of a per-path failure log.
 */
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
  // Legacy links and special files are not migratable data.  Do not rename
  // them into the owner namespace where later consumers could follow them.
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
      // Another process for the same owner may have won the target race.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  if (sourceType !== 'directory' || (await pathType(deps, target)) !== 'directory') {
    return { moved: 0, conflicts: 1 };
  }

  let moved = 0;
  let conflicts = 0;
  for (const name of await deps.readdir(source)) {
    // 合并式目录递归可能很长(dialogues/cindy-brain 等):子项之间也让并发检查
    // 有机会中断(节流由调用方控制),避免「per-path 初扫后整树长窗口」。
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

/**
 * Claim pre-namespace private data for the first verified cloud owner.
 * Local/signed-out sessions return before resolving or probing userData.
 *
 * The claim renames files out of the shared legacy root, which breaks any
 * concurrently running pre-namespace build reading those paths (2026-07-23
 * incident: a passive dev instance migrated slack-hook.json etc. from under
 * a live older main). Two guards therefore defer — never cancel — the claim:
 * passive shared-userData instances must stay read-only, and any instance
 * must hold the userData exclusively before moving files. Deferral is safe:
 * every consumer of hasLegacyOwnerNamespaceClaim fails closed (legacy imports
 * simply wait), and the next exclusive startup completes the claim.
 */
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

  // 已终态的 claim 直接回答,不进 guard:完成后的常规多开启动不该被报成 deferred,
  // 也犯不着每次扫实例注册表。guard 只挡在「确实还有搬动要做」的路径前。
  const existingMarker = await readMarker(deps, markerPath);
  if (existingMarker && existingMarker.ownerKey !== ownerKey) {
    return { status: 'claimed-by-other-owner', moved: 0, conflicts: 0 };
  }
  if (existingMarker?.complete) {
    // The claim marker only covers the main owner-tree move. Provider secrets,
    // IM files, and retired integration accounts still pass through the
    // synchronous legacy-import gate immediately after this async call. Warm
    // the exact PID-reuse provenance proof here so those consumers can make a
    // safe decision on their first check; otherwise their one async refresh
    // would finish after the check and the import would wait until a later
    // login or restart.
    try {
      await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      // Provenance errors remain fail-closed in the synchronous guards. The
      // completed claim itself is still a valid idempotent result.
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
  // 合并式目录递归内的并发复查(节流 500ms):大目录(dialogues/cindy-brain 等)
  // 逐子项合并可能耗时,子项之间也要让窗口内新启动的实例被发现。
  let lastAbortScanMs = 0;
  const throttledAbortCheck = async (): Promise<void> => {
    const now = Date.now();
    if (now - lastAbortScanMs < 500) return;
    lastAbortScanMs = now;
    let racedPids: number[];
    try {
      racedPids = await findConcurrentLiveInstancePids(deps, userDataDir);
    } catch (error) {
      // 与 per-path 扫描同一 fail-closed 语义:读不了注册表可能藏着活实例,
      // 包成中断信号让外层 break 整个搬迁,而不是当单 path 失败继续。
      throw new ClaimInterruptedError([], error);
    }
    if (racedPids.length > 0) throw new ClaimInterruptedError(racedPids);
  };
  for (const relativePath of LEGACY_PATHS) {
    try {
      const source = path.join(userDataDir, relativePath);
      if ((await pathType(deps, source)) === 'missing') continue;
      // 启动竞态收窄:初检与搬迁之间新实例可能已启动登记。每个仍存在的 path
      // 搬迁前重扫注册表,窗口内出现活实例就中断剩余搬迁(marker 保持未
      // complete,moveWithoutOverwrite 幂等,下次独占启动续跑)——把暴露窗口
      // 从全部搬迁总时长缩到单次 rename 的原子粒度。扫描失败按 fail closed
      // 同样中断。对不参与本协议的历史 build,窗口无法为零,这已是追溯下界。
      let racedPids: number[];
      try {
        racedPids = await findConcurrentLiveInstancePids(deps, userDataDir);
        lastAbortScanMs = Date.now(); // 刚扫过,递归首个子项不必立刻重扫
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
    // 写 complete 前的最后一次独占确认:全部 path 都 missing 的空 claim 不经过
    // 任何 mid-claim 检查,而 complete 一旦写下,legacy 导入 gate 即视为可放行
    // ——这里是最后的闸口。发现并发(或扫描失败,fail closed)就保持未 complete,
    // 下次独占启动重新确认后再完成。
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
