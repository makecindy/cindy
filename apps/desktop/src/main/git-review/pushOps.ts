import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { GitRunError, gitChildEnv, runGit } from './gitRunner.js';
import { parseMergeTreeConflictFiles } from '../worktree/branchSync.js';
import { isSafeAutomaticRebase } from '../worktree/rebaseSafety.js';
import type { ReviewPushConfirmForce, ReviewScope, ReviewStatus } from './types.js';

const GIT_WRITE_MAX_STDOUT_BYTES = 4 * 1024 * 1024;

interface PushTarget {
  remote: string;
  remoteBranch: string;
  remoteRef: string;
  trackingRef: string;
  upstream: string | null;
  hasUpstream: boolean;
}

export type GitReviewPushOperation =
  | {
      kind: 'pushed';
      remote: string;
      remoteRef: string;
      stdout: string;
      stderr: string;
      syncedBeforePush?: boolean;
    }
  | {
      kind: 'needs-force';
      remote: string;
      remoteRef: string;
      remoteOid: string;
      ahead: number;
      behind: number;
      upstream: string | null;
      stderr: string;
      branch?: string;
      canSyncCleanly?: boolean;
      conflictFiles?: string[];
      dirty?: boolean;
    };

export type GitReviewPushErrorKind = 'lease-expired' | 'no-remote' | 'generic';

export class GitReviewPushError extends Error {
  readonly stderr?: string;
  readonly kind: GitReviewPushErrorKind;

  constructor(message: string, stderr?: string, kind: GitReviewPushErrorKind = 'generic') {
    super(message);
    this.name = 'GitReviewPushError';
    this.stderr = stderr;
    this.kind = kind;
  }
}

function assertCanPush(scope: ReviewScope, status: ReviewStatus): { repoRoot: string; branch: string } {
  if (scope.disabledReason || !scope.repoRoot) {
    throw new GitReviewPushError(scope.disabledMessage ?? 'git review is unavailable');
  }
  if (status.writeDisabledReasons.length > 0) {
    throw new GitReviewPushError(`git push is disabled: ${status.writeDisabledReasons.join(', ')}`);
  }
  if (!scope.branch) throw new GitReviewPushError('current git branch is unavailable');
  return { repoRoot: scope.repoRoot, branch: scope.branch };
}

async function readConfigValue(repoRoot: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['config', '--get', key], { cwd: repoRoot });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function listRemotes(repoRoot: string): Promise<string[]> {
  const { stdout } = await runGit(['remote'], { cwd: repoRoot });
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function parseUpstream(upstream: string): { remote: string; remoteBranch: string } {
  const slash = upstream.indexOf('/');
  if (slash <= 0 || slash === upstream.length - 1) {
    throw new GitReviewPushError(`unsupported upstream ref: ${upstream}`);
  }
  return {
    remote: upstream.slice(0, slash),
    remoteBranch: upstream.slice(slash + 1),
  };
}

function parseMergeBranch(mergeRef: string): string {
  return mergeRef.startsWith('refs/heads/') ? mergeRef.slice('refs/heads/'.length) : mergeRef;
}

async function readConfiguredUpstream(repoRoot: string, branch: string): Promise<{ remote: string; remoteBranch: string } | null> {
  const [remote, mergeRef] = await Promise.all([
    readConfigValue(repoRoot, `branch.${branch}.remote`),
    readConfigValue(repoRoot, `branch.${branch}.merge`),
  ]);
  const remoteBranch = mergeRef ? parseMergeBranch(mergeRef) : null;
  if (!remote || !remoteBranch) return null;
  return { remote, remoteBranch };
}

function parseUpstreamByRemotePrefix(upstream: string, remotes: readonly string[]): { remote: string; remoteBranch: string } | null {
  for (const remote of [...remotes].sort((a, b) => b.length - a.length)) {
    if (remote === '.') continue;
    const prefix = `${remote}/`;
    if (upstream.startsWith(prefix) && upstream.length > prefix.length) {
      return {
        remote,
        remoteBranch: upstream.slice(prefix.length),
      };
    }
  }
  return null;
}

function assertPushableRemote(remote: string): void {
  if (remote === '.') {
    throw new GitReviewPushError(
      'local upstream branches are not supported for review push; configure a remote upstream',
      undefined,
      'no-remote',
    );
  }
}

function targetFor(remote: string, remoteBranch: string, upstream: string | null, hasUpstream: boolean): PushTarget {
  assertPushableRemote(remote);
  return {
    remote,
    remoteBranch,
    remoteRef: `refs/heads/${remoteBranch}`,
    trackingRef: `refs/remotes/${remote}/${remoteBranch}`,
    upstream,
    hasUpstream,
  };
}

async function resolveFirstPushRemote(repoRoot: string, branch: string): Promise<string> {
  const explicit =
    await readConfigValue(repoRoot, `branch.${branch}.pushRemote`) ??
    await readConfigValue(repoRoot, 'remote.pushDefault');
  const remotes = await listRemotes(repoRoot);
  if (explicit) {
    if (!remotes.includes(explicit)) {
      throw new GitReviewPushError(`git remote ${explicit} is not configured`, undefined, 'no-remote');
    }
    return explicit;
  }

  if (remotes.length === 0) throw new GitReviewPushError('no git remote is configured', undefined, 'no-remote');
  if (!remotes.includes('origin')) {
    throw new GitReviewPushError('push remote origin is not configured', undefined, 'no-remote');
  }
  return 'origin';
}

async function resolvePushTarget(repoRoot: string, branch: string, upstream: string | null): Promise<PushTarget> {
  if (upstream) {
    const parsed =
      await readConfiguredUpstream(repoRoot, branch) ??
      parseUpstreamByRemotePrefix(upstream, await listRemotes(repoRoot)) ??
      parseUpstream(upstream);
    return targetFor(parsed.remote, parsed.remoteBranch, upstream, true);
  }
  const remote = await resolveFirstPushRemote(repoRoot, branch);
  return targetFor(remote, branch, null, false);
}

async function readTrackingOid(
  repoRoot: string,
  target: PushTarget,
  errorKind: GitReviewPushErrorKind = 'generic',
): Promise<string> {
  try {
    const { stdout } = await runGit(['rev-parse', '--verify', `${target.trackingRef}^{commit}`], {
      cwd: repoRoot,
    });
    return stdout.trim();
  } catch (err) {
    if (err instanceof GitRunError) {
      throw new GitReviewPushError(
        `remote tracking ref is unavailable for ${target.remoteRef}; update it in terminal and retry`,
        err.stderr,
        errorKind,
      );
    }
    throw err;
  }
}

function rebaseEntries(gitDir: string) {
  return (['merge', 'apply'] as const).flatMap(backend => {
    const dir = path.join(gitDir, 'rebase-' + backend);
    const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    return stat ? [{ backend, dir, stat }] : [];
  });
}

export function interruptedRebaseState(error: unknown, gitDir: string) {
  if (!(error instanceof GitRunError) || error.exitCode !== 1 || error.signal) return;
  const entries = rebaseEntries(gitDir);
  if (entries.length === 1 && entries[0]?.stat.isDirectory() && entries[0].stat.ino) return entries[0];
}

export const REBASE_REFLOG_ARGS = ['log', '-g', '-1', '--no-show-signature', '--format=%gs', 'HEAD', '--'] as const;

export function matchesRebaseReflogAction(subject: string, action: string): boolean {
  return subject.startsWith(action + ' (') || subject.startsWith(action + ': ');
}

export function hasRebaseReflogAction(repoRoot: string, action: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', ...REBASE_REFLOG_ARGS], {
      cwd: repoRoot, env: gitChildEnv(), timeout: 5000, windowsHide: true,
    }, (error, stdout) => resolve(!error && matchesRebaseReflogAction(stdout, action)));
  });
}

// A failed signed pick is rescheduled without an unmerged index or stopped-sha.
export function signedRebasePick(dir: string, backend: string): string | undefined {
  if (!lstatSync(path.join(dir, 'gpg_sign_opt'), { throwIfNoEntry: false })?.isFile()) return;
  const file = path.join(dir, backend === 'merge' ? 'done' : 'original-commit');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return;
    const tail = Buffer.alloc(8192);
    const count = readSync(fd, tail, 0, tail.length, Math.max(0, stat.size - tail.length));
    const text = tail.toString('utf8', 0, count).trimEnd();
    const oid = backend === 'merge' ? /(?:^|\n)pick ([0-9a-f]+) [^\n]*$/.exec(text)?.[1] : text;
    return oid && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ? oid : undefined;
  } finally {
    closeSync(fd);
  }
}

function hasSignedRebasePick(repoRoot: string, dir: string, backend: string): Promise<boolean> {
  const oid = signedRebasePick(dir, backend);
  if (!oid) return Promise.resolve(false);
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', 'rev-parse', '--verify', 'REBASE_HEAD'], {
      cwd: repoRoot, env: gitChildEnv(), timeout: 5000, windowsHide: true,
    }, (error, stdout) => resolve(!error && stdout.trimEnd() === oid));
  });
}

function hasUnmergedIndex(repoRoot: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
      'diff-files', '--no-ext-diff', '--quiet', '--diff-filter=U', '--'], {
      cwd: repoRoot, env: gitChildEnv(), timeout: 5000, windowsHide: true,
    }, error => resolve(error?.code === 1 && !error.signal && !error.killed));
  });
}

function isNonFastForwardRejection(err: GitRunError): boolean {
  const output = `${err.stdout}\n${err.stderr}`;
  return /non-fast-forward|fetch first|rejected.*\(fetch first\)|rejected.*\(non-fast-forward\)/i.test(output);
}

function isForceLeaseRejection(err: GitRunError): boolean {
  const output = `${err.stdout}\n${err.stderr}`;
  return /stale info|rejected.*\(stale info\)/i.test(output);
}

async function preflightMergeTreeForPush(
  repoRoot: string,
  localRef: string,
  trackingRef: string,
): Promise<{ conflict: boolean; conflictFiles: string[] }> {
  try {
    await runGit(
      ['merge-tree', '--write-tree', '--name-only', '--no-messages', localRef, trackingRef],
      { cwd: repoRoot, timeoutMs: 10_000 },
    );
    return { conflict: false, conflictFiles: [] };
  } catch (err) {
    if (err instanceof GitRunError && err.exitCode === 1) {
      return { conflict: true, conflictFiles: parseMergeTreeConflictFiles(err.stdout) };
    }
    return { conflict: true, conflictFiles: [] };
  }
}

async function safeRebaseForPush(repoRoot: string, localRef: string, trackingRef: string): Promise<boolean> {
  return isSafeAutomaticRebase(repoRoot, localRef, trackingRef, async (...args) =>
    (await runGit(args, { cwd: repoRoot, timeoutMs: 10_000 })).stdout,
  );
}

async function fetchTrackingBranchForPush(
  repoRoot: string,
  target: PushTarget,
): Promise<boolean> {
  try {
    await runGit(
      [
        'fetch',
        '--no-tags',
        '--recurse-submodules=no',
        '--',
        target.remote,
        `+refs/heads/${target.remoteBranch}:${target.trackingRef}`,
      ],
      { cwd: repoRoot, timeoutMs: 60_000, maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES },
    );
    return true;
  } catch {
    return false;
  }
}

async function readAheadBehindForPush(
  repoRoot: string,
  localRef: string,
  trackingRef: string,
  fallback: { ahead: number; behind: number },
): Promise<{ ahead: number; behind: number }> {
  try {
    const { stdout } = await runGit(
      ['rev-list', '--left-right', '--count', `${localRef}...${trackingRef}`],
      { cwd: repoRoot, timeoutMs: 5_000 },
    );
    const [aheadRaw, behindRaw] = stdout.trim().split(/\s+/).map(Number);
    if (Number.isFinite(aheadRaw) && Number.isFinite(behindRaw)) {
      return { ahead: aheadRaw, behind: behindRaw };
    }
  } catch {
  }
  return fallback;
}

async function needsForceResult(
  repoRoot: string,
  branch: string,
  status: ReviewStatus,
  target: PushTarget,
  stderr = '',
  opts?: { refreshRemote?: boolean },
): Promise<GitReviewPushOperation> {
  if (opts?.refreshRemote) {
    await fetchTrackingBranchForPush(repoRoot, target);
  }
  const remoteOid = await readTrackingOid(repoRoot, target);
  const localRef = `refs/heads/${branch}`;
  const [counts, preflight, safeRebase] = await Promise.all([
    readAheadBehindForPush(repoRoot, localRef, target.trackingRef, status.scope.aheadBehind),
    preflightMergeTreeForPush(repoRoot, localRef, target.trackingRef),
    safeRebaseForPush(repoRoot, localRef, target.trackingRef),
  ]);
  const dirty = status.dirty;
  const canSyncCleanly = !dirty && status.inProgress.length === 0 && !preflight.conflict && safeRebase;
  return {
    kind: 'needs-force',
    remote: target.remote,
    remoteRef: target.remoteRef,
    remoteOid,
    ahead: counts.ahead,
    behind: Math.max(counts.behind, 1),
    upstream: target.upstream,
    stderr,
    branch,
    canSyncCleanly,
    dirty,
    ...(preflight.conflictFiles.length > 0 ? { conflictFiles: preflight.conflictFiles } : {}),
  };
}

async function pushNormally(
  repoRoot: string,
  branch: string,
  status: ReviewStatus,
  target: PushTarget,
  syncedBeforePush = false,
): Promise<GitReviewPushOperation> {
  const localRef = `refs/heads/${branch}`;
  const refspec = `${localRef}:${target.remoteRef}`;
  const args = target.hasUpstream
    ? ['push', '--porcelain', '--no-follow-tags', target.remote, refspec]
    : ['push', '--porcelain', '--no-follow-tags', '--set-upstream', target.remote, refspec];
  try {
    const result = await runGit(args, { cwd: repoRoot, timeoutMs: 120_000, maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES, settleAfterExit: true });
    return {
      kind: 'pushed',
      remote: target.remote,
      remoteRef: target.remoteRef,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(syncedBeforePush ? { syncedBeforePush: true } : {}),
    };
  } catch (err) {
    if (err instanceof GitRunError && isNonFastForwardRejection(err)) {
      return needsForceResult(repoRoot, branch, status, target, err.stderr || err.stdout, {
        refreshRemote: true,
      });
    }
    if (err instanceof GitRunError) throw new GitReviewPushError(err.stderr || err.message, err.stderr);
    throw err;
  }
}

async function syncAndPush(
  repoRoot: string,
  branch: string,
  status: ReviewStatus,
  target: PushTarget,
): Promise<GitReviewPushOperation> {
  if (status.dirty || status.inProgress.length > 0) {
    return needsForceResult(repoRoot, branch, status, target);
  }
  const fetched = await fetchTrackingBranchForPush(repoRoot, target);
  if (!fetched) {
    throw new GitReviewPushError(`failed to fetch ${target.remote}/${target.remoteBranch} before push`);
  }
  const localRef = `refs/heads/${branch}`;
  const counts = await readAheadBehindForPush(
    repoRoot,
    localRef,
    target.trackingRef,
    status.scope.aheadBehind,
  );
  if (counts.behind > 0) {
    const preflight = await preflightMergeTreeForPush(repoRoot, localRef, target.trackingRef);
    if (preflight.conflict || !(await safeRebaseForPush(repoRoot, localRef, target.trackingRef))) {
      return needsForceResult(repoRoot, branch, status, target);
    }
    const gitDir = (await runGit(['rev-parse', '--absolute-git-dir'], { cwd: repoRoot })).stdout.replace(/\r?\n$/, '');
    if (rebaseEntries(gitDir).length) return needsForceResult(repoRoot, branch, status, target);
    const reflogAction = 'cindy-push-rebase-' + randomUUID();
    try {
      await runGit(['rebase', '--no-autostash', target.trackingRef], {
        cwd: repoRoot,
        timeoutMs: 120_000,
        maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES,
        settleAfterExit: true,
        extraEnv: { GIT_REFLOG_ACTION: reflogAction },
      });
    } catch (error) {
      const state = interruptedRebaseState(error, gitDir);
      if (state && (await hasUnmergedIndex(repoRoot) || await hasRebaseReflogAction(repoRoot, reflogAction)
        || await hasSignedRebasePick(repoRoot, state.dir, state.backend))) {
        const current = interruptedRebaseState(error, gitDir);
        if (current?.dir === state.dir && current.stat.ino === state.stat.ino && current.stat.dev === state.stat.dev
          && current.stat.ctimeNs === state.stat.ctimeNs) {
          await runGit(['rebase', '--abort'], { cwd: repoRoot, timeoutMs: 15_000 }).catch(() => {});
        }
      }
      const fallback = await needsForceResult(repoRoot, branch, status, target);
      if (fallback.kind === 'needs-force') {
        return { ...fallback, canSyncCleanly: false };
      }
      return fallback;
    }
  }
  return pushNormally(repoRoot, branch, status, target, true);
}

async function pushWithLease(
  repoRoot: string,
  branch: string,
  target: PushTarget,
  confirmForce: ReviewPushConfirmForce,
): Promise<GitReviewPushOperation> {
  if (confirmForce.remoteRef !== target.remoteRef) {
    throw new GitReviewPushError('remote ref changed; refresh and confirm again', undefined, 'lease-expired');
  }
  const currentTrackingOid = await readTrackingOid(repoRoot, target, 'lease-expired');
  if (currentTrackingOid !== confirmForce.expectedOid) {
    throw new GitReviewPushError('remote tracking ref changed; refresh and confirm again', undefined, 'lease-expired');
  }

  const localRef = `refs/heads/${branch}`;
  try {
    const result = await runGit([
      'push',
      '--porcelain',
      '--no-follow-tags',
      `--force-with-lease=${target.remoteRef}:${confirmForce.expectedOid}`,
      target.remote,
      `${localRef}:${target.remoteRef}`,
    ], { cwd: repoRoot, timeoutMs: 120_000, maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES, settleAfterExit: true });
    return {
      kind: 'pushed',
      remote: target.remote,
      remoteRef: target.remoteRef,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (err) {
    if (err instanceof GitRunError) {
      if (isForceLeaseRejection(err)) {
        throw new GitReviewPushError('remote changed after confirmation; refresh and retry', err.stderr || err.stdout, 'lease-expired');
      }
      throw new GitReviewPushError(err.stderr || err.message, err.stderr);
    }
    throw err;
  }
}

export async function pushBranch(
  scope: ReviewScope,
  status: ReviewStatus,
  confirmForce?: ReviewPushConfirmForce,
  options?: { syncBeforePush?: boolean },
): Promise<GitReviewPushOperation> {
  const { repoRoot, branch } = assertCanPush(scope, status);
  const target = await resolvePushTarget(repoRoot, branch, status.scope.aheadBehind.upstream);

  if (confirmForce) {
    if (status.scope.aheadBehind.ahead === 0) {
      throw new GitReviewPushError('local branch has no new commits to push; pushing would rewind the remote');
    }
    return pushWithLease(repoRoot, branch, target, confirmForce);
  }
  if (options?.syncBeforePush) {
    if (status.scope.aheadBehind.ahead === 0) {
      throw new GitReviewPushError('local branch has no new commits to push; pushing would rewind the remote');
    }
    return syncAndPush(repoRoot, branch, status, target);
  }
  if (status.scope.aheadBehind.behind > 0) {
    if (status.scope.aheadBehind.ahead === 0) {
      throw new GitReviewPushError('local branch has no new commits to push; pushing would rewind the remote');
    }
    return needsForceResult(repoRoot, branch, status, target);
  }
  return pushNormally(repoRoot, branch, status, target);
}
