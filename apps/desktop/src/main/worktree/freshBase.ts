import {
  classifyWorktreeBaseFetchFailureText,
  type WorktreeBaseStaleInfo,
} from '../../shared/worktreeBaseRefresh.js';
import { gitExec, KILL_CLEANUP_BUDGET_MS, type GitExecOpts } from './gitExec';
import { sanitizeWorktreeErrorSummary } from './errorClassifier';
import { createLogger } from '../logger';
import { readOriginDefaultBranch } from './branchSync';
import { canonicalRepoKey } from './worktreeConcurrency';

const log = createLogger('worktree');

const inFlightFreshResolutions = new Map<string, Promise<FreshSourceResolution>>();
const inFlightDefaultRefreshes = new Map<string, Promise<WorktreeBaseStaleInfo | null>>();

export const NET_TOTAL_BUDGET_MS = 15_000;
const LS_REMOTE_TIMEOUT_MS = 10_000;

export function boundedNetworkGitOpts(timeoutMs: number): GitExecOpts {
  return { timeoutMs, extraEnv: { GIT_TERMINAL_PROMPT: '0' } };
}

export interface FreshSourceResolution {
  sourceBranch: string;
  fetched: boolean;
  reason?: string;
  staleBase?: WorktreeBaseStaleInfo;
}

export type FetchRemoteBranchOutcome =
  | { outcome: 'fetched' }
  | {
      outcome: 'not-on-remote' | 'fetch-failed';
      staleBase: WorktreeBaseStaleInfo;
    };

function extractGitErrorDetail(err: unknown): { rawMessage: string; timedOut: boolean } {
  if (err && typeof err === 'object') {
    const candidate = err as { stderr?: unknown; message?: unknown; timedOut?: unknown };
    const stderr = typeof candidate.stderr === 'string' ? candidate.stderr.trim() : '';
    const message = typeof candidate.message === 'string' ? candidate.message.trim() : '';
    const rawMessage = stderr && message && !message.includes(stderr)
      ? `${stderr} ${message}`.trim()
      : (stderr || message);
    return {
      rawMessage,
      timedOut: candidate.timedOut === true,
    };
  }
  return { rawMessage: String(err), timedOut: false };
}

export function buildWorktreeBaseFetchFailure(input: {
  err?: unknown;
  budgetExhausted?: boolean;
  remote?: string;
  remoteBranch?: string;
  targetRef?: string;
  legacyReason?: string;
  baseCommit?: string;
}): WorktreeBaseStaleInfo {
  const detail = input.err !== undefined ? extractGitErrorDetail(input.err) : undefined;
  const code = classifyWorktreeBaseFetchFailureText({
    rawMessage: detail?.rawMessage,
    timedOut: detail?.timedOut,
    budgetExhausted: input.budgetExhausted,
  });
  const errorSummary = detail?.rawMessage
    ? sanitizeWorktreeErrorSummary(detail.rawMessage, 240)
    : undefined;
  return {
    code,
    ...(input.legacyReason ? { legacyReason: input.legacyReason } : {}),
    ...(input.remote ? { remote: input.remote } : {}),
    ...(input.remoteBranch ? { remoteBranch: input.remoteBranch } : {}),
    ...(input.targetRef ? { targetRef: input.targetRef } : {}),
    ...(input.baseCommit ? { baseCommit: input.baseCommit } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    recordedAt: new Date().toISOString(),
  };
}

async function tryGit(
  args: readonly string[],
  cwd: string,
  opts?: GitExecOpts,
): Promise<string | null> {
  try {
    return (await gitExec(args, cwd, opts)).stdout.trim();
  } catch {
    return null;
  }
}

async function tryGitWithError(
  args: readonly string[],
  cwd: string,
  opts?: GitExecOpts,
): Promise<{ ok: true; stdout: string } | { ok: false; err: unknown }> {
  try {
    return { ok: true, stdout: (await gitExec(args, cwd, opts)).stdout.trim() };
  } catch (err) {
    return { ok: false, err };
  }
}

export async function resolveFreshSourceBranch(
  baseRepo: string,
  fallback: string,
  totalBudgetMs: number = NET_TOTAL_BUDGET_MS,
): Promise<FreshSourceResolution> {
  if (totalBudgetMs <= 0) {
    return resolveFreshSourceBranchUncached(baseRepo, fallback, totalBudgetMs);
  }
  const key = JSON.stringify([await canonicalRepoKey(baseRepo), fallback, totalBudgetMs]);
  const existing = inFlightFreshResolutions.get(key);
  if (existing) return existing;
  const run = resolveFreshSourceBranchUncached(baseRepo, fallback, totalBudgetMs).finally(() => {
    if (inFlightFreshResolutions.get(key) === run) {
      inFlightFreshResolutions.delete(key);
    }
  });
  inFlightFreshResolutions.set(key, run);
  return run;
}

async function resolveFreshSourceBranchUncached(
  baseRepo: string,
  fallback: string,
  totalBudgetMs: number,
): Promise<FreshSourceResolution> {
  let remote: 'upstream' | 'origin' | null = null;
  if ((await tryGit(['remote', 'get-url', 'upstream'], baseRepo)) !== null) {
    remote = 'upstream';
  } else if ((await tryGit(['remote', 'get-url', 'origin'], baseRepo)) !== null) {
    remote = 'origin';
  }
  if (!remote) return { sourceBranch: fallback, fetched: false, reason: 'no-remote' };

  const netDeadline = Date.now() + totalBudgetMs;
  const remainingBudgetMs = () => netDeadline - Date.now();
  const stepBudgetMs = (capMs: number) =>
    Math.min(capMs, remainingBudgetMs() - KILL_CLEANUP_BUDGET_MS);

  let defaultBranch: string | null = null;
  let lsRemoteErr: unknown;
  let lsRemoteBudgetExhausted = false;
  const lsRemoteBudgetMs = stepBudgetMs(LS_REMOTE_TIMEOUT_MS);
  if (lsRemoteBudgetMs > 0) {
    const probe = await tryGitWithError(
      ['ls-remote', '--symref', remote, 'HEAD'],
      baseRepo,
      {
        ...boundedNetworkGitOpts(lsRemoteBudgetMs),
        extraEnv: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
    );
    if (probe.ok) {
      defaultBranch = probe.stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m)?.[1] ?? null;
    } else {
      lsRemoteErr = probe.err;
    }
  } else {
    lsRemoteBudgetExhausted = true;
  }
  if (!defaultBranch) {
    const shortRef = await tryGit(
      ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`],
      baseRepo,
    );
    const prefixes = [`refs/remotes/${remote}/`, `remotes/${remote}/`, `${remote}/`];
    const prefix = shortRef ? prefixes.find((candidate) => shortRef.startsWith(candidate)) : undefined;
    defaultBranch = shortRef ? shortRef.slice(prefix?.length ?? 0) || null : null;
  }
  if (!defaultBranch) {
    for (const candidate of ['main', 'master']) {
      if (
        (await tryGit(
          ['rev-parse', '--verify', `refs/remotes/${remote}/${candidate}`],
          baseRepo,
        )) !== null
      ) {
        defaultBranch = candidate;
        break;
      }
    }
  }
  if (!defaultBranch) {
    const staleBase =
      lsRemoteErr !== undefined || lsRemoteBudgetExhausted
        ? buildWorktreeBaseFetchFailure({
            err: lsRemoteErr,
            budgetExhausted: lsRemoteBudgetExhausted,
            remote,
            legacyReason: 'no-default-branch',
          })
        : {
            code: 'no-default-branch' as const,
            legacyReason: 'no-default-branch',
            remote,
            recordedAt: new Date().toISOString(),
          };
    return { sourceBranch: fallback, fetched: false, reason: 'no-default-branch', staleBase };
  }

  const remoteRef = `refs/remotes/${remote}/${defaultBranch}`;
  const fetchResult = await fetchRemoteBranchDetailed(
    baseRepo,
    remote,
    defaultBranch,
    stepBudgetMs(totalBudgetMs),
    remoteRef,
  );
  const fetched = fetchResult.outcome === 'fetched';

  if (
    (await tryGit(
      ['rev-parse', '--verify', `refs/remotes/${remote}/${defaultBranch}`],
      baseRepo,
    )) !== null
  ) {
    if (fetched) {
      if (
        fallback === defaultBranch &&
        (await tryGit(['merge-base', '--is-ancestor', remoteRef, fallback], baseRepo)) !== null &&
        (await tryGit(['merge-base', '--is-ancestor', fallback, remoteRef], baseRepo)) === null
      ) {
        return {
          sourceBranch: fallback,
          fetched: true,
          reason: 'local-default-ahead-of-remote',
          staleBase: {
            code: 'local-ahead',
            legacyReason: 'local-default-ahead-of-remote',
            remote,
            remoteBranch: defaultBranch,
            targetRef: remoteRef,
            recordedAt: new Date().toISOString(),
          },
        };
      }
      return { sourceBranch: remoteRef, fetched: true };
    }
    const staleRefBehindFallback =
      (await tryGit(['merge-base', '--is-ancestor', remoteRef, fallback], baseRepo)) !== null;
    if (staleRefBehindFallback) {
      return {
        sourceBranch: fallback,
        fetched: false,
        reason: 'stale-remote-ref-behind-fallback',
        staleBase: {
          ...fetchResult.staleBase,
          legacyReason: 'stale-remote-ref-behind-fallback',
        },
      };
    }
    return {
      sourceBranch: remoteRef,
      fetched: false,
      reason: 'stale-remote-ref',
      staleBase: {
        ...fetchResult.staleBase,
        legacyReason: 'stale-remote-ref',
      },
    };
  }
  return {
    sourceBranch: fallback,
    fetched: false,
    reason: 'remote-ref-missing',
    staleBase: fetched
      ? {
          code: 'not-on-remote',
          legacyReason: 'remote-ref-missing',
          remote,
          remoteBranch: defaultBranch,
          targetRef: remoteRef,
          recordedAt: new Date().toISOString(),
        }
      : {
          ...fetchResult.staleBase,
          legacyReason: 'remote-ref-missing',
        },
  };
}

export interface ExplicitSourceResolution {
  sourceBranch: string;
  fetched?: boolean;
  reason?: 'not-on-remote' | 'fetch-failed';
  staleBase?: WorktreeBaseStaleInfo;
}

export async function resolveExplicitSourceRef(
  baseRepo: string,
  ref: string,
  totalBudgetMs: number = NET_TOTAL_BUDGET_MS,
): Promise<ExplicitSourceResolution> {
  const deadline = Date.now() + totalBudgetMs;
  const explicitRemote = ref.startsWith('refs/remotes/');
  if (ref.startsWith('refs/') && !explicitRemote) return { sourceBranch: ref };
  const short = explicitRemote ? ref.slice('refs/remotes/'.length) : ref;
  const remote = ((await tryGit(['remote'], baseRepo)) ?? '')
    .split('\n')
    .map((name) => name.trim())
    .filter((name) => name && short.startsWith(`${name}/`) && short.length > name.length + 1)
    .sort((a, b) => b.length - a.length)[0];
  if (!remote) return { sourceBranch: ref };
  const branch = short.slice(remote.length + 1);
  if (branch === 'HEAD') return { sourceBranch: ref };
  if (!explicitRemote) {
    const shadowing = (
      (await tryGit(
        ['for-each-ref', '--format=%(refname)', `refs/heads/${short}`, `refs/tags/${short}`],
        baseRepo,
      )) ?? ''
    )
      .split('\n')
      .map((line) => line.trim());
    if (shadowing.includes(`refs/heads/${short}`) || shadowing.includes(`refs/tags/${short}`)) {
      return { sourceBranch: ref };
    }
  }
  if ((await tryGit(['check-ref-format', `refs/heads/${branch}`], baseRepo)) === null) {
    return { sourceBranch: ref };
  }
  const sourceBranch = `refs/remotes/${remote}/${branch}`;
  const result = await fetchRemoteBranchDetailed(
    baseRepo,
    remote,
    branch,
    deadline - Date.now() - KILL_CLEANUP_BUDGET_MS,
    sourceBranch,
  );
  return result.outcome === 'fetched'
    ? { sourceBranch, fetched: true }
    : {
        sourceBranch,
        fetched: false,
        reason: result.outcome,
        staleBase: {
          ...result.staleBase,
          legacyReason: result.outcome,
        },
      };
}

export interface PreferredSourceResolution {
  sourceBranch: string;
  fetched?: boolean;
  reason?: 'not-on-remote' | 'fetch-failed' | 'local-ahead-of-remote';
  staleBase?: WorktreeBaseStaleInfo;
}

const inFlightPreferredResolutions = new Map<string, Promise<PreferredSourceResolution | null>>();

export async function resolvePreferredSourceRef(
  baseRepo: string,
  preferred: string,
  totalBudgetMs: number = NET_TOTAL_BUDGET_MS,
): Promise<PreferredSourceResolution | null> {
  const ref = preferred.trim();
  if (!ref || ref.startsWith('-')) return null;
  if (totalBudgetMs <= 0) return resolvePreferredSourceRefUncached(baseRepo, ref, totalBudgetMs);
  const key = JSON.stringify([await canonicalRepoKey(baseRepo), ref, totalBudgetMs]);
  const existing = inFlightPreferredResolutions.get(key);
  if (existing) return existing;
  const run = resolvePreferredSourceRefUncached(baseRepo, ref, totalBudgetMs).finally(() => {
    if (inFlightPreferredResolutions.get(key) === run) {
      inFlightPreferredResolutions.delete(key);
    }
  });
  inFlightPreferredResolutions.set(key, run);
  return run;
}

async function resolvePreferredSourceRefUncached(
  baseRepo: string,
  ref: string,
  totalBudgetMs: number,
): Promise<PreferredSourceResolution | null> {
  const commitExists = async (candidate: string) =>
    (await tryGit(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${candidate}^{commit}`],
      baseRepo,
    )) !== null;
  const isAncestor = async (ancestor: string, descendant: string) =>
    (await tryGit(['merge-base', '--is-ancestor', ancestor, descendant], baseRepo)) !== null;
  const usableAsIs = async (): Promise<PreferredSourceResolution | null> =>
    (await commitExists(ref)) ? { sourceBranch: ref } : null;

  const remoteForm = await resolveExplicitSourceRef(baseRepo, ref, totalBudgetMs);
  if (remoteForm.fetched === true) return { sourceBranch: remoteForm.sourceBranch, fetched: true };
  if (remoteForm.fetched === false) {
    if (remoteForm.reason === 'not-on-remote') return null;
    return (await commitExists(remoteForm.sourceBranch))
      ? {
          sourceBranch: remoteForm.sourceBranch,
          fetched: false,
          reason: 'fetch-failed',
          ...(remoteForm.staleBase ? { staleBase: remoteForm.staleBase } : {}),
        }
      : null;
  }

  const localName = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
  if (ref.startsWith('refs/') && localName === ref) return usableAsIs();
  if ((await tryGit(['check-ref-format', `refs/heads/${localName}`], baseRepo)) === null) {
    return usableAsIs();
  }
  const localRef = `refs/heads/${localName}`;
  const localExists = await commitExists(localRef);
  const upstreamInfo = localExists
    ? (await tryGit(
        [
          'for-each-ref',
          '--format=%(upstream:remotename)\t%(upstream:remoteref)\t%(upstream)',
          localRef,
        ],
        baseRepo,
      )) || null
    : null;
  const [upstreamRemote, upstreamRemoteRef, upstreamTrackingRef] = upstreamInfo?.split('\t') ?? [];
  const upstream =
    upstreamRemote &&
    upstreamRemoteRef?.startsWith('refs/heads/') &&
    upstreamRemoteRef.length > 'refs/heads/'.length &&
    upstreamTrackingRef?.startsWith('refs/remotes/')
      ? {
          remote: upstreamRemote,
          branch: upstreamRemoteRef.slice('refs/heads/'.length),
          trackingRef: upstreamTrackingRef,
        }
      : null;
  const local: PreferredSourceResolution = { sourceBranch: localName };
  const settle = async (
    refreshed: ExplicitSourceResolution,
    remoteMeta?: { remote: string; remoteBranch: string },
  ): Promise<PreferredSourceResolution | null> => {
    if (refreshed.fetched === undefined) return localExists ? local : usableAsIs();
    if (refreshed.fetched) {
      if (
        localExists &&
        (await isAncestor(refreshed.sourceBranch, localRef)) &&
        !(await isAncestor(localRef, refreshed.sourceBranch))
      ) {
        return {
          sourceBranch: localName,
          fetched: true,
          reason: 'local-ahead-of-remote',
          staleBase: {
            code: 'local-ahead',
            legacyReason: 'local-ahead-of-remote',
            ...(remoteMeta ? { remote: remoteMeta.remote, remoteBranch: remoteMeta.remoteBranch } : {}),
            targetRef: refreshed.sourceBranch,
            recordedAt: new Date().toISOString(),
          },
        };
      }
      return { sourceBranch: refreshed.sourceBranch, fetched: true };
    }
    if (refreshed.reason === 'not-on-remote') {
      return localExists
        ? {
            ...local,
            fetched: false,
            reason: 'not-on-remote',
            ...(refreshed.staleBase ? { staleBase: refreshed.staleBase } : {}),
          }
        : usableAsIs();
    }
    const staleRemoteExists = await commitExists(refreshed.sourceBranch);
    if (
      staleRemoteExists &&
      (!localExists || (await isAncestor(localRef, refreshed.sourceBranch)))
    ) {
      return {
        sourceBranch: refreshed.sourceBranch,
        fetched: false,
        reason: 'fetch-failed',
        ...(refreshed.staleBase ? { staleBase: refreshed.staleBase } : {}),
      };
    }
    if (localExists) {
      return {
        ...local,
        fetched: false,
        reason: 'fetch-failed',
        ...(refreshed.staleBase ? { staleBase: refreshed.staleBase } : {}),
      };
    }
    return usableAsIs();
  };
  if (upstream) {
    return settle(
      await fetchTrackedRemoteBranch(
        baseRepo,
        upstream.remote,
        upstream.branch,
        upstream.trackingRef,
        totalBudgetMs,
      ),
      { remote: upstream.remote, remoteBranch: upstream.branch },
    );
  }
  const remotes = ((await tryGit(['remote'], baseRepo)) ?? '')
    .split('\n')
    .map((name) => name.trim())
    .filter(Boolean);
  const inferredRemote = remotes.includes('origin')
    ? 'origin'
    : remotes.length === 1
      ? remotes[0]
      : null;
  if (!inferredRemote) return localExists ? local : usableAsIs();
  return settle(
    await resolveExplicitSourceRef(
      baseRepo,
      `refs/remotes/${inferredRemote}/${localName}`,
      totalBudgetMs,
    ),
    { remote: inferredRemote, remoteBranch: localName },
  );
}

async function fetchTrackedRemoteBranch(
  baseRepo: string,
  remote: string,
  branch: string,
  trackingRef: string,
  totalBudgetMs: number,
): Promise<ExplicitSourceResolution> {
  const deadline = Date.now() + totalBudgetMs;
  const result = await fetchRemoteBranchDetailed(
    baseRepo,
    remote,
    branch,
    deadline - Date.now() - KILL_CLEANUP_BUDGET_MS,
    trackingRef,
  );
  return result.outcome === 'fetched'
    ? { sourceBranch: trackingRef, fetched: true }
    : {
        sourceBranch: trackingRef,
        fetched: false,
        reason: result.outcome,
        staleBase: {
          ...result.staleBase,
          legacyReason: result.outcome,
        },
      };
}

export async function fetchRemoteBranchDetailed(
  baseRepo: string,
  remote: string,
  remoteBranch: string,
  fetchBudgetMs: number,
  trackingRef = 'refs/remotes/' + remote + '/' + remoteBranch,
): Promise<FetchRemoteBranchOutcome> {
  if (fetchBudgetMs > 0) {
    try {
      await gitExec(
        ['fetch', '--quiet', remote, `+refs/heads/${remoteBranch}:${trackingRef}`],
        baseRepo,
        {
          ...boundedNetworkGitOpts(fetchBudgetMs),
          extraEnv: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
        },
      );
      return { outcome: 'fetched' };
    } catch (err) {
      const staleBase = buildWorktreeBaseFetchFailure({
        err,
        remote,
        remoteBranch,
        targetRef: trackingRef,
      });
      const outcome = staleBase.code === 'not-on-remote' ? 'not-on-remote' : 'fetch-failed';
      log.warn(
        `[freshBase] fetch ${remote}/${remoteBranch} 失败 (${staleBase.code}),退用本地已有远端 ref:`,
        staleBase.errorSummary ?? '',
      );
      return {
        outcome,
        staleBase: {
          ...staleBase,
          legacyReason: outcome,
        },
      };
    }
  }
  log.warn(
    `[freshBase] 网络总预算已耗尽,跳过 fetch ${remote}/${remoteBranch},退用本地已有远端 ref`,
  );
  return {
    outcome: 'fetch-failed',
    staleBase: buildWorktreeBaseFetchFailure({
      budgetExhausted: true,
      remote,
      remoteBranch,
      targetRef: trackingRef,
      legacyReason: 'fetch-failed',
    }),
  };
}

export async function refreshSelectedDefaultSourceDetailed(
  baseRepo: string,
  sourceBranch: string,
  totalBudgetMs = NET_TOTAL_BUDGET_MS,
): Promise<WorktreeBaseStaleInfo | null> {
  if (!sourceBranch?.startsWith('refs/remotes/origin/')) return null;
  if (totalBudgetMs <= 0) return null;
  const key = JSON.stringify([await canonicalRepoKey(baseRepo), sourceBranch, totalBudgetMs]);
  const existing = inFlightDefaultRefreshes.get(key);
  if (existing) return existing;
  const run = (async (): Promise<WorktreeBaseStaleInfo | null> => {
    const deadline = Date.now() + totalBudgetMs;
    try {
      if (sourceBranch !== (await readOriginDefaultBranch(baseRepo))) return null;
      const remoteBranch = sourceBranch.slice('refs/remotes/origin/'.length);
      const outcome = await fetchRemoteBranchDetailed(
        baseRepo,
        'origin',
        remoteBranch,
        deadline - Date.now() - KILL_CLEANUP_BUDGET_MS,
        sourceBranch,
      );
      return outcome.outcome === 'fetched' ? null : outcome.staleBase;
    } catch (err) {
      log.warn('[freshBase] 默认源分支探测失败，使用本地已有 ref');
      return buildWorktreeBaseFetchFailure({
        err,
        remote: 'origin',
        remoteBranch: sourceBranch.slice('refs/remotes/origin/'.length),
        targetRef: sourceBranch,
        legacyReason: 'fetch-failed',
      });
    }
  })().finally(() => {
    if (inFlightDefaultRefreshes.get(key) === run) {
      inFlightDefaultRefreshes.delete(key);
    }
  });
  inFlightDefaultRefreshes.set(key, run);
  return run;
}

export async function refreshSelectedDefaultSource(
  baseRepo: string,
  sourceBranch: string,
  totalBudgetMs = NET_TOTAL_BUDGET_MS,
): Promise<void> {
  await refreshSelectedDefaultSourceDetailed(baseRepo, sourceBranch, totalBudgetMs);
}
