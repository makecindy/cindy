import { gitExec, KILL_CLEANUP_BUDGET_MS, type GitExecOpts } from './gitExec';
import { createLogger } from '../logger';
import { readOriginDefaultBranch } from './branchSync';
import { canonicalRepoKey } from './worktreeConcurrency';

const log = createLogger('worktree');

const inFlightFreshResolutions = new Map<string, Promise<FreshSourceResolution>>();
const inFlightDefaultRefreshes = new Map<string, Promise<void>>();

export const NET_TOTAL_BUDGET_MS = 15_000;
const LS_REMOTE_TIMEOUT_MS = 10_000;

export function boundedNetworkGitOpts(timeoutMs: number): GitExecOpts {
  return { timeoutMs, extraEnv: { GIT_TERMINAL_PROMPT: '0' } };
}

export interface FreshSourceResolution {
  sourceBranch: string;
  fetched: boolean;
  reason?: string;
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
  const lsRemoteBudgetMs = stepBudgetMs(LS_REMOTE_TIMEOUT_MS);
  if (lsRemoteBudgetMs > 0) {
    defaultBranch =
      (
        await tryGit(
          ['ls-remote', '--symref', remote, 'HEAD'],
          baseRepo,
          boundedNetworkGitOpts(lsRemoteBudgetMs),
        )
      )?.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m)?.[1] ?? null;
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
  if (!defaultBranch)
    return { sourceBranch: fallback, fetched: false, reason: 'no-default-branch' };

  const fetched = await fetchRemoteDefaultBranch(
    baseRepo,
    remote,
    defaultBranch,
    stepBudgetMs(totalBudgetMs),
  );

  const remoteRef = `refs/remotes/${remote}/${defaultBranch}`;
  if (
    (await tryGit(
      ['rev-parse', '--verify', `refs/remotes/${remote}/${defaultBranch}`],
      baseRepo,
    )) !== null
  ) {
    if (fetched) {
      if (
        fallback === defaultBranch &&
        (await tryGit(['merge-base', '--is-ancestor', remoteRef, fallback], baseRepo)) !== null
      ) {
        return { sourceBranch: fallback, fetched: true, reason: 'local-default-ahead-of-remote' };
      }
      return { sourceBranch: remoteRef, fetched: true };
    }
    const staleRefBehindFallback =
      (await tryGit(['merge-base', '--is-ancestor', remoteRef, fallback], baseRepo)) !== null;
    if (staleRefBehindFallback) {
      return { sourceBranch: fallback, fetched: false, reason: 'stale-remote-ref-behind-fallback' };
    }
    return { sourceBranch: remoteRef, fetched: false, reason: 'stale-remote-ref' };
  }
  return { sourceBranch: fallback, fetched: false, reason: 'remote-ref-missing' };
}

export interface ExplicitSourceResolution {
  sourceBranch: string;
  fetched?: boolean;
  reason?: 'not-on-remote' | 'fetch-failed';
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
  const outcome = await fetchRemoteBranch(
    baseRepo,
    remote,
    branch,
    deadline - Date.now() - KILL_CLEANUP_BUDGET_MS,
  );
  return outcome === 'fetched'
    ? { sourceBranch, fetched: true }
    : { sourceBranch, fetched: false, reason: outcome };
}

export interface PreferredSourceResolution {
  sourceBranch: string;
  fetched?: boolean;
  reason?: 'not-on-remote' | 'fetch-failed' | 'local-ahead-of-remote';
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
      ? { sourceBranch: remoteForm.sourceBranch, fetched: false, reason: 'fetch-failed' }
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
          '--format=%(upstream:remotename)	%(upstream:remoteref)	%(upstream)',
          localRef,
        ],
        baseRepo,
      )) || null
    : null;
  const [upstreamRemote, upstreamRemoteRef, upstreamTrackingRef] = upstreamInfo?.split('	') ?? [];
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
  ): Promise<PreferredSourceResolution | null> => {
    if (refreshed.fetched === undefined) return localExists ? local : usableAsIs();
    if (refreshed.fetched) {
      if (
        localExists &&
        (await isAncestor(refreshed.sourceBranch, localRef)) &&
        !(await isAncestor(localRef, refreshed.sourceBranch))
      ) {
        return { sourceBranch: localName, fetched: true, reason: 'local-ahead-of-remote' };
      }
      return { sourceBranch: refreshed.sourceBranch, fetched: true };
    }
    if (refreshed.reason === 'not-on-remote') {
      return localExists ? { ...local, fetched: false, reason: 'not-on-remote' } : usableAsIs();
    }
    const staleRemoteExists = await commitExists(refreshed.sourceBranch);
    if (
      staleRemoteExists &&
      (!localExists || (await isAncestor(localRef, refreshed.sourceBranch)))
    ) {
      return { sourceBranch: refreshed.sourceBranch, fetched: false, reason: 'fetch-failed' };
    }
    if (localExists) return { ...local, fetched: false, reason: 'fetch-failed' };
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
  );
}

async function fetchRemoteDefaultBranch(
  baseRepo: string,
  remote: string,
  defaultBranch: string,
  fetchBudgetMs: number,
): Promise<boolean> {
  return (await fetchRemoteBranch(baseRepo, remote, defaultBranch, fetchBudgetMs)) === 'fetched';
}

async function fetchTrackedRemoteBranch(
  baseRepo: string,
  remote: string,
  branch: string,
  trackingRef: string,
  totalBudgetMs: number,
): Promise<ExplicitSourceResolution> {
  const deadline = Date.now() + totalBudgetMs;
  const outcome = await fetchRemoteBranch(
    baseRepo,
    remote,
    branch,
    deadline - Date.now() - KILL_CLEANUP_BUDGET_MS,
    trackingRef,
  );
  return outcome === 'fetched'
    ? { sourceBranch: trackingRef, fetched: true }
    : { sourceBranch: trackingRef, fetched: false, reason: outcome };
}

async function fetchRemoteBranch(
  baseRepo: string,
  remote: string,
  defaultBranch: string,
  fetchBudgetMs: number,
  trackingRef = 'refs/remotes/' + remote + '/' + defaultBranch,
): Promise<'fetched' | 'not-on-remote' | 'fetch-failed'> {
  let outcome: 'fetched' | 'not-on-remote' | 'fetch-failed' = 'fetch-failed';
  if (fetchBudgetMs > 0) {
    try {
      await gitExec(
        ['fetch', '--quiet', remote, `+refs/heads/${defaultBranch}:${trackingRef}`],
        baseRepo,
        {
          ...boundedNetworkGitOpts(fetchBudgetMs),
          extraEnv: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
        },
      );
      outcome = 'fetched';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/couldn't find remote ref/i.test(msg)) outcome = 'not-on-remote';
      log.warn(`[freshBase] fetch ${remote}/${defaultBranch} 失败,退用本地已有远端 ref:`, msg);
    }
  } else {
    log.warn(
      `[freshBase] 网络总预算已耗尽,跳过 fetch ${remote}/${defaultBranch},退用本地已有远端 ref`,
    );
  }

  return outcome;
}

export async function refreshSelectedDefaultSource(
  baseRepo: string,
  sourceBranch: string,
  totalBudgetMs = NET_TOTAL_BUDGET_MS,
): Promise<void> {
  if (!sourceBranch?.startsWith('refs/remotes/origin/')) return;
  if (totalBudgetMs <= 0) return;
  const key = JSON.stringify([await canonicalRepoKey(baseRepo), sourceBranch, totalBudgetMs]);
  const existing = inFlightDefaultRefreshes.get(key);
  if (existing) return existing;
  const run = (async () => {
    const deadline = Date.now() + totalBudgetMs;
    try {
      if (sourceBranch !== (await readOriginDefaultBranch(baseRepo))) return;
      await fetchRemoteDefaultBranch(
        baseRepo,
        'origin',
        sourceBranch.slice('refs/remotes/origin/'.length),
        deadline - Date.now() - KILL_CLEANUP_BUDGET_MS,
      );
    } catch {
      log.warn('[freshBase] 默认源分支探测失败，使用本地已有 ref');
    }
  })().finally(() => {
    if (inFlightDefaultRefreshes.get(key) === run) {
      inFlightDefaultRefreshes.delete(key);
    }
  });
  inFlightDefaultRefreshes.set(key, run);
  return run;
}
