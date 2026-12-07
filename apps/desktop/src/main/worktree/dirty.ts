import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget';
import { createLogger } from '../logger';

const log = createLogger('worktree:dirty');

const UNMERGED_PORCELAIN_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export type WorktreeStatusInspection =
  | { status: 'clean' }
  | { status: 'dirty' }
  | { status: 'unmerged' }
  | { status: 'timed-out' }
  | { status: 'error' };

function isTimedOutOrAbortedError(error: unknown): boolean {
  if (error instanceof SnapshotOperationDeadlineError) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { timedOut?: unknown; aborted?: unknown; name?: unknown };
  return candidate.timedOut === true || candidate.aborted === true || candidate.name === 'AbortError';
}

/**
 * Single-pass read-only `git status --porcelain` inspection distinguishing clean, uncommitted
 * changes, unmerged index conflicts, budget timeouts/cancellations, and Git execution errors.
 * Uses `GIT_OPTIONAL_LOCKS=0` so read-only probes never contend on `.git/index.lock`.
 */
export async function inspectWorktreeStatus(
  worktreePath: string,
  opts?: Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs' | 'signal' | 'repairSafeDirectory'>,
  exec = gitExec,
): Promise<WorktreeStatusInspection> {
  try {
    const { stdout } = await exec(['status', '--porcelain'], worktreePath, {
      ...opts,
      extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
    });
    if (stdout.trim().length === 0) return { status: 'clean' };
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length >= 2 && UNMERGED_PORCELAIN_CODES.has(line.slice(0, 2))) {
        return { status: 'unmerged' };
      }
    }
    return { status: 'dirty' };
  } catch (error) {
    if (isTimedOutOrAbortedError(error)) {
      return { status: 'timed-out' };
    }
    return { status: 'error' };
  }
}

/**
 * Single-pass `git status --porcelain` inspection returning both dirty and unmerged-conflict state.
 * Fails closed to `{ dirty: true, unmerged: false }` if git fails or times out.
 */
export async function inspectWorktreeDirtyState(
  worktreePath: string,
): Promise<{ dirty: boolean; unmerged: boolean }> {
  const inspection = await inspectWorktreeStatus(worktreePath);
  if (inspection.status === 'clean') return { dirty: false, unmerged: false };
  if (inspection.status === 'unmerged') return { dirty: true, unmerged: true };
  return { dirty: true, unmerged: false };
}

/** git status --porcelain 非空 = dirty。git 执行失败时保守视为 dirty（不删）。 */
export async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  return (await inspectWorktreeDirtyState(worktreePath)).dirty;
}

async function hasInitializedSubmodule(
  worktreePath: string,
  indexEnv: Record<string, string>,
): Promise<boolean> {
  const { stdout: gitDirRaw } = await gitExec(
    ['rev-parse', '--path-format=absolute', '--git-dir'],
    worktreePath,
    { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } },
  );
  const gitDir = gitDirRaw.trim();
  if (!gitDir) return true;
  try {
    await fs.lstat(path.join(gitDir, 'modules'));
    // Initialized submodule gitdirs under `<gitdir>/modules` would be deleted by
    // `git worktree remove --force`, including child-only commits and ignored files.
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true;
  }

  const { stdout: stageEntries } = await gitExec(
    ['ls-files', '--stage', '-z'],
    worktreePath,
    { extraEnv: indexEnv, maxBuffer: GIT_LISTING_MAX_BUFFER },
  );
  const worktreeRoot = path.resolve(worktreePath);
  for (const entry of stageEntries.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx < 0) return true;
    const relpath = entry.slice(tabIdx + 1);
    const subPath = path.resolve(worktreeRoot, relpath);
    if (!subPath.startsWith(`${worktreeRoot}${path.sep}`)) return true;
    try {
      const stat = await fs.lstat(subPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
      const children = await fs.readdir(subPath);
      if (children.length > 0) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

/**
 * Check whether a worktree whose initial staged background checkout never completed
 * has any real user modifications, staged additions/edits, untracked files, or
 * initialized submodules.
 *
 * `git worktree add --no-checkout` followed by an aborted or failed background
 * `git checkout HEAD -- .` leaves `.git/index` empty/partial, so plain
 * `git status --porcelain` reports every unchecked-out tracked file as `D ` and
 * partially unpacked HEAD files as `??`. Without mutating the real index:
 *  1. Verify the real index has no staged additions/modifications (`AMCRTU`).
 *  2. Populate a temporary `GIT_INDEX_FILE` from `HEAD` via `git read-tree HEAD`.
 *  3. Reject any initialized submodule (`<gitdir>/modules` or non-empty gitlink dir).
 *  4. Run `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none`
 *     against that temporary index and accept only working-tree-missing tracked files
 *     (` D <path>`).
 * Any modified/untracked/staged/unmerged/submodule entry or git error fails closed (`true`).
 */
export async function isIncompleteCheckoutWorktreeDirty(worktreePath: string): Promise<boolean> {
  let tmpDir: string | null = null;
  try {
    const cached = await gitExec(
      ['diff', '--cached', '--diff-filter=AMCRTU', '--name-only'],
      worktreePath,
      { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } },
    );
    if (cached.stdout.trim().length > 0) return true;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-index-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const indexEnv = {
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_INDEX_FILE: tmpIndex,
    };
    await gitExec(['read-tree', 'HEAD'], worktreePath, { extraEnv: indexEnv });
    if (await hasInitializedSubmodule(worktreePath, indexEnv)) return true;
    const { stdout } = await gitExec(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
      worktreePath,
      { extraEnv: indexEnv, maxBuffer: GIT_LISTING_MAX_BUFFER },
    );
    for (const entry of stdout.split('\0')) {
      if (!entry) continue;
      if (!entry.startsWith(' D ')) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function hasEquivalentFileAtBase(
  baseRepo: string,
  worktreePath: string,
  relpath: string,
): Promise<boolean> {
  const baseRoot = path.resolve(baseRepo);
  const worktreeRoot = path.resolve(worktreePath);
  const basePath = path.resolve(baseRoot, relpath);
  const worktreeFile = path.resolve(worktreeRoot, relpath);
  if (
    !basePath.startsWith(`${baseRoot}${path.sep}`)
    || !worktreeFile.startsWith(`${worktreeRoot}${path.sep}`)
  ) {
    return false;
  }

  try {
    const [baseStat, worktreeStat] = await Promise.all([
      fs.lstat(basePath),
      fs.lstat(worktreeFile),
    ]);
    if (baseStat.isSymbolicLink() || worktreeStat.isSymbolicLink()) {
      if (!baseStat.isSymbolicLink() || !worktreeStat.isSymbolicLink()) return false;
      const [baseTarget, worktreeTarget] = await Promise.all([
        fs.readlink(basePath),
        fs.readlink(worktreeFile),
      ]);
      return baseTarget === worktreeTarget;
    }
    if (!baseStat.isFile() || !worktreeStat.isFile()) return false;
    if (baseStat.size !== worktreeStat.size) return false;
    const [baseContent, worktreeContent] = await Promise.all([
      fs.readFile(basePath),
      fs.readFile(worktreeFile),
    ]);
    return baseContent.equals(worktreeContent);
  } catch {
    return false;
  }
}

/**
 * 列出 worktree 中 Git 忽略、且 base checkout 没有同路径同内容副本的文件。
 *
 * `git status --porcelain` 与非强制 `git worktree remove` 都不会保护 ignored 文件；
 * 预创建补偿回收必须显式探测。worktree include 文件从 base 复制来的未变化 `.env`
 * 仍可安全回收，因为 base 中保留着逐字节等价副本；独有或已变化的 ignored 内容
 * 一律返回给调用方保留整个 worktree。Git/文件读取失败会抛出，由调用方 fail closed。
 */
export async function listNonReproducibleIgnoredFiles(
  baseRepo: string,
  worktreePath: string,
): Promise<string[]> {
  const { stdout } = await gitExec(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
    worktreePath,
    { maxBuffer: GIT_LISTING_MAX_BUFFER },
  );
  const ignored = stdout.split('\0').filter(Boolean);
  const nonReproducible: string[] = [];
  for (const relpath of ignored) {
    if (!(await hasEquivalentFileAtBase(baseRepo, worktreePath, relpath))) {
      nonReproducible.push(relpath);
    }
  }
  return nonReproducible;
}

/**
 * 会话快照 ref 命名（P1）：脏 worktree 回收前的内容快照存放点。
 *
 * 命名空间 ref 按会话隔离、不会冲突；stash-form commit 本身可以直接
 * `git stash apply <sha>` 恢复。转存成功后仍保留原 stash 条目作为冗余备份：
 * 自动 drop 需要按 stash reflog index 操作，进程外 stash 竞争下存在误删风险。
 *
 * 同一会话多次快照只保留最新一份（update-ref 覆盖）。
 */
export function snapshotRefForSession(sessionId: string): string {
  return `refs/xdt/snapshots/${sessionId}`;
}

function consumedSnapshotRefForSession(sessionId: string): string {
  return `refs/xdt/snapshots-consumed/${sessionId}`;
}

interface SnapshotProbeOptions {
  runGit?: typeof gitExec;
  /** Preserve probe failures and disable automatic Git trust changes. */
  strict?: boolean;
}

/** 读取会话快照 commit sha；无快照返回 null。repoPath 传 baseRepo 或 worktree 均可（refs 共享）。 */
export async function getSnapshotSha(
  repoPath: string,
  sessionId: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  return readSnapshotRef(repoPath, snapshotRefForSession(sessionId), options);
}

async function readSnapshotRef(
  repoPath: string,
  ref: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  try {
    const { stdout } = await (options?.runGit ?? gitExec)(
      ['rev-parse', '--verify', '--quiet', ref],
      repoPath,
      options?.strict ? { repairSafeDirectory: false } : undefined,
    );
    return stdout.trim() || null;
  } catch (error) {
    // A quiet lookup of a missing ref exits 1 without output. Other failures
    // leave the snapshot state unknown.
    if (!options?.strict || (
      error instanceof GitExecError && error.exitCode === 1
      && !error.stdout.trim() && !error.stderr.trim()
      && !error.timedOut && !error.aborted && !error.cleanupUnconfirmed
    )) return null;
    throw error;
  }
}

/** 读取尚未恢复过的会话快照；残留但已消费的 ref 不得再次 apply。 */
export async function getRestorableSnapshotSha(
  repoPath: string,
  sessionId: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  const sha = await getSnapshotSha(repoPath, sessionId, options);
  if (!sha) return null;
  const consumedSha = await readSnapshotRef(repoPath, consumedSnapshotRefForSession(sessionId), options);
  return consumedSha === sha ? null : sha;
}

/**
 * 删除会话快照 ref（best-effort，ref 不存在 / git 失败都静默）。
 *
 * 快照 ref 的语义是「该会话**最近一次**回收时的脏内容」，两处必须主动清：
 * 1. clean 回收：本轮没有脏内容，上一轮回收留下的旧 ref 已过期——不清的话
 *    恢复流程会把早已 commit / 丢弃过的旧改动重新 apply 回来；
 * 2. dirty 回收但转存失败：新内容留在 stash 栈，旧 ref 同样过期。
 */
export async function clearSnapshotRef(repoPath: string, sessionId: string): Promise<void> {
  try {
    await gitExec(['update-ref', '-d', snapshotRefForSession(sessionId)], repoPath);
    log.info(`[dirty] cleared stale snapshot ref for session ${sessionId}`);
  } catch {
    // ref 本就不存在（最常见）或 git 不可用——两种情况都无需处理
  }
}

// 快照转存涉及共享 stash 栈。用模块级 promise 链把本进程内的 auto-stash 全程
// 串行化（操作低频，全局单锁足够）；进程外的手工 git stash 竞争通过“不自动
// drop stash 条目”规避 index 漂移误删。
let stashOpChain: Promise<void> = Promise.resolve();

function withStashLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = stashOpChain.then(fn, fn);
  stashOpChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** `git stash list` 解析为 [{sha, subject}]。 */
async function listStashEntries(
  worktreePath: string,
  options?: SnapshotProbeOptions,
): Promise<Array<{ sha: string; subject: string }>> {
  const { stdout } = await (options?.runGit ?? gitExec)(
    ['stash', 'list', '--format=%H%x09%gs'],
    worktreePath,
    options?.strict ? { repairSafeDirectory: false } : undefined,
  );
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split('\t');
      return { sha: (sha ?? '').trim(), subject: rest.join('\t') };
    });
}

export async function getAutoStashSha(
  repoPath: string,
  sessionId: string,
  worktreeName?: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  try {
    const entries = await listStashEntries(repoPath, options);
    if (worktreeName) {
      const marker = `xdt-auto-stash: session ${sessionId} worktree=${worktreeName}`;
      return entries.find((e) => e.subject.endsWith(marker))?.sha ?? null;
    }
    const marker = `xdt-auto-stash: session ${sessionId} worktree=`;
    return entries.find((e) => e.subject.includes(marker))?.sha ?? null;
  } catch (err) {
    if (options?.strict) throw err;
    log.warn(
      `[dirty] stash fallback lookup failed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function getRestorableAutoStashSha(
  repoPath: string,
  sessionId: string,
  worktreeName?: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  const sha = await getAutoStashSha(repoPath, sessionId, worktreeName, options);
  if (!sha) return null;
  const consumedSha = await readSnapshotRef(repoPath, consumedSnapshotRefForSession(sessionId), options);
  return consumedSha === sha ? null : sha;
}

export async function markSnapshotConsumed(
  repoPath: string,
  sessionId: string,
  sha: string,
): Promise<void> {
  try {
    await gitExec(['update-ref', consumedSnapshotRefForSession(sessionId), sha], repoPath);
  } catch (err) {
    log.warn(
      `[dirty] failed to mark snapshot consumed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function clearConsumedSnapshotRef(repoPath: string, sessionId: string): Promise<void> {
  try {
    await gitExec(['update-ref', '-d', consumedSnapshotRefForSession(sessionId)], repoPath);
  } catch {
    // best effort
  }
}

/**
 * 对 dirty worktree 执行内容快照，成功后 worktree 变为 clean 状态，返回 true。
 * 失败（无改动、git 错误、快照后仍 dirty 等）返回 false，调用方应保留 worktree 不删除。
 *
 * 实现：`git stash push -u` 生成 stash-form commit（含 untracked）并清空工作树，
 * 随后把该 commit 转存到 `refs/xdt/snapshots/<sessionId>`。stash 条目保留在
 * stash 栈（`git stash list | grep xdt-auto-stash` 可找回）作为冗余备份；
 * 判定标准是「工作树已 clean 且内容已持久化在某处」。
 *
 * 恢复：`git stash apply <snapshot-sha>`（stash-form commit 不依赖 stash 栈也能 apply）。
 */
export async function autoStashDirtyWorktree(
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  // 全程持锁:进程内并发的多路回收不允许穿插操作同一 stash 栈
  return withStashLock(() => autoStashDirtyWorktreeLocked(worktreePath, sessionId));
}

async function autoStashDirtyWorktreeLocked(
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  const worktreeName = path.basename(worktreePath);
  const stashMarker = `xdt-auto-stash: session ${sessionId} worktree=${worktreeName}`;
  // 每轮加唯一标记，同时保留稳定 marker 作为恢复兜底的 suffix。
  // `git stash push` 在 dirty submodule 等场景可能成功退出却不创建新条目；
  // 唯一 message 确保后续只会定位/回放本轮真正创建的 stash，不会误用旧条目。
  const stashMsg = `xdt-auto-stash op=${randomUUID()}: ${stashMarker}`;
  try {
    // --include-untracked: 把 untracked 文件也 stash 进去，避免遗漏 agent 新建的文件
    await gitExec(
      ['stash', 'push', '--include-untracked', '-m', stashMsg],
      worktreePath,
    );
    // stash 后再检查是否真的 clean 了（edge case: submodule dirty 等 stash 不覆盖的场景）
    if (await isWorktreeDirty(worktreePath)) {
      await reapplyCreatedAutoStash(worktreePath, sessionId, stashMsg);
      log.warn(`[dirty] worktree at ${worktreePath} still dirty after stash, preserving`);
      return false;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no local changes to save/i.test(msg)) {
      log.info(`[dirty] no stashable changes in ${worktreePath}, preserving`);
    } else {
      log.warn(`[dirty] auto-stash failed for ${worktreePath}:`, msg);
    }
    return false;
  }

  // 内容已进 stash 栈、工作树已 clean；只有 ref 转存成功才允许继续删除。
  // 转存失败时返回 false，并先把 auto-stash apply 回调用方将保留的 worktree。
  const transferred = await moveStashEntryToSnapshotRef(worktreePath, sessionId, stashMsg);
  if (!transferred) {
    // stash push 已清空工作树；转存失败时必须把内容重新放回保留目录。
    await reapplyCreatedAutoStash(worktreePath, sessionId, stashMsg);
  }
  return transferred;
}

async function reapplyCreatedAutoStash(
  worktreePath: string,
  sessionId: string,
  stashMsg: string,
): Promise<void> {
  let sha: string | undefined;
  try {
    const entries = await listStashEntries(worktreePath);
    sha = entries.find((entry) => entry.subject.endsWith(stashMsg))?.sha;
  } catch (err) {
    log.warn(
      `[dirty] created auto-stash lookup failed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!sha) {
    log.info(
      `[dirty] this auto-stash invocation created no recoverable entry for session ${sessionId}; preserving without reapply`,
    );
    return;
  }
  try {
    await gitExec(['stash', 'apply', sha], worktreePath);
    await markSnapshotConsumed(worktreePath, sessionId, sha);
  } catch (err) {
    log.warn(
      `[dirty] partial auto-stash reapply failed for session ${sessionId} (${sha.slice(0, 12)}):`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * 回收在 auto-stash 成功后被状态守卫取消时，把内容恢复到仍保留的 worktree。
 * apply 成功后清掉 snapshot ref，并标记冗余 stash 已消费，避免重复提示同一份快照。
 */
export async function restoreAutoStashToPreservedWorktree(
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  return withStashLock(async () => {
    const snapshotSha = await getSnapshotSha(worktreePath, sessionId);
    const sha = snapshotSha ?? (
      await getAutoStashSha(worktreePath, sessionId, path.basename(worktreePath))
    );
    if (!sha) {
      log.warn(`[dirty] preserved worktree snapshot not found for session ${sessionId}`);
      return false;
    }
    try {
      await gitExec(['stash', 'apply', sha], worktreePath);
      if (snapshotSha) {
        await clearSnapshotRef(worktreePath, sessionId);
      }
      await markSnapshotConsumed(worktreePath, sessionId, sha);
      return true;
    } catch (err) {
      log.warn(
        `[dirty] preserved worktree snapshot reapply failed for session ${sessionId} (${sha.slice(0, 12)}):`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  });
}

/**
 * 把刚 push 的 stash 条目转存到会话快照 ref。按 message 精确定位自己的条目拿 sha；
 * 不自动 drop stash 条目，因为 `stash@{n}` 是共享 reflog index，进程外 stash 操作
 * 可能在 list 与 drop 之间改变 index，误删别人的条目。
 *
 * 转存失败（定位不到 / update-ref 失败）时本轮内容留在 stash 栈，同时**清掉
 * 上一轮遗留的旧快照 ref**——否则恢复流程会 apply 过期内容。转存成功后 ref
 * 已指向本轮内容，stash 条目残留只是冗余备份。
 */
async function moveStashEntryToSnapshotRef(
  worktreePath: string,
  sessionId: string,
  stashMsg: string,
): Promise<boolean> {
  const ref = snapshotRefForSession(sessionId);

  // 1. 按 message 定位自己的条目,拿 stash-form commit 的 sha。
  //    必须 endsWith 精确匹配(与 getAutoStashSha 一致):includes 会让
  //    `worktree=wt1` 误命中栈里更新的 `worktree=wt1-extra` 条目,把别的
  //    worktree 的 sha 写进本会话快照 ref(review 反馈:快照串号)。
  let sha: string | undefined;
  let listFailed = false;
  try {
    const entries = await listStashEntries(worktreePath);
    sha = entries.find((e) => e.subject.endsWith(stashMsg))?.sha;
  } catch (err) {
    listFailed = true;
    log.warn(
      `[dirty] stash list failed for session ${sessionId}; entry left in stash list:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!sha) {
    if (!listFailed) {
      log.warn(`[dirty] stash entry not found for snapshot transfer (session ${sessionId}); left in stash list`);
    }
    await clearSnapshotRef(worktreePath, sessionId);
    return false;
  }

  // 2. 写快照 ref;失败则本轮内容只在 stash 栈,旧 ref 已过期 → 清掉
  try {
    await gitExec(['update-ref', ref, sha], worktreePath);
    await clearConsumedSnapshotRef(worktreePath, sessionId);
  } catch (err) {
    log.warn(
      `[dirty] update-ref failed for session ${sessionId}; entry left in stash list:`,
      err instanceof Error ? err.message : String(err),
    );
    await clearSnapshotRef(worktreePath, sessionId);
    return false;
  }

  log.info(
    `[dirty] snapshotted dirty worktree at ${worktreePath} → ${ref} (${sha.slice(0, 12)}). ` +
    `Recover with: git stash apply ${sha.slice(0, 12)}`,
  );
  return true;
}
