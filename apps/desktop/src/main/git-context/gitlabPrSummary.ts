import { assertSafeBaseUrl, fetchWithSafeRedirect } from '@cindy/gitlab-client';
import { isPrHost, sessionPrUrl, type PrChecksSummary } from '@cindy/maker-shared';
import type { GitlabAuthHeader } from './glabCliTokenSource';
import type { PrRemoteState, PrStatusQuery } from './prStatusService';

export const GITLAB_MR_QUERY = `query MrStatus($path: ID!, $iid: String!) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) {
      state draft title webUrl sourceBranch diffHeadSha conflicts
      resolvableDiscussionsCount resolvedDiscussionsCount
      headPipeline { status jobs(retried: false, first: 100) { count nodes { status allowFailure } pageInfo { hasNextPage } } }
    }
  }
}`;

type MergeRequest = {
  state: string;
  draft: boolean;
  conflicts?: boolean | null;
  title: string;
  sourceBranch: string;
  diffHeadSha: string;
  resolvableDiscussionsCount: number | null;
  resolvedDiscussionsCount: number | null;
  headPipeline: null | {
    status: string;
    jobs: {
      count: number;
      nodes: Array<{ status: string; allowFailure?: boolean }>;
      pageInfo: { hasNextPage: boolean };
    };
  };
};

export function gitlabChecks(mr: MergeRequest): PrChecksSummary | null {
  const pipeline = mr.headPipeline;
  if (!mr.diffHeadSha) return null;
  if (pipeline === null) return { total: 0, failed: 0, passed: 0, pending: 0, skipped: 0 };
  if (!pipeline) return null;
  const jobs = pipeline.jobs;
  if (
    !jobs ||
    jobs.pageInfo?.hasNextPage !== false ||
    !Array.isArray(jobs.nodes) ||
    jobs.count !== jobs.nodes.length
  )
    return null;
  const counts: PrChecksSummary = {
    total: jobs.count,
    failed: 0,
    pending: 0,
    passed: 0,
    skipped: 0,
  };
  for (const job of jobs.nodes) {
    const status = job?.status?.toUpperCase();
    if (status === 'SUCCESS') counts.passed++;
    else if (status === 'SKIPPED' || (status === 'MANUAL' && job.allowFailure === true))
      counts.skipped++;
    else if (status === 'FAILED' || status === 'CANCELED') counts.failed++;
    else if (
      [
        'CREATED',
        'WAITING_FOR_RESOURCE',
        'PREPARING',
        'PENDING',
        'RUNNING',
        'MANUAL',
        'SCHEDULED',
      ].includes(status)
    )
      counts.pending++;
    else return null;
  }
  return counts;
}

export async function fetchGitlabMr(
  token: string,
  q: PrStatusQuery,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  authHeader: GitlabAuthHeader = 'Authorization',
): Promise<PrRemoteState> {
  if (q.provider !== 'gitlab' || !isPrHost(q.host)) throw new Error('INVALID_GITLAB_IDENTITY');
  const origin = `https://${q.host.toLowerCase()}`;
  const response = await gitlabRequest(origin, '/api/graphql', token, fetchImpl, authHeader, {
    method: 'POST',
    signal,
    body: JSON.stringify({
      query: GITLAB_MR_QUERY,
      variables: { path: `${q.owner}/${q.repo}`, iid: String(q.prNumber) },
    }),
  });
  const payload = (await response.json()) as {
    data?: { project?: { mergeRequest?: MergeRequest } };
    errors?: unknown[];
  };
  if (payload.errors?.length) throw new Error('GITLAB_QUERY_FAILED');
  const mr = payload.data?.project?.mergeRequest;
  if (!mr) throw Object.assign(new Error('GITLAB_MR_NOT_FOUND'), { status: 404 });
  if (!['opened', 'closed', 'merged', 'locked'].includes(mr.state))
    throw new Error('GITLAB_STATE_UNKNOWN');
  const total = mr.resolvableDiscussionsCount;
  const resolved = mr.resolvedDiscussionsCount;
  return {
    state: mr.state === 'opened' ? 'open' : 'closed',
    merged: mr.state === 'merged',
    draft: mr.draft,
    conflicts: typeof mr.conflicts === 'boolean' ? mr.conflicts : null,
    title: mr.title,
    html_url: sessionPrUrl(q),
    branch: mr.sourceBranch,
    head_sha: mr.diffHeadSha,
    unresolved_count:
      Number.isSafeInteger(total) &&
      Number.isSafeInteger(resolved) &&
      total! >= resolved! &&
      resolved! >= 0
        ? total! - resolved!
        : null,
    checks: gitlabChecks(mr),
  };
}

function parseGitlabRateLimit(
  headers: Headers,
  status: number,
  now = Date.now(),
): { rateLimited: boolean; retryAfterMs?: number } {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return { rateLimited: true, retryAfterMs: Math.ceil(seconds * 1000) };
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs) && dateMs > now) {
      return { rateLimited: true, retryAfterMs: dateMs - now };
    }
    return { rateLimited: true };
  }
  const remainingExhausted = headers.get('ratelimit-remaining')?.trim() === '0';
  if (status !== 429 && !remainingExhausted) return { rateLimited: false };
  const resetSec = Number(headers.get('ratelimit-reset')?.trim());
  if (Number.isFinite(resetSec) && resetSec > 0) {
    const delta = resetSec * 1000 - now;
    if (delta > 0) return { rateLimited: true, retryAfterMs: delta };
  }
  const resetTime = headers.get('ratelimit-resettime')?.trim();
  if (resetTime) {
    const dateMs = Date.parse(resetTime);
    if (Number.isFinite(dateMs) && dateMs > now) {
      return { rateLimited: true, retryAfterMs: dateMs - now };
    }
  }
  return { rateLimited: true };
}

async function gitlabRequest(
  origin: string,
  path: string,
  token: string,
  fetchImpl: typeof fetch,
  authHeader: GitlabAuthHeader,
  init: RequestInit = {},
) {
  assertSafeBaseUrl(origin);
  const response = await fetchWithSafeRedirect(
    origin + path,
    {
      ...init,
      headers: {
        [authHeader]: authHeader === 'Authorization' ? `Bearer ${token}` : token,
        'Content-Type': 'application/json',
      },
      signal: init.signal ?? AbortSignal.timeout(15_000),
    },
    undefined,
    async (input, init) => {
      const target = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (target.origin !== origin) throw new Error('INVALID_GITLAB_ORIGIN');
      return fetchImpl(input, init);
    },
  );
  if (!response.ok) {
    const rateLimit =
      response.status === 429 || response.status === 403
        ? parseGitlabRateLimit(response.headers, response.status)
        : { rateLimited: false };
    throw Object.assign(new Error('GITLAB_QUERY_FAILED'), {
      status: response.status,
      ...(rateLimit.rateLimited ? { rateLimited: true } : {}),
      ...(rateLimit.retryAfterMs !== undefined ? { retryAfterMs: rateLimit.retryAfterMs } : {}),
    });
  }
  return response;
}

export async function fetchGitlabMrStatus(
  token: string,
  q: PrStatusQuery,
  fetchImpl: typeof fetch,
  authHeader: GitlabAuthHeader = 'Authorization',
): Promise<PrRemoteState> {
  if (q.provider !== 'gitlab' || !isPrHost(q.host)) throw new Error('INVALID_GITLAB_IDENTITY');
  const project = encodeURIComponent(`${q.owner}/${q.repo}`);
  const rest = gitlabRequest(
    `https://${q.host.toLowerCase()}`,
    `/api/v4/projects/${project}/merge_requests/${q.prNumber}`,
    token,
    fetchImpl,
    authHeader,
    { signal: AbortSignal.timeout(10_000) },
  ).then(response => response.json());
  const summary = fetchGitlabMr(token, q, fetchImpl, AbortSignal.timeout(3_000), authHeader).catch(() => null);
  const [mr, extra] = await Promise.all([rest, summary]);
  if (
    mr?.iid !== q.prNumber ||
    !['opened', 'closed', 'merged', 'locked'].includes(mr.state) ||
    typeof mr.title !== 'string' ||
    typeof mr.source_branch !== 'string'
  )
    throw new Error('GITLAB_STATE_UNKNOWN');
  const sameHead = !!mr.sha && extra?.head_sha === mr.sha;
  return {
    state: mr.state === 'opened' ? 'open' : 'closed',
    merged: mr.state === 'merged',
    draft: (mr.draft ?? mr.work_in_progress) === true,
    title: mr.title,
    html_url: sessionPrUrl(q),
    branch: mr.source_branch,
    head_sha: mr.sha,
    base_branch: mr.target_branch,
    conflicts: typeof mr.has_conflicts === 'boolean' ? mr.has_conflicts : null,
    unresolved_count: sameHead ? extra?.unresolved_count : null,
    comment_count:
      Number.isSafeInteger(mr.user_notes_count) && mr.user_notes_count >= 0 ? mr.user_notes_count : null,
    checks: sameHead ? extra?.checks : null,
    metadata: {
      merged_at: mr.merged_at,
      closed_at: mr.closed_at,
      user_notes_count: mr.user_notes_count,
      pipeline_status: mr.head_pipeline?.status,
      pipeline_id: mr.head_pipeline?.id,
      pipeline_finished_at: mr.head_pipeline?.finished_at,
      blocking_discussions_resolved: mr.blocking_discussions_resolved,
    },
  };
}
