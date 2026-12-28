export const WORKTREE_BASE_STALE_CODES = [
  'network',
  'auth',
  'timeout',
  'not-on-remote',
  'local-ahead',
  'no-default-branch',
  'unknown',
] as const;

export type WorktreeBaseStaleCode = (typeof WORKTREE_BASE_STALE_CODES)[number];

export interface WorktreeBaseStaleInfo {
  code: WorktreeBaseStaleCode;
  legacyReason?: string;
  remote?: string;
  remoteBranch?: string;
  targetRef?: string;
  baseCommit?: string;
  errorSummary?: string;
  recordedAt: string;
}

export const WORKTREE_BASE_REFRESH_BLOCKED_REASONS = [
  'no-worktree',
  'pending-checkout',
  'background-checkout',
  'no-remote',
  'dirty',
  'unmerged',
  'git-operation-in-progress',
  'local-commits',
  'diverged',
  'detached-head',
  'branch-changed',
  'not-fast-forward',
  'busy',
  'status-check-failed',
] as const;

export type WorktreeBaseRefreshBlockedReason = (typeof WORKTREE_BASE_REFRESH_BLOCKED_REASONS)[number];

export type WorktreeBaseStatus =
  | { state: 'fresh' }
  | {
      state: 'stale';
      staleBase: WorktreeBaseStaleInfo;
      sourceBranch: string;
      branch: string;
      name: string;
      pendingCommit?: boolean;
    };

export type WorktreeBaseRefreshResult =
  | {
      ok: true;
      status: 'updated' | 'up-to-date';
      previousCommit?: string;
      currentCommit?: string;
      updatedCommits?: number;
      targetRef?: string;
    }
  | {
      ok: false;
      status: 'fetch-failed';
      staleBase: WorktreeBaseStaleInfo;
    }
  | {
      ok: false;
      status: 'fetched-not-fast-forwarded';
      blockedReason: WorktreeBaseRefreshBlockedReason;
      targetRef?: string;
      remoteCommit?: string;
      currentCommit?: string;
      behindCommits?: number;
      aheadCommits?: number;
    };

export function classifyWorktreeBaseFetchFailureText(input: {
  rawMessage?: string;
  timedOut?: boolean;
  budgetExhausted?: boolean;
}): WorktreeBaseStaleCode {
  if (input.budgetExhausted || input.timedOut) return 'timeout';
  const text = input.rawMessage ?? '';
  if (/couldn['’]?t find remote ref|remote ref .* does not exist|no such ref was fetched/i.test(text)) {
    return 'not-on-remote';
  }
  if (/\btimed out\b|\btimeout\b|\bdeadline exceeded\b|\boperation timed out\b|\betimedout\b/i.test(text)) {
    return 'timeout';
  }
  if (
    /authentication failed|invalid username or (?:password|token)|could not read username|could not read password|terminal prompts disabled|permission denied\s*\(publickey|host key verification failed|publickey|http basic:\s*access denied|the requested url returned error:\s*(?:401|403)\b|access denied|logon failed|credential|forbidden|authentication required/i.test(
      text,
    )
  ) {
    return 'auth';
  }
  if (
    /could not resolve host|unable to access|failed to connect|connection refused|connection reset|network is unreachable|no route to host|temporary failure in name resolution|name or service not known|nodename nor servname provided|\bssl\b|\btls\b|gnutls|schannel|proxy|remote end hung up unexpectedly|early eof|rpc failed|recv failure|send failure|could not read from remote repository|econnrefused|econnreset|enetunreach|ehostunreach|enotfound/i.test(
      text,
    )
  ) {
    return 'network';
  }
  return 'unknown';
}

export function formatWorktreeBaseTargetLabel(
  info: Pick<WorktreeBaseStaleInfo, 'remote' | 'remoteBranch' | 'targetRef'> | undefined,
  fallbackSourceBranch?: string,
): string {
  if (info?.remote && info.remoteBranch) {
    return `${info.remote}/${info.remoteBranch}`;
  }
  const ref = info?.targetRef ?? fallbackSourceBranch ?? '';
  if (ref.startsWith('refs/remotes/')) {
    return ref.slice('refs/remotes/'.length);
  }
  if (ref.startsWith('refs/heads/')) {
    return ref.slice('refs/heads/'.length);
  }
  return ref;
}

export function isWorktreeBaseStaleCode(value: unknown): value is WorktreeBaseStaleCode {
  return typeof value === 'string' && (WORKTREE_BASE_STALE_CODES as readonly string[]).includes(value);
}

export function worktreeBaseStaleSignature(info: WorktreeBaseStaleInfo): string {
  return JSON.stringify([
    info.code,
    info.remote ?? '',
    info.remoteBranch ?? '',
    info.targetRef ?? '',
    info.baseCommit ?? '',
    info.recordedAt,
  ]);
}
