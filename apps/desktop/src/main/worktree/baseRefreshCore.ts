import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  WorktreeBaseRefreshBlockedReason,
  WorktreeBaseRefreshResult,
  WorktreeBaseStaleInfo,
  WorktreeBaseStatus,
} from '../../shared/worktreeBaseRefresh.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { createLogger } from '../logger.js';
import { quarantineGitDirectory } from '../utils/operationBudget.js';
import {
  awaitActiveWorktreeBaseRefresh,
  isWorktreeBaseRefreshQuarantined,
  markWorktreeBaseRefreshQuarantined,
  withWorktreeBaseRefreshFence,
} from './baseRefreshFence.js';
import { sanitizeWorktreeErrorSummary } from './errorClassifier.js';

export { awaitActiveWorktreeBaseRefresh };
import { fetchRemoteBranchDetailed, NET_TOTAL_BUDGET_MS, resolveFreshSourceBranch } from './freshBase.js';
import { gitExec, GitExecError, KILL_CLEANUP_BUDGET_MS, withWorktreeGitAdmission } from './gitExec.js';
import { withWorktreeResourceLock } from './resourceLock.js';
import * as worktreeStore from './worktreeStore.js';
import type { WorktreeMeta } from './types.js';

const log = createLogger('worktree:base-refresh');

const LOCAL_GIT_OPTS = { timeoutMs: 5_000, extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } };
const WRITE_GIT_OPTS = { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } };
const MERGE_WRITE_TIMEOUT_MS = 60_000;
const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const GIT_IN_PROGRESS_MARKERS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
] as const;

export interface RefreshWorktreeBasePorts {
  getMeta?: (sessionId: string) => WorktreeMeta | null;
  saveMeta?: (
    sessionId: string,
    meta: WorktreeMeta,
    options?: {
      owner?: DataOwnerPushStamp;
      expectedGeneration?: string | null;
      assertWriteAllowed?: () => void;
    },
  ) => Promise<void>;
  captureOwnerStamp?: () => DataOwnerPushStamp;
  assertWriteAllowed: () => void;
  isTurnRunning: (sessionId: string, worktreePath: string) => boolean | Promise<boolean>;
  onWorktreeChanged?: (sessionId: string) => void;
  fetchBudgetMs?: number;
  mergeTimeoutMs?: number;
  signal?: AbortSignal;
}

interface ResolvedRemoteTarget {
  remote: string;
  remoteBranch: string;
  targetRef: string;
}

function describeSafeErrorChain(err: unknown): {
  codes: string[];
  causeChain: Array<{
    name?: string;
    code?: string;
    errno?: number;
    syscall?: string;
    message: string;
  }>;
} {
  const codes: string[] = [];
  const causeChain: Array<{
    name?: string;
    code?: string;
    errno?: number;
    syscall?: string;
    message: string;
  }> = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current !== undefined && current !== null && !seen.has(current) && causeChain.length < 6) {
    seen.add(current);
    const record = typeof current === 'object' ? (current as Record<string, unknown>) : null;
    const code = typeof record?.code === 'string' && record.code.trim() ? record.code.trim() : undefined;
    const errno = typeof record?.errno === 'number' ? record.errno : undefined;
    const syscall = typeof record?.syscall === 'string' && record.syscall.trim() ? record.syscall.trim() : undefined;
    const name = current instanceof Error && current.name ? current.name : undefined;
    const rawMessage = current instanceof Error ? current.message : String(current);
    const message = sanitizeWorktreeErrorSummary(rawMessage, 200) || (code ?? name ?? 'unknown-error');
    if (code && !codes.includes(code)) codes.push(code);
    causeChain.push({
      ...(name ? { name } : {}),
      ...(code ? { code } : {}),
      ...(errno !== undefined ? { errno } : {}),
      ...(syscall ? { syscall } : {}),
      message,
    });
    current = record?.cause;
  }
  return { codes, causeChain };
}

function classifyGitDiagnosticCode(err: unknown, fallback: string): string {
  if (err instanceof GitExecError) {
    if (err.timedOut) return 'git-timeout';
    if (err.aborted) return 'git-aborted';
    if (typeof err.exitCode === 'number') return `git-exit-${err.exitCode}`;
    if (typeof err.cause?.code === 'string' && err.cause.code.trim()) return err.cause.code.trim();
    return 'git-exec-error';
  }
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.trim()) return code.trim();
  return fallback;
}

async function tryGit(args: readonly string[], cwd: string): Promise<string | null> {
  try {
    return (await gitExec(args, cwd, LOCAL_GIT_OPTS)).stdout.trim();
  } catch {
    return null;
  }
}

async function tryGitWithDiagnostic(
  args: readonly string[],
  cwd: string,
  sessionId: string,
  stage: string,
): Promise<string | null> {
  try {
    return (await gitExec(args, cwd, LOCAL_GIT_OPTS)).stdout.trim();
  } catch (err) {
    log.warn('[baseRefresh] git probe failed', {
      sessionId,
      operation: 'worktree:refresh-base',
      stage,
      diagnosticCode: classifyGitDiagnosticCode(err, `${stage}-failed`),
    });
    return null;
  }
}

async function hasGitOperationInProgress(worktreePath: string): Promise<boolean> {
  const gitDirRaw = await tryGit(['rev-parse', '--git-dir'], worktreePath);
  if (!gitDirRaw) return false;
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(worktreePath, gitDirRaw);
  for (const marker of GIT_IN_PROGRESS_MARKERS) {
    try {
      await fs.access(path.join(gitDir, marker));
      return true;
    } catch {
    }
  }
  return false;
}

async function inspectStrictCleanState(
  worktreePath: string,
  sessionId: string,
): Promise<'clean' | 'dirty' | 'unmerged' | 'status-check-failed'> {
  try {
    const { stdout } = await gitExec(
      ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'],
      worktreePath,
      {
        timeoutMs: 10_000,
        disableFsMonitor: true,
        avoidMacGitInstallPrompt: true,
        extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      },
    );
    if (stdout.trim().length === 0) return 'clean';
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length >= 2 && UNMERGED_CODES.has(line.slice(0, 2))) {
        return 'unmerged';
      }
    }
    return 'dirty';
  } catch (err) {
    log.warn('[baseRefresh] worktree status check failed', {
      sessionId,
      operation: 'worktree:refresh-base',
      stage: 'status-check',
      diagnosticCode: classifyGitDiagnosticCode(err, 'status-check-failed'),
    });
    return 'status-check-failed';
  }
}

async function parseAheadBehind(
  cwd: string,
  leftRef: string,
  rightRef: string,
): Promise<{ ahead: number; behind: number } | null> {
  const raw = await tryGit(['rev-list', '--left-right', '--count', `${leftRef}...${rightRef}`], cwd);
  if (!raw) return null;
  const parts = raw.split(/\s+/);
  const ahead = Number(parts[0]);
  const behind = Number(parts[1]);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) return null;
  return { ahead, behind };
}

async function resolveRemoteTarget(meta: WorktreeMeta): Promise<ResolvedRemoteTarget | null> {
  const stale = meta.baseStale;
  if (stale?.remote && stale.remoteBranch) {
    return {
      remote: stale.remote,
      remoteBranch: stale.remoteBranch,
      targetRef: stale.targetRef || `refs/remotes/${stale.remote}/${stale.remoteBranch}`,
    };
  }
  const remotes = ((await tryGit(['remote'], meta.baseRepo)) ?? '')
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (remotes.length === 0) return null;

  const parseRemoteRef = (candidate: string | undefined): ResolvedRemoteTarget | null => {
    if (!candidate) return null;
    const short = candidate.startsWith('refs/remotes/')
      ? candidate.slice('refs/remotes/'.length)
      : candidate;
    const remote = remotes.find((name) => short.startsWith(`${name}/`) && short.length > name.length + 1);
    if (!remote) return null;
    const remoteBranch = short.slice(remote.length + 1);
    if (!remoteBranch || remoteBranch === 'HEAD') return null;
    return {
      remote,
      remoteBranch,
      targetRef: `refs/remotes/${remote}/${remoteBranch}`,
    };
  };

  const fromTarget = parseRemoteRef(stale?.targetRef);
  if (fromTarget) return fromTarget;

  const fromSource = parseRemoteRef(meta.sourceBranch);
  if (fromSource) return fromSource;

  const localSource = meta.sourceBranch.startsWith('refs/heads/')
    ? meta.sourceBranch.slice('refs/heads/'.length)
    : meta.sourceBranch;
  if (localSource && !localSource.startsWith('refs/')) {
    const upstreamRaw = await tryGit(
      [
        'for-each-ref',
        '--format=%(upstream:remotename)\t%(upstream:remoteref)\t%(upstream)',
        `refs/heads/${localSource}`,
      ],
      meta.baseRepo,
    );
    const [upRemote, upRemoteRef, upTracking] = upstreamRaw?.split('\t') ?? [];
    if (
      upRemote &&
      upRemoteRef?.startsWith('refs/heads/') &&
      upRemoteRef.length > 'refs/heads/'.length &&
      upTracking?.startsWith('refs/remotes/')
    ) {
      return {
        remote: upRemote,
        remoteBranch: upRemoteRef.slice('refs/heads/'.length),
        targetRef: upTracking,
      };
    }
  }

  const preferredRemote =
    stale?.remote && remotes.includes(stale.remote)
      ? stale.remote
      : remotes.includes('upstream')
        ? 'upstream'
        : remotes.includes('origin')
          ? 'origin'
          : remotes[0];
  const symRef = await tryGit(['symbolic-ref', '--short', `refs/remotes/${preferredRemote}/HEAD`], meta.baseRepo);
  if (symRef) {
    const parsed = parseRemoteRef(symRef.startsWith('remotes/') ? symRef.slice('remotes/'.length) : symRef);
    if (parsed) return parsed;
  }
  for (const candidate of ['main', 'master']) {
    if ((await tryGit(['rev-parse', '--verify', `refs/remotes/${preferredRemote}/${candidate}`], meta.baseRepo)) !== null) {
      return {
        remote: preferredRemote,
        remoteBranch: candidate,
        targetRef: `refs/remotes/${preferredRemote}/${candidate}`,
      };
    }
  }
  return null;
}

function blocked(
  blockedReason: WorktreeBaseRefreshBlockedReason,
  extra?: {
    targetRef?: string;
    remoteCommit?: string;
    currentCommit?: string;
    behindCommits?: number;
    aheadCommits?: number;
  },
): WorktreeBaseRefreshResult {
  return {
    ok: false,
    status: 'fetched-not-fast-forwarded',
    blockedReason,
    ...(extra?.targetRef ? { targetRef: extra.targetRef } : {}),
    ...(extra?.remoteCommit ? { remoteCommit: extra.remoteCommit } : {}),
    ...(extra?.currentCommit ? { currentCommit: extra.currentCommit } : {}),
    ...(extra?.behindCommits !== undefined ? { behindCommits: extra.behindCommits } : {}),
    ...(extra?.aheadCommits !== undefined ? { aheadCommits: extra.aheadCommits } : {}),
  };
}

export function readWorktreeBaseStatusFromMeta(meta: WorktreeMeta | null | undefined): WorktreeBaseStatus {
  if (!meta || meta.quarantinePath || !meta.baseStale) {
    return { state: 'fresh' };
  }
  return {
    state: 'stale',
    staleBase: meta.baseStale,
    sourceBranch: meta.sourceBranch,
    branch: meta.branch,
    name: meta.name,
    ...(meta.pendingCommit ? { pendingCommit: true } : {}),
  };
}

export function getWorktreeBaseStatusForSession(
  sessionId: string,
  getMeta: (id: string) => WorktreeMeta | null = (id) => worktreeStore.getForRead(id),
): WorktreeBaseStatus {
  return readWorktreeBaseStatusFromMeta(getMeta(sessionId));
}

export async function refreshWorktreeBaseForSession(
  sessionId: string,
  ports: RefreshWorktreeBasePorts,
): Promise<WorktreeBaseRefreshResult> {
  const getMeta = ports.getMeta ?? ((id: string) => worktreeStore.getForRead(id));
  const captureOwner = ports.captureOwnerStamp ?? (() => worktreeStore.captureOwnerStamp());
  const saveMeta =
    ports.saveMeta ??
    (async (
      id: string,
      next: WorktreeMeta,
      options?: {
        owner?: DataOwnerPushStamp;
        expectedGeneration?: string | null;
        assertWriteAllowed?: () => void;
      },
    ) => {
      await worktreeStore.set(id, next, options?.assertWriteAllowed, {
        syncDb: false,
        ...(options?.owner ? { owner: options.owner } : {}),
        ...(options?.expectedGeneration !== undefined
          ? { expectedGeneration: options.expectedGeneration }
          : {}),
        ...(options?.assertWriteAllowed ? { assertWriteAllowed: options.assertWriteAllowed } : {}),
      });
    });

  ports.assertWriteAllowed();
  const initialMeta = getMeta(sessionId);
  if (!initialMeta || initialMeta.quarantinePath) {
    return blocked('no-worktree');
  }
  if (isWorktreeBaseRefreshQuarantined({ workDir: initialMeta.path })) {
    log.warn('[baseRefresh] worktree quarantined after unconfirmed cleanup', {
      sessionId,
      operation: 'worktree:refresh-base',
      stage: 'quarantine-check',
      diagnosticCode: 'git-cleanup-unconfirmed',
    });
    return blocked('status-check-failed', { targetRef: initialMeta.baseStale?.targetRef });
  }
  if (initialMeta.pendingCommit) {
    return blocked('pending-checkout', { targetRef: initialMeta.baseStale?.targetRef });
  }
  if (initialMeta.backgroundCheckoutPending) {
    return blocked('background-checkout', { targetRef: initialMeta.baseStale?.targetRef });
  }
  if (await ports.isTurnRunning(sessionId, initialMeta.path)) {
    return blocked('busy', { targetRef: initialMeta.baseStale?.targetRef });
  }

  const owner = captureOwner();
  const runLocked = async (): Promise<WorktreeBaseRefreshResult> => {
    ports.assertWriteAllowed();
    const meta = getMeta(sessionId);
    if (!meta || meta.quarantinePath || meta.path !== initialMeta.path) {
      return blocked('no-worktree');
    }
    if (isWorktreeBaseRefreshQuarantined({ workDir: meta.path })) {
      log.warn('[baseRefresh] worktree quarantined after unconfirmed cleanup', {
        sessionId,
        operation: 'worktree:refresh-base',
        stage: 'quarantine-check',
        diagnosticCode: 'git-cleanup-unconfirmed',
      });
      return blocked('status-check-failed', { targetRef: meta.baseStale?.targetRef });
    }
    if (meta.pendingCommit) {
      return blocked('pending-checkout', { targetRef: meta.baseStale?.targetRef });
    }
    if (meta.backgroundCheckoutPending) {
      return blocked('background-checkout', { targetRef: meta.baseStale?.targetRef });
    }
    if (await ports.isTurnRunning(sessionId, meta.path)) {
      return blocked('busy', { targetRef: meta.baseStale?.targetRef });
    }

    const budgetMs = ports.fetchBudgetMs ?? NET_TOTAL_BUDGET_MS;
    const persistStale = async (nextStale: WorktreeBaseStaleInfo) => {
      ports.assertWriteAllowed();
      const updated: WorktreeMeta = { ...meta, baseStale: nextStale };
      try {
        await saveMeta(sessionId, updated, {
          owner,
          expectedGeneration: meta.generation,
          assertWriteAllowed: ports.assertWriteAllowed,
        });
        ports.onWorktreeChanged?.(sessionId);
      } catch (err) {
        ports.assertWriteAllowed();
        log.warn('[baseRefresh] failed to persist updated stale base', {
          sessionId,
          operation: 'worktree:refresh-base',
          stage: 'persist-stale-base',
          ...describeSafeErrorChain(err),
        });
      }
    };
    const clearStale = async () => {
      if (!meta.baseStale) return;
      ports.assertWriteAllowed();
      const { baseStale: _cleared, ...nextMeta } = meta;
      await saveMeta(sessionId, nextMeta, {
        owner,
        expectedGeneration: meta.generation,
        assertWriteAllowed: ports.assertWriteAllowed,
      });
      ports.onWorktreeChanged?.(sessionId);
    };

    let target = await resolveRemoteTarget(meta);
    if (!target) {
      const probed = await resolveFreshSourceBranch(meta.baseRepo, meta.sourceBranch, budgetMs);
      if (probed.fetched === false) {
        if (probed.reason === 'no-remote') {
          return blocked('no-remote');
        }
        const nextStale: WorktreeBaseStaleInfo = {
          ...(probed.staleBase ?? {
            code: 'no-default-branch',
            legacyReason: probed.reason,
            recordedAt: new Date().toISOString(),
          }),
          ...(meta.baseStale?.baseCommit ? { baseCommit: meta.baseStale.baseCommit } : {}),
        };
        await persistStale(nextStale);
        return { ok: false, status: 'fetch-failed', staleBase: nextStale };
      }
      target = await resolveRemoteTarget({
        ...meta,
        baseStale: probed.staleBase ?? {
          code: 'unknown',
          targetRef: probed.sourceBranch,
          recordedAt: new Date().toISOString(),
        },
      });
      if (!target) {
        return blocked('no-remote');
      }
    } else {
      const fetchOutcome = await fetchRemoteBranchDetailed(
        meta.baseRepo,
        target.remote,
        target.remoteBranch,
        Math.max(1_000, budgetMs - KILL_CLEANUP_BUDGET_MS),
        target.targetRef,
      );
      if (fetchOutcome.outcome !== 'fetched') {
        const nextStale: WorktreeBaseStaleInfo = {
          ...fetchOutcome.staleBase,
          ...(meta.baseStale?.baseCommit ? { baseCommit: meta.baseStale.baseCommit } : {}),
        };
        await persistStale(nextStale);
        return { ok: false, status: 'fetch-failed', staleBase: nextStale };
      }
    }

    const resolvedTarget = target;
    return withWorktreeBaseRefreshFence(meta.path, sessionId, async () => {
      ports.assertWriteAllowed();
      if (await ports.isTurnRunning(sessionId, meta.path)) {
        return blocked('busy', { targetRef: resolvedTarget.targetRef });
      }
      ports.assertWriteAllowed();

      const remoteCommit = await tryGitWithDiagnostic(
        ['rev-parse', '--verify', `${resolvedTarget.targetRef}^{commit}`],
        meta.baseRepo,
        sessionId,
        'resolve-remote-commit',
      );
      const headCommit = await tryGitWithDiagnostic(
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        meta.path,
        sessionId,
        'resolve-head-commit',
      );
      if (!remoteCommit || !headCommit) {
        return blocked('status-check-failed', { targetRef: resolvedTarget.targetRef });
      }

      const symbolicHead = await tryGit(['symbolic-ref', '-q', 'HEAD'], meta.path);
      if (!symbolicHead) {
        return blocked('detached-head', {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
        });
      }
      if (symbolicHead !== `refs/heads/${meta.branch}`) {
        return blocked('branch-changed', {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
        });
      }

      if (headCommit === remoteCommit) {
        await clearStale();
        return {
          ok: true,
          status: 'up-to-date',
          previousCommit: headCommit,
          currentCommit: headCommit,
          updatedCommits: 0,
          targetRef: resolvedTarget.targetRef,
        };
      }

      const counts = await parseAheadBehind(meta.path, headCommit, remoteCommit);

      if (await hasGitOperationInProgress(meta.path)) {
        return blocked('git-operation-in-progress', {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
          behindCommits: counts?.behind,
          aheadCommits: counts?.ahead,
        });
      }

      const cleanState = await inspectStrictCleanState(meta.path, sessionId);
      if (cleanState !== 'clean') {
        return blocked(cleanState, {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
          behindCommits: counts?.behind,
          aheadCommits: counts?.ahead,
        });
      }

      const creationBaseCommit = meta.baseStale?.baseCommit;
      if (creationBaseCommit && headCommit !== creationBaseCommit) {
        return blocked('local-commits', {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
          behindCommits: counts?.behind,
          aheadCommits: counts?.ahead,
        });
      }

      if (counts) {
        if (counts.ahead > 0 && counts.behind > 0) {
          return blocked('diverged', {
            targetRef: resolvedTarget.targetRef,
            remoteCommit,
            currentCommit: headCommit,
            behindCommits: counts.behind,
            aheadCommits: counts.ahead,
          });
        }
        if (counts.ahead > 0) {
          return blocked('local-commits', {
            targetRef: resolvedTarget.targetRef,
            remoteCommit,
            currentCommit: headCommit,
            behindCommits: counts.behind,
            aheadCommits: counts.ahead,
          });
        }
      }

      const canFastForward = (await tryGit(['merge-base', '--is-ancestor', headCommit, remoteCommit], meta.path)) !== null;
      if (!canFastForward) {
        return blocked('not-fast-forward', {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
          behindCommits: counts?.behind,
          aheadCommits: counts?.ahead,
        });
      }

      ports.assertWriteAllowed();
      try {
        await gitExec(
          [
            '-c',
            `branch.${meta.branch}.mergeOptions=`,
            'merge',
            '--ff-only',
            '--no-squash',
            '--no-autostash',
            '--no-overwrite-ignore',
            remoteCommit,
          ],
          meta.path,
          {
            ...WRITE_GIT_OPTS,
            timeoutMs: ports.mergeTimeoutMs ?? MERGE_WRITE_TIMEOUT_MS,
            ...(ports.signal ? { signal: ports.signal } : {}),
          },
        );
      } catch (err) {
        if (err instanceof GitExecError && err.cleanupUnconfirmed) {
          quarantineGitDirectory(meta.path);
          markWorktreeBaseRefreshQuarantined(meta.path);
          log.warn('[baseRefresh] git merge --ff-only cleanup unconfirmed; quarantining worktree', {
            sessionId,
            operation: 'worktree:refresh-base',
            stage: 'merge-ff-only',
            diagnosticCode: 'git-cleanup-unconfirmed',
          });
          ports.assertWriteAllowed();
          if (ports.signal?.aborted) throw err;
          return blocked('status-check-failed', {
            targetRef: resolvedTarget.targetRef,
            remoteCommit,
            currentCommit: headCommit,
            behindCommits: counts?.behind,
            aheadCommits: counts?.ahead,
          });
        }
        ports.assertWriteAllowed();
        if (ports.signal?.aborted) throw err;
        const afterClean = await inspectStrictCleanState(meta.path, sessionId);
        log.warn('[baseRefresh] git merge --ff-only refused', {
          sessionId,
          operation: 'worktree:refresh-base',
          stage: 'merge-ff-only',
          diagnosticCode: classifyGitDiagnosticCode(err, 'merge-refused'),
          afterClean,
        });
        return blocked(afterClean === 'clean' ? 'not-fast-forward' : afterClean, {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: headCommit,
          behindCommits: counts?.behind,
          aheadCommits: counts?.ahead,
        });
      }

      const updatedCommit = await tryGitWithDiagnostic(
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        meta.path,
        sessionId,
        'verify-head-after-merge',
      );
      const postMergeSymbolicHead = await tryGit(['symbolic-ref', '-q', 'HEAD'], meta.path);
      if (updatedCommit !== remoteCommit || postMergeSymbolicHead !== `refs/heads/${meta.branch}`) {
        log.warn('[baseRefresh] worktree HEAD did not reach target after merge', {
          sessionId,
          operation: 'worktree:refresh-base',
          stage: 'verify-head-after-merge',
          diagnosticCode: updatedCommit !== remoteCommit ? 'head-unchanged' : 'branch-mismatch',
        });
        const afterClean = await inspectStrictCleanState(meta.path, sessionId);
        return blocked(afterClean === 'clean' ? 'not-fast-forward' : afterClean, {
          targetRef: resolvedTarget.targetRef,
          remoteCommit,
          currentCommit: updatedCommit ?? headCommit,
          behindCommits: counts?.behind,
          aheadCommits: counts?.ahead,
        });
      }
      await clearStale();
      return {
        ok: true,
        status: 'updated',
        previousCommit: headCommit,
        currentCommit: updatedCommit,
        updatedCommits: counts?.behind,
        targetRef: resolvedTarget.targetRef,
      };
    });
  };
  return withWorktreeGitAdmission(ports.assertWriteAllowed, () =>
    withWorktreeResourceLock(initialMeta.path, runLocked, ports.signal, ports.assertWriteAllowed),
  );
}
