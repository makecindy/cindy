/** Repository discovery shared by task opening and worktree management. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { currentOperationBudget, operationWait } from '../utils/operationBudget.js';
import { createCwdProbeScheduler } from './cwdProbeScheduler.js';
import {
  realpathWorkingDirectory,
  runBoundedWorkdirOperation,
  statWorkingDirectory,
} from '../workdir-probe-host/index.js';
import { getGitAvailableEpoch } from './gitAvailabilityState.js';
import { gitExec, GitExecError, type GitExecOpts } from './gitExec.js';
import { readOnlyGitExec } from './readOnlyGit.js';
import { gitPathOutput } from './gitPathOutput.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import type { DetectCwdResp } from './types.js';

const scheduledDetectCwd = createCwdProbeScheduler<DetectCwdResp, DetectCwdOptions>((cwd, signal, opts) =>
  detectCwdOnce(cwd, { ...opts, signal }));
type DetectCwdOptions = Pick<GitExecOpts, 'repairSafeDirectory' | 'signal' | 'timeoutMs' | 'deadlineAtMs'>;
// Read-only callers must never borrow a pending probe that can change global trust.
const scheduledReadOnlyDetectCwd = createCwdProbeScheduler<DetectCwdResp, DetectCwdOptions>((cwd, signal, opts) =>
  detectCwdOnce(cwd, { ...opts, repairSafeDirectory: false, signal }));
// Host requests can name a checkout from another process. Leave Git metadata observation to
// the bounded Git child and the Host's authorized reader, outside the desktop result cache.
const scheduledHostDetectCwd = createCwdProbeScheduler<DetectCwdResp, DetectCwdOptions>((cwd, signal, opts) =>
  detectCwdOnce(cwd, { ...opts, repairSafeDirectory: false, signal }, false));

export function detectCwdForHostRead(cwd: string, opts: DetectCwdOptions): Promise<DetectCwdResp> {
  return scheduledHostDetectCwd(cwd, opts.signal, opts);
}

export function detectCwd(cwd: string, opts?: DetectCwdOptions): Promise<DetectCwdResp> {
  // Automatic snapshots own cancellation. Never lend their abortable probe to
  // an unrelated UI request (or borrow an unabortable pending UI probe).
  if (currentOperationBudget()) return operationWait(detectCwdOnce(cwd, opts));
  const scheduled = opts?.repairSafeDirectory === false ? scheduledReadOnlyDetectCwd : scheduledDetectCwd;
  return scheduled(cwd, opts?.signal, opts);
}

// Share the work budget across realpath and every Git query. Git's additional
// 3s process-tree cleanup still leaves response headroom under Mobile's 15s wait.
const CWD_PROBE_TIMEOUT_MS = 10_000;

// Short-TTL negative cache for a missing local `git` binary (confirmed spawn
// ENOENT). Backs off across consecutive misses up to 5 minutes so periodic
// probes do not spawn-fail every minute, while still recovering promptly after
// Git is installed (or immediately if PATH changes or another gitExec observes
// a working binary). Never caches repository state or timeouts.
const GIT_UNAVAILABLE_BACKOFF_MS = [60_000, 120_000, 300_000] as const;

interface GitUnavailableCacheEntry {
  cachedAt: number;
  expiresAt: number;
  pathEnv: string;
  gitAvailableEpoch: number;
}

let gitAvailabilityGeneration = 0;
let consecutiveGitUnavailableCount = 0;
let gitUnavailableCache: GitUnavailableCacheEntry | null = null;

function currentPathEnv(): string {
  return process.platform === 'win32'
    ? (process.env.PATH ?? process.env.Path ?? '')
    : (process.env.PATH ?? '');
}

/**
 * Whether `PATH` resolves `git` identically regardless of child `cwd`.
 *
 * - POSIX `execvp`: empty segments (`""`, leading/trailing/double `:`) and any
 *   non-`/` segment resolve relative to `cwd`.
 * - Windows `libuv` `search_path`: skips empty `;` segments (trailing `;` is
 *   common on Windows), while relative segments (`.`, `.\bin`), drive-relative
 *   segments (`\bin`, `C:bin`), or quoted empty/relative segments depend on
 *   `cwd` or its drive. Only drive-rooted and UNC entries are cwd-independent.
 */
export function isPathEnvCwdIndependent(
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!pathEnv) return false;
  if (platform === 'win32') {
    let hasAbsoluteEntry = false;
    for (const rawSegment of pathEnv.split(';')) {
      if (rawSegment === '') continue;
      const unquoted = rawSegment.replace(/"/g, '');
      if (unquoted.length === 0) return false;
      const isDriveRooted = /^[a-zA-Z]:[\\/]/.test(unquoted);
      const isUncRooted = /^\\\\[^\\/]+[\\/][^\\/]+/.test(unquoted);
      if (!isDriveRooted && !isUncRooted) return false;
      hasAbsoluteEntry = true;
    }
    return hasAbsoluteEntry;
  }
  return pathEnv.split(':').every((segment) => segment.length > 0 && segment.startsWith('/'));
}

function makeGitUnavailableResp(): DetectCwdResp {
  return {
    isGitRepo: false,
    isInsideWorktree: false,
    gitInstalled: false,
    supportsRecoveryKeyDiscard: true,
    supportsCheckout: true,
  };
}

function isGitSpawnEnoent(err: unknown): err is GitExecError {
  return (
    err instanceof GitExecError &&
    err.exitCode === null &&
    !err.timedOut &&
    !err.aborted &&
    err.cause?.code === 'ENOENT'
  );
}

function isGitUnavailableCached(
  now: number,
  pathSnapshot: string,
  gitAvailableEpoch: number,
): boolean {
  if (!isPathEnvCwdIndependent(pathSnapshot)) {
    if (gitUnavailableCache !== null || consecutiveGitUnavailableCount > 0) {
      gitAvailabilityGeneration++;
      consecutiveGitUnavailableCount = 0;
      gitUnavailableCache = null;
    }
    return false;
  }
  if (!gitUnavailableCache) return false;
  if (
    gitUnavailableCache.pathEnv !== pathSnapshot ||
    gitUnavailableCache.gitAvailableEpoch !== gitAvailableEpoch
  ) {
    gitAvailabilityGeneration++;
    consecutiveGitUnavailableCount = 0;
    gitUnavailableCache = null;
    return false;
  }
  if (now < gitUnavailableCache.cachedAt) {
    gitAvailabilityGeneration++;
    consecutiveGitUnavailableCount = 0;
    gitUnavailableCache = null;
    return false;
  }
  return now < gitUnavailableCache.expiresAt;
}

function recordGitAvailable(): void {
  gitAvailabilityGeneration++;
  consecutiveGitUnavailableCount = 0;
  gitUnavailableCache = null;
}

function recordGitUnavailable(
  probeGeneration: number,
  pathSnapshot: string,
  gitAvailableEpochAtStart: number,
): void {
  // Never cache process-wide when PATH contains cwd-dependent entries, and
  // ignore stale probes if Git became available or PATH changed in flight.
  if (
    !isPathEnvCwdIndependent(pathSnapshot) ||
    gitAvailabilityGeneration !== probeGeneration ||
    getGitAvailableEpoch() !== gitAvailableEpochAtStart ||
    currentPathEnv() !== pathSnapshot
  ) {
    return;
  }
  const now = performance.now();
  if (
    gitUnavailableCache &&
    gitUnavailableCache.pathEnv === pathSnapshot &&
    gitUnavailableCache.gitAvailableEpoch === gitAvailableEpochAtStart &&
    now >= gitUnavailableCache.cachedAt &&
    now < gitUnavailableCache.expiresAt
  ) {
    // Another concurrent probe already recorded this miss; do not double-escalate.
    return;
  }
  consecutiveGitUnavailableCount = Math.min(
    consecutiveGitUnavailableCount + 1,
    GIT_UNAVAILABLE_BACKOFF_MS.length,
  );
  const ttlMs = GIT_UNAVAILABLE_BACKOFF_MS[consecutiveGitUnavailableCount - 1];
  gitUnavailableCache = {
    cachedAt: now,
    expiresAt: now + ttlMs,
    pathEnv: pathSnapshot,
    gitAvailableEpoch: gitAvailableEpochAtStart,
  };
  detectCwdCacheEpoch++;
  detectCwdResultCache.clear();
}

// Stat-validated cache for completed `detectCwd` probes.
// Eliminates repeated `git` spawns across focus / session-switch / draft-submit
// flows (where Windows `CreateProcessW` synchronously blocks the main thread)
// while validating cwd directory identity, `.git` stat/content + `HEAD` content
// (or ancestor absence of `.git`) before every hit so `git checkout`,
// `git worktree remove`, and `git init` are observed immediately with zero staleness.
const DETECT_CWD_CACHE_TTL_MS = 60_000;
const DETECT_CWD_CACHE_MAX_ENTRIES = 64;
const DETECT_CWD_VALIDATION_TIMEOUT_MS = 500;
const MAX_NON_GIT_ANCESTOR_WALK = 64;
const MAX_DOT_GIT_FILE_BYTES = 4_096;

interface DotGitStatIdentity {
  isDirectory: boolean;
  isFile: boolean;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

type DetectCwdValidation =
  | {
      kind: 'repo';
      cwdPath: string;
      dotGitPath: string;
      dotGitStat: DotGitStatIdentity;
      dotGitFileContent?: string;
      headPath: string;
      headContent: string;
      intermediateDirs: string[];
    }
  | {
      kind: 'non-git';
      cwdPath: string;
      ancestors: string[];
    };

interface DetectCwdCacheEntry {
  cachedAt: number;
  expiresAt: number;
  pathEnv: string;
  gitEnvKey: string;
  resp: DetectCwdResp;
  validation: DetectCwdValidation;
}

let detectCwdCacheEpoch = 0;
const detectCwdResultCache = new Map<string, DetectCwdCacheEntry>();

function currentGitDiscoveryEnvKey(): string {
  return [
    process.env.GIT_DIR ?? '',
    process.env.GIT_WORK_TREE ?? '',
    process.env.GIT_CEILING_DIRECTORIES ?? '',
    process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? '',
  ].join('\0');
}

const EMPTY_GIT_DISCOVERY_ENV_KEY = '\0\0\0';

function normalizePathForCompare(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function detectCwdCacheKey(physicalCwd: string, repairSafeDirectory: boolean): string {
  return `${repairSafeDirectory ? 'repair' : 'readonly'}\0${normalizePathForCompare(physicalCwd)}`;
}

function listAncestorDirs(dir: string): string[] | null {
  const ancestors: string[] = [];
  let cur = path.resolve(dir);
  for (let i = 0; i < MAX_NON_GIT_ANCESTOR_WALK; i++) {
    ancestors.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) return ancestors;
    cur = parent;
  }
  return null;
}

function toDotGitStatIdentity(stat: {
  isDirectory(): boolean;
  isFile(): boolean;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}): DotGitStatIdentity {
  return {
    isDirectory: stat.isDirectory(),
    isFile: stat.isFile(),
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
  };
}

function sameDotGitStatIdentity(a: DotGitStatIdentity, b: DotGitStatIdentity): boolean {
  return (
    a.isDirectory === b.isDirectory &&
    a.isFile === b.isFile &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs
  );
}

function listIntermediateDirsToRepoRoot(physicalCwd: string, repoRoot: string): string[] | null {
  const dirs: string[] = [];
  let cur = path.resolve(physicalCwd);
  const targetNormalized = normalizePathForCompare(repoRoot);
  for (let i = 0; i < MAX_NON_GIT_ANCESTOR_WALK; i++) {
    if (normalizePathForCompare(cur) === targetNormalized) return dirs;
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

function runBoundedValidation<T>(
  dir: string,
  work: () => Promise<T>,
  deadlineAtMs: number,
  fallback: T,
): Promise<T> {
  const remaining = Math.min(DETECT_CWD_VALIDATION_TIMEOUT_MS, Math.ceil(deadlineAtMs - performance.now()));
  if (remaining <= 0) return Promise.resolve(fallback);
  // 复用共享 workdir-probe-host 并发池:超时后保留槽位直到 I/O 落定,避免卡死卷堆积线程。
  return runBoundedWorkdirOperation(dir, Symbol('detect-cwd-validation'), remaining, work).catch(
    () => fallback,
  );
}

async function allDotGitAbsent(dirs: readonly string[]): Promise<boolean> {
  for (const dir of dirs) {
    try {
      await fs.lstat(path.join(dir, '.git'));
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return false;
      }
    }
  }
  return true;
}

function headContentMatchesResp(headContent: string, resp: DetectCwdResp): boolean {
  const line = headContent.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const refMatch = line.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (refMatch) {
    return resp.currentBranch === refMatch[1];
  }
  if (/^[0-9a-f]{40}$/i.test(line)) {
    return resp.currentBranch === undefined;
  }
  return false;
}

async function captureRepoValidation(
  physicalCwd: string,
  repoRoot: string,
  resolvedGitDir: string,
  resp: DetectCwdResp,
  deadlineAtMs: number,
): Promise<DetectCwdValidation | null> {
  const intermediateDirs = listIntermediateDirsToRepoRoot(physicalCwd, repoRoot);
  if (intermediateDirs === null) return null;
  const dotGitPath = path.join(repoRoot, '.git');
  const headPath = path.join(resolvedGitDir, 'HEAD');
  return runBoundedValidation(
    physicalCwd,
    async () => {
      const cwdStat = await fs.lstat(physicalCwd);
      if (!cwdStat.isDirectory()) return null;
      const dotGitStat = await fs.lstat(dotGitPath, { bigint: true });
      if (resp.isInsideWorktree && !dotGitStat.isFile()) return null;
      if (!dotGitStat.isDirectory() && !dotGitStat.isFile()) return null;
      let dotGitFileContent: string | undefined;
      if (dotGitStat.isFile()) {
        if (dotGitStat.size > BigInt(MAX_DOT_GIT_FILE_BYTES)) return null;
        dotGitFileContent = await fs.readFile(dotGitPath, 'utf8');
      }
      const headContent = await fs.readFile(headPath, 'utf8');
      if (!headContentMatchesResp(headContent, resp)) return null;
      if (!(await allDotGitAbsent(intermediateDirs))) return null;
      return {
        kind: 'repo' as const,
        cwdPath: physicalCwd,
        dotGitPath,
        dotGitStat: toDotGitStatIdentity(dotGitStat),
        ...(dotGitFileContent !== undefined ? { dotGitFileContent } : {}),
        headPath,
        headContent,
        intermediateDirs,
      };
    },
    deadlineAtMs,
    null,
  );
}

async function captureNonGitValidation(
  physicalCwd: string,
  deadlineAtMs: number,
): Promise<DetectCwdValidation | null> {
  const ancestors = listAncestorDirs(physicalCwd);
  if (!ancestors) return null;
  return runBoundedValidation(
    physicalCwd,
    async () => {
      const cwdStat = await fs.lstat(physicalCwd);
      if (!cwdStat.isDirectory()) return null;
      if (!(await allDotGitAbsent(ancestors))) return null;
      return { kind: 'non-git' as const, cwdPath: physicalCwd, ancestors };
    },
    deadlineAtMs,
    null,
  );
}

async function isDetectCwdCacheEntryFresh(
  entry: DetectCwdCacheEntry,
  deadlineAtMs: number,
): Promise<boolean> {
  return runBoundedValidation(
    entry.validation.cwdPath,
    async () => {
      const cwdStat = await fs.lstat(entry.validation.cwdPath);
      if (!cwdStat.isDirectory()) return false;
      if (entry.validation.kind === 'repo') {
        const dotGitStat = await fs.lstat(entry.validation.dotGitPath, { bigint: true });
        if (!sameDotGitStatIdentity(entry.validation.dotGitStat, toDotGitStatIdentity(dotGitStat))) {
          return false;
        }
        if (entry.validation.dotGitFileContent !== undefined) {
          const currentDotGit = await fs.readFile(entry.validation.dotGitPath, 'utf8');
          if (currentDotGit !== entry.validation.dotGitFileContent) return false;
        }
        const headContent = await fs.readFile(entry.validation.headPath, 'utf8');
        if (headContent !== entry.validation.headContent) return false;
        return allDotGitAbsent(entry.validation.intermediateDirs);
      }
      return allDotGitAbsent(entry.validation.ancestors);
    },
    deadlineAtMs,
    false,
  );
}

async function lookupFreshDetectCwdCache(
  physicalCwd: string,
  repairSafeDirectory: boolean,
  now: number,
  pathSnapshot: string,
  gitEnvKey: string,
  deadlineAtMs: number,
): Promise<DetectCwdResp | null> {
  if (gitEnvKey !== EMPTY_GIT_DISCOVERY_ENV_KEY || gitUnavailableCache !== null) return null;
  const key = detectCwdCacheKey(physicalCwd, repairSafeDirectory);
  const entry = detectCwdResultCache.get(key);
  if (!entry) return null;
  if (
    now < entry.cachedAt ||
    now >= entry.expiresAt ||
    entry.pathEnv !== pathSnapshot ||
    entry.gitEnvKey !== gitEnvKey
  ) {
    detectCwdResultCache.delete(key);
    return null;
  }
  const fresh = await isDetectCwdCacheEntryFresh(entry, deadlineAtMs);
  if (!fresh) {
    detectCwdResultCache.delete(key);
    return null;
  }
  return { ...entry.resp };
}

function storeDetectCwdCache(
  physicalCwd: string,
  repairSafeDirectory: boolean,
  pathSnapshot: string,
  gitEnvKey: string,
  cacheEpochAtProbe: number,
  resp: DetectCwdResp,
  validation: DetectCwdValidation | null,
): void {
  if (
    !validation ||
    gitEnvKey !== EMPTY_GIT_DISCOVERY_ENV_KEY ||
    detectCwdCacheEpoch !== cacheEpochAtProbe ||
    gitUnavailableCache !== null ||
    currentPathEnv() !== pathSnapshot ||
    currentGitDiscoveryEnvKey() !== gitEnvKey
  ) {
    return;
  }
  const now = performance.now();
  const key = detectCwdCacheKey(physicalCwd, repairSafeDirectory);
  detectCwdResultCache.delete(key);
  while (detectCwdResultCache.size >= DETECT_CWD_CACHE_MAX_ENTRIES) {
    const oldestKey = detectCwdResultCache.keys().next().value;
    if (oldestKey === undefined) break;
    detectCwdResultCache.delete(oldestKey);
  }
  detectCwdResultCache.set(key, {
    cachedAt: now,
    expiresAt: now + DETECT_CWD_CACHE_TTL_MS,
    pathEnv: pathSnapshot,
    gitEnvKey,
    resp: { ...resp },
    validation,
  });
}

function isNotAGitRepositoryStderr(stderr: string): boolean {
  return /not a git repository/i.test(stderr);
}

function isMustBeRunInWorkTreeStderr(stderr: string): boolean {
  return /must be run in a work tree/i.test(stderr);
}

function isDubiousOwnershipStderr(stderr: string): boolean {
  return /dubious ownership/i.test(stderr);
}

function isUnbornHeadStderr(stderr: string): boolean {
  return /ambiguous argument ['`"]?HEAD['`"]?/i.test(stderr);
}

/** Test-only helper to clear the module-level missing-git negative cache and result cache. */
export function resetDetectCwdGitAvailabilityCacheForTests(): void {
  gitAvailabilityGeneration = 0;
  consecutiveGitUnavailableCount = 0;
  gitUnavailableCache = null;
  detectCwdCacheEpoch++;
  detectCwdResultCache.clear();
}

async function confirmExistingDirectory(
  cwd: string,
): Promise<'directory' | 'missing-or-not-directory' | 'unknown'> {
  try {
    const stat = await statWorkingDirectory(cwd);
    return stat.isDirectory() ? 'directory' : 'missing-or-not-directory';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'WORKDIR_PROBE_TIMEOUT' || code === 'WORKDIR_PROBE_UNAVAILABLE') throw err;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing-or-not-directory';
    return 'unknown';
  }
}

async function detectCwdOnce(cwd: string, opts?: DetectCwdOptions, cacheResult = true): Promise<DetectCwdResp> {
  currentOperationBudget()?.check();
  const pathSnapshot = currentPathEnv();
  const gitEnvKey = currentGitDiscoveryEnvKey();
  const repairSafeDirectory = opts?.repairSafeDirectory !== false;
  const gitAvailableEpochAtStart = getGitAvailableEpoch();
  if (isGitUnavailableCached(performance.now(), pathSnapshot, gitAvailableEpochAtStart)) {
    return makeGitUnavailableResp();
  }
  const probeGeneration = gitAvailabilityGeneration;
  const cacheEpochAtStart = detectCwdCacheEpoch;
  // First miss logs at info; subsequent TTL re-probes while still missing stay silent.
  const spawnEnoentDiagnosticLevel =
    consecutiveGitUnavailableCount > 0 ? 'silent' : 'info';
  const deadline = Math.min(performance.now() + CWD_PROBE_TIMEOUT_MS, opts?.deadlineAtMs ?? Number.POSITIVE_INFINITY);
  const probeGit = async (args: readonly string[], dir?: string) => {
    currentOperationBudget()?.check();
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) {
      throw new GitExecError({
        args, exitCode: null, stdout: '', stderr: 'directory probe deadline exceeded', timedOut: true,
      });
    }
    const budget = { ...opts, timeoutMs, deadlineAtMs: deadline };
    return repairSafeDirectory
      ? gitExec(args, dir, { ...budget, extraEnv: { LC_ALL: 'C' }, spawnEnoentDiagnosticLevel })
      : readOnlyGitExec(args, dir, budget, { spawnEnoentDiagnosticLevel });
  };
  // Git resolves relative metadata paths from the physical process cwd. A
  // symlink spelling can otherwise make an ordinary repo look like a linked
  // worktree.
  let physicalCwd = await realpathWorkingDirectory(cwd).catch((err) => {
    // Keep timeout/pool exhaustion unknown; falling back to a symlink spelling
    // could recreate the false linked-worktree result we are trying to avoid.
    if (err?.code === 'WORKDIR_PROBE_TIMEOUT' || err?.code === 'WORKDIR_PROBE_UNAVAILABLE') throw err;
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    return cwd;
  });
  const out: DetectCwdResp = {
    isGitRepo: false,
    isInsideWorktree: false,
    gitInstalled: true,
    supportsRecoveryKeyDiscard: true,
    supportsCheckout: true,
  };
  let gitInstalledConfirmed = false;
  if (physicalCwd !== null) {
    cwd = physicalCwd;
    const cached = cacheResult ? await lookupFreshDetectCwdCache(
      cwd,
      repairSafeDirectory,
      performance.now(),
      pathSnapshot,
      gitEnvKey,
      deadline,
    ) : null;
    if (cached) {
      currentOperationBudget()?.check();
      return cached;
    }
    // One Git process returns the same snapshot that previously needed five.
    // Unborn HEADs, older Git versions and newline-containing paths retain the
    // individual-query fallback below rather than changing the IPC contract.
    try {
      const { stdout } = await probeGit(
        ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD', '--git-dir', '--git-common-dir'],
        cwd,
      );
      recordGitAvailable();
      const lines = gitPathOutput(stdout).split(process.platform === 'win32' ? /\r?\n/ : /\n/);
      if (lines.length === 4 && lines.every((line) => line.trim().length > 0)) {
        const [root, branch, gitDir, commonDir] = lines;
        const repoRoot = path.resolve(root);
        const resolvedGitDir = path.resolve(cwd, gitDir);
        const resp: DetectCwdResp = {
          isGitRepo: true,
          isInsideWorktree: resolvedGitDir !== path.resolve(cwd, commonDir),
          gitInstalled: true,
          supportsRecoveryKeyDiscard: true,
          supportsCheckout: true,
          repoRoot,
          ...(branch !== 'HEAD' ? { currentBranch: branch.trim() } : {}),
        };
        if (cacheResult && gitEnvKey === EMPTY_GIT_DISCOVERY_ENV_KEY) {
          const validation = await captureRepoValidation(cwd, repoRoot, resolvedGitDir, resp, deadline);
          storeDetectCwdCache(
            cwd,
            repairSafeDirectory,
            pathSnapshot,
            gitEnvKey,
            cacheEpochAtStart,
            resp,
            validation,
          );
        }
        return resp;
      }
    } catch (err) {
      if (err instanceof GitExecError && err.timedOut) throw err;
      if (isGitSpawnEnoent(err)) {
        // On both Windows and POSIX, libuv surfaces ENOENT with the binary path
        // whether `git` is missing or `cwd` vanished / is a regular file. Confirm
        // `cwd` is still an existing directory before skipping `git --version`.
        currentOperationBudget()?.check();
        const cwdStatus = await confirmExistingDirectory(cwd);
        currentOperationBudget()?.check();
        if (cwdStatus === 'directory') {
          recordGitUnavailable(probeGeneration, pathSnapshot, gitAvailableEpochAtStart);
          return makeGitUnavailableResp();
        }
        if (cwdStatus === 'missing-or-not-directory') {
          physicalCwd = null;
        }
      } else if (err instanceof GitExecError && err.exitCode !== null) {
        recordGitAvailable();
        gitInstalledConfirmed = true;
        if (err.exitCode === 128 && isNotAGitRepositoryStderr(err.stderr)) {
          if (cacheResult && gitEnvKey === EMPTY_GIT_DISCOVERY_ENV_KEY) {
            const validation = await captureNonGitValidation(cwd, deadline);
            storeDetectCwdCache(
              cwd,
              repairSafeDirectory,
              pathSnapshot,
              gitEnvKey,
              cacheEpochAtStart,
              out,
              validation,
            );
          }
          return out;
        }
        if (
          err.exitCode === 128 &&
          (isMustBeRunInWorkTreeStderr(err.stderr) ||
            (!repairSafeDirectory && isDubiousOwnershipStderr(err.stderr)))
        ) {
          return out;
        }
        if (err.exitCode === 128 && isUnbornHeadStderr(err.stderr)) {
          // Unborn HEAD: omit `--abbrev-ref HEAD` so a single fallback spawn
          // still resolves toplevel + git-dir + git-common-dir.
          try {
            const { stdout } = await probeGit(
              ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
              cwd,
            );
            const lines = gitPathOutput(stdout).split(process.platform === 'win32' ? /\r?\n/ : /\n/);
            if (lines.length === 3 && lines.every((line) => line.trim().length > 0)) {
              const [root, gitDir, commonDir] = lines;
              return {
                isGitRepo: true,
                isInsideWorktree: path.resolve(cwd, gitDir) !== path.resolve(cwd, commonDir),
                gitInstalled: true,
                supportsRecoveryKeyDiscard: true,
                supportsCheckout: true,
                repoRoot: path.resolve(root),
              };
            }
          } catch (unbornErr) {
            if (unbornErr instanceof GitExecError && unbornErr.timedOut) throw unbornErr;
          }
        }
      }
      // Preserve the existing partial results and error classification.
    }
  }
  // 1. git --version 探测安装（若首轮 rev-parse 已观察到 git 正常退出则跳过冗余 spawn）
  if (!gitInstalledConfirmed) {
    try {
      await probeGit(['--version']);
      recordGitAvailable();
    } catch (err) {
      if (err instanceof GitExecError && err.timedOut) throw err;
      if (isGitSpawnEnoent(err)) {
        recordGitUnavailable(probeGeneration, pathSnapshot, gitAvailableEpochAtStart);
        return makeGitUnavailableResp();
      }
      // 其他失败也视为不可用(极罕见)
      out.gitInstalled = false;
      return out;
    }
  }

  // A missing or non-directory path can only answer the cwd-independent installation check.
  if (physicalCwd === null) return out;

  // 2. rev-parse --show-toplevel: 拿 repo 根
  try {
    const { stdout } = await probeGit(['rev-parse', '--show-toplevel'], cwd);
    const toplevel = gitPathOutput(stdout);
    if (toplevel) {
      out.isGitRepo = true;
      out.repoRoot = path.resolve(toplevel);
    }
  } catch (err) {
    if (err instanceof GitExecError && err.timedOut) throw err;
    out.isGitRepo = false;
  }

  if (!out.isGitRepo) return out;

  // 3. 当前分支
  try {
    const { stdout } = await probeGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
    const branch = stdout.trim();
    if (branch && branch !== 'HEAD') out.currentBranch = branch;
  } catch (err) {
    if (err instanceof GitExecError && err.timedOut) throw err;
    // ignore — 分支信息不影响主流程
  }

  // 4. 是否在 linked worktree 内
  // 权威判定: `git rev-parse --git-dir` 在 linked worktree 里指向 `.git/worktrees/<name>`,
  // 而 `--git-common-dir` 始终指向主仓库的 `.git`。两者解析后的绝对路径不一致 → linked worktree。
  // 这种判断是 git 自己用来区分主/linked worktree 的方式, 不依赖目录命名约定 ——
  // 任何工具(CC Desktop / 手工 git worktree add 等) 创建的 worktree 都能被检出。
  try {
    // 任一命令失败后仍等另一条完成清理，不能提前释放目录探测槽位。
    const results = await Promise.allSettled([
      probeGit(['rev-parse', '--git-dir'], cwd),
      probeGit(['rev-parse', '--git-common-dir'], cwd),
    ]);
    for (const result of results) {
      if (result.status === 'rejected' && result.reason instanceof GitExecError && result.reason.timedOut) {
        throw result.reason;
      }
    }
    const [gitDirResult, commonDirResult] = results;
    if (gitDirResult.status === 'rejected') throw gitDirResult.reason;
    if (commonDirResult.status === 'rejected') throw commonDirResult.reason;
    const gitDirRaw = gitDirResult.value.stdout;
    const gitCommonDirRaw = commonDirResult.value.stdout;
    const gitDir = path.resolve(cwd, gitPathOutput(gitDirRaw));
    const gitCommonDir = path.resolve(cwd, gitPathOutput(gitCommonDirRaw));
    if (gitDir && gitCommonDir && gitDir !== gitCommonDir) {
      out.isInsideWorktree = true;
    }
  } catch (err) {
    if (err instanceof GitExecError && err.timedOut) throw err;
    // 解析失败 → 兜底走托管目录名启发式, 至少识别出 Cindy 自己创建的 worktree
    const normalizedRepoRoot = out.repoRoot?.replace(/\\/g, '/');
    if (normalizedRepoRoot && getManagedWorktreeBasePath(normalizedRepoRoot) != null) {
      out.isInsideWorktree = true;
    }
  }

  return out;
}

