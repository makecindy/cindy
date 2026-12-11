export type PrProvider = 'github' | 'gitlab';

export interface PrIdentity {
  provider?: PrProvider;
  host?: string;
  owner: string;
  repo: string;
  prNumber: number;
}

export function prStatusQuery(ref: PrIdentity): PrIdentity {
  return {
    owner: ref.owner,
    repo: ref.repo,
    prNumber: ref.prNumber,
    ...(ref.provider === 'gitlab' ? { provider: ref.provider, host: ref.host } : {}),
  };
}

export function prNumberLabel(ref: PrIdentity): string {
  return `${ref.provider === 'gitlab' ? '!' : '#'}${ref.prNumber}`;
}

export function prKindLabel(ref: PrIdentity): 'PR' | 'MR' {
  return ref.provider === 'gitlab' ? 'MR' : 'PR';
}

export async function remotePrStatuses(
  queries: PrIdentity[],
  sessionId: string,
  invoke: (channel: string, args: unknown[]) => Promise<unknown>,
  reportError?: (error: unknown) => void,
): Promise<PrStatusResult[]> {
  const results: PrStatusResult[] = [];
  for (const provider of ['github', 'gitlab'] as const) {
    const selected = queries.filter((q) => (q.provider ?? 'github') === provider);
    if (!selected.length) continue;
    try {
      const value = await invoke(
        provider === 'gitlab' ? 'git-context:mr-status' : 'git-context:pr-status',
        [{ sessionId, queries: selected }],
      );
      if (Array.isArray(value)) results.push(...(value as PrStatusResult[]));
    } catch (error) {
      if (provider === 'github') throw error;
      reportError?.(error);
      const structuredCode =
        error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const message =
        error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      const code =
        typeof structuredCode === 'string'
          ? structuredCode
          : (/(?:^|: Error: )\[([A-Z0-9_]+)\]/.exec(message)?.[1] ??
            /^([A-Z0-9_]+)(?=:|$)/.exec(message)?.[1]);
      const reason =
        code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' ||
        code === 'CHANNEL_NOT_ALLOWED' ||
        code === 'UNSUPPORTED_CAPABILITY'
          ? ('unsupported' as const)
          : ('fetch-failed' as const);
      results.push(...selected.map((q) => ({ ...q, ok: false as const, reason })));
    }
  }
  return results;
}

export interface SessionPrRef extends PrIdentity {
  id: string;
  sessionId: string;
  owner: string;
  repo: string;
  prNumber: number;
  url: string;
  firstSeenAt: number;
  lastSeenAt: number;
  pinned?: boolean;
  priority?: number;
  manuallyAdded?: boolean;
  removedAt?: number | null;
  associationSource?: string;
  associationOrigin?: string | null;
}

export interface PrChecksSummary {
  total: number;
  failed: number;
  passed: number;
  pending: number;
  skipped: number;
}

export type SessionPrRefAction =
  | { action: 'add'; url: string }
  | { action: 'reorder'; ids: string[] }
  | {
      action: 'remove' | 'restore' | 'pin' | 'unpin';
      id: string;
    };

export type PrStatusKind = 'open' | 'draft' | 'merged' | 'closed';

export function shouldShowPrAttentionDot(
  kind: PrStatusKind | null,
  unresolvedCount: number | null | undefined,
  failedChecksCount?: number | null,
): boolean {
  if (kind !== 'open' && kind !== 'draft') return false;
  return (
    (unresolvedCount != null && unresolvedCount > 0) ||
    (failedChecksCount != null && failedChecksCount > 0)
  );
}

export type PrStatusResult =
  | {
      ok: true;
      provider?: PrProvider;
      host?: string;
      owner: string;
      repo: string;
      prNumber: number;
      status: PrStatusKind;
      title: string;
      htmlUrl: string;
      branch: string;
      unresolvedCount: number | null;
      commentCount?: number | null;
      checks?: PrChecksSummary | null;
      mergeState?: string | null;
      conflicts?: boolean | null;
      reviewDecision?: string | null;
      headSha?: string;
      baseBranch?: string;
      observedAt?: number;
      revision?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      ok: false;
      provider?: PrProvider;
      host?: string;
      owner: string;
      repo: string;
      prNumber: number;
      reason: PrStatusFailureReason;
      authExpired?: boolean;
    };

export type PrStatusFailureReason =
  | 'gh-missing'
  | 'gh-not-logged-in'
  | 'gh-sso-required'
  | 'glab-missing'
  | 'glab-not-logged-in'
  | 'unsupported'
  | 'no-token'
  | 'not-found'
  | 'fetch-failed';

export type PrStatusItemTone = 'good' | 'bad' | 'wait' | 'neutral';
export type PrStatusItemKey =
  | 'checksFailed' | 'checksPending' | 'checksPassed' | 'checksSkipped' | 'threadsOpen' | 'threadsNone'
  | 'merged' | 'closed' | 'draft'
  | 'mergeConflict' | 'mergeBehind' | 'mergeReady' | 'mergeChanges' | 'mergeApproval' | 'mergeWaiting';

export function prStatusItemKeys(
  status: Extract<PrStatusResult, { ok: true }>,
): Array<{ tone: PrStatusItemTone; key: PrStatusItemKey; count?: number }> {
  const items: Array<{ tone: PrStatusItemTone; key: PrStatusItemKey; count?: number }> = [];
  const checks = status.checks;
  if (checks && checks.total > 0) {
    if (checks.failed > 0) items.push({ tone: 'bad', key: 'checksFailed', count: checks.failed });
    if (checks.pending > 0) items.push({ tone: 'wait', key: 'checksPending', count: checks.pending });
    if (checks.passed > 0) items.push({ tone: 'good', key: 'checksPassed', count: checks.passed });
    if (checks.skipped > 0) items.push({ tone: 'neutral', key: 'checksSkipped', count: checks.skipped });
  }
  if (status.unresolvedCount !== null) {
    items.push(status.unresolvedCount > 0
      ? { tone: 'wait', key: 'threadsOpen', count: status.unresolvedCount }
      : { tone: 'good', key: 'threadsNone' });
  }
  if (status.status === 'merged') items.push({ tone: 'good', key: 'merged' });
  else if (status.status === 'closed') items.push({ tone: 'wait', key: 'closed' });
  else if (status.status === 'draft') items.push({ tone: 'wait', key: 'draft' });
  else if (status.mergeState !== undefined || status.reviewDecision !== undefined) {
    if (status.mergeState === 'DIRTY') items.push({ tone: 'bad', key: 'mergeConflict' });
    else if (status.mergeState === 'BEHIND') items.push({ tone: 'wait', key: 'mergeBehind' });
    else if (status.mergeState === 'CLEAN') items.push({ tone: 'good', key: 'mergeReady' });
    else if (status.reviewDecision === 'CHANGES_REQUESTED') items.push({ tone: 'wait', key: 'mergeChanges' });
    else if (status.reviewDecision === 'REVIEW_REQUIRED') items.push({ tone: 'wait', key: 'mergeApproval' });
    else items.push({ tone: 'wait', key: 'mergeWaiting' });
  }
  return items;
}

export const MAX_STATUS_QUERIES = 3;

export const PR_STATUS_REFRESH_INTERVAL_MS = 90_000;

export function prStatusKey(ref: PrIdentity): string {
  return `${ref.provider ?? 'github'}:${(ref.host ?? 'github.com').toLowerCase()}/${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.prNumber}`;
}

export function sessionPrUrl(ref: PrIdentity): string {
  const project = `${ref.owner}/${ref.repo}`.split('/').map(encodeURIComponent).join('/');
  if (ref.provider === 'gitlab') {
    if (!isPrHost(ref.host)) return '';
    return `https://${ref.host.toLowerCase()}/${project}/-/merge_requests/${ref.prNumber}`;
  }
  return `https://github.com/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/pull/${ref.prNumber}`;
}

export function isPrHost(host: unknown): host is string {
  if (typeof host !== 'string' || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) return false;
  try {
    return new URL(`https://${host}`).hostname === host.toLowerCase();
  } catch {
    return false;
  }
}

export function parseSessionPrUrl(value: string): (PrIdentity & { url: string }) | null {
  if (value.length > 2048 || !value.startsWith('https://')) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !isPrHost(url.hostname)) return null;
    const github = url.hostname === 'github.com'
      ? /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks))?\/?$/.exec(url.pathname)
      : null;
    const gitlab = /^\/((?:[A-Za-z0-9_.-]+\/)+)([A-Za-z0-9_.-]+)\/-\/merge_requests\/([1-9]\d*)(?:\/(?:diffs|commits|pipelines))?\/?$/.exec(url.pathname);
    if (!github && !gitlab) return null;
    const match = (github ?? gitlab)!;
    const prNumber = Number(match[3]);
    if (!Number.isSafeInteger(prNumber)) return null;
    const owner = (github ? match[1] : match[1].slice(0, -1)).toLowerCase();
    const repo = match[2].toLowerCase();
    if (`${owner}/${repo}`.split('/').some(part => part === '.' || part === '..')) return null;
    const ref: PrIdentity = { provider: github ? 'github' : 'gitlab', host: url.hostname, owner, repo, prNumber };
    return { ...ref, url: sessionPrUrl(ref) };
  } catch { return null; }
}

export function cardPrSlotKey(value: string): string | null {
  const short = /^([a-z\d_.-]{1,100}\/[a-z\d_.-]{1,100})#([1-9]\d{0,8})$/i.exec(value.trim());
  if (short) return short[0].toLowerCase();
  const ref = parseSessionPrUrl(value);
  return ref?.provider === 'gitlab' && value.toLowerCase() === ref.url ? prStatusKey(ref) : null;
}

export function cardPrLinkKey(url: string): string | undefined {
  const ref = parseSessionPrUrl(url.replace(/^https:\/\/www\.github\.com\//i, 'https://github.com/'));
  if (!ref) return undefined;
  return ref.provider === 'gitlab' ? prStatusKey(ref) : `${ref.owner}/${ref.repo}#${ref.prNumber}`;
}

export function qualifiedCardPrKey(key: string | null): string | null {
  return key && (key.startsWith('gitlab:') ? key : `github:github.com/${key}`);
}
