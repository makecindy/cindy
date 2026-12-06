import { prStatusKey, type PrIdentity, type PrStatusResult } from './sessionPrRefs.js';

/**
 * PR 卡片详情面板（桌面悬停浮窗 / 手机详情抽屉）共用的数据归一化。
 *
 * 数据只来自现有 `git-context:github-read` → `get_pr_details` 协议，每种明细一次调用：
 *   - `checks`：PR head 提交上的每条 CI；
 *   - `reviews`：每位 Reviewer 的表态。
 * 刻意不读 `threads`：电脑端会连同每条评论正文与 diff 上下文一起返回（几条讨论就是几百 KB），
 * 而面板只需要状态里已有的计数（`unresolvedCount` / `commentCount`）。
 *
 * 无法完整读到（部分失败、被截断、超过 PR_DETAIL_MAX_ROWS 条、head 已变）时一律返回 null，
 * 由界面退回顶部汇总数，绝不把不完整的列表当成全部展示（可能漏掉失败项或更晚的表态）。
 */
export type PrDetailKind = 'checks' | 'reviews';

export type PrCheckState = 'failed' | 'running' | 'queued' | 'passed' | 'skipped';

export interface PrCheckItem {
  id: string;
  /** 与 GitHub 合并框一致：`workflow / job`，或单独的名字。 */
  name: string;
  state: PrCheckState;
  startedAt?: number;
  completedAt?: number;
  /** 只保留指向本 PR 所在仓库内的 github.com 地址；其他地址一律丢弃。 */
  url?: string;
}

export type PrReviewVerdict = 'approved' | 'changesRequested';

export interface PrReviewer {
  login: string;
  verdict: PrReviewVerdict;
}

/** 某类明细为 null 表示没请求或读不到，界面退回汇总。 */
export interface PrDetails {
  checks: PrCheckItem[] | null;
  reviewers: PrReviewer[] | null;
}

export const EMPTY_PR_DETAILS: PrDetails = Object.freeze({ checks: null, reviewers: null }) as PrDetails;

/** 电脑端单次最多返回的行数（`parseGithubReadArgs` 的 limit 上限）。 */
export const PR_DETAIL_PAGE = 100;
/** 某类明细超过这么多行时只显示汇总数。 */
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

/**
 * 电脑端返回的链接只有落在本 PR 所在仓库（github.com/owner/repo/...）内才可点击外开；
 * 第三方服务的 Check 指向哪里由对方决定，一律不给链接。
 */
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

/** 与电脑端 `summarizeChecks` 计数口径一致的状态归类。 */
function checkState(state: string): PrCheckState {
  if (state === 'SUCCESS') return 'passed';
  if (state === 'NEUTRAL' || state === 'SKIPPED') return 'skipped';
  if (
    state === 'ERROR' ||
    state === 'FAILURE' ||
    state === 'CANCELLED' ||
    state === 'TIMED_OUT' ||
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
  running: 1,
  queued: 2,
  passed: 3,
  skipped: 4,
};

export interface PrCheckRunIdentity {
  __typename?: string;
  databaseId?: number | null;
  name?: string | null;
  checkSuite?: {
    databaseId?: number | null;
    app?: { slug?: string | null } | null;
    workflowRun?: { workflow?: { databaseId?: number | null } | null } | null;
  } | null;
}

/** Stable job identity; null keeps the run ungrouped (raw counts) rather than risk merging jobs. */
function checkRunKey(node: PrCheckRunIdentity): string | null {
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

export function supersededPrCheckRuns<Node extends PrCheckRunIdentity>(nodes: readonly Node[]): Set<Node> {
  // key → suite id → runs of that suite and their newest run id.
  const groups = new Map<string, Map<number, { newest: number; runs: Node[] }>>();
  for (const node of nodes) {
    if (node.__typename !== 'CheckRun') continue;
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
  const superseded = new Set<Node>();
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

/**
 * PR head 上的全部 Check：失败置顶，其次运行中、排队，最后通过与跳过；同组按名字排序。
 * 与顶栏汇总一样，仅在应用、工作流和检查组身份充分时排除过时运行。
 */
export function normalizePrChecks(ref: PrIdentity, raw: unknown): PrCheckItem[] {
  if (!Array.isArray(raw)) return [];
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
  return items.sort(
    (a, b) =>
      CHECK_ORDER[a.state] - CHECK_ORDER[b.state] ||
      a.name.localeCompare(b.name, 'en') ||
      a.id.localeCompare(b.id, 'en'),
  );
}

/**
 * 每位 Reviewer 的最新表态：普通评论既不给出也不收回表态，被驳回（DISMISSED）的表态收回。
 * 「要求修改」排在「已批准」之前。
 */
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

/**
 * 按游标读完一类明细。读不全（ok 不为 true、partial、缺游标）、超过 PR_DETAIL_MAX_ROWS 行，
 * 或电脑端已经在回答更新的 head 提交（`head` 与回包 `head_sha` 不一致）时返回 null。
 */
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

/** 一类明细的原始行 → 面板数据；null 行保持未知。 */
export function normalizePrDetail(ref: PrIdentity, kind: PrDetailKind, rows: unknown[] | null): Partial<PrDetails> {
  return kind === 'checks'
    ? { checks: rows && normalizePrChecks(ref, rows) }
    : { reviewers: rows && normalizePrReviewers(rows) };
}

/** 本次读取是否拿到了任何明细；什么都没拿到的读取会更早重试。 */
export function hasPrDetails(details: PrDetails): boolean {
  return details.checks !== null || details.reviewers !== null;
}

type OkPrStatus = Extract<PrStatusResult, { ok: true }>;

/**
 * 值得请求的明细：有 Check（或旧主机没给计数）才读 checks；表态状态里没有，总是读 reviews。
 * GitLab 与状态读取失败的 PR 不请求任何明细。
 */
export function prDetailKinds(ref: PrIdentity, status: PrStatusResult | null | undefined): PrDetailKind[] {
  if (!status?.ok || !isGithub(ref)) return [];
  const kinds: PrDetailKind[] = [];
  if (!status.checks || (status.checks.total > 0 && status.checks.total <= PR_DETAIL_MAX_ROWS)) kinds.push('checks');
  kinds.push('reviews');
  return kinds;
}

/** `get_pr_details` 的参数；只有第一页可以要求电脑端绕过缓存重新读取，否则后续游标会失效。 */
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

/**
 * 按种类并发读取并归一化；某一类失败（旧主机、共享任务、断链）只让该类为 null，不影响其他类。
 * `read` 接收 `get_pr_details` 的参数并返回电脑端原样回包。永不 reject。
 */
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
          // Check 属于提交；表态属于 PR 本身。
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

/**
 * 详情缓存的状态签名：只取决定明细是否可能变化的字段。评论总数不在其中，
 * 新评论既不会让卡片重排，也不会让已读到的 CI / 表态明细作废重读。
 */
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

/**
 * 评论区展示口径：
 *   - `total`：评论总数；旧主机不带（undefined）、主机读不全（null）、数值非法，
 *     或小于未解决讨论数（不可能成立）时都视为未知（null），界面不显示总数；
 *   - `unresolved`：未解决讨论数，原样透传（null = 未知）。
 * 总数未知时界面按旧版只显示未解决数。
 */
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

/** 审核结论：优先用 GitHub 的 reviewDecision，缺失时再看各 Reviewer 的表态。 */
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

/** 一条 Check 的用时（运行中按 `now` 实时计算）；排队或缺少时间时为 null。 */
export function prCheckElapsedMs(check: PrCheckItem, now: number): number | null {
  if (check.startedAt === undefined || check.state === 'queued') return null;
  const end = check.state === 'running' ? now : check.completedAt;
  if (end === undefined) return null;
  const elapsed = end - check.startedAt;
  return elapsed >= 0 ? elapsed : null;
}

/** PR 仍在跑 CI（开放或草稿，且有运行中 / 排队的 Check），用于状态图标的呼吸光。 */
export function prChecksInFlight(status: PrStatusResult | null | undefined): boolean {
  return !!status?.ok && (status.status === 'open' || status.status === 'draft') && (status.checks?.pending ?? 0) > 0;
}

/** Cache in-flight and finished reads together. Replacing an entry isolates late replies to old commits. */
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
      // Older hosts omit suite identity. Keep the summary if their list still includes historical runs.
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
