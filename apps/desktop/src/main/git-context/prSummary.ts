import type { GithubClient } from '@cindy/github-client';
import type { PrChecksSummary } from '@cindy/maker-shared';
import type { PrRemoteState, PrStatusQuery } from './prStatusService';

interface StateCount {
  state: string;
  count: number;
}
interface RollupNode {
  __typename?: string;
  databaseId?: number | null;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  checkSuite?: {
    databaseId?: number | null;
    app?: { slug?: string | null } | null;
    workflowRun?: { workflow?: { databaseId?: number | null } | null } | null;
  } | null;
}

/** Stable job identity; null keeps the run ungrouped (raw counts) rather than risk merging jobs. */
function checkRunKey(node: RollupNode): string | null {
  const slug = node.checkSuite?.app?.slug;
  if (!slug || !node.name) return null;
  const workflowRun = node.checkSuite?.workflowRun;
  // Workflow display names are not unique; only the workflow id separates same-named workflows.
  if (workflowRun || slug === 'github-actions') {
    const workflowId = workflowRun?.workflow?.databaseId;
    if (typeof workflowId !== 'number' || !Number.isSafeInteger(workflowId)) return null;
    return [slug, workflowId, node.name].join('\u0000');
  }
  return [slug, '', node.name].join('\u0000');
}
interface RollupCounts {
  totalCount: number;
  checkRunCountsByState: StateCount[] | null;
  statusContextCountsByState: StateCount[] | null;
  nodes?: RollupNode[] | null;
  pageInfo?: { hasNextPage: boolean } | null;
}

/**
 * GitHub's rollup counts every check run on the head, including runs superseded by a newer
 * execution of the same job (e.g. a concurrency-cancelled duplicate workflow run). Like
 * required-check evaluation, for each app/workflow id/name only the newest check suite counts.
 * Same-named runs inside one suite (e.g. matrix jobs with a fixed name) are independent and all
 * count. Without the complete node list the GitHub counts are kept as-is, so a real failure is
 * never hidden.
 */
function withoutSupersededRuns(counts: RollupCounts): RollupCounts {
  const { nodes, checkRunCountsByState } = counts;
  if (!nodes || !checkRunCountsByState) return counts;
  if (counts.pageInfo?.hasNextPage !== false || nodes.length !== counts.totalCount) return counts;
  // key → suite id → runs of that suite and their newest run id.
  const groups = new Map<string, Map<number, { newest: number; runs: RollupNode[] }>>();
  for (const node of nodes) {
    if (node.__typename !== 'CheckRun') continue;
    const id = node.databaseId;
    const suiteId = node.checkSuite?.databaseId;
    const key = checkRunKey(node);
    if (key === null || typeof id !== 'number' || !Number.isSafeInteger(id)) continue;
    if (typeof suiteId !== 'number' || !Number.isSafeInteger(suiteId)) continue;
    const suites = groups.get(key) ?? new Map<number, { newest: number; runs: RollupNode[] }>();
    const suite = suites.get(suiteId) ?? { newest: id, runs: [] };
    suite.newest = Math.max(suite.newest, id);
    suite.runs.push(node);
    suites.set(suiteId, suite);
    groups.set(key, suites);
  }
  const superseded: RollupNode[] = [];
  for (const suites of groups.values()) {
    if (suites.size < 2) continue;
    const current = Math.max(...[...suites.values()].map((suite) => suite.newest));
    for (const suite of suites.values()) if (suite.newest !== current) superseded.push(...suite.runs);
  }
  if (!superseded.length) return counts;
  const runCounts = checkRunCountsByState.map((entry) => ({ ...entry }));
  for (const run of superseded) {
    const state = run.status === 'COMPLETED' ? run.conclusion : run.status;
    const entry = runCounts.find((candidate) => candidate.state === state);
    if (!entry || entry.count < 1) return counts;
    entry.count -= 1;
  }
  return {
    ...counts,
    totalCount: counts.totalCount - superseded.length,
    checkRunCountsByState: runCounts,
  };
}

export function summarizeChecks(rollup: RollupCounts): PrChecksSummary | null {
  const counts = withoutSupersededRuns(rollup);
  if (!counts.checkRunCountsByState || !counts.statusContextCountsByState) return null;
  const result: PrChecksSummary = {
    total: counts.totalCount,
    failed: 0,
    passed: 0,
    pending: 0,
    skipped: 0,
  };
  for (const { state, count } of [
    ...counts.checkRunCountsByState,
    ...counts.statusContextCountsByState,
  ]) {
    if (!Number.isSafeInteger(count) || count < 0) return null;
    if (state === 'SUCCESS') result.passed += count;
    else if (['NEUTRAL', 'SKIPPED'].includes(state)) result.skipped += count;
    else if (
      [
        'ERROR',
        'FAILURE',
        'CANCELLED',
        'TIMED_OUT',
        'ACTION_REQUIRED',
        'STARTUP_FAILURE',
        'STALE',
      ].includes(state)
    )
      result.failed += count;
    else if (['EXPECTED', 'PENDING', 'QUEUED', 'WAITING', 'IN_PROGRESS'].includes(state))
      result.pending += count;
    else if (count > 0) return null;
  }
  return result.failed + result.passed + result.pending + result.skipped === result.total
    ? result
    : null;
}

const SUMMARY_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      mergeStateStatus
      reviewDecision
      reviewThreads(first: 100) { nodes { isResolved } pageInfo { hasNextPage } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        contexts(first: 100) {
          totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
          nodes { __typename ... on CheckRun { databaseId name status conclusion
            checkSuite { databaseId app { slug } workflowRun { workflow { databaseId } } } } }
          pageInfo { hasNextPage }
        }
      } } } }
    }
  }
}`;

interface SummaryResponse {
  repository: {
    pullRequest: {
      headRefOid: string;
      mergeStateStatus?: string | null;
      reviewDecision?: string | null;
      reviewThreads: { nodes: { isResolved: boolean }[]; pageInfo: { hasNextPage: boolean } };
      commits?: {
        nodes: { commit: { oid: string; statusCheckRollup: { contexts: RollupCounts } | null } }[];
      };
    } | null;
  } | null;
}

/** Only thread resolution bits and aggregate counts; never comments or Actions logs. */
export async function fetchPrSummary(
  client: GithubClient,
  q: PrStatusQuery,
): Promise<{
  headOid: string | null;
  unresolved: number | null;
  checks: PrChecksSummary | null;
  mergeState: string | null;
  reviewDecision: string | null;
}> {
  const data = await client.graphql<SummaryResponse>(SUMMARY_QUERY, {
    owner: q.owner,
    repo: q.repo,
    number: q.prNumber,
  });
  const pr = data.repository?.pullRequest;
  if (!pr) return { headOid: null, unresolved: null, checks: null, mergeState: null, reviewDecision: null };
  const commit = pr.commits?.nodes[0]?.commit;
  const checks =
    commit?.oid === pr.headRefOid
      ? commit.statusCheckRollup
        ? summarizeChecks(commit.statusCheckRollup.contexts)
        : { total: 0, failed: 0, passed: 0, pending: 0, skipped: 0 }
      : null;
  // Keep the existing one-request/100-thread boundary. A truncated count is unknown,
  // never a misleading lower number (including zero).
  const unresolved = pr.reviewThreads.pageInfo.hasNextPage
    ? null
    : pr.reviewThreads.nodes.filter((n) => !n.isResolved).length;
  return {
    headOid: pr.headRefOid,
    unresolved,
    checks,
    mergeState: pr.mergeStateStatus ?? null,
    reviewDecision: pr.reviewDecision ?? null,
  };
}

const PR_REMOTE_FIELDS_FRAGMENT = `fragment PrRemoteFields on PullRequest {
  state
  isDraft
  merged
  mergedAt
  title
  url
  body
  updatedAt
  headRefName
  headRefOid
  baseRefName
  baseRefOid
  mergeable
  mergeStateStatus
  reviewDecision
  author { login avatarUrl url }
  labels(first: 20) { nodes { name color } }
  reviewRequests(first: 20) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login }
        ... on Team { slug name }
      }
    }
  }
  comments { totalCount }
  reviewThreads(first: 100) { nodes { isResolved comments { totalCount } } pageInfo { hasNextPage } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup {
    contexts(first: 100) {
      totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
      nodes { __typename ... on CheckRun { databaseId name status conclusion
        checkSuite { databaseId app { slug } workflowRun { workflow { databaseId } } } } }
      pageInfo { hasNextPage }
    }
  } } } }
}`;

const PR_REMOTE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      ...PrRemoteFields
    }
  }
}
${PR_REMOTE_FIELDS_FRAGMENT}`;

/** Safe upper bound of PRs combined into one aliased GitHub GraphQL request. */
export const PR_GRAPHQL_BATCH_MAX = 8;

interface GraphqlPrRemoteNode {
  state: 'OPEN' | 'CLOSED' | 'MERGED' | string;
  isDraft?: boolean | null;
  merged?: boolean | null;
  mergedAt?: string | null;
  title?: string | null;
  url?: string | null;
  body?: string | null;
  updatedAt?: string | null;
  headRefName?: string | null;
  headRefOid?: string | null;
  baseRefName?: string | null;
  baseRefOid?: string | null;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | string | null;
  mergeStateStatus?: string | null;
  reviewDecision?: string | null;
  author?: { login?: string | null; avatarUrl?: string | null; url?: string | null } | null;
  labels?: { nodes?: Array<{ name?: string | null; color?: string | null } | null> | null } | null;
  reviewRequests?: {
    nodes?: Array<{
      requestedReviewer?: { __typename?: string; login?: string | null; slug?: string | null; name?: string | null } | null;
    } | null> | null;
  } | null;
  comments?: { totalCount?: number | null } | null;
  reviewThreads?: {
    nodes: { isResolved: boolean; comments?: { totalCount?: number | null } | null }[];
    pageInfo: { hasNextPage: boolean };
  } | null;
  commits?: {
    nodes: { commit: { oid: string; statusCheckRollup: { contexts: RollupCounts } | null } }[];
  } | null;
}

interface PrRemoteGraphqlResponse {
  repository: {
    pullRequest: GraphqlPrRemoteNode | null;
  } | null;
}

interface GraphqlErrorItem {
  type?: unknown;
  message?: unknown;
  path?: unknown;
}

function mapGraphqlMergeable(value: string | null | undefined): boolean | null {
  if (value === 'MERGEABLE') return true;
  if (value === 'CONFLICTING') return false;
  return null;
}

function mapGraphqlPrToRemoteState(pr: GraphqlPrRemoteNode, q: PrStatusQuery): PrRemoteState {
  const headSha = pr.headRefOid ?? '';
  const commit = pr.commits?.nodes?.[0]?.commit;
  const checks =
    headSha && commit?.oid === headSha
      ? commit.statusCheckRollup
        ? summarizeChecks(commit.statusCheckRollup.contexts)
        : { total: 0, failed: 0, passed: 0, pending: 0, skipped: 0 }
      : null;
  const threads = pr.reviewThreads;
  const unresolved = !threads || threads.pageInfo.hasNextPage
    ? null
    : threads.nodes.filter((n) => !n.isResolved).length;
  const commentCount = countGraphqlComments(pr);
  const merged = Boolean(pr.merged || pr.state === 'MERGED');
  const mergeable = mapGraphqlMergeable(pr.mergeable);
  const reviewRequests: Array<{ login: string } | { slug: string; name?: string }> = [];
  for (const node of pr.reviewRequests?.nodes ?? []) {
    const reviewer = node?.requestedReviewer;
    if (!reviewer) continue;
    if (reviewer.login) reviewRequests.push({ login: reviewer.login });
    else if (reviewer.slug) {
      reviewRequests.push({ slug: reviewer.slug, ...(reviewer.name ? { name: reviewer.name } : {}) });
    }
  }
  const labels = (pr.labels?.nodes ?? []).flatMap((label) =>
    label?.name ? [{ name: label.name, ...(label.color ? { color: label.color } : {}) }] : [],
  );
  return {
    metadata: {
      body: pr.body ?? null,
      author: pr.author?.login
        ? {
            login: pr.author.login,
            ...(pr.author.avatarUrl ? { avatar_url: pr.author.avatarUrl } : {}),
            ...(pr.author.url ? { html_url: pr.author.url } : {}),
          }
        : null,
      base_sha: pr.baseRefOid ?? null,
      mergeable,
      merge_state: pr.mergeStateStatus ? pr.mergeStateStatus.toLowerCase() : null,
      updated_at: pr.updatedAt ?? null,
      merged_at: pr.mergedAt ?? null,
      labels,
      review_requests: reviewRequests,
    },
    state: pr.state === 'OPEN' ? 'open' : 'closed',
    draft: Boolean(pr.isDraft),
    merged,
    merged_at: pr.mergedAt ?? null,
    title: pr.title ?? '',
    html_url: pr.url ?? `https://github.com/${q.owner}/${q.repo}/pull/${q.prNumber}`,
    branch: pr.headRefName ?? '',
    head_sha: headSha,
    base_branch: pr.baseRefName ?? '',
    review_decision: pr.reviewDecision ?? null,
    unresolved_count: unresolved,
    comment_count: commentCount,
    checks,
    merge_state: pr.mergeStateStatus ?? null,
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Conversation comments plus every review comment, as GitHub counts them on the request. Any
 * part missing or cut off makes the whole unknown, never a lower number.
 */
function countGraphqlComments(pr: GraphqlPrRemoteNode): number | null {
  const conversation = pr.comments?.totalCount;
  const threads = pr.reviewThreads;
  if (!isCount(conversation) || !threads || threads.pageInfo.hasNextPage) return null;
  let total = conversation;
  for (const thread of threads.nodes) {
    const count = thread.comments?.totalCount;
    if (!isCount(count)) return null;
    total += count;
  }
  return total;
}

/**
 * Single-request GraphQL PR status + summary read (0 REST core quota).
 * Converts an empty repository/PR shape to 404.
 */
export async function fetchPrRemoteGraphql(
  client: GithubClient,
  q: PrStatusQuery,
): Promise<PrRemoteState> {
  const data = await client.graphql<PrRemoteGraphqlResponse>(PR_REMOTE_QUERY, {
    owner: q.owner,
    repo: q.repo,
    number: q.prNumber,
  });
  const pr = data.repository?.pullRequest;
  if (!pr) {
    throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  }
  return mapGraphqlPrToRemoteState(pr, q);
}

/** REST `GET /pulls/{number}` reader (benefits from ETag 304 zero-quota revalidation). */
export async function fetchPrRemoteRest(
  client: GithubClient,
  q: PrStatusQuery,
): Promise<PrRemoteState> {
  const pr = await client.getPullRequest(q.prNumber);
  const metadata = pr as typeof pr & {
    mergeable?: boolean | null;
    mergeable_state?: string;
    updated_at?: string;
    labels?: unknown[];
    requested_reviewers?: unknown[];
  };
  return {
    metadata: {
      body: pr.body,
      author: pr.user,
      base_sha: pr.base.sha ?? null,
      mergeable: metadata.mergeable ?? null,
      merge_state: metadata.mergeable_state ?? null,
      updated_at: metadata.updated_at ?? null,
      merged_at: pr.merged_at ?? null,
      labels: metadata.labels ?? [],
      review_requests: metadata.requested_reviewers ?? [],
    },
    state: pr.state,
    draft: pr.draft,
    merged: pr.merged,
    merged_at: pr.merged_at,
    title: pr.title,
    html_url: pr.html_url,
    branch: pr.head.ref,
    head_sha: pr.head.sha,
    base_branch: pr.base.ref,
    review_decision: null,
    unresolved_count: null,
    checks: null,
    merge_state: null,
  };
}

export interface FetchPrRemoteOptions {
  log?: { debug?: (msg: string, meta?: unknown) => void };
  /** Skip GraphQL and go straight to REST ETag when GraphQL quota is critical/exhausted and REST is available. */
  shouldPreferRest?: () => boolean | Promise<boolean>;
}

function isFetchPrRemoteOptions(
  value: { debug?: (msg: string, meta?: unknown) => void } | FetchPrRemoteOptions | undefined,
): value is FetchPrRemoteOptions {
  return Boolean(value && ('log' in value || 'shouldPreferRest' in value));
}

/**
 * GraphQL-first PR status fetch (1 GraphQL call, 0 REST core calls), proactively routing to REST
 * ETag when GraphQL is under critical/exhausted pressure while REST remains available, and falling
 * back to REST when GraphQL is unsupported or unavailable. Auth 401 and clean 404 short-circuit.
 */
export async function fetchPrRemoteWithFallback(
  client: GithubClient,
  q: PrStatusQuery,
  logOrOptions?: { debug?: (msg: string, meta?: unknown) => void } | FetchPrRemoteOptions,
): Promise<PrRemoteState> {
  const options: FetchPrRemoteOptions = isFetchPrRemoteOptions(logOrOptions)
    ? logOrOptions
    : { log: logOrOptions };
  const preferRest = Boolean(await options.shouldPreferRest?.());
  if (preferRest) {
    options.log?.debug?.('PR GraphQL quota critical/exhausted; routing directly to REST ETag', {
      key: `${q.owner}/${q.repo}#${q.prNumber}`,
    });
    return fetchPrRemoteRest(client, q);
  }
  try {
    return await fetchPrRemoteGraphql(client, q);
  } catch (err) {
    const status = (err as { status?: unknown })?.status;
    if (status === 401 || status === 404) throw err;
    options.log?.debug?.('PR GraphQL remote fetch failed, falling back to REST', {
      key: `${q.owner}/${q.repo}#${q.prNumber}`,
      err: String(err),
    });
  }
  return fetchPrRemoteRest(client, q);
}

export type PrRemoteBatchItemResult =
  | { ok: true; remote: PrRemoteState }
  | { ok: false; error: unknown };

export interface FetchPrRemoteBatchDeps {
  /** Execute raw GraphQL POST returning parsed `{ data, errors }` so partial errors do not discard valid siblings. */
  executeGraphql: (query: string, variables: Record<string, unknown>) => Promise<unknown>;
  fetchRest: (q: PrStatusQuery) => Promise<PrRemoteState>;
  shouldPreferRest?: () => boolean | Promise<boolean>;
  batchSize?: number;
  log?: { debug?: (msg: string, meta?: unknown) => void };
}

interface AliasedPrPlan {
  query: string;
  variables: Record<string, unknown>;
  entries: Array<{ index: number; q: PrStatusQuery; repoAlias: string; prAlias: string }>;
}

/** Build a parameterized aliased GraphQL query grouping PRs by repository without string interpolation. */
function buildAliasedPrBatchQuery(
  chunk: ReadonlyArray<{ index: number; q: PrStatusQuery }>,
): AliasedPrPlan {
  const repoGroups = new Map<
    string,
    { alias: string; owner: string; repo: string; items: Array<{ index: number; q: PrStatusQuery; prAlias: string }> }
  >();
  const varDecls: string[] = [];
  const variables: Record<string, unknown> = {};
  const entries: AliasedPrPlan['entries'] = [];
  let repoCounter = 0;
  let prCounter = 0;

  for (const { index, q } of chunk) {
    const repoKey = `${q.owner.toLowerCase()}/${q.repo.toLowerCase()}`;
    let group = repoGroups.get(repoKey);
    if (!group) {
      const rIdx = repoCounter++;
      const alias = `r${rIdx}`;
      varDecls.push(`$o${rIdx}: String!`, `$r${rIdx}: String!`);
      variables[`o${rIdx}`] = q.owner;
      variables[`r${rIdx}`] = q.repo;
      group = { alias, owner: q.owner, repo: q.repo, items: [] };
      repoGroups.set(repoKey, group);
    }
    const pIdx = prCounter++;
    const prAlias = `p${pIdx}`;
    varDecls.push(`$n${pIdx}: Int!`);
    variables[`n${pIdx}`] = q.prNumber;
    group.items.push({ index, q, prAlias });
    entries.push({ index, q, repoAlias: group.alias, prAlias });
  }

  const selections: string[] = [];
  let rIdx = 0;
  for (const group of repoGroups.values()) {
    const prSelections = group.items
      .map((item) => {
        const nVar = item.prAlias.slice(1);
        return `    ${item.prAlias}: pullRequest(number: $n${nVar}) { ...PrRemoteFields }`;
      })
      .join('\n');
    selections.push(`  ${group.alias}: repository(owner: $o${rIdx}, name: $r${rIdx}) {\n${prSelections}\n  }`);
    rIdx += 1;
  }

  const query = `query(${varDecls.join(', ')}) {\n${selections.join('\n')}\n}\n${PR_REMOTE_FIELDS_FRAGMENT}`;
  return { query, variables, entries };
}

function isGraphqlNotFoundError(err: GraphqlErrorItem): boolean {
  return typeof err.type === 'string' && err.type.toUpperCase() === 'NOT_FOUND';
}

async function settleRestItem(
  fetchRest: (q: PrStatusQuery) => Promise<PrRemoteState>,
  q: PrStatusQuery,
): Promise<PrRemoteBatchItemResult> {
  try {
    return { ok: true, remote: await fetchRest(q) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Multi-PR aliased GraphQL batch fetcher with per-PR partial-error handling and automatic REST fallback.
 * Splits large inputs into chunks of at most `batchSize` (default 8) and re-checks GraphQL quota
 * pressure before every chunk so critical/exhausted GraphQL routes straight to REST ETag (304).
 */
export async function fetchPrRemoteBatchWithFallback(
  queries: readonly PrStatusQuery[],
  deps: FetchPrRemoteBatchDeps,
): Promise<PrRemoteBatchItemResult[]> {
  if (queries.length === 0) return [];
  const batchSize = Math.max(1, Math.min(10, Math.floor(deps.batchSize ?? PR_GRAPHQL_BATCH_MAX)));
  const results = new Array<PrRemoteBatchItemResult>(queries.length);
  const indexed = queries.map((q, index) => ({ index, q }));

  for (let offset = 0; offset < indexed.length; offset += batchSize) {
    const chunk = indexed.slice(offset, offset + batchSize);
    if (await deps.shouldPreferRest?.()) {
      deps.log?.debug?.('PR GraphQL batch skipped (quota critical/exhausted); routing directly to REST ETag', {
        count: chunk.length,
      });
      const restResults = await Promise.all(chunk.map(({ q }) => settleRestItem(deps.fetchRest, q)));
      for (let i = 0; i < chunk.length; i += 1) {
        results[chunk[i]!.index] = restResults[i]!;
      }
      continue;
    }

    const plan = buildAliasedPrBatchQuery(chunk);
    let rawResponse: unknown;
    try {
      rawResponse = await deps.executeGraphql(plan.query, plan.variables);
    } catch (err) {
      const status = (err as { status?: unknown })?.status;
      if (status === 401) {
        for (let rem = offset; rem < indexed.length; rem += 1) {
          results[indexed[rem]!.index] = { ok: false, error: err };
        }
        return results;
      }
      deps.log?.debug?.('PR GraphQL batch failed, falling back to REST per PR', {
        count: chunk.length,
        err: String(err),
      });
      const restResults = await Promise.all(chunk.map(({ q }) => settleRestItem(deps.fetchRest, q)));
      for (let i = 0; i < chunk.length; i += 1) {
        results[chunk[i]!.index] = restResults[i]!;
      }
      continue;
    }

    const body =
      rawResponse && typeof rawResponse === 'object'
        ? (rawResponse as { data?: unknown; errors?: unknown })
        : null;
    const data =
      body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : null;
    const errors: GraphqlErrorItem[] = Array.isArray(body?.errors)
      ? body.errors.filter((e): e is GraphqlErrorItem => Boolean(e && typeof e === 'object'))
      : [];

    if (!data) {
      deps.log?.debug?.('PR GraphQL batch returned no data, falling back to REST per PR', {
        count: chunk.length,
      });
      const restResults = await Promise.all(chunk.map(({ q }) => settleRestItem(deps.fetchRest, q)));
      for (let i = 0; i < chunk.length; i += 1) {
        results[chunk[i]!.index] = restResults[i]!;
      }
      continue;
    }

    const globalErrors: GraphqlErrorItem[] = [];
    const repoErrors = new Map<string, GraphqlErrorItem[]>();
    const prErrors = new Map<string, GraphqlErrorItem[]>();
    for (const err of errors) {
      const errPath = Array.isArray(err.path) ? err.path : [];
      if (errPath.length === 0 || typeof errPath[0] !== 'string') {
        globalErrors.push(err);
      } else if (errPath.length === 1 || typeof errPath[1] !== 'string') {
        const list = repoErrors.get(errPath[0]) ?? [];
        list.push(err);
        repoErrors.set(errPath[0], list);
      } else {
        const key = `${errPath[0]}.${errPath[1]}`;
        const list = prErrors.get(key) ?? [];
        list.push(err);
        prErrors.set(key, list);
      }
    }

    const fallbackItems: Array<{ index: number; q: PrStatusQuery }> = [];
    for (const entry of plan.entries) {
      const repoNode = data[entry.repoAlias];
      const prNode =
        repoNode && typeof repoNode === 'object' && !Array.isArray(repoNode)
          ? (repoNode as Record<string, unknown>)[entry.prAlias]
          : undefined;
      const itemErrors = [
        ...(repoErrors.get(entry.repoAlias) ?? []),
        ...(prErrors.get(`${entry.repoAlias}.${entry.prAlias}`) ?? []),
      ];

      if (prNode && typeof prNode === 'object' && !Array.isArray(prNode) && itemErrors.length === 0) {
        results[entry.index] = {
          ok: true,
          remote: mapGraphqlPrToRemoteState(prNode as GraphqlPrRemoteNode, entry.q),
        };
      } else if (
        (prNode === null || repoNode === null) &&
        globalErrors.length === 0 &&
        itemErrors.every(isGraphqlNotFoundError)
      ) {
        results[entry.index] = {
          ok: false,
          error: Object.assign(new Error('NOT_FOUND'), { status: 404 }),
        };
      } else {
        fallbackItems.push({ index: entry.index, q: entry.q });
      }
    }

    if (fallbackItems.length > 0) {
      deps.log?.debug?.('PR GraphQL batch had partial item errors; falling back to REST for affected PRs', {
        affected: fallbackItems.length,
        total: chunk.length,
      });
      const fallbackResults = await Promise.all(
        fallbackItems.map(({ q }) => settleRestItem(deps.fetchRest, q)),
      );
      for (let i = 0; i < fallbackItems.length; i += 1) {
        results[fallbackItems[i]!.index] = fallbackResults[i]!;
      }
    }
  }

  return results;
}
