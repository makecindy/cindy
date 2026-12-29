import { describe, expect, it, vi } from 'vitest';
import {
  parsePrRefsChangedPayload,
  parsePushedPrStatusResult,
  prStatusContentDigest,
  type PrStatusResult,
} from '../sessionPrRefs';
import {
  PR_DETAIL_MAX_ROWS,
  PrDetailsCache,
  normalizePrChecks,
  normalizePrDetail,
  normalizePrReviewers,
  prApprovalState,
  prCheckElapsedMs,
  prChecksInFlight,
  prCommentSummary,
  prDetailCheckCounts,
  prDetailKinds,
  prDetailRequestArgs,
  prDetailsSignature,
  prRepoUrl,
  readPrDetailRows,
  readPrDetails,
} from '../prDetails';

const ref = { owner: 'Acme', repo: 'app', prNumber: 7 };
type Ok = Extract<PrStatusResult, { ok: true }>;
const ok = (patch: Partial<Ok> = {}): Ok => ({
  ok: true,
  owner: 'acme',
  repo: 'app',
  prNumber: 7,
  status: 'open',
  title: 'Fix',
  htmlUrl: 'https://github.com/acme/app/pull/7',
  branch: 'fix/x',
  unresolvedCount: 0,
  checks: { total: 3, passed: 2, failed: 0, pending: 1, skipped: 0 },
  headSha: 'head-1',
  ...patch,
});

const run = (
  name: string,
  status: string,
  conclusion: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  __typename: 'CheckRun',
  id: `run-${name}-${String(extra.databaseId ?? '')}`,
  databaseId: 1,
  name,
  status,
  conclusion,
  startedAt: '2026-12-04T10:00:00Z',
  completedAt: status === 'COMPLETED' ? '2026-12-04T10:01:16Z' : null,
  detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/2',
  checkSuite: { id: 'suite-1', workflowRun: { workflow: { name: 'CI' } } },
  ...extra,
});

describe('normalizePrChecks', () => {
  it('只排除同一工作流中被取代的检查组，保留新组内的同名运行', () => {
    const check = (databaseId: number, suiteId: number, workflowId: number, conclusion: string) => ({
      ...run('shard', 'COMPLETED', conclusion, { databaseId }),
      checkSuite: {
        databaseId: suiteId,
        app: { slug: 'github-actions' },
        workflowRun: { event: 'pull_request', workflow: { databaseId: workflowId, name: 'CI' } },
      },
    });
    expect(normalizePrChecks(ref, [
      check(1, 10, 100, 'CANCELLED'),
      check(2, 11, 100, 'SUCCESS'),
      check(3, 11, 100, 'SKIPPED'),
      check(4, 12, 101, 'FAILURE'),
    ]).map(({ id, state }) => [id, state])).toEqual([
      ['run-shard-4', 'failed'], ['run-shard-2', 'passed'], ['run-shard-3', 'skipped'],
    ]);
  });

  it('按触发事件区分同一工作流的同名检查，不让不同事件互相覆盖，并保留同事件重跑与第三方去重', () => {
    const actionCheck = (
      databaseId: number,
      suiteId: number,
      conclusion: string,
      event?: string | null,
    ) => ({
      ...run('test', 'COMPLETED', conclusion, { databaseId }),
      checkSuite: {
        databaseId: suiteId,
        app: { slug: 'github-actions' },
        workflowRun: {
          ...(event !== undefined ? { event } : {}),
          workflow: { databaseId: 100, name: 'CI' },
        },
      },
    });
    const thirdPartyCheck = (databaseId: number, suiteId: number, slug: string, conclusion: string) => ({
      ...run('coverage', 'COMPLETED', conclusion, { databaseId }),
      checkSuite: { databaseId: suiteId, app: { slug } },
    });

    expect(normalizePrChecks(ref, [
      actionCheck(1, 10, 'FAILURE', 'push'),
      actionCheck(2, 11, 'SUCCESS', 'pull_request'),
    ]).map(({ id, state }) => [id, state])).toEqual([
      ['run-test-1', 'failed'],
      ['run-test-2', 'passed'],
    ]);

    expect(normalizePrChecks(ref, [
      actionCheck(1, 10, 'FAILURE', 'pull_request'),
      actionCheck(2, 11, 'SUCCESS', 'push'),
    ]).map(({ id, state }) => [id, state])).toEqual([
      ['run-test-1', 'failed'],
      ['run-test-2', 'passed'],
    ]);

    expect(normalizePrChecks(ref, [
      actionCheck(1, 10, 'FAILURE', 'push'),
      actionCheck(2, 11, 'FAILURE', 'pull_request'),
      actionCheck(3, 12, 'SUCCESS', 'pull_request'),
      actionCheck(4, 13, 'SUCCESS', 'push'),
    ]).map(({ id, state }) => [id, state])).toEqual([
      ['run-test-3', 'passed'],
      ['run-test-4', 'passed'],
    ]);

    expect(normalizePrChecks(ref, [
      actionCheck(1, 10, 'FAILURE', undefined),
      actionCheck(2, 11, 'SUCCESS', undefined),
      actionCheck(3, 12, 'FAILURE', null),
      actionCheck(4, 13, 'SUCCESS', ''),
    ]).map(({ id, state }) => [id, state])).toEqual([
      ['run-test-1', 'failed'],
      ['run-test-3', 'failed'],
      ['run-test-2', 'passed'],
      ['run-test-4', 'passed'],
    ]);

    expect(normalizePrChecks(ref, [
      thirdPartyCheck(1, 10, 'codecov', 'FAILURE'),
      thirdPartyCheck(2, 11, 'codecov', 'SUCCESS'),
      thirdPartyCheck(3, 12, 'sonarcloud', 'FAILURE'),
    ]).map(({ id, state }) => [id, state])).toEqual([
      ['run-coverage-3', 'failed'],
      ['run-coverage-2', 'passed'],
    ]);
  });
  it('排除被新一轮 PR 工作流替代的已取消任务，即使任务运行名称变化', () => {
    const check = (databaseId: number, name: string, runNumber: number, conclusion: string,
      suiteConclusion: string | null, workflowId = 100, event = 'pull_request') => ({
      ...run(name, 'COMPLETED', conclusion, { databaseId }),
      checkSuite: {
        databaseId: runNumber,
        conclusion: suiteConclusion,
        app: { slug: 'github-actions' },
        workflowRun: { event, runNumber, workflow: { databaseId: workflowId, name: 'CI' } },
      },
    });
    const checks = normalizePrChecks(ref, [
      check(1, "matrix.suite == 'shell' && 'Shell checks'", 10, 'CANCELLED', 'CANCELLED'),
      check(2, 'Deploy', 10, 'CANCELLED', 'CANCELLED'),
      check(3, 'Unit tests', 11, 'SUCCESS', null),
      check(4, 'Latest cancelled job', 11, 'CANCELLED', null),
      check(5, 'Other workflow', 12, 'CANCELLED', 'CANCELLED', 101),
      check(6, 'Push job', 9, 'CANCELLED', 'CANCELLED', 100, 'push'),
      check(7, 'Completed failure', 10, 'FAILURE', 'CANCELLED'),
      check(8, 'Independently cancelled job', 8, 'CANCELLED', 'FAILURE'),
    ]);
    expect(checks.map(({ id }) => id)).toEqual([
      'run-Completed failure-7', 'run-Independently cancelled job-8', 'run-Latest cancelled job-4',
      'run-Other workflow-5', 'run-Push job-6', 'run-Unit tests-3',
    ]);
  });

  it('keeps both checks from #23134 without inferring a timeout or a dependency from elapsed time or name', () => {
    const url = 'https://github.com/acme/app/actions/runs/50810711148/job/';
    const host = 'Host regressions (windows-latest, 3/8)';
    const checks = normalizePrChecks(ref, [
      run(host, 'COMPLETED', 'CANCELLED', {
        startedAt: '2026-12-21T13:32:55Z', completedAt: '2026-12-21T13:53:01Z', detailsUrl: url + '156808813160',
      }),
      run('verify', 'COMPLETED', 'FAILURE', { detailsUrl: url + '156860243667' }),
    ]);
    expect(checks.map(({ name, state, url }) => [name, state, url])).toEqual([
      ['CI / ' + host, 'cancelled', url + '156808813160'],
      ['CI / verify', 'failed', url + '156860243667'],
    ]);
  });

  it('keeps an explicit timeout on the latest attempt and a same-name failure in another workflow', () => {
    const attempt = (id: number, workflow: number, conclusion: string) =>
      run('verify', 'COMPLETED', conclusion, {
        databaseId: id,
        checkSuite: {
          databaseId: id,
          app: { slug: 'github-actions' },
          workflowRun: { event: 'pull_request', workflow: { databaseId: workflow } },
        },
      });
    const checks = normalizePrChecks(ref, [
      attempt(1, 10, 'CANCELLED'), attempt(2, 10, 'TIMED_OUT'), attempt(3, 11, 'FAILURE'),
    ]);
    expect(checks.map(({ id, state }) => [id, state])).toEqual([
      ['run-verify-2', 'timedOut'], ['run-verify-3', 'failed'],
    ]);
  });

  it.each([
    ['COMPLETED', 'SUCCESS', 'passed'],
    ['COMPLETED', 'NEUTRAL', 'skipped'],
    ['COMPLETED', 'SKIPPED', 'skipped'],
    ['COMPLETED', 'FAILURE', 'failed'],
    ['COMPLETED', 'CANCELLED', 'cancelled'],
    ['COMPLETED', 'TIMED_OUT', 'timedOut'],
    ['COMPLETED', 'ACTION_REQUIRED', 'failed'],
    ['COMPLETED', 'STARTUP_FAILURE', 'failed'],
    ['COMPLETED', 'STALE', 'failed'],
    ['IN_PROGRESS', null, 'running'],
    ['QUEUED', null, 'queued'],
    ['WAITING', null, 'queued'],
    ['PENDING', null, 'queued'],
  ])('%s / %s 归为 %s', (status, conclusion, state) => {
    expect(normalizePrChecks(ref, [run('check', status, conclusion)])[0]!.state).toBe(state);
  });

  it('失败置顶 → 运行中 → 排队 → 通过 / 跳过，按 workflow / job 命名并计时', () => {
    const checks = normalizePrChecks(ref, [
      run('unit', 'COMPLETED', 'SUCCESS'),
      run('lint', 'IN_PROGRESS', null),
      run('docs', 'COMPLETED', 'SKIPPED'),
      run('build', 'COMPLETED', 'FAILURE'),
      run('CI', 'QUEUED', null, { startedAt: null }),
      { __typename: 'StatusContext', id: 's1', context: 'ci/legacy', state: 'PENDING', createdAt: '2026-12-04T10:00:00Z' },
      { __typename: 'StatusContext', id: 's2', context: 'ci/deploy', state: 'ERROR' },
      null,
      { __typename: 'CheckRun', name: '' },
    ]);
    expect(checks.map((check) => [check.state, check.name])).toEqual([
      ['failed', 'CI / build'],
      ['failed', 'ci/deploy'],
      ['running', 'CI / lint'],
      ['queued', 'CI'],
      ['queued', 'ci/legacy'],
      ['passed', 'CI / unit'],
      ['skipped', 'CI / docs'],
    ]);
    const unit = checks.find((check) => check.name === 'CI / unit')!;
    expect(unit.completedAt! - unit.startedAt!).toBe(76_000);
    expect(checks.find((check) => check.name === 'CI')!.startedAt).toBeUndefined();
  });

  it('同名运行逐条列出，不按名字去重藏掉失败', () => {
    const checks = normalizePrChecks(ref, [
      run('shard', 'COMPLETED', 'SUCCESS', { databaseId: 30 }),
      run('shard', 'COMPLETED', 'FAILURE', { databaseId: 31 }),
    ]);
    expect(checks.map((check) => check.state)).toEqual(['failed', 'passed']);
  });

  it('只把本仓库内的 github.com 页面作为可点链接', () => {
    const link = (detailsUrl: unknown) =>
      normalizePrChecks(ref, [run('unit', 'COMPLETED', 'SUCCESS', { detailsUrl })])[0]!.url;
    expect(link('https://github.com/acme/app/actions/runs/1/job/2')).toBe(
      'https://github.com/acme/app/actions/runs/1/job/2',
    );
    expect(link('https://app.greptile.com/review/1')).toBeUndefined();
    expect(link('https://github.com/acme/other/actions/runs/1')).toBeUndefined();
    expect(link('https://github.com.evil.example/acme/app/actions')).toBeUndefined();
    expect(link('https://user@github.com/acme/app/actions')).toBeUndefined();
    expect(link('http://github.com/acme/app/actions')).toBeUndefined();
    expect(link('javascript:alert(1)')).toBeUndefined();
    expect(link('https://github.com/acme/app')).toBeUndefined();
    expect(link(42)).toBeUndefined();
    expect(prRepoUrl({ ...ref, provider: 'gitlab', host: 'github.com' }, 'https://github.com/acme/app/pull/7')).toBeUndefined();
  });
});

describe('normalizePrReviewers', () => {
  const review = (login: string, state: string, submittedAt: string) => ({ state, submittedAt, author: { login } });

  it('每人取最新表态：普通评论不改变表态，驳回收回表态，要求修改排前', () => {
    expect(
      normalizePrReviewers([
        review('mia', 'APPROVED', '2026-12-04T10:00:00Z'),
        review('mia', 'COMMENTED', '2026-12-04T11:00:00Z'),
        review('kenji', 'APPROVED', '2026-12-04T09:00:00Z'),
        review('kenji', 'CHANGES_REQUESTED', '2026-12-04T12:00:00Z'),
        review('lou', 'CHANGES_REQUESTED', '2026-12-04T08:00:00Z'),
        review('lou', 'DISMISSED', '2026-12-04T13:00:00Z'),
        review('review-bot', 'COMMENTED', '2026-12-04T10:30:00Z'),
        { state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z', author: null },
      ]),
    ).toEqual([
      { login: 'kenji', verdict: 'changesRequested' },
      { login: 'mia', verdict: 'approved' },
    ]);
    expect(normalizePrReviewers('nope')).toEqual([]);
  });
});

describe('readPrDetailRows', () => {
  const pages = (answers: unknown[], head?: string) => {
    const asked: Array<string | undefined> = [];
    const read = readPrDetailRows(async (after) => {
      asked.push(after);
      return answers[asked.length - 1];
    }, head);
    return { asked, read };
  };

  it('沿电脑端游标读到最后一页', async () => {
    const { asked, read } = pages([
      { ok: true, items: [1, 2], has_more: true, next_cursor: 'c1' },
      { ok: true, items: [3], has_more: false, next_cursor: 'c2' },
    ]);
    expect(await read).toEqual([1, 2, 3]);
    expect(asked).toEqual([undefined, 'c1']);
  });

  it('电脑端回答的是另一个 head 提交时不采用，防止旧提交的 CI 串台', async () => {
    const answer = { ok: true, items: [1], has_more: false, head_sha: 'new' };
    expect(await readPrDetailRows(async () => answer, 'old')).toBeNull();
    expect(await readPrDetailRows(async () => answer, 'new')).toEqual([1]);
    expect(await readPrDetailRows(async () => answer)).toEqual([1]);
  });

  it.each([
    ['拒绝', [{ ok: false, errorCode: 'no-token' }]],
    ['部分读取', [{ ok: true, items: [], partial: true, errors: ['PAGE_LIMIT_REACHED'] }]],
    ['翻页中途失效', [{ ok: true, items: [1], has_more: true, next_cursor: 'c1' }, { ok: false, errorCode: 'RESYNC_REQUIRED' }]],
    ['缺少游标', [{ ok: true, items: [1], has_more: true }]],
    ['超过三页', Array.from({ length: 4 }, (_, n) => ({ ok: true, items: [n], has_more: true, next_cursor: `c${n}` }))],
    ['超过 300 行', [{ ok: true, items: Array.from({ length: PR_DETAIL_MAX_ROWS + 1 }, (_, n) => n), has_more: false }]],
  ])('%s 时返回 null 而不是半份列表', async (_name, answers) => {
    const { asked, read } = pages(answers);
    expect(await read).toBeNull();
    expect(asked.length).toBeLessThanOrEqual(3);
  });

  it('恰好 300 行仍完整展示', async () => {
    const full = Array.from({ length: 100 }, (_, n) => n);
    const { read } = pages([
      { ok: true, items: full, has_more: true, next_cursor: 'c1' },
      { ok: true, items: full, has_more: true, next_cursor: 'c2' },
      { ok: true, items: full, has_more: false },
    ]);
    expect(await read).toHaveLength(PR_DETAIL_MAX_ROWS);
  });
});

describe('readPrDetails', () => {
  it('only discounts superseded runs, never missing or malformed rows', async () => {
    const attempt = (databaseId: number, conclusion: string) => run('verify', 'COMPLETED', conclusion, {
      databaseId,
      checkSuite: {
        databaseId,
        app: { slug: 'github-actions' },
        workflowRun: { event: 'pull_request', workflow: { databaseId: 7 } },
      },
    });
    const attempts = [attempt(1, 'CANCELLED'), attempt(2, 'SUCCESS')];
    const read = (items: unknown[]) => readPrDetails(ref, ['checks'], async () => ({ ok: true, items, has_more: false }));
    const details = await read(attempts);
    const summary = { total: 3, failed: 2, passed: 1, skipped: 0, pending: 0 };
    expect(prDetailCheckCounts(details, summary)).toMatchObject({ total: 3, failed: 2 });
    expect(prDetailCheckCounts(await read([...attempts, null]), summary)).toMatchObject({ total: 3, failed: 2 });
    expect(prDetailCheckCounts(details, { ...summary, total: 2, failed: 1 })).toEqual({ total: 1, failed: 0 });
    expect(prDetailCheckCounts(details, { ...summary, total: 1, failed: 0 })).toEqual({ total: 1, failed: 0 });
  });

  it('counts only failed, cancelled and timed out rows when complete', async () => {
    const items = ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'SUCCESS', 'SKIPPED'].map(state =>
      run(state, 'COMPLETED', state));
    items.push(run('lint', 'IN_PROGRESS', null), run('build', 'QUEUED', null));
    const details = await readPrDetails(ref, ['checks'], async () => ({ ok: true, items, has_more: false }));
    expect(prDetailCheckCounts(details, null)).toEqual({ total: 7, failed: 3 });
    expect(prDetailCheckCounts(details, { total: 7, passed: 7, failed: 0, pending: 0, skipped: 0 }))
      .toEqual({ total: 7, failed: 3 });
  });

  it('每类一次读取，某类失败只让该类未知；只有第一页带 refresh', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const details = await readPrDetails(
      ref,
      ['checks', 'reviews', 'reviews'],
      async (args) => {
        calls.push(args);
        if (args.kind === 'checks') throw new Error('GITHUB_READ_UNSUPPORTED');
        if (!args.after) {
          return { ok: true, kind: 'reviews', head_sha: 'newer', has_more: true, next_cursor: 'p2',
            items: [{ state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z', author: { login: 'mia' } }] };
        }
        return { ok: true, kind: 'reviews', head_sha: 'newer', has_more: false,
          items: [{ state: 'CHANGES_REQUESTED', submittedAt: '2026-12-04T11:00:00Z', author: { login: 'mia' } }] };
      },
      { refresh: true, headSha: 'head-1' },
    );
    expect(details).toEqual({ checks: null, reviewers: [{ login: 'mia', verdict: 'changesRequested' }] });
    expect(calls).toEqual([
      { pr: { repo: 'Acme/app', number: 7 }, kind: 'checks', limit: 100, view: 'panel', freshness: 'refresh' },
      { pr: { repo: 'Acme/app', number: 7 }, kind: 'reviews', limit: 100, view: 'panel', freshness: 'refresh' },
      { pr: { repo: 'Acme/app', number: 7 }, kind: 'reviews', limit: 100, view: 'panel', after: 'p2' },
    ]);
  });

  it('GitLab 与空种类不发请求', async () => {
    let called = 0;
    const read = async () => { called += 1; return {}; };
    expect(await readPrDetails({ ...ref, provider: 'gitlab', host: 'gitlab.com' }, ['checks'], read)).toEqual({
      checks: null,
      reviewers: null,
    });
    expect(await readPrDetails(ref, [], read)).toEqual({ checks: null, reviewers: null });
    expect(called).toBe(0);
    expect(prDetailRequestArgs(ref, 'checks')).toEqual({ pr: { repo: 'Acme/app', number: 7 }, kind: 'checks', limit: 100, view: 'panel' });
  });

  it('normalizePrDetail 保持未知为 null 而不是空列表', () => {
    expect(normalizePrDetail(ref, 'checks', [])).toEqual({ checks: [] });
    expect(normalizePrDetail(ref, 'checks', null)).toEqual({ checks: null });
    expect(normalizePrDetail(ref, 'reviews', null)).toEqual({ reviewers: null });
  });
});

describe('prDetailKinds', () => {
  it('有 Check（或旧主机未给计数）才读 checks；GitLab 与读取失败不读', () => {
    expect(prDetailKinds(ref, ok())).toEqual(['checks', 'reviews']);
    expect(prDetailKinds(ref, ok({ checks: null }))).toEqual(['checks', 'reviews']);
    expect(prDetailKinds(ref, ok({ checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } }))).toEqual(['reviews']);
    expect(prDetailKinds({ ...ref, provider: 'gitlab', host: 'gitlab.com' }, ok())).toEqual([]);
    expect(prDetailKinds(ref, { ok: false, owner: 'acme', repo: 'app', prNumber: 7, reason: 'no-token' })).toEqual([]);
    expect(prDetailKinds(ref, undefined)).toEqual([]);
  });
});

describe('prCommentSummary', () => {
  it('旧主机缺省或 null 时总数未知，界面按原样只显示未解决数', () => {
    expect(prCommentSummary(ok({ unresolvedCount: 2 }))).toEqual({ total: null, unresolved: 2 });
    expect(prCommentSummary(ok({ commentCount: null, unresolvedCount: 2 }))).toEqual({ total: null, unresolved: 2 });
  });

  it('给出总数（含 0）', () => {
    expect(prCommentSummary(ok({ commentCount: 0 }))).toEqual({ total: 0, unresolved: 0 });
    expect(prCommentSummary(ok({ commentCount: 13, unresolvedCount: 2 }))).toEqual({ total: 13, unresolved: 2 });
    expect(prCommentSummary(ok({ commentCount: 3, unresolvedCount: null }))).toEqual({ total: 3, unresolved: null });
  });

  it('不可能成立的总数视为未知', () => {
    expect(prCommentSummary(ok({ commentCount: -1 })).total).toBeNull();
    expect(prCommentSummary(ok({ commentCount: 1.5 })).total).toBeNull();
    expect(prCommentSummary(ok({ commentCount: '4' as never })).total).toBeNull();
    expect(prCommentSummary(ok({ commentCount: 1, unresolvedCount: 2 }))).toEqual({ total: null, unresolved: 2 });
  });
});

describe('prDetailsSignature', () => {
  it('评论数变化不让详情作废；CI、head 或审核变化才作废', () => {
    const base = prDetailsSignature(ok({ commentCount: 4 }));
    expect(prDetailsSignature(ok({ commentCount: 5 }))).toBe(base);
    expect(prDetailsSignature(ok())).toBe(base);
    expect(prDetailsSignature(ok({ headSha: 'head-2' }))).not.toBe(base);
    expect(prDetailsSignature(ok({ reviewDecision: 'APPROVED' }))).not.toBe(base);
    expect(prDetailsSignature(ok({ checks: { total: 3, passed: 3, failed: 0, pending: 0, skipped: 0 } }))).not.toBe(base);
    expect(prDetailsSignature(null)).toBe('');
  });
});

describe('prApprovalState', () => {
  it('优先 reviewDecision，缺失时看各人表态', () => {
    const approved = [{ login: 'mia', verdict: 'approved' as const }];
    const asked = [{ login: 'kenji', verdict: 'changesRequested' as const }];
    expect(prApprovalState(ok({ reviewDecision: 'APPROVED' }), asked)).toBe('approved');
    expect(prApprovalState(ok({ reviewDecision: 'CHANGES_REQUESTED' }), null)).toBe('changesRequested');
    expect(prApprovalState(ok({ reviewDecision: 'REVIEW_REQUIRED' }), asked)).toBe('changesRequested');
    expect(prApprovalState(ok({ reviewDecision: 'REVIEW_REQUIRED' }), approved)).toBe('reviewRequired');
    expect(prApprovalState(ok(), approved)).toBe('approved');
    expect(prApprovalState(ok(), [])).toBeNull();
    expect(prApprovalState(ok(), null)).toBeNull();
  });
});

describe('prCheckElapsedMs / prChecksInFlight', () => {
  it('运行中按当前时间实时计算，排队或缺时间为 null', () => {
    const at = Date.parse('2026-12-04T10:00:00Z');
    expect(prCheckElapsedMs({ id: 'a', name: 'a', state: 'running', startedAt: at }, at + 65_000)).toBe(65_000);
    expect(prCheckElapsedMs({ id: 'a', name: 'a', state: 'passed', startedAt: at, completedAt: at + 1_000 }, 0)).toBe(1_000);
    expect(prCheckElapsedMs({ id: 'a', name: 'a', state: 'queued', startedAt: at }, at + 1)).toBeNull();
    expect(prCheckElapsedMs({ id: 'a', name: 'a', state: 'failed', startedAt: at }, at + 1)).toBeNull();
    expect(prCheckElapsedMs({ id: 'a', name: 'a', state: 'running', startedAt: at }, at - 1)).toBeNull();
  });

  it('只有开放或草稿且有在跑的 Check 才呼吸', () => {
    expect(prChecksInFlight(ok())).toBe(true);
    expect(prChecksInFlight(ok({ status: 'draft' }))).toBe(true);
    expect(prChecksInFlight(ok({ status: 'merged' }))).toBe(false);
    expect(prChecksInFlight(ok({ checks: { total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 } }))).toBe(false);
    expect(prChecksInFlight(undefined)).toBe(false);
  });
});

describe('PrDetailsCache through repeated panel opens', () => {
  it('refreshes expired outcomes for a rerun with unchanged totals and isolates a new head', async () => {
    vi.useFakeTimers();
    try {
      const cache = new PrDetailsCache();
      const status = ok({ checks: { total: 1, failed: 1, passed: 0, skipped: 0, pending: 0 } });
      let conclusion = 'CANCELLED';
      const read = () => cache.read('device', ref, status, async args => ({
        ok: true, head_sha: 'head-1', has_more: false,
        items: args.kind === 'checks' ? [run('verify', 'COMPLETED', conclusion)] : [],
      }));
      expect((await read()).checks?.[0]?.state).toBe('cancelled');
      conclusion = 'TIMED_OUT';
      vi.advanceTimersByTime(60_000);
      expect((await read()).checks?.[0]?.state).toBe('timedOut');
      conclusion = 'SUCCESS';
      vi.advanceTimersByTime(60_000);
      expect(prDetailCheckCounts(await read(), status.checks)).toEqual({ total: 1, failed: 0 });
      const next = await cache.read('device', ref, { ...status, headSha: 'head-2' }, async () => ({
        ok: true, head_sha: 'head-1', items: [run('verify', 'COMPLETED', 'FAILURE')],
      }));
      expect(next.checks).toBeNull();
      expect(status.checks?.failed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('旧宿主给出多于汇总的检查时保留汇总，避免旧运行混入', async () => {
    const cache = new PrDetailsCache();
    const status = ok({ checks: { total: 1, failed: 0, pending: 0, passed: 1, skipped: 0 } });
    const details = await cache.read('device', ref, status, async args => ({
      ok: true,
      head_sha: status.headSha,
      has_more: false,
      items: args.kind === 'checks' ? [run('unit', 'COMPLETED', 'CANCELLED'), run('unit', 'COMPLETED', 'SUCCESS')] : [],
    }));
    expect(details).toEqual({ checks: null, reviewers: [] });
  });

  it.each([['open', 60_000], ['merged', 600_000], ['closed', 600_000]] as const)(
    '%s 复用并发和有效期内的查询，账号和设备独立', async (state, ttl) => {
      vi.useFakeTimers();
      try {
        const cache = new PrDetailsCache();
        const read = vi.fn(async () => ({ ok: true, head_sha: 'head-1', items: [], has_more: false }));
        const status = ok({ status: state });
        const first = cache.read('a', ref, status, read);
        expect(cache.read('a', ref, status, read)).toBe(first);
        await first;
        vi.advanceTimersByTime(ttl - 1);
        await cache.read('a', ref, { ...status, commentCount: 13 }, read);
        expect(read).toHaveBeenCalledTimes(2);
        await cache.read('b', ref, status, read);
        expect(read).toHaveBeenCalledTimes(4);
        vi.advanceTimersByTime(1);
        await cache.read('a', ref, status, read);
        expect(read).toHaveBeenCalledTimes(6);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe('parsePushedPrStatusResult, prStatusContentDigest and parsePrRefsChangedPayload', () => {
  it('parses valid GitHub and GitLab status payloads and strips unknown fields', () => {
    const github = parsePushedPrStatusResult({
      ok: true,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 136,
      status: 'merged',
      title: 'Fix sync',
      htmlUrl: 'https://github.com/makecindy/cindy/pull/136',
      branch: 'fix/pr-sync',
      unresolvedCount: 0,
      commentCount: 2,
      checks: { total: 4, failed: 0, passed: 4, pending: 0, skipped: 0 },
      mergeState: 'CLEAN',
      conflicts: false,
      reviewDecision: 'APPROVED',
      headSha: 'abc123',
      baseBranch: 'main',
      observedAt: 1700000000000,
      revision: 'rev-1',
      metadata: { secret: 'ignored' },
    });
    expect(github).toEqual({
      ok: true,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 136,
      status: 'merged',
      title: 'Fix sync',
      htmlUrl: 'https://github.com/makecindy/cindy/pull/136',
      branch: 'fix/pr-sync',
      unresolvedCount: 0,
      commentCount: 2,
      checks: { total: 4, failed: 0, passed: 4, pending: 0, skipped: 0 },
      mergeState: 'CLEAN',
      conflicts: false,
      reviewDecision: 'APPROVED',
      headSha: 'abc123',
      baseBranch: 'main',
      observedAt: 1700000000000,
      revision: 'rev-1',
    });

    const gitlab = parsePushedPrStatusResult({
      ok: true,
      provider: 'gitlab',
      host: 'GitLab.Example.com',
      owner: 'group/sub',
      repo: 'app',
      prNumber: 9,
      status: 'open',
      title: 'MR',
      htmlUrl: 'https://gitlab.example.com/group/sub/app/-/merge_requests/9',
      branch: 'feat',
      unresolvedCount: null,
    });
    expect(gitlab).toMatchObject({ provider: 'gitlab', host: 'gitlab.example.com', status: 'open' });

    expect(parsePushedPrStatusResult({
      ok: false,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 136,
      reason: 'not-found',
    })).toEqual({
      ok: false,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 136,
      reason: 'not-found',
    });
  });

  it('rejects malformed or host-mismatched status payloads and invalid refs payloads', () => {
    expect(parsePushedPrStatusResult(null)).toBeNull();
    expect(parsePushedPrStatusResult({ ok: false, owner: 'o', repo: 'r', prNumber: 1, reason: 'fetch-failed' })).toBeNull();
    expect(parsePushedPrStatusResult({
      ok: true, provider: 'gitlab', owner: 'o', repo: 'r', prNumber: 1,
      status: 'open', title: '', htmlUrl: '', branch: '', unresolvedCount: 0,
    })).toBeNull();
    expect(parsePushedPrStatusResult({
      ok: true, provider: 'github', host: 'evil.example.com', owner: 'o', repo: 'r', prNumber: 1,
      status: 'open', title: '', htmlUrl: '', branch: '', unresolvedCount: 0,
    })).toBeNull();
    expect(parsePushedPrStatusResult({
      ok: true, owner: 'o', repo: 'r', prNumber: 0,
      status: 'open', title: '', htmlUrl: '', branch: '', unresolvedCount: 0,
    })).toBeNull();
    expect(parsePushedPrStatusResult({
      ok: true, owner: 'o', repo: 'r', prNumber: 1,
      status: 'unknown', title: '', htmlUrl: '', branch: '', unresolvedCount: 0,
    })).toBeNull();

    expect(parsePrRefsChangedPayload({ sessionId: 'sess-1' })).toEqual({ sessionId: 'sess-1' });
    expect(parsePrRefsChangedPayload({ sessionId: '' })).toBeNull();
    expect(parsePrRefsChangedPayload(null)).toBeNull();
  });

  it('computes content digest independent of observedAt, revision, metadata and property order', () => {
    const a: PrStatusResult = {
      ok: true,
      owner: 'Acme',
      repo: 'App',
      prNumber: 7,
      status: 'open',
      title: 'Fix',
      htmlUrl: 'https://github.com/acme/app/pull/7',
      branch: 'fix/x',
      unresolvedCount: 1,
      checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 },
      observedAt: 1000,
      revision: 'r1',
      metadata: { extra: 1 },
    };
    const b: PrStatusResult = {
      branch: 'fix/x',
      htmlUrl: 'https://github.com/acme/app/pull/7',
      title: 'Fix',
      status: 'open',
      prNumber: 7,
      repo: 'app',
      owner: 'acme',
      ok: true,
      unresolvedCount: 1,
      checks: { skipped: 0, pending: 1, failed: 0, passed: 1, total: 2 },
      observedAt: 9999,
      revision: 'r2',
    };
    expect(prStatusContentDigest(a)).toBe(prStatusContentDigest(b));
    expect(prStatusContentDigest({ ...a, status: 'merged' })).not.toBe(prStatusContentDigest(a));
    expect(prStatusContentDigest({ ...a, unresolvedCount: 0 })).not.toBe(prStatusContentDigest(a));
  });
});
