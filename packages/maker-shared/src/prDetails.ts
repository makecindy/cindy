import { prStatusKey, type PrIdentity, type PrStatusResult } from './sessionPrRefs.js';

export type PrDetailKind = 'checks' | 'reviews';

export type PrCheckState = 'failed' | 'cancelled' | 'timedOut' | 'running' | 'queued' | 'passed' | 'skipped';

export interface PrCheckItem {
  id: string;
  name: string;
  state: PrCheckState;
  startedAt?: number;
  completedAt?: number;
  url?: string;
}

export type PrReviewVerdict = 'approved' | 'changesRequested';

export interface PrReviewer {
  login: string;
  verdict: PrReviewVerdict;
}

export interface PrDetails {
  checks: PrCheckItem[] | null;
  supersededCheckCount?: number;
  reviewers: PrReviewer[] | null;
}

export const EMPTY_PR_DETAILS: PrDetails = Object.freeze({ checks: null, reviewers: null }) as PrDetails;

export const PR_DETAIL_PAGE = 100;
export const PR_DETAIL_MAX_ROWS = 300;
const MAX_DETAIL_PAGES = Math.ceil(PR_DETAIL_MAX_ROWS / PR_DETAIL_PAGE);

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function time(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

function isGithub(ref: PrIdentity): boolean {
  return (ref.provider ?? 'github') === 'github' && (ref.host ?? 'github.com').toLowerCase() === 'github.com';
}

export function prRepoUrl(ref: PrIdentity, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !isGithub(ref)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) {
      return undefined;
    }
    const [, owner, repo, section] = url.pathname.split('/');
    if (!section || owner?.toLowerCase() !== ref.owner.toLowerCase() || repo?.toLowerCase() !== ref.repo.toLowerCase()) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function checkState(state: string): PrCheckState {
  if (state === 'CANCELLED') return 'cancelled';
  if (state === 'TIMED_OUT') return 'timedOut';
  if (state === 'SUCCESS') return 'passed';
  if (state === 'NEUTRAL' || state === 'SKIPPED') return 'skipped';
  if (
    state === 'ERROR' ||
    state === 'FAILURE' ||
    state === 'ACTION_REQUIRED' ||
    state === 'STARTUP_FAILURE' ||
    state === 'STALE'
  ) {
    return 'failed';
  }
  return state === 'IN_PROGRESS' ? 'running' : 'queued';
}

const CHECK_ORDER: Readonly<Record<PrCheckState, number>> = {
  failed: 0,
  cancelled: 0,
  timedOut: 0,
  running: 1,
  queued: 2,
  passed: 3,
  skipped: 4,
};

export interface PrCheckRunIdentity {
  __typename?: string;
  databaseId?: number | null;
  name?: string | null;
  conclusion?: string | null;
  checkSuite?: {
    databaseId?: number | null;
    conclusion?: string | null;
    app?: { slug?: string | null } | null;
    workflowRun?: {
      event?: string | null;
      runNumber?: number | null;
      workflow?: { databaseId?: number | null } | null;
    } | null;
  } | null;
}

function checkRunKey(node: PrCheckRunIdentity): string | null {
  const slug = node.checkSuite?.app?.slug;
  if (!slug || !node.name) return null;
  const workflowRun = node.checkSuite?.workflowRun;
  if (workflowRun || slug === 'github-actions') {
    const workflowId = workflowRun?.workflow?.databaseId;
    const event = typeof workflowRun?.event === 'string' ? workflowRun.event.trim() : '';
    if (typeof workflowId !== 'number' || !Number.isSafeInteger(workflowId) || !event) return null;
    return [slug, workflowId, event, node.name].join('\u0000');
  }
  return [slug, '', '', node.name].join('\u0000');
}

export function supersededPrCheckRuns<Node extends PrCheckRunIdentity>(nodes: readonly Node[]): Set<Node> {
  const latestPrRuns = new Map<number, number>();
  const cancelledPrChecks = new Map<Node, { workflowId: number; runNumber: number }>();
  for (const node of nodes) {
    if (node.__typename !== 'CheckRun') continue;
    const checkSuite = node.checkSuite;
    const workflowRun = checkSuite?.workflowRun;
    const workflowId = workflowRun?.workflow?.databaseId;
    const runNumber = workflowRun?.runNumber;
    if (checkSuite?.app?.slug === 'github-actions' && workflowRun?.event === 'pull_request'
        && typeof workflowId === 'number' && Number.isSafeInteger(workflowId)
        && typeof runNumber === 'number' && Number.isSafeInteger(runNumber)) {
      latestPrRuns.set(workflowId, Math.max(runNumber, latestPrRuns.get(workflowId) ?? runNumber));
      if (checkSuite.conclusion === 'CANCELLED' && node.conclusion === 'CANCELLED') {
        cancelledPrChecks.set(node, { workflowId, runNumber });
      }
    }
  }
  const superseded = new Set<Node>();
  for (const [node, { workflowId, runNumber }] of cancelledPrChecks) {
    if ((latestPrRuns.get(workflowId) ?? runNumber) > runNumber) superseded.add(node);
  }
  const groups = new Map<string, Map<number, { newest: number; runs: Node[] }>>();
  for (const node of nodes) {
    if (node.__typename !== 'CheckRun' || superseded.has(node)) continue;
    const id = node.databaseId;
    const suiteId = node.checkSuite?.databaseId;
    const key = checkRunKey(node);
    if (key === null || typeof id !== 'number' || !Number.isSafeInteger(id)) continue;
    if (typeof suiteId !== 'number' || !Number.isSafeInteger(suiteId)) continue;
    const suites = groups.get(key) ?? new Map<number, { newest: number; runs: Node[] }>();
    const suite = suites.get(suiteId) ?? { newest: id, runs: [] };
    suite.newest = Math.max(suite.newest, id);
    suite.runs.push(node);
    suites.set(suiteId, suite);
    groups.set(key, suites);
  }
  for (const suites of groups.values()) {
    if (suites.size < 2) continue;
    const current = Math.max(...[...suites.values()].map((suite) => suite.newest));
    for (const suite of suites.values()) {
      if (suite.newest === current) continue;
      for (const run of suite.runs) superseded.add(run);
    }
  }
  return superseded;
}

function normalizeCheckRows(ref: PrIdentity, raw: unknown[]) {
  const items: PrCheckItem[] = [];
  const rows = raw.filter(isRow);
  const superseded = supersededPrCheckRuns(rows);
  for (const row of rows) {
    if (superseded.has(row)) continue;
    if (row.__typename === 'StatusContext') {
      const name = text(row.context);
      if (!name) continue;
      const startedAt = time(row.createdAt);
      const url = prRepoUrl(ref, row.targetUrl);
      items.push({
        id: text(row.id) || `status:${name}`,
        name,
        state: checkState(text(row.state)),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(url ? { url } : {}),
      });
      continue;
    }
    const job = text(row.name);
    if (!job) continue;
    const suite = isRow(row.checkSuite) ? row.checkSuite : null;
    const workflowRun = suite && isRow(suite.workflowRun) ? suite.workflowRun : null;
    const workflow = workflowRun && isRow(workflowRun.workflow) ? text(workflowRun.workflow.name) : '';
    const startedAt = time(row.startedAt);
    const completedAt = time(row.completedAt);
    const url = prRepoUrl(ref, row.detailsUrl);
    items.push({
      id: text(row.id) || `run:${workflow}/${job}/${items.length}`,
      name: workflow && workflow !== job ? `${workflow} / ${job}` : job,
      state: checkState(row.status === 'COMPLETED' ? text(row.conclusion) : text(row.status)),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(url ? { url } : {}),
    });
  }
  items.sort(
    (a, b) =>
      CHECK_ORDER[a.state] - CHECK_ORDER[b.state] ||
      a.name.localeCompare(b.name, 'en') ||
      a.id.localeCompare(b.id, 'en'),
  );
  const removed = items.length + superseded.size === raw.length ? superseded.size : 0;
  return { checks: items, ...(removed ? { supersededCheckCount: removed } : {}) };
}

export function normalizePrChecks(ref: PrIdentity, raw: unknown): PrCheckItem[] {
  return Array.isArray(raw) ? normalizeCheckRows(ref, raw).checks : [];
}

export function prCheckNotPassed(state: PrCheckState): boolean {
  return state === 'failed' || state === 'cancelled' || state === 'timedOut';
}

export function prDetailCheckCounts(details: PrDetails | null | undefined, summary: OkPrStatus['checks']) {
  if (!details?.checks?.length) return summary;
  const rows = details.checks;
  const covered = rows.length + (details.supersededCheckCount ?? 0);
  if (summary && summary.total !== rows.length && summary.total !== covered) return summary;
  return { total: rows.length, failed: rows.filter(check => prCheckNotPassed(check.state)).length };
}

export function normalizePrReviewers(raw: unknown): PrReviewer[] {
  if (!Array.isArray(raw)) return [];
  const rows = raw
    .filter(isRow)
    .map((row, index) => ({
      login: isRow(row.author) ? text(row.author.login) : '',
      state: text(row.state),
      at: time(row.submittedAt) ?? time(row.createdAt) ?? 0,
      index,
    }))
    .filter((row) => row.login)
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const verdicts = new Map<string, PrReviewVerdict>();
  for (const row of rows) {
    if (row.state === 'APPROVED') verdicts.set(row.login, 'approved');
    else if (row.state === 'CHANGES_REQUESTED') verdicts.set(row.login, 'changesRequested');
    else if (row.state === 'DISMISSED') verdicts.delete(row.login);
  }
  return [...verdicts]
    .map(([login, verdict]) => ({ login, verdict }))
    .sort((a, b) => Number(b.verdict === 'changesRequested') - Number(a.verdict === 'changesRequested'));
}

export async function readPrDetailRows(
  readPage: (after?: string) => Promise<unknown>,
  head?: string | null,
): Promise<unknown[] | null> {
  const rows: unknown[] = [];
  let after: string | undefined;
  let expectedHead = head;
  for (let page = 0; page < MAX_DETAIL_PAGES; page += 1) {
    const answer = await readPage(after);
    if (!isRow(answer) || answer.ok !== true || answer.partial === true || !Array.isArray(answer.items)) return null;
    if (expectedHead && answer.head_sha !== expectedHead) return null;
    if (typeof answer.head_sha === 'string') expectedHead = answer.head_sha;
    rows.push(...answer.items);
    if (rows.length > PR_DETAIL_MAX_ROWS) return null;
    if (answer.has_more !== true) return rows;
    if (typeof answer.next_cursor !== 'string' || !answer.next_cursor) return null;
    after = answer.next_cursor;
  }
  return null;
}

export function normalizePrDetail(ref: PrIdentity, kind: PrDetailKind, rows: unknown[] | null): Partial<PrDetails> {
  if (kind === 'checks') return rows ? normalizeCheckRows(ref, rows) : { checks: null };
  return { reviewers: rows && normalizePrReviewers(rows) };
}

export function hasPrDetails(details: PrDetails): boolean {
  return details.checks !== null || details.reviewers !== null;
}

type OkPrStatus = Extract<PrStatusResult, { ok: true }>;

export function prDetailKinds(ref: PrIdentity, status: PrStatusResult | null | undefined): PrDetailKind[] {
  if (!status?.ok || !isGithub(ref)) return [];
  const kinds: PrDetailKind[] = [];
  if (!status.checks || (status.checks.total > 0 && status.checks.total <= PR_DETAIL_MAX_ROWS)) kinds.push('checks');
  kinds.push('reviews');
  return kinds;
}

export function prDetailRequestArgs(
  ref: PrIdentity,
  kind: PrDetailKind,
  options: { after?: string; refresh?: boolean } = {},
): Record<string, unknown> {
  return {
    pr: { repo: `${ref.owner}/${ref.repo}`, number: ref.prNumber },
    kind,
    limit: PR_DETAIL_PAGE,
    view: 'panel',
    ...(options.after ? { after: options.after } : options.refresh ? { freshness: 'refresh' } : {}),
  };
}

export async function readPrDetails(
  ref: PrIdentity,
  kinds: readonly PrDetailKind[],
  read: (args: Record<string, unknown>) => Promise<unknown>,
  options: { refresh?: boolean; headSha?: string | null } = {},
): Promise<PrDetails> {
  if (!isGithub(ref) || kinds.length === 0) return EMPTY_PR_DETAILS;
  const answers = await Promise.all(
    [...new Set(kinds)].map(async (kind) => {
      try {
        const rows = await readPrDetailRows(
          (after) => read(prDetailRequestArgs(ref, kind, { after, refresh: options.refresh })),
          kind === 'checks' ? (options.headSha ?? null) : null,
        );
        return normalizePrDetail(ref, kind, rows);
      } catch {
        return {};
      }
    }),
  );
  return { ...EMPTY_PR_DETAILS, ...Object.assign({}, ...answers) } as PrDetails;
}

export function prDetailsSignature(status: PrStatusResult | null | undefined): string {
  if (!status) return '';
  if (!status.ok) return `!${status.reason}`;
  const checks = status.checks;
  return [
    status.status,
    status.headSha ?? '',
    status.reviewDecision ?? '',
    checks ? `${checks.total}/${checks.failed}/${checks.pending}/${checks.passed}/${checks.skipped}` : '-',
  ].join('|');
}

export function prCommentSummary(status: OkPrStatus): { total: number | null; unresolved: number | null } {
  const unresolved =
    typeof status.unresolvedCount === 'number' && Number.isSafeInteger(status.unresolvedCount) && status.unresolvedCount >= 0
      ? status.unresolvedCount
      : null;
  const raw = status.commentCount;
  let total = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (total !== null && unresolved !== null && total < unresolved) total = null;
  return { total, unresolved };
}

export type PrApprovalState = 'changesRequested' | 'approved' | 'reviewRequired';

export function prApprovalState(
  status: OkPrStatus,
  reviewers: readonly PrReviewer[] | null,
): PrApprovalState | null {
  const decision = status.reviewDecision ?? null;
  const asked = decision === 'CHANGES_REQUESTED' || reviewers?.some((r) => r.verdict === 'changesRequested') === true;
  if (asked && decision !== 'APPROVED') return 'changesRequested';
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'REVIEW_REQUIRED') return 'reviewRequired';
  return reviewers?.length ? 'approved' : null;
}

export function prCheckElapsedMs(check: PrCheckItem, now: number): number | null {
  if (check.startedAt === undefined || check.state === 'queued') return null;
  const end = check.state === 'running' ? now : check.completedAt;
  if (end === undefined) return null;
  const elapsed = end - check.startedAt;
  return elapsed >= 0 ? elapsed : null;
}

export function prChecksInFlight(status: PrStatusResult | null | undefined): boolean {
  return !!status?.ok && (status.status === 'open' || status.status === 'draft') && (status.checks?.pending ?? 0) > 0;
}

export class PrDetailsCache {
  private entries = new Map<string, { signature: string; expires: number; result: Promise<PrDetails> }>();

  read(scope: string, ref: PrIdentity, status: OkPrStatus, read: Parameters<typeof readPrDetails>[2]): Promise<PrDetails> {
    const key = JSON.stringify([scope, prStatusKey(ref)]);
    const signature = prDetailsSignature(status);
    const previous = this.entries.get(key);
    if (previous?.signature === signature && previous.expires > Date.now()) return previous.result;
    const kinds = prDetailKinds(ref, status);
    const result = readPrDetails(ref, kinds, read, {
      refresh: !!previous && previous.signature !== signature,
      headSha: status.headSha,
    }).then(details => {
      if (status.checks && details.checks && details.checks.length > status.checks.total) {
        return { ...details, checks: null };
      }
      return details;
    });
    const entry = { signature, expires: Infinity, result };
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > 64) this.entries.delete(this.entries.keys().next().value!);
    void result.then(details => {
      const settled = status.status === 'merged' || status.status === 'closed';
      entry.expires = Date.now() + (hasPrDetails(details) ? (settled ? 600_000 : 60_000) : 20_000);
    });
    return result;
  }
}
