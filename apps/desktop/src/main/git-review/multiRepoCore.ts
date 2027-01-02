import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promises as fs, type BigIntStats, type Dirent } from 'node:fs';
import path from 'node:path';

import {
  isReviewSensitiveCredentialPath,
  isReviewSensitiveCredentialPathWithinRoot,
} from '@cindy/maker-core';

import { throwIpcError } from '../utils/ipcValidate.js';
import { isPathInside } from './fsPathGuard.js';
import { gitChildEnv, GitRunError, type GitRunOptions, type GitRunResult, type runGit } from './gitRunner.js';
import {
  assertNoSelectedRepoPath,
  hasSelectedRepoPath,
  INELIGIBLE_REVIEW_REPOS_RESULT,
  isSafeReviewRepoPath,
  parseOptionalRepoPath,
  REVIEW_REPO_MAX_DEPTH,
  REVIEW_REPO_SKIPPED_DIR_NAMES,
} from './multiRepoPath.js';
import {
  withSessionReviewWorkspace,
  type ScopeResolverDeps,
  type SessionReviewRow,
} from './scopeResolverCore.js';
import { probeSvnWorkingCopy } from './svnReader.js';
import type {
  ReviewActiveAutoRepo,
  ReviewRepoEntry,
  ReviewReposResult,
  ReviewReposTruncatedReason,
} from './types.js';

export {
  assertNoSelectedRepoPath,
  hasSelectedRepoPath,
  INELIGIBLE_REVIEW_REPOS_RESULT,
  isSafeReviewRepoPath,
  parseOptionalRepoPath,
  REVIEW_REPO_MAX_DEPTH,
};

export const REVIEW_REPO_MAX_COUNT = 40;
export const REVIEW_REPO_MAX_VISITED_DIRS = 400;
export const REVIEW_REPO_SCAN_TIMEOUT_MS = 2_000;
export const REVIEW_REPO_PROBE_CONCURRENCY = 4;

const PER_REPO_GIT_TIMEOUT_MS = 500;
const VALIDATE_GIT_TIMEOUT_MS = 5_000;

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isGitUnavailable(err: unknown): boolean {
  return err instanceof GitRunError && (
    err.exitCode === 127 ||
    (err.exitCode === null && (err.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT')
  );
}

function isGitTimeoutError(err: unknown): boolean {
  if (err instanceof GitRunError) {
    return err.timeoutMs !== undefined || err.aborted === true;
  }
  return (err as { code?: unknown } | null)?.code === 'ETIMEDOUT';
}

function isNotGitRepoError(err: unknown): boolean {
  return (
    err instanceof GitRunError &&
    !isGitTimeoutError(err) &&
    err.exitCode === 128 &&
    /(?:not a git repository|invalid gitfile format|must be run in a work tree)/i.test(err.stderr)
  );
}

async function probeRepoRoot(
  dir: string,
  git: typeof runGit,
  timeoutMs: number,
): Promise<{
  repoRoot: string | null;
  gitUnavailable: boolean;
  timedOut: boolean;
  failed: boolean;
}> {
  try {
    const { stdout } = await git(['rev-parse', '--show-toplevel'], {
      cwd: dir,
      readOnly: true,
      timeoutMs,
    });
    const root = stdout.trim();
    if (!root) return { repoRoot: null, gitUnavailable: false, timedOut: false, failed: false };
    const real = await fs.realpath(root).catch(() => path.resolve(root));
    return { repoRoot: real, gitUnavailable: false, timedOut: false, failed: false };
  } catch (err) {
    const gitUnavailable = isGitUnavailable(err);
    const timedOut = isGitTimeoutError(err);
    const failed = !gitUnavailable && !timedOut && !isNotGitRepoError(err);
    return {
      repoRoot: null,
      gitUnavailable,
      timedOut,
      failed,
    };
  }
}

type RepoRootVerifyStatus = 'verified' | 'not-repo' | 'timed-out' | 'io-error';

async function verifyGitRepoRoot(
  candidateReal: string,
  git: typeof runGit,
  timeoutMs: number,
): Promise<RepoRootVerifyStatus> {
  let dotGitStat: BigIntStats;
  try {
    dotGitStat = await fs.lstat(path.join(candidateReal, '.git'), { bigint: true });
  } catch (err) {
    return isMissingPathError(err) ? 'not-repo' : 'io-error';
  }
  if (dotGitStat.isSymbolicLink()) return 'not-repo';
  if (!dotGitStat.isDirectory() && !dotGitStat.isFile()) return 'not-repo';
  const probe = await probeRepoRoot(candidateReal, git, timeoutMs);
  if (probe.timedOut) return 'timed-out';
  if (probe.failed) return 'io-error';
  return probe.repoRoot === candidateReal ? 'verified' : 'not-repo';
}

function formatActiveAutoRepoName(repoRootReal: string, workingDirReal: string): string {
  if (
    isPathInside(workingDirReal, repoRootReal) &&
    !isReviewSensitiveCredentialPathWithinRoot(repoRootReal, workingDirReal)
  ) {
    const relative = path.relative(workingDirReal, repoRootReal).split(path.sep).join('/');
    if (relative && !relative.startsWith('..')) {
      return relative;
    }
  }
  return path.basename(repoRootReal) || repoRootReal;
}

function parsePorcelainV2BranchAndCount(stdout: string): {
  branch: string | null;
  isDetached: boolean;
  changedFiles: number;
} {
  let branch: string | null = null;
  let isDetached = false;
  let changedFiles = 0;
  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    if (record.startsWith('# branch.head ')) {
      const value = record.slice('# branch.head '.length).trim();
      if (value === '(detached)') {
        branch = null;
        isDetached = true;
      } else if (value) {
        branch = value;
        isDetached = false;
      }
      continue;
    }
    if (record.startsWith('2 ')) {
      changedFiles += 1;
      i += 1;
      continue;
    }
    if (record.startsWith('1 ') || record.startsWith('u ') || record.startsWith('? ')) {
      changedFiles += 1;
    }
  }
  return { branch, isDetached, changedFiles };
}

async function readHeadFromDotGit(repoRoot: string): Promise<{
  branch: string | null;
  isDetached: boolean;
}> {
  try {
    const dotGitPath = path.join(repoRoot, '.git');
    const dotGitStat = await fs.lstat(dotGitPath, { bigint: true });
    if (dotGitStat.isSymbolicLink()) return { branch: null, isDetached: false };
    let headPath: string;
    if (dotGitStat.isDirectory()) {
      headPath = path.join(dotGitPath, 'HEAD');
    } else if (dotGitStat.isFile()) {
      const raw = await fs.readFile(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(raw);
      if (!match) return { branch: null, isDetached: false };
      headPath = path.resolve(repoRoot, match[1].trim(), 'HEAD');
    } else {
      return { branch: null, isDetached: false };
    }
    const headContent = (await fs.readFile(headPath, 'utf8')).trim();
    if (headContent.startsWith('ref: refs/heads/')) {
      return { branch: headContent.slice('ref: refs/heads/'.length).trim() || null, isDetached: false };
    }
    if (headContent.startsWith('ref: ')) {
      return { branch: headContent.slice('ref: '.length).trim() || null, isDetached: false };
    }
    if (/^[0-9a-f]{40,64}$/i.test(headContent)) {
      return { branch: null, isDetached: true };
    }
    return { branch: null, isDetached: false };
  } catch {
    return { branch: null, isDetached: false };
  }
}

async function probeRepoMetadata(
  repoReal: string,
  git: typeof runGit,
  remainingMs: number,
): Promise<{ branch: string | null; isDetached: boolean; changedFiles: number | null }> {
  if (remainingMs >= 100) {
    try {
      const { stdout } = await git(
        ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'],
        {
          cwd: repoReal,
          readOnly: true,
          timeoutMs: Math.min(PER_REPO_GIT_TIMEOUT_MS, remainingMs),
        },
      );
      return parsePorcelainV2BranchAndCount(stdout);
    } catch {
      const fallback = await readHeadFromDotGit(repoReal);
      return { ...fallback, changedFiles: null };
    }
  }
  const fallback = await readHeadFromDotGit(repoReal);
  return { ...fallback, changedFiles: null };
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await mapper(items[index]);
      }
    }),
  );
  return results;
}

export type RepoAuthorizationStatus = 'authorized' | 'denied' | 'timed-out';

export interface MultiRepoDeps extends ScopeResolverDeps {
  isDeviceLink?: () => boolean;
  authorizeDir?: (dir: string) => Promise<boolean>;
  authorizeRepo?: (repoRootReal: string, timeoutMs: number) => Promise<RepoAuthorizationStatus>;
}

type EligibilityResult =
  | { eligible: true; workingDirReal: string; row: SessionReviewRow }
  | { eligible: false; reason: string }
  | { eligible: 'timed-out'; reason: string };

async function checkMultiRepoEligibility(
  sessionId: string,
  deps: MultiRepoDeps,
  gitTimeoutMs = VALIDATE_GIT_TIMEOUT_MS,
): Promise<EligibilityResult> {
  if (deps.isDeviceLink?.()) {
    return { eligible: false, reason: 'Repository selection is unavailable for remote or shared task review' };
  }
  const row = await deps.getSessionRow(sessionId);
  if (!row) {
    return { eligible: false, reason: 'Session not found' };
  }
  if (row.remoteHostId) {
    return { eligible: false, reason: 'Repository selection is unavailable for SSH sessions' };
  }
  if (deps.getManagedWorktreePath(sessionId) ?? row.worktreePath) {
    return { eligible: false, reason: 'Repository selection is unavailable for worktree sessions' };
  }
  if (!row.workingDir) {
    return { eligible: false, reason: 'This session has no local workdir' };
  }
  let workingDirReal: string;
  try {
    workingDirReal = await fs.realpath(row.workingDir);
  } catch (err) {
    if (isMissingPathError(err)) {
      return { eligible: false, reason: 'Session working directory does not exist' };
    }
    return { eligible: 'timed-out', reason: 'Failed while inspecting working directory' };
  }
  let dirStat: BigIntStats;
  try {
    dirStat = await fs.stat(workingDirReal, { bigint: true });
  } catch (err) {
    if (isMissingPathError(err)) {
      return { eligible: false, reason: 'Session working directory does not exist' };
    }
    return { eligible: 'timed-out', reason: 'Failed while inspecting working directory' };
  }
  if (!dirStat.isDirectory()) {
    return { eligible: false, reason: 'Session working directory is not a directory' };
  }
  if (deps.authorizeDir && !(await deps.authorizeDir(workingDirReal))) {
    return { eligible: false, reason: 'Session working directory is outside authorized projects' };
  }
  if (await probeSvnWorkingCopy(workingDirReal).catch(() => null)) {
    return { eligible: false, reason: 'Repository selection is unavailable for SVN working copies' };
  }
  const rootProbe = await probeRepoRoot(workingDirReal, deps.git, gitTimeoutMs);
  if (rootProbe.gitUnavailable) {
    return { eligible: false, reason: 'Git is not available on this computer' };
  }
  if (rootProbe.timedOut || rootProbe.failed) {
    return { eligible: 'timed-out', reason: 'Timed out while inspecting working directory' };
  }
  if (rootProbe.repoRoot) {
    return { eligible: false, reason: 'Repository selection is unavailable when working directory is a repository' };
  }
  return { eligible: true, workingDirReal, row };
}

export interface DiscoverReviewReposOptions {
  git: typeof runGit;
  authorizeDir?: (dir: string) => Promise<boolean>;
  authorizeRepo?: (repoRootReal: string, timeoutMs: number) => Promise<RepoAuthorizationStatus>;
  maxDepth?: number;
  maxRepos?: number;
  maxVisitedDirs?: number;
  maxDurationMs?: number;
  maxConcurrency?: number;
  now?: () => number;
}

export interface DiscoveredReviewRepos {
  repos: ReviewRepoEntry[];
  realPathByRelative: ReadonlyMap<string, string>;
  truncated: boolean;
  truncatedReason: ReviewReposTruncatedReason | null;
}

export async function discoverReviewReposInDir(
  workingDirReal: string,
  options: DiscoverReviewReposOptions,
): Promise<DiscoveredReviewRepos> {
  const maxDepth = options.maxDepth ?? REVIEW_REPO_MAX_DEPTH;
  const maxRepos = options.maxRepos ?? REVIEW_REPO_MAX_COUNT;
  const maxVisitedDirs = options.maxVisitedDirs ?? REVIEW_REPO_MAX_VISITED_DIRS;
  const maxDurationMs = options.maxDurationMs ?? REVIEW_REPO_SCAN_TIMEOUT_MS;
  const maxConcurrency = options.maxConcurrency ?? REVIEW_REPO_PROBE_CONCURRENCY;
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const remainingMs = () => maxDurationMs - (now() - startedAt);

  const queue: Array<{ dir: string; relativePath: string; depth: number }> = [
    { dir: workingDirReal, relativePath: '', depth: 0 },
  ];
  const candidates: Array<{ realPath: string; relativePath: string }> = [];
  let visitedDirs = 0;
  let truncated = false;
  let truncatedReason: ReviewReposTruncatedReason | null = null;
  let queueIndex = 0;

  while (queueIndex < queue.length) {
    if (remainingMs() <= 0) {
      truncated = true;
      truncatedReason = 'timeout';
      break;
    }
    if (visitedDirs >= maxVisitedDirs) {
      truncated = true;
      truncatedReason = 'dir-limit';
      break;
    }
    const current = queue[queueIndex];
    queueIndex += 1;
    visitedDirs += 1;

    let entries: Dirent[];
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch (err) {
      if (current.depth === 0) {
        throwIpcError('INTERNAL', 'Failed to read working directory while listing repositories');
      }
      if (!isMissingPathError(err)) {
        truncated = true;
      }
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (remainingMs() <= 0) {
        truncated = true;
        truncatedReason = 'timeout';
        break;
      }
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      if (REVIEW_REPO_SKIPPED_DIR_NAMES.has(entry.name.toLowerCase())) continue;

      const childPath = path.join(current.dir, entry.name);
      const childRelative = current.relativePath
        ? `${current.relativePath}/${entry.name}`
        : entry.name;
      if (!isSafeReviewRepoPath(childRelative)) {
        continue;
      }
      if (
        isReviewSensitiveCredentialPathWithinRoot(childPath, workingDirReal) ||
        isReviewSensitiveCredentialPath(`/${childRelative}`)
      ) {
        continue;
      }

      let dotGitStat: BigIntStats | null = null;
      try {
        dotGitStat = await fs.lstat(path.join(childPath, '.git'), { bigint: true });
      } catch (err) {
        if (!isMissingPathError(err)) {
          truncated = true;
          continue;
        }
      }
      if (dotGitStat) {
        if (dotGitStat.isSymbolicLink()) continue;
        if (!dotGitStat.isDirectory() && !dotGitStat.isFile()) continue;
        let childStat: BigIntStats;
        try {
          childStat = await fs.lstat(childPath, { bigint: true });
        } catch (err) {
          if (!isMissingPathError(err)) truncated = true;
          continue;
        }
        if (childStat.isSymbolicLink() || !childStat.isDirectory()) continue;
        let childReal: string;
        try {
          childReal = await fs.realpath(childPath);
        } catch (err) {
          if (!isMissingPathError(err)) truncated = true;
          continue;
        }
        if (childReal === workingDirReal || !isPathInside(workingDirReal, childReal)) {
          continue;
        }
        if (options.authorizeDir && !(await options.authorizeDir(childReal))) {
          continue;
        }
        candidates.push({ realPath: childReal, relativePath: childRelative });
        if (candidates.length > maxRepos) {
          truncated = true;
          truncatedReason = 'repo-limit';
          break;
        }
        continue;
      }

      if (current.depth + 1 < maxDepth) {
        queue.push({ dir: childPath, relativePath: childRelative, depth: current.depth + 1 });
      }
    }

    if (truncatedReason !== null) break;
  }

  const verifiedResults = await mapWithLimit(candidates, maxConcurrency, async (candidate) => {
    const budget = remainingMs();
    if (budget <= 0) {
      truncated = true;
      if (!truncatedReason) truncatedReason = 'timeout';
      return null;
    }
    const status = await verifyGitRepoRoot(
      candidate.realPath,
      options.git,
      Math.min(PER_REPO_GIT_TIMEOUT_MS, Math.max(50, budget)),
    );
    if (status === 'timed-out') {
      truncated = true;
      if (!truncatedReason) truncatedReason = 'timeout';
      return null;
    }
    if (status === 'io-error') {
      truncated = true;
      return null;
    }
    if (status !== 'verified') return null;
    if (options.authorizeRepo) {
      const authBudget = remainingMs();
      if (authBudget <= 0) {
        truncated = true;
        if (!truncatedReason) truncatedReason = 'timeout';
        return null;
      }
      const authStatus = await options.authorizeRepo(
        candidate.realPath,
        Math.min(PER_REPO_GIT_TIMEOUT_MS, Math.max(50, authBudget)),
      );
      if (authStatus === 'timed-out') {
        truncated = true;
        if (!truncatedReason) truncatedReason = 'timeout';
        return null;
      }
      if (authStatus !== 'authorized') return null;
    }
    const metadata = await probeRepoMetadata(candidate.realPath, options.git, remainingMs());
    return {
      realPath: candidate.realPath,
      entry: {
        relativePath: candidate.relativePath,
        branch: metadata.branch,
        isDetached: metadata.isDetached,
        changedFiles: metadata.changedFiles,
      },
    };
  });

  const validItems = verifiedResults.filter(
    (item): item is { realPath: string; entry: ReviewRepoEntry } => item !== null,
  );
  validItems.sort((a, b) =>
    a.entry.relativePath < b.entry.relativePath
      ? -1
      : a.entry.relativePath > b.entry.relativePath
        ? 1
        : 0,
  );
  if (validItems.length > maxRepos) {
    truncated = true;
    truncatedReason = 'repo-limit';
    validItems.length = maxRepos;
  }

  const realPathByRelative = new Map<string, string>();
  const repos: ReviewRepoEntry[] = [];
  for (const item of validItems) {
    realPathByRelative.set(item.entry.relativePath, item.realPath);
    repos.push(item.entry);
  }
  return { repos, realPathByRelative, truncated, truncatedReason };
}

export async function listReviewRepos(
  sessionId: string,
  deps: MultiRepoDeps,
  options: Omit<DiscoverReviewReposOptions, 'git' | 'authorizeDir' | 'authorizeRepo'> = {},
): Promise<ReviewReposResult> {
  const eligibility = await checkMultiRepoEligibility(sessionId, deps);
  if (eligibility.eligible === 'timed-out') {
    throwIpcError('INTERNAL', eligibility.reason);
  }
  if (!eligibility.eligible) {
    return { ...INELIGIBLE_REVIEW_REPOS_RESULT };
  }
  const discovered = await discoverReviewReposInDir(eligibility.workingDirReal, {
    ...options,
    git: deps.git,
    authorizeDir: deps.authorizeDir,
    authorizeRepo: deps.authorizeRepo,
  });

  let matchedAutoRelativePath: string | null = null;
  let activeAutoRepo: ReviewActiveAutoRepo | null = null;
  let resolved: Awaited<ReturnType<MultiRepoDeps['resolveSessionDir']>>;
  try {
    resolved = await deps.resolveSessionDir({
      sessionId,
      fallbackWorktreePath: null,
      fallbackWorkingDir: eligibility.row.workingDir,
    });
  } catch (err) {
    if (err instanceof Error && /^\[[A-Z0-9_]+\]/.test(err.message)) {
      throw err;
    }
    throwIpcError('INTERNAL', 'Failed while inspecting active task repository');
  }
  if (resolved.workdir && resolved.source !== 'remote') {
    const autoProbe = await probeRepoRoot(resolved.workdir, deps.git, PER_REPO_GIT_TIMEOUT_MS * 2);
    if (autoProbe.timedOut || autoProbe.failed) {
      throwIpcError('INTERNAL', 'Timed out while inspecting active task repository');
    }
    if (autoProbe.repoRoot) {
      for (const [relativePath, realPath] of discovered.realPathByRelative) {
        if (realPath === autoProbe.repoRoot) {
          matchedAutoRelativePath = relativePath;
          break;
        }
      }
      if (!matchedAutoRelativePath) {
        let autoAuthorized = true;
        if (deps.authorizeRepo) {
          const authStatus = await deps.authorizeRepo(
            autoProbe.repoRoot,
            PER_REPO_GIT_TIMEOUT_MS * 2,
          );
          if (authStatus === 'timed-out') {
            throwIpcError('INTERNAL', 'Timed out while inspecting active task repository');
          }
          autoAuthorized = authStatus === 'authorized';
        }
        if (autoAuthorized) {
          const metadata = await probeRepoMetadata(
            autoProbe.repoRoot,
            deps.git,
            PER_REPO_GIT_TIMEOUT_MS,
          );
          activeAutoRepo = {
            name: formatActiveAutoRepoName(autoProbe.repoRoot, eligibility.workingDirReal),
            branch: metadata.branch,
            isDetached: metadata.isDetached,
            changedFiles: metadata.changedFiles,
          };
        }
      }
    }
  }

  let defaultRepoPath: string | null = null;
  if (matchedAutoRelativePath) {
    defaultRepoPath = matchedAutoRelativePath;
  } else if (activeAutoRepo) {
    defaultRepoPath = null;
  } else if (discovered.repos.length > 0) {
    const firstDirty = discovered.repos.find(
      (repo) => repo.changedFiles !== null && repo.changedFiles > 0,
    );
    defaultRepoPath = firstDirty?.relativePath ?? discovered.repos[0].relativePath;
  }

  return {
    eligible: true,
    repos: discovered.repos,
    defaultRepoPath,
    activeAutoRepo,
    truncated: discovered.truncated,
    truncatedReason: discovered.truncatedReason,
  };
}

export async function resolveValidatedReviewRepoRoot(
  sessionId: string,
  repoPath: string,
  deps: MultiRepoDeps,
): Promise<string> {
  if (!isSafeReviewRepoPath(repoPath)) {
    throwIpcError('INVALID_PARAMS', 'repoPath is invalid');
  }
  const eligibility = await checkMultiRepoEligibility(sessionId, deps);
  if (eligibility.eligible === 'timed-out') {
    throwIpcError('INTERNAL', eligibility.reason);
  }
  if (!eligibility.eligible) {
    throwIpcError('PRECONDITION_FAILED', eligibility.reason);
  }
  const { workingDirReal } = eligibility;
  const segments = repoPath.split('/');
  let current = workingDirReal;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    const st = await fs.lstat(current, { bigint: true }).catch(() => null);
    if (!st) {
      throwIpcError('PRECONDITION_FAILED', 'Selected repository does not exist');
    }
    if (st.isSymbolicLink()) {
      throwIpcError('INVALID_PARAMS', 'Selected repository cannot follow symbolic links');
    }
    if (!st.isDirectory()) {
      throwIpcError('PRECONDITION_FAILED', 'Selected repository is not a directory');
    }
    if (i < segments.length - 1) {
      let ancestorDotGit: BigIntStats | null = null;
      try {
        ancestorDotGit = await fs.lstat(path.join(current, '.git'), { bigint: true });
      } catch (err) {
        if (!isMissingPathError(err)) {
          throwIpcError('INTERNAL', 'Failed while verifying selected repository path');
        }
      }
      if (ancestorDotGit) {
        throwIpcError('PRECONDITION_FAILED', 'Selected path is inside another repository');
      }
    }
  }
  const candidateReal = await fs.realpath(current).catch(() => null);
  if (!candidateReal || candidateReal === workingDirReal || !isPathInside(workingDirReal, candidateReal)) {
    throwIpcError('INVALID_PARAMS', 'Selected repository resolves outside the working directory');
  }
  if (
    isReviewSensitiveCredentialPathWithinRoot(candidateReal, workingDirReal) ||
    isReviewSensitiveCredentialPath(`/${repoPath}`)
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository path is not allowed');
  }
  if (deps.authorizeDir && !(await deps.authorizeDir(candidateReal))) {
    throwIpcError('PERMISSION_DENIED', 'Repository is outside this account projects');
  }
  const verified = await verifyGitRepoRoot(candidateReal, deps.git, VALIDATE_GIT_TIMEOUT_MS);
  if (verified === 'timed-out') {
    throwIpcError('INTERNAL', 'Timed out while verifying selected git repository');
  }
  if (verified === 'io-error') {
    throwIpcError('INTERNAL', 'Failed while verifying selected git repository');
  }
  if (verified !== 'verified') {
    throwIpcError('PRECONDITION_FAILED', 'Selected path is not a git repository root');
  }
  if (deps.authorizeRepo) {
    const authStatus = await deps.authorizeRepo(candidateReal, VALIDATE_GIT_TIMEOUT_MS);
    if (authStatus === 'timed-out') {
      throwIpcError('INTERNAL', 'Timed out while verifying selected git repository');
    }
    if (authStatus !== 'authorized') {
      throwIpcError('PERMISSION_DENIED', 'Repository is outside this account projects');
    }
  }
  return candidateReal;
}

export interface ValidatedReviewRepoIdentity {
  readonly repoRootReal: string;
  readonly repoDev: bigint;
  readonly repoIno: bigint;
  readonly dotGitDev: bigint;
  readonly dotGitIno: bigint;
  readonly gitDirReal: string;
  readonly commonDirReal: string;
}

const activeSelectedRepoRevalidator = new AsyncLocalStorage<{
  sessionId: string;
  revalidate: () => Promise<void>;
}>();

export function runReadOnlyGitProbe(
  args: readonly string[],
  opts: GitRunOptions = {},
): Promise<GitRunResult> {
  if (args[0] !== 'rev-parse') {
    throwIpcError('INVALID_PARAMS', 'Read-only git probe only supports rev-parse');
  }
  const timeoutMs = opts.timeoutMs ?? VALIDATE_GIT_TIMEOUT_MS;
  return new Promise<GitRunResult>((resolve, reject) => {
    execFile(
      'git',
      ['--no-optional-locks', ...args],
      {
        cwd: opts.cwd,
        env: gitChildEnv(opts.extraEnv),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        signal: opts.signal,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
          signal?: NodeJS.Signals | null;
        };
        const exitCode = typeof execErr.code === 'number' ? execErr.code : null;
        const aborted = execErr.name === 'AbortError' || opts.signal?.aborted === true;
        const timedOut = !aborted && (execErr.killed === true || execErr.code === 'ETIMEDOUT');
        reject(
          new GitRunError({
            args,
            cwd: opts.cwd,
            exitCode,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            timeoutMs: timedOut ? timeoutMs : undefined,
            aborted: aborted || undefined,
            signal: execErr.signal ?? undefined,
            cause: err,
          }),
        );
      },
    );
  });
}

export async function captureValidatedReviewRepoIdentity(
  repoRootReal: string,
  git: typeof runGit,
  timeoutMs = VALIDATE_GIT_TIMEOUT_MS,
): Promise<ValidatedReviewRepoIdentity> {
  const repoStat = await fs.lstat(repoRootReal, { bigint: true }).catch(() => null);
  if (!repoStat || repoStat.isSymbolicLink() || !repoStat.isDirectory()) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository is no longer a valid directory');
  }
  const dotGitStat = await fs
    .lstat(path.join(repoRootReal, '.git'), { bigint: true })
    .catch(() => null);
  if (
    !dotGitStat ||
    dotGitStat.isSymbolicLink() ||
    (!dotGitStat.isDirectory() && !dotGitStat.isFile())
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository metadata is invalid');
  }
  let stdout: string;
  try {
    ({ stdout } = await git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], {
      cwd: repoRootReal,
      readOnly: true,
      timeoutMs,
    }));
  } catch (err) {
    if (isGitTimeoutError(err)) {
      throwIpcError('INTERNAL', 'Timed out while verifying selected git repository');
    }
    throwIpcError('PRECONDITION_FAILED', 'Selected repository metadata is invalid');
  }
  const [rawGitDir, rawCommonDir] = stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (!rawGitDir || !rawCommonDir) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository metadata is invalid');
  }
  const gitDirReal = await fs.realpath(path.resolve(repoRootReal, rawGitDir)).catch(() => null);
  const commonDirReal = await fs.realpath(path.resolve(repoRootReal, rawCommonDir)).catch(() => null);
  if (!gitDirReal || !commonDirReal) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository metadata is invalid');
  }
  return {
    repoRootReal,
    repoDev: repoStat.dev,
    repoIno: repoStat.ino,
    dotGitDev: dotGitStat.dev,
    dotGitIno: dotGitStat.ino,
    gitDirReal,
    commonDirReal,
  };
}

export async function revalidateSelectedReviewRepo(
  sessionId: string,
  repoPath: string,
  expected: ValidatedReviewRepoIdentity,
  deps: MultiRepoDeps,
): Promise<void> {
  const revalidatedRoot = await resolveValidatedReviewRepoRoot(sessionId, repoPath, deps);
  if (revalidatedRoot !== expected.repoRootReal) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository changed while queued');
  }
  const current = await captureValidatedReviewRepoIdentity(revalidatedRoot, deps.git);
  if (
    current.repoRootReal !== expected.repoRootReal ||
    current.repoDev !== expected.repoDev ||
    current.repoIno !== expected.repoIno ||
    current.dotGitDev !== expected.dotGitDev ||
    current.dotGitIno !== expected.dotGitIno ||
    current.gitDirReal !== expected.gitDirReal ||
    current.commonDirReal !== expected.commonDirReal
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Selected repository changed while queued');
  }
}

export async function revalidateActiveSelectedReviewRepo(sessionId: string): Promise<void> {
  const active = activeSelectedRepoRevalidator.getStore();
  if (!active || active.sessionId !== sessionId) return;
  await active.revalidate();
}

export async function withValidatedReviewRepo<T>(
  sessionId: string,
  repoPath: string | null | undefined,
  deps: MultiRepoDeps,
  task: () => Promise<T>,
): Promise<T> {
  if (repoPath === undefined || repoPath === null) {
    return task();
  }
  const repoRootReal = await resolveValidatedReviewRepoRoot(sessionId, repoPath, deps);
  const identity = await captureValidatedReviewRepoIdentity(repoRootReal, deps.git);
  return activeSelectedRepoRevalidator.run(
    {
      sessionId,
      revalidate: () => revalidateSelectedReviewRepo(sessionId, repoPath, identity, deps),
    },
    () => withSessionReviewWorkspace(sessionId, repoRootReal, task),
  );
}
