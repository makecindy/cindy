/** Repository discovery shared by task opening and worktree management. */
import path from 'node:path';
import { currentOperationBudget, operationWait } from '../utils/operationBudget.js';
import { createCwdProbeScheduler } from './cwdProbeScheduler.js';
import { realpathWorkingDirectory, statWorkingDirectory } from '../workdir-probe-host/index.js';
import { getGitAvailableEpoch } from './gitAvailabilityState.js';
import { gitExec, GitExecError, type GitExecOpts } from './gitExec.js';
import { MacGitProbeUncertainError } from './macGitProbe.js';
import { gitPathOutput } from './gitPathOutput.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import type { DetectCwdResp } from './types.js';

const scheduledDetectCwd = createCwdProbeScheduler(detectCwdOnce);
type DetectCwdOptions = Pick<GitExecOpts, 'repairSafeDirectory'>;
// Read-only callers must never borrow a pending probe that can change global trust.
const scheduledReadOnlyDetectCwd = createCwdProbeScheduler((cwd) => detectCwdOnce(cwd, { repairSafeDirectory: false }));
export function detectCwd(cwd: string, opts?: DetectCwdOptions): Promise<DetectCwdResp> {
  // Automatic snapshots own cancellation. Never lend their abortable probe to
  // an unrelated UI request (or borrow an unabortable pending UI probe).
  if (currentOperationBudget()) return operationWait(detectCwdOnce(cwd, opts));
  return opts?.repairSafeDirectory === false ? scheduledReadOnlyDetectCwd(cwd) : scheduledDetectCwd(cwd);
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

function isUncertainGitProbe(err: unknown): boolean {
  return err instanceof MacGitProbeUncertainError || (err instanceof GitExecError && err.timedOut);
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
}

/** Test-only helper to clear the module-level missing-git negative cache. */
export function resetDetectCwdGitAvailabilityCacheForTests(): void {
  gitAvailabilityGeneration = 0;
  consecutiveGitUnavailableCount = 0;
  gitUnavailableCache = null;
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

async function detectCwdOnce(cwd: string, opts?: DetectCwdOptions): Promise<DetectCwdResp> {
  currentOperationBudget()?.check();
  const pathSnapshot = currentPathEnv();
  const gitAvailableEpochAtStart = getGitAvailableEpoch();
  if (isGitUnavailableCached(performance.now(), pathSnapshot, gitAvailableEpochAtStart)) {
    return makeGitUnavailableResp();
  }
  const probeGeneration = gitAvailabilityGeneration;
  // First miss logs at info; subsequent TTL re-probes while still missing stay silent.
  const spawnEnoentDiagnosticLevel =
    consecutiveGitUnavailableCount > 0 ? 'silent' : 'info';
  const deadline = performance.now() + CWD_PROBE_TIMEOUT_MS;
  const probeGit = async (args: readonly string[], dir?: string) => {
    currentOperationBudget()?.check();
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) {
      throw new GitExecError({
        args, exitCode: null, stdout: '', stderr: 'directory probe deadline exceeded', timedOut: true,
      });
    }
    return gitExec(args, dir, {
      ...opts,
      avoidMacGitInstallPrompt: true,
      timeoutMs,
      deadlineAtMs: deadline,
      spawnEnoentDiagnosticLevel,
    });
  };
  // Git resolves relative metadata paths from the physical process cwd. A
  // symlink spelling can otherwise make an ordinary repo look like a linked
  // worktree.
  let physicalCwd = await realpathWorkingDirectory(cwd).catch((err) => {
    // Keep timeout/pool exhaustion unknown; falling back to a symlink spelling
    // could recreate the false linked-worktree result we are trying to avoid.
    if (err?.code === 'WORKDIR_PROBE_TIMEOUT' || err?.code === 'WORKDIR_PROBE_UNAVAILABLE') throw err;
    if (err?.code === 'ENOENT') return null;
    return cwd;
  });
  if (physicalCwd !== null) {
    cwd = physicalCwd;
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
        return {
          isGitRepo: true,
          isInsideWorktree: path.resolve(cwd, gitDir) !== path.resolve(cwd, commonDir),
          gitInstalled: true,
          supportsRecoveryKeyDiscard: true,
          supportsCheckout: true,
          repoRoot: path.resolve(root),
          ...(branch !== 'HEAD' ? { currentBranch: branch.trim() } : {}),
        };
      }
    } catch (err) {
      if (isUncertainGitProbe(err)) throw err;
      if (isGitSpawnEnoent(err)) {
        // On both Windows and POSIX, libuv surfaces ENOENT with the binary path
        // whether `git` is missing or `cwd` vanished / is a regular file. Confirm
        // `cwd` is still an existing directory before skipping `git --version`.
        currentOperationBudget()?.check();
        const cwdStatus = await confirmExistingDirectory(cwd);
        currentOperationBudget()?.check();
        if (cwdStatus === 'directory') {
          // Developer tools may be installed without changing PATH. Keep their
          // short probe cache instead of applying the missing-binary backoff.
          if (!err.developerToolsUnavailable) {
            recordGitUnavailable(probeGeneration, pathSnapshot, gitAvailableEpochAtStart);
          }
          return makeGitUnavailableResp();
        }
        if (cwdStatus === 'missing-or-not-directory') {
          physicalCwd = null;
        }
      } else if (err instanceof GitExecError && err.exitCode !== null) {
        recordGitAvailable();
      }
      // Preserve the existing partial results and error classification.
    }
  }
  const out: DetectCwdResp = {
    isGitRepo: false,
    isInsideWorktree: false,
    gitInstalled: true,
    supportsRecoveryKeyDiscard: true,
    supportsCheckout: true,
  };
  // 1. git --version 探测安装
  try {
    await probeGit(['--version']);
    recordGitAvailable();
  } catch (err) {
    if (isUncertainGitProbe(err)) throw err;
    if (isGitSpawnEnoent(err)) {
      if (!err.developerToolsUnavailable) {
        recordGitUnavailable(probeGeneration, pathSnapshot, gitAvailableEpochAtStart);
      }
      return makeGitUnavailableResp();
    }
    // 其他失败也视为不可用(极罕见)
    out.gitInstalled = false;
    return out;
  }

  // A missing directory can only answer the cwd-independent installation check.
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
    if (isUncertainGitProbe(err)) throw err;
    out.isGitRepo = false;
  }

  if (!out.isGitRepo) return out;

  // 3. 当前分支
  try {
    const { stdout } = await probeGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
    const branch = stdout.trim();
    if (branch && branch !== 'HEAD') out.currentBranch = branch;
  } catch (err) {
    if (isUncertainGitProbe(err)) throw err;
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
      if (result.status === 'rejected' && isUncertainGitProbe(result.reason)) {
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
    if (isUncertainGitProbe(err)) throw err;
    // 解析失败 → 兜底走托管目录名启发式, 至少识别出 Cindy 自己创建的 worktree
    const normalizedRepoRoot = out.repoRoot?.replace(/\\/g, '/');
    if (normalizedRepoRoot && getManagedWorktreeBasePath(normalizedRepoRoot) != null) {
      out.isInsideWorktree = true;
    }
  }

  return out;
}

