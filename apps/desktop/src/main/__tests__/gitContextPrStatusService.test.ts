import { createGlabCliTokenSource, readGitlabStatusToken } from '../git-context/glabCliTokenSource';
import { fetchGitlabMr, fetchGitlabMrStatus } from '../git-context/gitlabPrSummary';
import { normalizePrTrigger } from '@cindy/maker-scheduler/pr-trigger';
import { remotePrStatuses } from '@cindy/maker-shared';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  Scheduler,
  type ListFilter,
  type Schedule as EngineSchedule,
  type ScheduleRun,
  type ScheduleStorage,
} from '@cindy/maker-scheduler';
import { executePreRunHook } from '../scheduler-host/pre-run-hook';

import {
  DEFAULT_CLOSED_TTL_MS,
  DEFAULT_MERGED_TTL_MS,
  PrStatusService,
  createPrStatusBroadcastGate,
  filterPrStatusQueriesForRefs,
  mapRemoteToStatus,
  withoutPrMetadata,
  type PrRemoteState,
} from '../git-context/prStatusService';
import type { GhCliTokenReadResult } from '../git-context/ghCliTokenSource';
import {
  PR_GRAPHQL_BATCH_MAX,
  fetchPrRemoteBatchWithFallback,
  fetchPrRemoteGraphql,
  fetchPrRemoteWithFallback,
  fetchPrSummary,
  summarizeChecks,
} from '../git-context/prSummary';
import { PrFollowWatch, prStatusSignature, type PrFollowWatchDeps } from '../git-context/prFollowWatch';
import { GithubReadTransport } from '../git-context/githubReadTransport';
import { PR_FOLLOW_END_GRACE_MS } from '../scheduler-host/prFollowEnd';
import { admitTaskAction, assertTaskActionCurrent } from '../maker-ipc/taskActionAuthorization';
import { isDeviceLinkInvoke, runDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { ScheduleReplyOrigins, withScheduleReplyOrigin } from '../scheduler-host/replyOrigin';
import { followedGithubPrs } from '../scheduler-host/webhook/github';
import { cachedGithubPrHeads, refreshGithubPrEvents } from '../git-context/githubPrEvents';
import type { GithubClient } from '@cindy/github-client';

const Q = { owner: 'makecindy', repo: 'cindy', prNumber: 85 };
const TOKEN_OK = async (): Promise<GhCliTokenReadResult> => ({ ok: true, token: 'ghp_x' });

describe('GitHub App status refresh policy', () => {
  it('reduces only covered PR reads, keeps bounded reconciliation, and falls back immediately when unhealthy', async () => {
    let now = 0;
    let healthy = true;
    const fetchPr = vi.fn(async () => remote({}));
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr, now: () => now, staleTtlMs: 0,
      eventCacheTtlMs: q => healthy && q.prNumber === Q.prNumber ? 300_000 : undefined });
    const other = { ...Q, prNumber: 86 };
    await svc.getStatuses([Q, other]);
    now = 90_000;
    await svc.getStatuses([Q, other]);
    expect(fetchPr).toHaveBeenCalledTimes(3);
    now = 180_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(3);
    now = 300_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(4);
    now = 390_000;
    healthy = false;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(5);
    healthy = true;
    await svc.getStatuses([Q], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(6);
  });

  it('coalesces a changed summary and its explicit doorbell but keeps unchanged comments', async () => {
    vi.useFakeTimers();
    let head = 'first';
    const url = 'https://github.com/makecindy/cindy/pull/85';
    const runNow = vi.fn(async () => null);
    const watch = new PrFollowWatch({
      listActive: async () => [{ id: 'follow', status: 'active', recurring: true,
        preRunHook: { command: `node gate.mjs ${url}` } }] as never,
      inflight: () => 0, autoRunAllowed: () => true, hasCapacity: () => true, runNow,
    });
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr: async () => remote({ head_sha: head }),
      onObserved: (query, result) => watch.observe(query, result) });
    try {
      await svc.getStatuses([Q]);
      head = 'second';
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'event', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).toHaveBeenCalledTimes(1);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'event', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(2);
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('times out a hung PR read without sending a follow-up notification', async () => {
    vi.useFakeTimers();
    const notify = vi.fn();
    try {
      const service = { getStatuses: () => new Promise(() => {}) } as unknown as PrStatusService;
      const url = 'https://github.com/example/project/pull/1';
      const check = refreshGithubPrEvents(service, { notify, observedSignature: () => undefined }, [url], () => true, { reason: 'event', notify: [url] });
      const rejected = expect(check).rejects.toThrow('PR_VERIFICATION_TIMEOUT');
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(notify).not.toHaveBeenCalled();
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('rechecks all overflow PRs, propagates failures for retry, and keeps old-owner heads private', async () => {
    let scope = 'first';
    let current = true;
    let fail = false;
    const fetchPr = vi.fn(async () => { if (fail) throw new Error('offline'); return remote({ head_sha: 'a'.repeat(40) }); });
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr, scope: async () => scope });
    const notify = vi.fn(async () => {});
    const urls = Array.from({ length: 12 }, (_, i) => `https://github.com/example/project/pull/${i + 1}`);
    await refreshGithubPrEvents(svc, { notify, observedSignature: () => undefined }, urls, () => current, { reason: 'overflow', notify: urls });
    expect(fetchPr).toHaveBeenCalledTimes(12);
    expect(notify).toHaveBeenCalledTimes(12);
    expect(Object.keys(await cachedGithubPrHeads(svc, urls))).toHaveLength(12);
    expect(fetchPr).toHaveBeenCalledTimes(12);
    notify.mockClear();
    await refreshGithubPrEvents(svc, { notify, observedSignature: () => undefined }, [urls[0]!], () => current, { reason: 'event', notify: [] });
    expect(notify).not.toHaveBeenCalled();
    fail = true;
    await expect(refreshGithubPrEvents(svc, { notify, observedSignature: () => undefined }, urls, () => current, { reason: 'overflow', notify: urls }))
      .rejects.toThrow('PR_VERIFICATION_FAILED');
    scope = 'other';
    expect(await cachedGithubPrHeads(svc, urls)).toEqual({});
    current = false;
    const reads = fetchPr.mock.calls.length;
    await refreshGithubPrEvents(svc, { notify, observedSignature: () => undefined }, urls, () => current, { reason: 'overflow', notify: urls });
    expect(fetchPr).toHaveBeenCalledTimes(reads);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('PR summary', () => {
  it('counts current rollup check runs and commit statuses once, without passing skipped checks', () => {
    expect(summarizeChecks({ totalCount: 5,
      checkRunCountsByState: [{ state: 'SUCCESS', count: 2 }, { state: 'SKIPPED', count: 1 }, { state: 'IN_PROGRESS', count: 1 }],
      statusContextCountsByState: [{ state: 'FAILURE', count: 1 }],
    })).toEqual({ total: 5, passed: 2, skipped: 1, pending: 1, failed: 1 });
    expect(summarizeChecks({ totalCount: 1, checkRunCountsByState: null, statusContextCountsByState: [] })).toBeNull();
    expect(summarizeChecks({ totalCount: 1, checkRunCountsByState: [{ state: 'FUTURE_STATE', count: 1 }], statusContextCountsByState: [] })).toBeNull();
  });

  it('counts only the newest run of the same workflow job, and keeps counts when nodes are incomplete', () => {
    const run = (databaseId: number, conclusion: string, workflowId: number | null = 7, suiteId = databaseId) => ({ __typename: 'CheckRun', databaseId, name: 'check:basis',
      status: 'COMPLETED', conclusion, checkSuite: { databaseId: suiteId, app: { slug: 'github-actions' }, workflowRun: { workflow: { databaseId: workflowId } } } });
    const rollup = (nodes: ReturnType<typeof run>[], hasNextPage = false) => ({
      totalCount: nodes.length + 1,
      checkRunCountsByState: ['SUCCESS', 'CANCELLED', 'FAILURE'].map(state => ({ state, count: nodes.filter(n => n.conclusion === state).length })),
      statusContextCountsByState: [{ state: 'SUCCESS', count: 1 }],
      nodes: [...nodes, { __typename: 'StatusContext' }],
      pageInfo: { hasNextPage },
    });
    expect(summarizeChecks(rollup([run(1, 'CANCELLED'), run(2, 'SUCCESS')])))
      .toEqual({ total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 });
    expect(summarizeChecks(rollup([run(2, 'FAILURE'), run(1, 'SUCCESS')])))
      .toEqual({ total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 });
    expect(summarizeChecks(rollup([run(1, 'CANCELLED'), run(2, 'SUCCESS')], true)))
      .toMatchObject({ total: 3, failed: 1 });
    expect(summarizeChecks(rollup([run(1, 'FAILURE', 7), run(2, 'SUCCESS', 8)])))
      .toMatchObject({ total: 3, failed: 1 });
    expect(summarizeChecks(rollup([run(1, 'FAILURE', null), run(2, 'SUCCESS', null)])))
      .toMatchObject({ total: 3, failed: 1 });
    expect(summarizeChecks(rollup([run(1, 'FAILURE', 7, 5), run(2, 'SUCCESS', 7, 5)])))
      .toMatchObject({ total: 3, failed: 1 });
    expect(summarizeChecks(rollup([run(1, 'CANCELLED', 7, 4), run(2, 'FAILURE', 7, 5), run(3, 'SUCCESS', 7, 5)])))
      .toMatchObject({ total: 3, passed: 2, failed: 1 });
  });

  it('reports the replacement PR workflow checks instead of stale cancelled draft jobs', () => {
    const check = (databaseId: number, name: string, status: string, conclusion: string | null,
      runNumber: number, suiteConclusion: string | null) => ({
      __typename: 'CheckRun', databaseId, name, status, conclusion,
      checkSuite: {
        databaseId: runNumber,
        conclusion: suiteConclusion,
        app: { slug: 'github-actions' },
        workflowRun: { event: 'pull_request', runNumber, workflow: { databaseId: 7 } },
      },
    });
    expect(summarizeChecks({
      totalCount: 5,
      checkRunCountsByState: [
        { state: 'CANCELLED', count: 2 }, { state: 'IN_PROGRESS', count: 1 },
        { state: 'SKIPPED', count: 1 }, { state: 'FAILURE', count: 1 },
      ],
      statusContextCountsByState: [],
      nodes: [
        check(6, 'Deploy', 'COMPLETED', 'CANCELLED', 10, 'CANCELLED'),
        check(1, "matrix.suite == 'shell' && 'Shell checks'", 'COMPLETED', 'CANCELLED', 10, 'CANCELLED'),
        check(5, 'Shell checks', 'IN_PROGRESS', null, 11, null),
        check(3, 'Deploy', 'COMPLETED', 'SKIPPED', 11, null),
        check(4, 'Unit tests', 'COMPLETED', 'FAILURE', 11, null),
      ],
      pageInfo: { hasNextPage: false },
    })).toEqual({ total: 3, passed: 0, pending: 1, skipped: 1, failed: 1 });
  });

  it('keeps one GraphQL request and reports truncated reviews as unknown', async () => {
    const pr = { headRefOid: 'head', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED',
      commits: { nodes: [{ commit: { oid: 'head', statusCheckRollup: null } }] },
      reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: true } } };
    const graphql = vi.fn().mockResolvedValue({ repository: { pullRequest: pr } });
    expect(await fetchPrSummary({ graphql } as unknown as GithubClient, Q)).toEqual({ headOid: 'head', unresolved: null,
      checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 }, mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' });
    expect(graphql).toHaveBeenCalledTimes(1);
    pr.reviewThreads.pageInfo.hasNextPage = false;
    expect(await fetchPrSummary({ graphql } as unknown as GithubClient, Q)).toMatchObject({ unresolved: 1 });
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it('does not turn missing PR data or a changed head into zero/all passing', async () => {
    const graphql = vi.fn().mockResolvedValue({ repository: { pullRequest: null } });
    expect(await fetchPrSummary({ graphql } as unknown as GithubClient, Q)).toEqual({ headOid: null, unresolved: null, checks: null, mergeState: null, reviewDecision: null });
    graphql.mockResolvedValue({ repository: { pullRequest: { headRefOid: 'new', commits: { nodes: [{ commit: { oid: 'old', statusCheckRollup: null } }] }, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    expect(await fetchPrSummary({ graphql } as unknown as GithubClient, Q)).toMatchObject({ unresolved: 0, checks: null });
  });

  it('reports GitHub\'s comment total even when review threads are cut off, and never guesses one', async () => {
    const pr: Record<string, unknown> = { state: 'OPEN', headRefOid: 'head', totalCommentsCount: 13,
      reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: true } } };
    const client = { graphql: vi.fn().mockResolvedValue({ repository: { pullRequest: pr } }) } as unknown as GithubClient;
    expect(await fetchPrRemoteGraphql(client, Q)).toMatchObject({ unresolved_count: null, comment_count: 13 });
    delete pr.totalCommentsCount;
    expect(await fetchPrRemoteGraphql(client, Q)).toMatchObject({ comment_count: null });
    pr.totalCommentsCount = -1;
    expect(await fetchPrRemoteGraphql(client, Q)).toMatchObject({ comment_count: null });
  });

  it('returns refreshed counts on the first expired UI request while sharing in-flight work', async () => {
    let now = 0;
    const fetchPr = vi.fn().mockResolvedValue(remote({ checks: { total: 1, passed: 0, failed: 0, pending: 1, skipped: 0 } }));
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr, staleTtlMs: 0, now: () => now });
    await svc.getStatuses([Q]);
    now = 90_000;
    fetchPr.mockResolvedValue(remote({ checks: { total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 } }));
    const [first, second] = await Promise.all([svc.getStatuses([Q]), svc.getStatuses([Q])]);
    expect(first[0]).toMatchObject({ checks: { passed: 1, pending: 0 } });
    expect(second).toEqual(first);
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });
});

function remote(partial: Partial<PrRemoteState>): PrRemoteState {
  return {
    state: 'open',
    title: 't',
    html_url: 'https://github.com/makecindy/cindy/pull/85',
    branch: 'feat/x',
    ...partial,
  };
}

describe('mapRemoteToStatus', () => {
  it('四态映射:merged 优先于 closed,draft 仅在 open', () => {
    expect(mapRemoteToStatus(remote({ state: 'closed', merged: true }))).toBe('merged');
    expect(mapRemoteToStatus(remote({ state: 'closed', merged_at: '2026-06-12T00:00:00Z' }))).toBe(
      'merged',
    );
    expect(mapRemoteToStatus(remote({ state: 'closed' }))).toBe('closed');
    expect(mapRemoteToStatus(remote({ draft: true }))).toBe('draft');
    expect(mapRemoteToStatus(remote({}))).toBe('open');
  });
});

describe('filterPrStatusQueriesForRefs', () => {
  it('远程查询只保留目标 session 已记录的 PR,owner/repo 大小写不敏感', () => {
    expect(
      filterPrStatusQueriesForRefs(
        [
          { owner: 'MakeCindy', repo: 'Cindy', prNumber: 85 },
          { owner: 'private', repo: 'secret', prNumber: 1 },
        ],
        [{ owner: 'makecindy', repo: 'cindy', prNumber: 85 }],
      ),
    ).toEqual([{ owner: 'MakeCindy', repo: 'Cindy', prNumber: 85 }]);
  });
});

describe('PrStatusService', () => {
  it('expired credentials offer local sign-in while remote callers retain no-token', async () => {
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => {
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      },
    });
    expect(await svc.getStatuses([Q])).toMatchObject([{ reason: 'gh-not-logged-in' }]);
    expect(await svc.getStatuses([Q], { remote: true })).toMatchObject([{ reason: 'no-token' }]);
  });
  it('正常查询返回状态与标题', async () => {
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({ merged: true, state: 'closed' }),
    });
    const [r] = await svc.getStatuses([Q]);
    expect(r).toMatchObject({ ok: true, status: 'merged', prNumber: 85 });
  });

  it('keeps metadata for GitHub read tools but drops it from status channel answers', async () => {
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({ metadata: { body: 'x'.repeat(8_000), author: { login: 'a' } } }),
    });
    const [full] = await svc.getStatuses([Q]);
    expect(full).toMatchObject({ ok: true, metadata: { author: { login: 'a' } } });
    const answer = withoutPrMetadata(full);
    expect(answer).not.toHaveProperty('metadata');
    expect(answer).toMatchObject({ ok: true, status: 'open', prNumber: 85, title: full.ok ? full.title : '' });
  });

  it('PR 源分支(head.ref)透传到结果', async () => {
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({ branch: 'fix/voice-input-enter-send' }),
    });
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({
      ok: true,
      branch: 'fix/voice-input-enter-send',
    });
  });

  it('未解决 review thread 数透传;fetch 端缺省时归一为 null', async () => {
    const withCount = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({ unresolved_count: 3, comment_count: 8 }),
    });
    expect((await withCount.getStatuses([Q]))[0]).toMatchObject({ ok: true, unresolvedCount: 3, commentCount: 8 });

    const withoutCount = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({}),
    });
    expect((await withoutCount.getStatuses([Q]))[0]).toMatchObject({
      ok: true,
      unresolvedCount: null,
      commentCount: null,
    });
  });

  it('TTL 内命中缓存,过期后重新拉取', async () => {
    let now = 0;
    const fetchPr = vi.fn(async () => remote({}));
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      cacheTtlMs: 100,
      now: () => now,
    });
    await svc.getStatuses([Q]);
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(1);
    now = 200;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });

  it('过期后先回旧值再后台复核,超过 stale 窗才同步等待', async () => {
    let now = 0;
    let resolveFetch!: (v: PrRemoteState) => void;
    const fetchPr = vi.fn(async () => remote({}));
    const svc = new PrStatusService({
      readToken: TOKEN_OK, fetchPr, cacheTtlMs: 100, staleTtlMs: 1_000, now: () => now,
    });
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    now = 200;
    fetchPr.mockImplementation(() => new Promise<PrRemoteState>((res) => (resolveFetch = res)));
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    await vi.waitFor(() => expect(fetchPr).toHaveBeenCalledTimes(2));
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(2);
    resolveFetch(remote({ draft: true }));
    await vi.waitFor(async () => expect((await svc.getStatuses([Q]))[0]).toMatchObject({ status: 'draft' }));
    now = 5_000;
    fetchPr.mockImplementation(async () => remote({ state: 'closed' }));
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ status: 'closed' });
    expect(fetchPr).toHaveBeenCalledTimes(3);
  });

  it('并发同一 PR 只发一次请求(in-flight 去重)', async () => {
    let resolveFetch!: (v: PrRemoteState) => void;
    const fetchPr = vi.fn(() => new Promise<PrRemoteState>((res) => (resolveFetch = res)));
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr });
    const p1 = svc.getStatuses([Q]);
    const p2 = svc.getStatuses([Q]);
    await vi.waitFor(() => expect(fetchPr).toHaveBeenCalled());
    resolveFetch(remote({}));
    await Promise.all([p1, p2]);
    expect(fetchPr).toHaveBeenCalledTimes(1);
  });

  it('gh 未登录返回 gh-not-logged-in 且不缓存(登录完立即生效)', async () => {
    let read: GhCliTokenReadResult = { ok: false, reason: 'gh-not-logged-in' };
    const fetchPr = vi.fn(async () => remote({}));
    const svc = new PrStatusService({ readToken: async () => read, fetchPr });
    const [r1] = await svc.getStatuses([Q]);
    expect(r1).toMatchObject({ ok: false, reason: 'gh-not-logged-in' });
    read = { ok: true, token: 'ghp_x' };
    const [r2] = await svc.getStatuses([Q]);
    expect(r2).toMatchObject({ ok: true, status: 'open' });
  });

  it('gh 未安装透传 gh-missing;超时 / 执行故障 / readToken 抛错归为 no-token', async () => {
    const fetchPr = vi.fn(async () => remote({}));
    const missing = new PrStatusService({
      readToken: async () => ({ ok: false, reason: 'gh-missing' }),
      fetchPr,
    });
    expect((await missing.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'gh-missing' });

    const timeout = new PrStatusService({
      readToken: async () => ({ ok: false, reason: 'gh-timeout' }),
      fetchPr,
    });
    expect((await timeout.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'no-token' });

    const execFailed = new PrStatusService({
      readToken: async () => ({ ok: false, reason: 'gh-exec-failed' }),
      fetchPr,
    });
    expect((await execFailed.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'no-token' });

    const thrown = new PrStatusService({
      readToken: async () => {
        throw new Error('boom');
      },
      fetchPr,
    });
    expect((await thrown.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'no-token' });
    expect(fetchPr).not.toHaveBeenCalled();
  });

  it('remote 查询把 gh-missing / gh-not-logged-in 归一为 no-token,其它 reason 不变', async () => {
    const fetchPr = vi.fn(async () => {
      throw Object.assign(new Error('nf'), { status: 404 });
    });
    for (const reason of ['gh-missing', 'gh-not-logged-in'] as const) {
      const svc = new PrStatusService({ readToken: async () => ({ ok: false, reason }), fetchPr });
      expect((await svc.getStatuses([Q], { remote: true }))[0]).toMatchObject({
        ok: false,
        reason: 'no-token',
      });
      expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason });
    }
    const nf = new PrStatusService({ readToken: TOKEN_OK, fetchPr });
    expect((await nf.getStatuses([Q], { remote: true }))[0]).toMatchObject({
      ok: false,
      reason: 'not-found',
    });
  });

  it('fetch-failed 不缓存:瞬时网络错误后下一次查询立即重试', async () => {
    let failing = true;
    const fetchPr = vi.fn(async () => {
      if (failing) throw new Error('ECONNRESET');
      return remote({});
    });
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr });
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    failing = false;
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });

  it('403 / 限流走短退避窗防止请求风暴,保留有效 stale 且 invalidate 或 refresh 立即重试', async () => {
    let now = 1_000_000;
    let should403 = true;
    const fetchPr = vi.fn(async () => {
      if (should403) throw Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 });
      return remote({});
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      cacheTtlMs: 60_000,
      staleTtlMs: 600_000,
      forbiddenCacheTtlMs: 30_000,
      now: () => now,
    });

    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    now += 10_000;
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    const warmed = await svc.getCachedOrWarmStatuses([Q]);
    expect(warmed[0].warmed).toBeUndefined();
    expect(warmed[0].status).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchPr).toHaveBeenCalledTimes(1);

    should403 = false;
    expect((await svc.getStatuses([Q], { refresh: true }))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(2);

    now += 70_000;
    should403 = true;
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchPr).toHaveBeenCalledTimes(3);

    now += 5_000;
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    await Promise.resolve();
    expect(fetchPr).toHaveBeenCalledTimes(3);

    should403 = false;
    svc.invalidate();
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(4);
  });

  it('not-found 会被缓存(确定性结果,避免对已删 PR 反复打 API)', async () => {
    const fetchPr = vi.fn(async () => {
      throw Object.assign(new Error('nf'), { status: 404 });
    });
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr });
    await svc.getStatuses([Q]);
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(1);
  });

  it('404 映射 not-found,其它错误映射 fetch-failed', async () => {
    const svc404 = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => {
        throw Object.assign(new Error('nf'), { status: 404 });
      },
    });
    expect((await svc404.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'not-found' });

    const svcNet = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => {
        throw new Error('ECONNRESET');
      },
    });
    expect((await svcNet.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
  });

  it('批量查询上限 10 条,超出忽略', async () => {
    const fetchPr = vi.fn(async () => remote({}));
    const svc = new PrStatusService({ readToken: TOKEN_OK, fetchPr });
    const queries = Array.from({ length: 15 }, (_, i) => ({
      owner: 'o',
      repo: 'r',
      prNumber: i + 1,
    }));
    const results = await svc.getStatuses(queries);
    expect(results).toHaveLength(10);
    expect(fetchPr).toHaveBeenCalledTimes(10);
  });
});

it.each([
  [false, true],
  [true, false],
  [null, null],
  [undefined, null],
] as const)('projects GitHub mergeable %s into conflicts %s', async (mergeable, conflicts) => {
  const service = new PrStatusService({
    readToken: TOKEN_OK,
    fetchPr: async () => remote({ metadata: { mergeable } }),
  });
  expect((await service.getStatuses([Q]))[0]).toMatchObject({ ok: true, conflicts });
});

describe('GitLab MR status', () => {
  const q = {
    provider: 'gitlab' as const,
    host: 'git.example.com',
    owner: 'group/sub',
    repo: 'project',
    prNumber: 7,
  };
  it('prefers the exact plugin host over local glab, falls back to glab, and discards a read across an account switch', async () => {
    const cli = createGlabCliTokenSource({ exec: vi.fn((_bin, _args, _opts, cb) => cb({ code: 'ENOENT' }, '')) as never });
    let owner = 'first';
    const readPlugin = vi.fn(async (host: string) => host === q.host ? 'fixture' : null);
    expect(await readGitlabStatusToken(q.host, cli, () => owner, readPlugin)).toEqual({ ok: true, token: 'fixture' });
    expect(await readGitlabStatusToken('other.example.com', cli, () => owner, readPlugin)).toMatchObject({ ok: false });
    expect(await readGitlabStatusToken(q.host, cli, () => owner, async () => {
      owner = 'second';
      return 'fixture';
    })).toMatchObject({ ok: false });
    cli.rejectToken(q.host);
    expect(await readGitlabStatusToken(q.host, cli, () => owner, async () => null)).toEqual({
      ok: false,
      reason: 'glab-not-logged-in',
      authExpired: true,
    });
  });

  it('broadcasts an unchanged GitLab recovery once after a real 401, without invalidating another MR', async () => {
    const other = { ...q, prNumber: 8 };
    const pushed = vi.fn();
    const gate = createPrStatusBroadcastGate(pushed);
    let rejected = false;
    const service = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: vi.fn(),
      readGitlabToken: async () => ({ ok: true, token: 'fixture', authHeader: 'PRIVATE-TOKEN' }),
      fetchGitlab: async (_, query, __, header) => {
        expect(header).toBe('PRIVATE-TOKEN');
        if (query.prNumber === q.prNumber && rejected) throw { status: 401 };
        return remote({ state: 'closed', merged: true });
      },
      onObserved: gate.observe,
    });
    const refresh = () => service.getStatuses([q, other], { refresh: true });
    await refresh();
    expect(pushed).toHaveBeenCalledTimes(2);
    rejected = true;
    expect((await refresh())[0]).toMatchObject({ ok: false, authExpired: true });
    expect(pushed).toHaveBeenCalledTimes(2);
    rejected = false;
    await service.getStatuses([q, other]);
    expect(pushed).toHaveBeenCalledTimes(3);
    await refresh();
    expect(pushed).toHaveBeenCalledTimes(3);
    expect(pushed).toHaveBeenLastCalledWith(expect.objectContaining({ ...q, ok: true, status: 'merged' }));
  });

  it.each(['PRIVATE-TOKEN', 'Authorization'] as const)('uses only %s for REST and optional GraphQL, tolerating summary 404', async header => {
    const requests: Headers[] = [];
    const status = await fetchGitlabMrStatus('fixture', q, async (url, init) => {
      requests.push(new Headers(init?.headers));
      return String(url).endsWith('/api/graphql')
        ? new Response(null, { status: 404 })
        : Response.json({ iid: 7, title: 'Fix', state: 'merged', source_branch: 'feature' });
    }, header);
    expect(status.merged).toBe(true);
    expect(requests).toHaveLength(2);
    for (const headers of requests) {
      expect(headers.get('PRIVATE-TOKEN')).toBe(header === 'PRIVATE-TOKEN' ? 'fixture' : null);
      expect(headers.get('Authorization')).toBe(header === 'Authorization' ? 'Bearer fixture' : null);
    }
  });

  it('does not forward the plugin header to a redirect on another origin', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://other.example.com/' } }));
    await expect(fetchGitlabMrStatus('fixture', q, fetch, 'PRIVATE-TOKEN')).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps REST status and a scoped URL when optional summaries fail', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/api/graphql')
      ? Response.json({ errors: [{ message: 'Unknown field' }] })
      : Response.json({ iid: 7, title: 'Fix', state: 'opened', draft: true, source_branch: 'feature', sha: 'head', user_notes_count: 4 }));
    expect(await fetchGitlabMrStatus('fake', q, fetch)).toMatchObject({
      state: 'open', draft: true, title: 'Fix', checks: null, unresolved_count: null, comment_count: 4,
      html_url: 'https://git.example.com/group/sub/project/-/merge_requests/7',
    });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://git.example.com/api/v4/projects/group%2Fsub%2Fproject/merge_requests/7');
  });
  it('returns REST status when the concurrent GraphQL summary exhausts its shorter deadline', async () => {
    const rest = new AbortController();
    const summary = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(rest.signal)
      .mockReturnValueOnce(summary.signal);
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/graphql')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      }
      return Response.json({ iid: 7, title: 'Fix', state: 'opened', source_branch: 'feature', sha: 'head' });
    });
    try {
      const status = fetchGitlabMrStatus('fake', q, fetch);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(deadline.mock.calls[1]![0]).toBeLessThan(deadline.mock.calls[0]![0]);
      summary.abort();
      await expect(status).resolves.toMatchObject({ state: 'open', title: 'Fix', checks: null });
    } finally {
      summary.abort();
      deadline.mockRestore();
    }
  });
  const mr = () => ({
    state: 'opened',
    draft: false,
    title: 'MR title',
    sourceBranch: 'feature',
    diffHeadSha: 'head',
    resolvableDiscussionsCount: 5,
    resolvedDiscussionsCount: 3,
    headPipeline: {
      status: 'RUNNING',
      jobs: {
        count: 5,
        nodes: ['SUCCESS', 'FAILED', 'MANUAL', 'SKIPPED', 'CANCELED'].map((status) => ({ status })),
        pageInfo: { hasNextPage: false },
      },
    },
  });
  it.each([true, false, null, undefined])('projects GitLab conflicts %s', async (conflicts) => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { project: { mergeRequest: { ...mr(), conflicts } } },
          }),
        ),
    );
    const service = new PrStatusService({
      readToken: TOKEN_OK,
      readGitlabToken: async () => ({ ok: true, token: 'fake' }),
      fetchPr: vi.fn(),
      fetchGitlab: (token, query) => fetchGitlabMr(token, query, fetch),
    });
    expect((await service.getStatuses([q]))[0]).toMatchObject({
      ok: true,
      conflicts: conflicts ?? null,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('skips optional manual jobs but keeps blocking or unknown manual jobs pending', async () => {
    const value = mr();
    value.headPipeline.status = 'SUCCESS';
    const nodes = [
      { status: 'MANUAL', allowFailure: true },
      { status: 'MANUAL', allowFailure: false },
      { status: 'MANUAL' },
      { status: 'MANUAL', allowFailure: 'true' },
    ];
    value.headPipeline.jobs = {
      count: nodes.length,
      nodes,
      pageInfo: { hasNextPage: false },
    };
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body));
      value.headPipeline.jobs.nodes = /nodes\s*\{[^}]*\ballowFailure\b/.test(query)
        ? nodes
        : nodes.map(({ status }) => ({ status }));
      return new Response(JSON.stringify({ data: { project: { mergeRequest: value } } }));
    });
    expect((await fetchGitlabMr('fake-token', q, fetch)).checks).toEqual({
      total: 4,
      passed: 0,
      failed: 0,
      pending: 3,
      skipped: 1,
    });
  });
  it('counts only latest GitLab jobs after a failed attempt is retried successfully', async () => {
    const attempts = [
      { status: 'FAILED', retried: true },
      { status: 'SUCCESS', retried: false },
      { status: 'SUCCESS', retried: false },
    ];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body));
      const nodes = /jobs\s*\([^)]*retried\s*:\s*false/.test(query)
        ? attempts.filter((job) => !job.retried)
        : attempts;
      const value = mr();
      value.headPipeline.status = 'SUCCESS';
      value.headPipeline.jobs = {
        count: nodes.length,
        nodes,
        pageInfo: { hasNextPage: false },
      };
      return new Response(JSON.stringify({ data: { project: { mergeRequest: value } } }));
    });

    expect((await fetchGitlabMr('fake-token', q, fetch)).checks).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      pending: 0,
      skipped: 0,
    });
  });
  it('reports zero checks without a head pipeline but keeps a missing diff head unknown', async () => {
    const value = { ...mr(), headPipeline: null };
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ data: { project: { mergeRequest: value } } })),
    );
    expect((await fetchGitlabMr('fake-token', q, fetch)).checks).toEqual({
      total: 0,
      failed: 0,
      passed: 0,
      pending: 0,
      skipped: 0,
    });
    value.diffHeadSha = '';
    expect((await fetchGitlabMr('fake-token', q, fetch)).checks).toBeNull();
  });
  it('summarizes GitLab-selected merged-result jobs', async () => {
    const value = mr();
    const pipeline = { ...value.headPipeline, sha: 'synthetic-merge-commit' };
    value.headPipeline = pipeline;
    const fetch = vi
      .fn()
      .mockImplementation(
        async () => new Response(JSON.stringify({ data: { project: { mergeRequest: value } } })),
      );
    expect(await fetchGitlabMr('fake-token', q, fetch)).toMatchObject({
      unresolved_count: 2,
      checks: { total: 5, passed: 1, failed: 2, pending: 1, skipped: 1 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://git.example.com/api/graphql');
    expect(JSON.parse(fetch.mock.calls[0][1].body).variables).toEqual({
      path: 'group/sub/project',
      iid: '7',
    });
    value.headPipeline.jobs.pageInfo.hasNextPage = true;
    expect((await fetchGitlabMr('fake-token', q, fetch)).checks).toBeNull();
    value.headPipeline.jobs.pageInfo.hasNextPage = false;
    value.headPipeline.jobs.nodes[0].status = 'FUTURE';
    expect((await fetchGitlabMr('fake-token', q, fetch)).checks).toBeNull();
  });
  it.each(['https://other.example.com/api/graphql', 'http://git.example.com/api/graphql'])(
    'never sends credentials to redirect %s',
    async (location) => {
      const fetch = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
      await expect(fetchGitlabMr('fake-token', q, fetch)).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
  it('makes no unauthenticated request, maps 401 to login and never falls back to GitHub', async () => {
    const github = vi.fn();
    const gitlab = vi.fn().mockRejectedValue({ status: 401 });
    const read = vi.fn().mockResolvedValue({ ok: false, reason: 'glab-missing' });
    const reject = vi.fn();
    const service = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: github,
      readGitlabToken: read,
      fetchGitlab: gitlab,
      rejectGitlabToken: reject,
    });
    expect(await service.getStatuses([q])).toEqual([{ ...q, ok: false, reason: 'glab-missing' }]);
    expect(gitlab).not.toHaveBeenCalled();
    read.mockResolvedValue({ ok: true, token: 'fake-token' });
    expect(await service.getStatuses([q])).toEqual([
      { ...q, ok: false, reason: 'glab-not-logged-in', authExpired: true },
    ]);
    expect(await service.getStatuses([q], { remote: true })).toEqual([
      { ...q, ok: false, reason: 'no-token' },
    ]);
    expect(read).toHaveBeenCalledWith(q.host);
    expect(reject).toHaveBeenCalledWith(q.host);
    expect(github).not.toHaveBeenCalled();
    expect(filterPrStatusQueriesForRefs([{ ...q, host: 'other.example.com' }, Q], [q])).toEqual([]);
  });
  it('on window focus retries GitLab login failures without refetching successes or discarding in-flight reads', async () => {
    let signedIn = false;
    const healthy = { ...q, host: 'healthy.example.com' };
    const exec = vi.fn(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string) => void,
      ) => callback(null, args.at(-1) === healthy.host || signedIn ? 'fake-token' : ''),
    );
    const tokens = createGlabCliTokenSource({
      exec: exec as unknown as typeof import('node:child_process').execFile,
      now: () => 0,
    });
    let finish!: (value: PrRemoteState) => void;
    let started!: () => void;
    const pending = new Promise<PrRemoteState>((resolve) => {
      finish = resolve;
    });
    const fetching = new Promise<void>((resolve) => {
      started = resolve;
    });
    const next = { ...Q, prNumber: 86 };
    const fetchPr = vi.fn(async (_token: string, query: typeof Q) => {
      if (query.prNumber === next.prNumber) {
        started();
        return pending;
      }
      return remote({});
    });
    const fetchGitlab = vi.fn(async () => remote({}));
    const service = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      readGitlabToken: (host) => tokens.readTokenDetailed(host),
      invalidateGitlabTokenFailures: () => tokens.invalidateNegativeCache(),
      fetchGitlab,
      now: () => 0,
    });
    expect(await service.getStatuses([Q, q, healthy])).toMatchObject([
      { ok: true },
      { ok: false, reason: 'glab-not-logged-in' },
      { ok: true },
    ]);
    signedIn = true;
    expect((await service.getStatuses([q]))[0]).toMatchObject({ ok: false });
    const inFlight = service.getStatuses([next]);
    await fetching;
    service.invalidateGitlabAuthFailures();
    expect(await service.getStatuses([Q, q, healthy])).toMatchObject([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    expect(fetchPr).toHaveBeenCalledTimes(2);
    expect(fetchGitlab).toHaveBeenCalledTimes(2);
    await tokens.readTokenDetailed(healthy.host);
    expect(exec).toHaveBeenCalledTimes(3);
    const joined = service.getStatuses([next]);
    finish(remote({ title: 'in flight' }));
    expect(await inFlight).toMatchObject([{ ok: true, title: 'in flight' }]);
    expect(await joined).toEqual(await inFlight);
    expect(await service.getStatuses([next])).toEqual(await inFlight);
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });
  it('keeps legacy hosts from receiving MR queries on their GitHub channel', async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === 'git-context:mr-status') throw new Error('CHANNEL_NOT_ALLOWED');
      return [{ ...Q, ok: false, reason: 'not-found' }];
    });
    expect(await remotePrStatuses([Q, q], 'session', invoke)).toEqual([
      { ...Q, ok: false, reason: 'not-found' },
      { ...q, ok: false, reason: 'unsupported' },
    ]);
    expect(invoke.mock.calls[0][1][0].queries).toEqual([Q]);
    expect(invoke.mock.calls[1][1][0].queries).toEqual([q]);
  });
  it.each([
    [
      Object.assign(new Error('blocked'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
      'unsupported',
    ],
    [new Error('[UNSUPPORTED_CAPABILITY] old host'), 'unsupported'],
    [Object.assign(new Error('timed out'), { code: 'TIMEOUT' }), 'fetch-failed'],
    [
      new Error('[NOT_CONNECTED] disconnected; CHANNEL_NOT_ALLOWED is only diagnostic text'),
      'fetch-failed',
    ],
  ] as const)(
    'classifies remote MR failures without losing diagnostics: %s',
    async (error, reason) => {
      const invoke = vi.fn().mockRejectedValue(error);
      const reportError = vi.fn();
      expect(await remotePrStatuses([q], 'session', invoke, reportError)).toEqual([
        { ...q, ok: false, reason },
      ]);
      expect(invoke).toHaveBeenCalledExactlyOnceWith('git-context:mr-status', [
        { sessionId: 'session', queries: [q] },
      ]);
      expect(reportError).toHaveBeenCalledExactlyOnceWith(error);
    },
  );
});

describe('PR follow watch', () => {
  const schedule = (id: string, url: string, extra: Record<string, unknown> = {}) =>
    ({ id, status: 'active', recurring: true, manual: false, preRunHook: { command: `node "/s/pr-heartbeat-gate.mjs" ${url}` }, ...extra }) as never;
  function setup() {
    let now = 0;
    let head = 'a1';
    const runNow = vi.fn(async () => ({ runId: 'r' }));
    const inflight = vi.fn(() => 0);
    const hasCapacity = vi.fn(() => true);
    const autoRunAllowed = vi.fn(() => true);
    const watch = new PrFollowWatch({
      listActive: async () => [
        schedule('follow-85', 'https://github.com/MakeCindy/cindy/pull/85'),
        schedule('follow-8', 'https://github.com/makecindy/cindy/pull/8'),
        schedule('other', 'https://github.com/makecindy/cindy/pull/850'),
        schedule('once', 'https://github.com/makecindy/cindy/pull/85', { recurring: false }),
        schedule('manual', 'https://github.com/makecindy/cindy/pull/85', { manual: true }),
      ],
      inflight,
      hasCapacity,
      autoRunAllowed,
      runNow,
      now: () => now,
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({ head_sha: head } as Partial<PrRemoteState>),
      cacheTtlMs: 1,
      staleTtlMs: 0,
      now: () => now,
      onObserved: (query, result) => watch.observe(query, result),
    });
    const look = async (at: number, nextHead = head) => {
      now = at;
      head = nextHead;
      await svc.getStatuses([Q], { waitForFresh: true });
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { look, runNow, inflight, hasCapacity, autoRunAllowed, watch };
  }

  it('runs only recurring schedules naming this PR, once per change, skipping in-flight and recent ones', async () => {
    const { look, runNow, inflight } = setup();
    await look(10);
    await look(20);
    expect(runNow).not.toHaveBeenCalled();
    await look(30, 'b2');
    expect(runNow.mock.calls).toEqual([['follow-85', { kind: 'watch', source: 'pr-status', detail: 'https://github.com/makecindy/cindy/pull/85' }, expect.objectContaining({ id: 'follow-85' }), undefined]]);
    await look(40, 'c3');
    expect(runNow).toHaveBeenCalledTimes(1);
    inflight.mockReturnValue(1);
    await look(70_000, 'd4');
    expect(runNow).toHaveBeenCalledTimes(1);
    inflight.mockReturnValue(0);
    await look(80_000, 'e5');
    expect(runNow).toHaveBeenCalledTimes(2);
  });

  it('dispatches the scheduled turn independently of the expired action that observed the PR', async () => {
    const { watch, runNow } = setup();
    runNow.mockImplementation(async () => {
      await assertTaskActionCurrent();
      return { runId: 'scheduled-turn' };
    });
    let current = true;
    const decision = await admitTaskAction(
      { server: 'cindy_helper', sessionId: 'caller', tool: 'manage_session_prs', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {
        if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      } },
    );
    if (!decision.ok || !decision.run) throw new Error('missing action scope');
    await decision.run(async () => {
      current = false;
      await watch.notify('https://github.com/makecindy/cindy/pull/85');
      await expect(assertTaskActionCurrent()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    });
    expect(runNow).toHaveBeenCalledOnce();
    await expect(runNow.mock.results[0]!.value).resolves.toEqual({ runId: 'scheduled-turn' });
  });

  it('dispatches PR follow runNow outside caller replyOrigin and device-link context', async () => {
    const { watch, runNow } = setup();
    const records = new Map<string, string>();
    const replyOrigins = new ScheduleReplyOrigins(() => ({
      assertCurrent() {},
      async read(id: string) { return records.get(id) ?? null; },
      async write(id: string, value: string) { records.set(id, value); },
    }));
    let sawDeviceLink: boolean | undefined;
    runNow.mockImplementation(async () => {
      sawDeviceLink = isDeviceLinkInvoke();
      await (await replyOrigins.prepare('pr-follow', undefined, false))();
      return { runId: 'scheduled-turn' };
    });
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile-1', channel: 'maker:schedule:update', controllerPlatform: 'ios' }, async () => {
      await withScheduleReplyOrigin({ targetSessionId: 'caller', request: { sessionId: 'caller', clientId: 'c1' } }, async () => {
        await watch.notify('https://github.com/makecindy/cindy/pull/85');
        await expect(replyOrigins.prepare('pr-follow', undefined, false)).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      });
    });
    expect(runNow).toHaveBeenCalledOnce();
    await expect(runNow.mock.results[0]!.value).resolves.toEqual({ runId: 'scheduled-turn' });
    expect(sawDeviceLink).toBe(false);
  });

  it('waits for a free scheduler slot instead of exceeding the cap, and runs on the next refresh', async () => {
    const { look, runNow, hasCapacity } = setup();
    await look(10);
    hasCapacity.mockReturnValue(false);
    await look(100_000, 'b2');
    expect(runNow).not.toHaveBeenCalled();
    hasCapacity.mockReturnValue(true);
    await look(200_000);
    expect(runNow).toHaveBeenCalledTimes(1);
    await look(300_000);
    expect(runNow).toHaveBeenCalledTimes(1);
  });

  it('follows a GitLab MR trigger through status observations only', async () => {
    const mr = 'https://gitlab.example.com/group/app/-/merge_requests/12';
    const tasks = [schedule('mr', mr, { prTrigger: { url: mr, change: 'merged' } })];
    const runNow = vi.fn(async () => null);
    const watch = new PrFollowWatch({ listActive: async () => tasks, runNow, inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true });
    expect(followedGithubPrs(tasks)).toEqual([]);
    const query = { provider: 'gitlab' as const, host: 'gitlab.example.com', owner: 'group', repo: 'app', prNumber: 12 };
    watch.observe(query, { ok: true, status: 'open' } as never);
    watch.observe(query, { ok: true, status: 'merged' } as never);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow).toHaveBeenCalledTimes(1);
    expect(runNow.mock.calls[0]?.slice(0, 3)).toEqual(['mr', expect.objectContaining({ detail: mr }), tasks[0]]);
  });

  it('runs the selected merge condition for event-only automations, independent of an incidental hook URL', async () => {
    const target = 'https://github.com/makecindy/cindy/pull/85';
    const other = 'https://github.com/makecindy/cindy/pull/8';
    const tasks = [schedule('merged', other, { manual: true, prTrigger: { url: target, change: 'merged' } }),
      schedule('disabled', target, { prTrigger: null })];
    const runNow = vi.fn(async () => null);
    const watch = new PrFollowWatch({ listActive: async () => tasks, runNow, inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true });
    expect(followedGithubPrs(tasks)).toEqual([target]);
    await watch.notify(other);
    await watch.notify(target);
    watch.observe(Q, { ok: true, status: 'open' } as never);
    watch.observe(Q, { ok: true, status: 'closed' } as never);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow).not.toHaveBeenCalled();
    watch.observe(Q, { ok: true, status: 'merged' } as never);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow).toHaveBeenCalledTimes(1);
    expect(runNow).toHaveBeenCalledWith('merged', expect.objectContaining({ detail: target }), tasks[0], undefined);
  });

  it('recovers an unseen merge after a failed check, and skips a previously processed merge after restart', async () => {
    const url = 'https://github.com/makecindy/cindy/pull/85';
    const task = schedule('merge', url, { createdAt: 1, lastFiredAt: 30, prTrigger: { url, change: 'merged' } });
    const runNow = vi.fn(async () => null);
    const hasSuccessfulPrRunSince = vi.fn(async () => false);
    const watch = new PrFollowWatch({ listActive: async () => [task], inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true, hasSuccessfulPrRunSince, runNow });
    const merged = { ok: true, status: 'merged', metadata: { merged_at: new Date(20).toISOString() } } as never;
    watch.observe(Q, { ok: false, reason: 'fetch-failed' } as never);
    watch.observe(Q, merged);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow).toHaveBeenCalledTimes(1);
    expect(hasSuccessfulPrRunSince).toHaveBeenCalledWith('merge', 20);
    watch.reset();
    hasSuccessfulPrRunSince.mockResolvedValue(true);
    watch.observe(Q, merged);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow).toHaveBeenCalledTimes(1);
  });

  it('notifies a routine created after the cached merge', async () => {
    const url = 'https://github.com/makecindy/cindy/pull/85';
    const task = schedule('post-merge', url, { createdAt: 21, prTrigger: { url, change: 'any' } });
    const runNow = vi.fn(async () => null);
    const watch = new PrFollowWatch({ listActive: async () => [task], inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true,
      hasSuccessfulPrRunSince: async () => true, runNow });
    watch.observe(Q, { ok: true, status: 'merged', metadata: { merged_at: new Date(20).toISOString() } } as never);
    await watch.notify(url);
    expect(runNow).toHaveBeenCalledExactlyOnceWith('post-merge', expect.objectContaining({ detail: url }), task, undefined);
  });

  it('observes verified MR changes across missing summaries and resets the summary on a new head', async () => {
    const target = { provider: 'gitlab' as const, host: 'git.example.com', owner: 'group', repo: 'project', prNumber: 7 };
    const url = 'https://git.example.com/group/project/-/merge_requests/7';
    const tasks = (['any', 'ci', 'review'] as const).map(change =>
      schedule(change, url, { preRunHook: undefined, prTrigger: { url, change } }));
    const runNow = vi.fn(async (_id: string) => null);
    let now = 0;
    const watch = new PrFollowWatch({ listActive: async () => tasks, runNow, inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true, now: () => now });
    const observe = async (headSha: string, failed: number | null, unresolvedCount: number | null, notes = 0) => {
      now += 300_000;
      runNow.mockClear();
      watch.observe(target, { ...target, ok: true, status: 'open', htmlUrl: url, title: 'Fix', branch: 'fix',
        headSha, checks: failed === null ? null : { total: 1, passed: 1 - failed, failed, pending: 0, skipped: 0 },
        unresolvedCount, metadata: { user_notes_count: notes } });
      await new Promise(resolve => setImmediate(resolve));
      return runNow.mock.calls.map(([id]) => id);
    };
    expect(await observe('head1', null, null)).toEqual([]);
    expect(await observe('head1', 0, 0)).toEqual([]);
    expect(await observe('head1', null, null)).toEqual([]);
    expect(await observe('head1', 0, 0)).toEqual([]);
    expect(await observe('head1', null, null, 1)).toEqual(['any', 'review']);
    expect(await observe('head1', 1, 1, 1)).toEqual(['any', 'ci', 'review']);
    expect(await observe('head2', null, null, 1)).toEqual(['any']);
    expect(await observe('head2', 0, 0, 1)).toEqual([]);
  });

  it('recovers offline MR changes once per successful observation, including across restarts', async () => {
    const target = { provider: 'gitlab' as const, host: 'git.example.com', owner: 'group/sub', repo: 'project', prNumber: 7 };
    const url = 'https://git.example.com/group/sub/project/-/merge_requests/7';
    const task = schedule('review-mr', url, { createdAt: 1, prTrigger: { url, change: 'any' } });
    const runNow = vi.fn(async () => null);
    let last: { url: string; signature: string } | null = null;
    const restart = async (unresolvedCount: number | null, failed: number | null, pipelineId = 1) => {
      const watch = new PrFollowWatch({ listActive: async () => [task], inflight: () => 0,
        autoRunAllowed: () => true, hasCapacity: () => true, lastSuccessfulMrObservation: async () => last, runNow });
      const status = { ...target, ok: true as const, status: 'open' as const, title: 'Fix', branch: 'fix',
        htmlUrl: url, headSha: 'abc', unresolvedCount, metadata: { pipeline_id: pipelineId }, checks: failed === null ? null :
          { total: 1, failed, pending: 0, passed: 1 - failed, skipped: 0 } };
      watch.observe(target, status);
      await watch.reconcileInitialMrWork(task, status);
      return { url, signature: prStatusSignature(status)! };
    };
    await restart(0, 0);
    expect(runNow).not.toHaveBeenCalled();
    last = await restart(1, 0);
    expect(runNow).toHaveBeenLastCalledWith('review-mr', expect.objectContaining({ detail: url }), task, last);
    await restart(null, null);
    await restart(1, 0);
    expect(runNow).toHaveBeenCalledTimes(1);
    await restart(2, 1);
    last = await restart(2, 1);
    await restart(2, 1);
    expect(runNow).toHaveBeenCalledTimes(3);
    last = await restart(2, 1, 2);
    await restart(2, 1, 2);
    expect(runNow).toHaveBeenCalledTimes(4);
    last = { ...last, url: url.replace('git.example', 'other.example') };
    await restart(2, 1, 2);
    expect(runNow).toHaveBeenCalledTimes(5);
  });

  it('keeps GitLab follow-ups local and recovers a merge missed while the host was offline', async () => {
    const url = 'https://git.example.com/group/sub/project/-/merge_requests/7';
    const prTrigger = normalizePrTrigger({ url: url.toUpperCase().replace('HTTPS:', 'https:'), change: 'any' });
    expect(prTrigger.url).toBe(url);
    const task = schedule('mr', url, { createdAt: 1, preRunHook: undefined, prTrigger });
    expect(followedGithubPrs([task])).toEqual([]);
    const runNow = vi.fn(async () => null);
    const watch = new PrFollowWatch({ listActive: async () => [task], inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true, runNow });
    watch.observe({ host: 'git.example.com', provider: 'gitlab', owner: 'group/sub', repo: 'project', prNumber: 7 },
      { ok: true, status: 'merged', metadata: { merged_at: new Date(20).toISOString() } } as never);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow).toHaveBeenCalledWith('mr', expect.objectContaining({ detail: url }), task, expect.objectContaining({ url }));
  });

  it('filters CI, review and recovery wakeups for ordinary tasks with no gate', async () => {
    const url = 'https://github.com/makecindy/cindy/pull/85';
    const tasks = (['ci', 'review', 'merged', 'any'] as const).map(change =>
      schedule(change, url, { manual: true, preRunHook: undefined, prTrigger: { url, change } }));
    const runNow = vi.fn(async (_id: string) => null);
    const watch = new PrFollowWatch({ listActive: async () => tasks, runNow, inflight: () => 0,
      autoRunAllowed: () => true, hasCapacity: () => true });
    await watch.notifyChange(url, 'reconcile', () => true);
    expect(runNow).not.toHaveBeenCalled();
    const open = { ok: true, status: 'open', checks: { total: 1, pending: 1 } };
    watch.observe(Q, open as never);
    watch.observe(Q, { ...open, checks: { total: 1, passed: 1 } } as never);
    await new Promise(resolve => setImmediate(resolve));
    expect(runNow.mock.calls.map(([id]) => id)).toEqual(['ci', 'any']);
    await watch.notifyChange(url, 'review', () => true);
    expect(runNow.mock.calls.map(([id]) => id)).toEqual(['ci', 'any', 'review']);
  });

  it('never starts runs on a passive scheduler instance', async () => {
    const { look, runNow, autoRunAllowed } = setup();
    autoRunAllowed.mockReturnValue(false);
    await look(10);
    await look(100_000, 'b2');
    expect(runNow).not.toHaveBeenCalled();
  });

  it('handles doorbells without a baseline and drops pending work when its connection changes', async () => {
    const { watch, runNow, hasCapacity, look } = setup();
    let current = true;
    hasCapacity.mockReturnValue(false);
    await watch.notify('https://github.com/makecindy/cindy/pull/85', () => current);
    expect(runNow).not.toHaveBeenCalled();
    current = false;
    hasCapacity.mockReturnValue(true);
    await look(10);
    expect(runNow).not.toHaveBeenCalled();
    await watch.notify('https://github.com/makecindy/cindy/pull/85', () => true);
    expect(runNow).toHaveBeenCalledTimes(1);
    await watch.notify('https://github.com/makecindy/cindy/pull/85', () => true);
    expect(runNow).toHaveBeenCalledTimes(1);
  });

  it('wakes gated follows after capacity returns without repeating an already handled sibling', async () => {
    vi.useFakeTimers();
    let busy = true;
    const url = 'https://github.com/example/project/pull/85';
    const runNow = vi.fn<(id: string) => Promise<null>>(async () => null);
    const watch = new PrFollowWatch({
      listActive: async () => ['first', 'busy', 'paused', 'explicit-app'].map(id => schedule(id, url, {
        status: id === 'paused' ? 'paused' : 'active',
        webhookTrigger: id === 'explicit-app' ? { source: { preset: 'github-app', repositories: ['example/project'] } } : undefined,
      })),
      inflight: id => id === 'busy' && busy ? 1 : 0,
      hasCapacity: () => true, autoRunAllowed: () => true, runNow,
    });
    try {
      await watch.notify(url);
      expect(runNow.mock.calls.map(call => call[0])).toEqual(['first']);
      busy = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(runNow.mock.calls.map(call => call[0])).toEqual(['first', 'busy']);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(runNow).toHaveBeenCalledTimes(2);
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it.each([true, false])('retains a runner-deferred merge only while the trigger applies (active=%s)', async (active) => {
    vi.useFakeTimers();
    try {
      const url = 'https://github.com/makecindy/cindy/pull/85';
      let task = schedule('merge', url, { preRunHook: undefined, prTrigger: { url, change: 'merged' } });
      const runNow = vi.fn(async () => ({ runId: 'merge-run', deferred: false }));
      runNow.mockResolvedValueOnce({ runId: 'deferred-run', deferred: true });
      const watch = new PrFollowWatch({
        listActive: async () => [task], inflight: () => 0, hasCapacity: () => true, autoRunAllowed: () => true, runNow,
      });
      await watch.notifyChange(url, 'merged', () => true);
      expect(runNow).toHaveBeenCalledOnce();
      if (!active) task = schedule('merge', url, { preRunHook: undefined, prTrigger: null });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).toHaveBeenCalledTimes(active ? 2 : 1);
      if (active) expect(runNow).toHaveBeenLastCalledWith('merge', { kind: 'watch', source: 'pr-status', detail: url }, task, undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).toHaveBeenCalledTimes(active ? 2 : 1);
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('does not subscribe or wake ordinary scripts that only mention a PR URL', async () => {
    vi.useFakeTimers();
    const url = 'https://github.com/makecindy/cindy/pull/85';
    let tasks = [schedule('ordinary', url, {
      preRunHook: undefined, executionMode: 'script', scriptConfig: { command: `node report.mjs ${url}` },
    })];
    const runNow = vi.fn(async () => null);
    let capacity = false;
    const watch = new PrFollowWatch({ listActive: async () => tasks,
      inflight: () => 0, hasCapacity: () => capacity, autoRunAllowed: () => true, runNow });
    const ok = (headSha: string) => ({ ok: true, status: 'open', prNumber: 85, headSha }) as never;
    try {
      expect(followedGithubPrs(tasks)).toEqual([]);
      await watch.notify(url);
      watch.observe(Q, ok('old'));
      watch.observe(Q, ok('new'));
      await vi.advanceTimersByTimeAsync(5_000);
      capacity = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).not.toHaveBeenCalled();

      capacity = false;
      tasks = [schedule('ordinary', url)];
      expect(followedGithubPrs(tasks)).toEqual([url]);
      await watch.notify(url);
      tasks = [schedule('ordinary', url, { preRunHook: undefined,
        executionMode: 'script', scriptConfig: { command: `node report.mjs ${url}` } })];
      capacity = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).not.toHaveBeenCalled();
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('treats failed reads as no news and keeps the baseline', async () => {
    const runNow = vi.fn(async () => null);
    const watch = new PrFollowWatch({
      listActive: async () => [schedule('follow-85', 'https://github.com/makecindy/cindy/pull/85')],
      inflight: () => 0,
      hasCapacity: () => true,
      autoRunAllowed: () => true,
      runNow,
    });
    const ok = (headSha: string) => ({ ok: true, status: 'open', prNumber: 85, headSha }) as never;
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    watch.observe(Q, ok('a1'));
    watch.observe(Q, { ok: false, prNumber: 85, reason: 'fetch-failed' } as never);
    watch.observe(Q, ok('a1'));
    await settle();
    expect(runNow).not.toHaveBeenCalled();
    watch.observe(Q, ok('b2'));
    await settle();
    expect(runNow).toHaveBeenCalledTimes(1);
    expect(prStatusSignature({ ok: false, prNumber: 85, reason: 'fetch-failed' } as never)).toBeNull();
  });

  it('suppresses repeated overflow reconciles when updated_at is unchanged, wakes on new comment timestamps, and retains deferred legacy follows', async () => {
    vi.useFakeTimers();
    const url = 'https://github.com/makecindy/cindy/pull/85';
    let updatedAt = '2026-11-25T02:00:00Z';
    const runNow = vi.fn(async () => ({ runId: 'r-ok', deferred: false }));
    runNow.mockResolvedValueOnce({ runId: 'r-deferred', deferred: true });
    const legacyTask = schedule('legacy-follow-324', url);
    const watch = new PrFollowWatch({
      listActive: async () => [legacyTask],
      inflight: () => 0,
      hasCapacity: () => true,
      autoRunAllowed: () => true,
      runNow,
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async () => remote({ head_sha: 'a1', metadata: { updated_at: updatedAt } }),
      onObserved: (query, result) => watch.observe(query, result),
    });
    try {
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(1);
      expect(runNow).toHaveBeenLastCalledWith(
        'legacy-follow-324',
        { kind: 'watch', source: 'pr-status', detail: url, reason: 'reconcile' },
        legacyTask,
        undefined,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(2);

      updatedAt = '2026-11-25T02:05:00Z';
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(3);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('verifies waiting(human) backoff, instant explicit-comment wakeup, missing-updated_at fallback, and overflow dropped-comment recovery through real executePreRunHook', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pr-gate-e2e-'));
    const stateFile = path.join(tmpDir, 'gate-state.json');
    const worldFile = path.join(tmpDir, 'pr-world.json');
    const gateScript = path.join(tmpDir, 'pr-heartbeat-gate.mjs');
    const url = 'https://github.com/makecindy/cindy/pull/85';

    fs.writeFileSync(
      gateScript,
      [
        'import fs from "node:fs";',
        'const [stateFile, worldFile, targetUrl] = process.argv.slice(2);',
        'const rawStdin = fs.readFileSync(0, "utf8");',
        'const payload = rawStdin ? JSON.parse(rawStdin) : {};',
        'const world = JSON.parse(fs.readFileSync(worldFile, "utf8"));',
        'const now = world.now;',
        'const prev = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null;',
        'const trigger = payload?.trigger;',
        'const triggered = trigger?.kind === "watch" && trigger?.source === "pr-status" && String(trigger?.detail).toLowerCase() === targetUrl.toLowerCase();',
        'const WAITING_PACE_MS = 30 * 60_000;',
        'const PACE_SLACK_MS = 60_000;',
        'if (!triggered && prev?.phase === "waiting(human)" && now - prev.lastLookAt + PACE_SLACK_MS < WAITING_PACE_MS) {',
        '  world.notDueSkips += 1;',
        '  fs.writeFileSync(worldFile, JSON.stringify(world));',
        '  process.stdout.write("[pr-heartbeat-gate] SKIP reason=not-due (pace=waiting)\\nCINDY_PRECHECK_OK\\n");',
        '  process.exit(2);',
        '}',
        'if (!triggered) world.probes += 1; else world.triggeredReads += 1;',
        'fs.writeFileSync(worldFile, JSON.stringify(world));',
        'const changed = !prev || prev.remarks !== world.remarks;',
        'fs.writeFileSync(stateFile, JSON.stringify({ phase: "waiting(human)", remarks: world.remarks, lastLookAt: now }));',
        'if (changed) {',
        '  process.stdout.write("[pr-heartbeat-gate] PASS reason=changed (events=[remarks])\\nCINDY_PRECHECK_OK\\n");',
        '  process.exit(0);',
        '}',
        'process.stdout.write("[pr-heartbeat-gate] SKIP reason=waiting-human\\nCINDY_PRECHECK_OK\\n");',
        'process.exit(2);',
      ].join('\n'),
      'utf8',
    );

    let currentNow = Date.UTC(2026, 10, 25, 0, 0, 0);
    const clock = {
      now: () => currentNow,
      advance: (ms: number) => {
        currentNow += ms;
      },
    };
    const schedulesMap = new Map<string, EngineSchedule>();
    const runsMap = new Map<string, ScheduleRun>();
    const storage: ScheduleStorage = {
      async list(filter?: ListFilter) {
        const all = [...schedulesMap.values()];
        return filter?.status ? all.filter((s) => s.status === filter.status) : all;
      },
      async listActive() {
        return [...schedulesMap.values()].filter((s) => s.status === 'active');
      },
      async get(id: string) {
        const s = schedulesMap.get(id);
        return s ? { ...s } : null;
      },
      async insert(sch: EngineSchedule) {
        schedulesMap.set(sch.id, { ...sch });
        return { ...sch };
      },
      async update(id: string, patch: Partial<EngineSchedule>, expected?: EngineSchedule) {
        const ex = schedulesMap.get(id);
        if (!ex) return null;
        if (
          expected &&
          (['lastFiredAt', 'nextFireAt', 'status', 'recurring', 'manual', 'cronExpr', 'timezone', 'intervalMs', 'expireAt'] as const)
            .some((key) => ex[key] !== expected[key])
        ) {
          return null;
        }
        const merged: EngineSchedule = { ...ex, ...patch };
        if (patch.lastFinishedAt !== undefined) {
          merged.lastFinishedAt = Math.max(ex.lastFinishedAt ?? patch.lastFinishedAt, patch.lastFinishedAt);
        }
        schedulesMap.set(id, merged);
        return { ...merged };
      },
      async delete(id: string) {
        schedulesMap.delete(id);
      },
      async insertRun(run: ScheduleRun) {
        runsMap.set(run.id, { ...run });
        return { ...run };
      },
      async updateRun(id: string, patch: Partial<ScheduleRun>) {
        const ex = runsMap.get(id);
        if (!ex) return null;
        const merged: ScheduleRun = { ...ex, ...patch };
        runsMap.set(id, merged);
        return { ...merged };
      },
      async listRuns(scheduleId: string, limit = 50) {
        return [...runsMap.values()]
          .filter((r) => r.scheduleId === scheduleId)
          .sort((a, b) => b.firedAt - a.firedAt)
          .slice(0, limit);
      },
      async hasRunningRuns(scheduleId?: string) {
        return [...runsMap.values()].some(
          (r) => r.status === 'running' && (scheduleId === undefined || r.scheduleId === scheduleId),
        );
      },
      async hasFreshRunningRuns(scheduleId: string, staleBefore: number) {
        return [...runsMap.values()].some(
          (r) => r.status === 'running' && r.scheduleId === scheduleId
            && (r.heartbeatAt ?? r.firedAt) >= staleBefore,
        );
      },
      async hasUnfinishedRuns(scheduleId: string) {
        return [...runsMap.values()].some(
          (r) => r.scheduleId === scheduleId && (r.status === 'running' || r.status === 'interrupted'),
        );
      },
      async deleteRun(id: string) {
        const ex = runsMap.get(id);
        if (!ex) return null;
        runsMap.delete(id);
        return { ...ex };
      },
      async markRunningAsInterrupted() {
        return [];
      },
      async touchRunHeartbeats() {},
      async claimDueFire(id: string, expectedNextFireAt: number) {
        const ex = schedulesMap.get(id);
        if (!ex || ex.status !== 'active' || ex.nextFireAt !== expectedNextFireAt) return null;
        ex.nextFireAt = undefined;
        return { ...ex };
      },
    };
    const readWorld = () =>
      JSON.parse(fs.readFileSync(worldFile, 'utf8')) as {
        now: number;
        remarks: string;
        notDueSkips: number;
        probes: number;
        triggeredReads: number;
      };
    const writeWorld = (patch: Partial<ReturnType<typeof readWorld>>) => {
      const current = fs.existsSync(worldFile)
        ? readWorld()
        : { now: clock.now(), remarks: 'initial', notDueSkips: 0, probes: 0, triggeredReads: 0 };
      fs.writeFileSync(worldFile, JSON.stringify({ ...current, ...patch, now: clock.now() }));
    };
    writeWorld({ remarks: 'initial' });

    let agentWakeups = 0;
    const scheduler = new Scheduler({
      storage,
      clock,
      tickIntervalMs: 3_600_000,
      runner: {
        fire: async (sch, ctx) => {
          writeWorld({});
          const hook = await executePreRunHook({
            command: sch.preRunHook!.command,
            cwd: tmpDir,
            signal: ctx.signal,
            stdinPayload: {
              event: 'schedule-pre-run',
              scheduleId: sch.id,
              scheduleName: sch.name,
              runId: ctx.runId,
              firedAt: clock.now(),
              workingDir: tmpDir,
              ...(ctx.trigger ? { trigger: ctx.trigger } : {}),
            },
          });
          await ctx.onPreRunHookCompleted?.(hook);
          if (hook.status === 'skipped') {
            return { sessionId: '', skipped: true, resultText: hook.stdout.trim() };
          }
          if (hook.status !== 'passed') {
            throw new Error(hook.error ?? 'gate blocked');
          }
          agentWakeups += 1;
          return { sessionId: 'sess-pr-85', resultText: `woke-${agentWakeups}` };
        },
      },
    });

    await scheduler.start();
    try {
      const follow = await scheduler.create({
        name: 'Follow PR #85',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        intervalMs: 5 * 60_000,
        recurring: true,
        agentKind: 'codex',
        prompt: 'Handle PR #85',
        workingDir: tmpDir,
        useWorktree: false,
        notify: { desktop: false, feishu: false },
        preRunHook: {
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gateScript)} ${JSON.stringify(stateFile)} ${JSON.stringify(worldFile)} ${url}`,
        },
      });

      let updatedAt: string | undefined = '2026-11-25T00:00:00Z';
      let pendingWatchRun: Promise<unknown> | null = null;
      const flushWatchRun = async () => {
        const current = pendingWatchRun;
        pendingWatchRun = null;
        await current;
      };
      const watch = new PrFollowWatch({
        now: () => clock.now(),
        listActive: () => scheduler.list({ status: 'active' }),
        inflight: (id) => scheduler.getInflightCount(id),
        hasCapacity: () => scheduler.hasFreeSlot(),
        autoRunAllowed: () => true,
        runNow: (id, trigger, expectedSchedule, mrObservation) => {
          const p = scheduler.dispatchEvent(id, { kind: 'watch', trigger, expectedSchedule, mrObservation });
          pendingWatchRun = p;
          return p;
        },
      });
      const svc = new PrStatusService({
        readToken: TOKEN_OK,
        now: () => clock.now(),
        fetchPr: async () =>
          remote({
            head_sha: 'a1',
            metadata: updatedAt ? { updated_at: updatedAt } : {},
          }),
        onObserved: (query, result) => watch.observe(query, result),
      });

      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'reconnect', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(1);
      expect(readWorld()).toMatchObject({ notDueSkips: 0, probes: 0, triggeredReads: 1 });

      for (const stepMinutes of [10, 10]) {
        clock.advance(2 * 60_000);
        await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
        await flushWatchRun();
        clock.advance((stepMinutes - 2) * 60_000);
        await scheduler.tick();
      }
      expect(agentWakeups).toBe(1);
      expect(readWorld()).toMatchObject({ notDueSkips: 2, probes: 0, triggeredReads: 1 });

      clock.advance(2 * 60_000);
      writeWorld({ remarks: 'human-comment-1' });
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'event', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(2);
      expect(readWorld().triggeredReads).toBe(2);
      clock.advance(3 * 60_000);
      await scheduler.tick();
      expect(agentWakeups).toBe(2);

      expect(watch.needsCommentReconcile({ ...Q, prNumber: 999 }, undefined)).toBe(true);
      updatedAt = undefined;
      const triggeredBeforeMissing = readWorld().triggeredReads;
      clock.advance(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(readWorld().triggeredReads).toBe(triggeredBeforeMissing);
      clock.advance(27 * 60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(readWorld().triggeredReads).toBe(triggeredBeforeMissing + 1);
      clock.advance(5 * 60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(readWorld().triggeredReads).toBe(triggeredBeforeMissing + 1);

      updatedAt = '2026-11-25T01:10:00Z';
      writeWorld({ remarks: 'dropped-comment-with-updated-at' });
      clock.advance(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(3);

      writeWorld({ remarks: 'dropped-comment-stale-updated-at' });
      clock.advance(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(3);
      clock.advance(14 * 60_000);
      await scheduler.tick();
      expect(agentWakeups).toBe(3);
      clock.advance(15 * 60_000);
      await scheduler.tick();
      expect(agentWakeups).toBe(4);
      expect(readWorld().probes).toBe(1);
      expect((await scheduler.listRuns(follow.id)).some((r) => r.triggerSource === 'pr-check' && r.status === 'success')).toBe(true);
    } finally {
      await scheduler.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores transient GitHub UNKNOWN mergeState and null conflicts recomputation while waking on real conflicts', async () => {
    const runNow = vi.fn(async (_id: string) => ({ runId: 'run-1' }));
    const pr1 = { ...Q, prNumber: 201 };
    const pr2 = { ...Q, prNumber: 202 };
    const pr3 = { ...Q, prNumber: 203 };
    const urlFor = (n: number) => `https://github.com/${Q.owner}/${Q.repo}/pull/${n}`;
    const schedules: EngineSchedule[] = [201, 202, 203].map((n) => ({
      id: `follow-${n}`,
      name: `Follow #${n}`,
      status: 'active',
      recurring: true,
      createdAt: 0,
      prTrigger: { url: urlFor(n), change: 'any' },
    }) as EngineSchedule);
    const watch = new PrFollowWatch({
      now: () => 1_000_000,
      listActive: async () => schedules,
      inflight: () => 0,
      hasCapacity: () => true,
      autoRunAllowed: () => true,
      runNow,
    });
    const responses = new Map<number, ReturnType<typeof remote>>();
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: async (_token, q) => responses.get(q.prNumber)!,
      onObserved: (query, result) => watch.observe(query, result),
    });
    const refresh = async (q: typeof Q) => {
      const [result] = await svc.getStatuses([q], { waitForFresh: true, refresh: true });
      expect(result?.ok).toBe(true);
    };

    const checks = { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 };
    responses.set(201, remote({ head_sha: 'h1', merge_state: 'CLEAN', checks, unresolved_count: 0, review_decision: 'APPROVED', metadata: { mergeable: true } }));
    await refresh(pr1);
    responses.set(201, remote({ head_sha: 'h1', merge_state: 'UNKNOWN', checks, unresolved_count: 0, review_decision: 'APPROVED', metadata: { mergeable: null } }));
    await refresh(pr1);
    responses.set(201, remote({ head_sha: 'h1', merge_state: null, checks: null, unresolved_count: null, review_decision: null, metadata: { mergeable: null } }));
    await refresh(pr1);
    responses.set(201, remote({ head_sha: 'h1', merge_state: 'CLEAN', checks, unresolved_count: 0, review_decision: 'APPROVED', metadata: { mergeable: true } }));
    await refresh(pr1);
    await Promise.resolve();
    expect(runNow).not.toHaveBeenCalled();

    responses.set(202, remote({ head_sha: 'h2', merge_state: 'UNKNOWN', checks, unresolved_count: 0, metadata: { mergeable: null } }));
    await refresh(pr2);
    responses.set(202, remote({ head_sha: 'h2', merge_state: 'CLEAN', checks, unresolved_count: 0, metadata: { mergeable: true } }));
    await refresh(pr2);
    await Promise.resolve();
    expect(runNow).not.toHaveBeenCalled();

    responses.set(201, remote({ head_sha: 'h1', merge_state: 'DIRTY', checks, unresolved_count: 0, review_decision: 'APPROVED', metadata: { mergeable: false } }));
    await refresh(pr1);
    await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(1));
    expect(runNow.mock.calls[0]?.[0]).toBe('follow-201');

    responses.set(203, remote({ head_sha: 'h3', merge_state: 'UNKNOWN', checks, unresolved_count: 0, metadata: { mergeable: null } }));
    await refresh(pr3);
    responses.set(203, remote({ head_sha: 'h3', merge_state: 'DIRTY', checks, unresolved_count: 0, metadata: { mergeable: false } }));
    await refresh(pr3);
    await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(2));
    expect(runNow.mock.calls[1]?.[0]).toBe('follow-203');
  });

  it('broadcasts stripped status changes on event refresh, suppresses unchanged revisions, and resets on invalidate', async () => {
    let now = 1_000;
    let current: PrRemoteState | 'error' | 'not-found' = remote({
      checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 },
      metadata: { body: 'LARGE PR BODY', author: { login: 'octocat' } },
    });
    const pushed: unknown[] = [];
    const gate = createPrStatusBroadcastGate((status) => pushed.push(status));
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      now: () => now,
      fetchPr: async () => {
        if (current === 'error') throw new Error('ECONNRESET');
        if (current === 'not-found') throw Object.assign(new Error('nf'), { status: 404 });
        return current;
      },
      onInvalidated: () => gate.reset(),
      onObserved: (query, result) => gate.observe(query, result),
    });
    const url = 'https://github.com/makecindy/cindy/pull/85';

    await svc.getStatuses([Q]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ ok: true, status: 'open', checks: { passed: 1, pending: 1 } });
    expect(pushed[0]).not.toHaveProperty('metadata');

    now += 10_000;
    await refreshGithubPrEvents(svc, { notify: vi.fn(), observedSignature: () => undefined }, [url], () => true, { reason: 'event', notify: [] });
    expect(pushed).toHaveLength(1);

    now += 5_000;
    current = remote({
      state: 'closed',
      merged: true,
      checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
      metadata: { body: 'LARGE PR BODY' },
    });
    await refreshGithubPrEvents(svc, { notify: vi.fn(), observedSignature: () => undefined }, [url], () => true, { reason: 'event', notify: [] });
    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toMatchObject({ ok: true, status: 'merged', checks: { passed: 2, pending: 0 } });
    expect(pushed[1]).not.toHaveProperty('metadata');

    current = 'error';
    await svc.getStatuses([Q], { refresh: true });
    expect(pushed).toHaveLength(2);
    current = 'not-found';
    await svc.getStatuses([Q], { refresh: true });
    expect(pushed).toHaveLength(3);
    expect(pushed[2]).toMatchObject({ ok: false, reason: 'not-found' });

    svc.invalidate();
    await svc.getStatuses([Q], { refresh: true });
    expect(pushed).toHaveLength(4);
  });

  it('suppresses cache writes and status broadcasts when scope changes while a fetch is in flight', async () => {
    let activeScope = 'account-a';
    let resolveFetch!: (value: PrRemoteState) => void;
    const pushed: unknown[] = [];
    const gate = createPrStatusBroadcastGate((status) => pushed.push(status));
    const fetchPr = vi.fn(() => new Promise<PrRemoteState>((resolve) => {
      resolveFetch = resolve;
    }));
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      scope: async () => activeScope,
      fetchPr,
      onInvalidated: () => gate.reset(),
      onObserved: (query, result) => gate.observe(query, result),
    });

    const pendingA = svc.getStatuses([Q]);
    await vi.waitFor(() => expect(fetchPr).toHaveBeenCalledTimes(1));

    activeScope = 'account-b';
    resolveFetch(remote({ title: 'Account A secret', branch: 'secret-a' }));

    expect(await pendingA).toEqual([{ ...Q, ok: false, reason: 'no-token' }]);
    expect(pushed).toEqual([]);
    expect(await svc.cachedStatuses([Q])).toEqual([undefined]);

    fetchPr.mockImplementationOnce(async () => remote({ title: 'Account B PR', branch: 'feat-b' }));
    const [resB] = await svc.getStatuses([Q]);
    expect(resB).toMatchObject({ ok: true, title: 'Account B PR', branch: 'feat-b' });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ ok: true, title: 'Account B PR', branch: 'feat-b' });
  });

  it('drains deferred pending PR watch wakeups sequentially without exceeding scheduler capacity', async () => {
    vi.useFakeTimers();
    try {
      const urls = [1, 2, 3, 4, 5].map((n) => `https://github.com/makecindy/cindy/pull/${300 + n}`);
      const tasks = urls.map((url, idx) =>
        schedule(`follow-${idx + 1}`, url, { prTrigger: { url, change: 'any' } }),
      );
      let capacityOpen = false;
      let active = 0;
      let peak = 0;
      const maxSlots = 2;
      const releases: Array<() => void> = [];
      const dispatched: string[] = [];

      const runNow = vi.fn((id: string) => {
        dispatched.push(id);
        active += 1;
        peak = Math.max(peak, active);
        return new Promise<{ runId: string; deferred?: boolean }>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve({ runId: `run-${id}` });
          });
        });
      });

      const watch = new PrFollowWatch({
        listActive: async () => tasks,
        inflight: () => 0,
        autoRunAllowed: () => true,
        hasCapacity: () => capacityOpen && active < maxSlots,
        runNow,
      });

      for (const url of urls) {
        await watch.notify(url);
      }
      expect(dispatched).toEqual([]);

      capacityOpen = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toHaveLength(2);
      expect(peak).toBe(2);

      releases.splice(0).forEach((fn) => fn());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toHaveLength(4);
      expect(peak).toBe(2);

      releases.splice(0).forEach((fn) => fn());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toHaveLength(5);
      expect(new Set(dispatched).size).toBe(5);
      expect(peak).toBe(2);

      releases.splice(0).forEach((fn) => fn());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dispatched).toHaveLength(5);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not replay a parked wakeup that a newer trigger already consumed', async () => {
    vi.useFakeTimers();
    try {
      const [urlA, urlB] = [401, 402].map((n) => `https://github.com/makecindy/cindy/pull/${n}`);
      const tasks = [
        schedule('follow-a', urlA, { prTrigger: { url: urlA, change: 'any' } }),
        schedule('follow-b', urlB, { prTrigger: { url: urlB, change: 'any' } }),
      ];
      let capacityOpen = false;
      let gate: Promise<void> | undefined;
      let openGate!: () => void;
      const dispatched: string[] = [];
      const watch = new PrFollowWatch({
        listActive: async () => {
          const wait = gate;
          gate = undefined;
          await wait;
          return tasks;
        },
        inflight: () => 0,
        autoRunAllowed: () => true,
        hasCapacity: () => capacityOpen,
        runNow: vi.fn(async (id: string) => { dispatched.push(id); return { runId: `run-${id}` }; }),
      });
      await watch.notify(urlA);
      await watch.notify(urlB);
      expect(dispatched).toEqual([]);

      capacityOpen = true;
      gate = new Promise((resolve) => { openGate = resolve; });
      await vi.advanceTimersByTimeAsync(5_000);
      await watch.notify(urlB);
      expect(dispatched).toEqual(['follow-b']);
      openGate();
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatched).toEqual(['follow-b', 'follow-a']);

      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(dispatched).toEqual(['follow-b', 'follow-a']);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('fetches PR status via single GraphQL query with REST fallback, adapts background TTL under low quota, and seeds reconcile baseline on first observation', async () => {
    const getPullRequest = vi.fn();
    const graphql = vi.fn().mockResolvedValueOnce({
      repository: {
        pullRequest: {
          state: 'OPEN',
          isDraft: false,
          merged: false,
          mergedAt: null,
          title: 'Reduce REST burn',
          url: 'https://github.com/makecindy/cindy/pull/85',
          body: 'desc',
          updatedAt: '2026-11-27T01:00:00Z',
          headRefName: 'feat/opt',
          headRefOid: 'sha-1',
          baseRefName: 'main',
          baseRefOid: 'base-1',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'APPROVED',
          author: { login: 'dash', avatarUrl: 'https://a', url: 'https://u' },
          labels: { nodes: [{ name: 'perf', color: '0e8a16' }] },
          reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'alice' } }] },
          reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }], pageInfo: { hasNextPage: false } },
          commits: {
            nodes: [
              {
                commit: {
                  oid: 'sha-1',
                  statusCheckRollup: {
                    contexts: {
                      totalCount: 2,
                      checkRunCountsByState: [{ state: 'SUCCESS', count: 2 }],
                      statusContextCountsByState: [],
                      nodes: [],
                      pageInfo: { hasNextPage: false },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    });
    const client = { graphql, getPullRequest } as unknown as GithubClient;
    const gqlState = await fetchPrRemoteWithFallback(client, Q);
    expect(getPullRequest).not.toHaveBeenCalled();
    expect(gqlState).toMatchObject({
      state: 'open',
      draft: false,
      merged: false,
      title: 'Reduce REST burn',
      branch: 'feat/opt',
      head_sha: 'sha-1',
      base_branch: 'main',
      merge_state: 'CLEAN',
      review_decision: 'APPROVED',
      unresolved_count: 1,
      checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
      metadata: {
        base_sha: 'base-1',
        mergeable: true,
        updated_at: '2026-11-27T01:00:00Z',
        labels: [{ name: 'perf', color: '0e8a16' }],
        review_requests: [{ login: 'alice' }],
      },
    });

    graphql.mockResolvedValueOnce({ repository: { pullRequest: null } });
    await expect(fetchPrRemoteWithFallback(client, Q)).rejects.toMatchObject({ status: 404 });
    expect(getPullRequest).not.toHaveBeenCalled();
    graphql.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
    await expect(fetchPrRemoteWithFallback(client, Q)).rejects.toMatchObject({ status: 401 });
    expect(getPullRequest).not.toHaveBeenCalled();

    graphql.mockRejectedValueOnce(new Error('GraphQL unavailable'));
    getPullRequest.mockResolvedValueOnce({
      state: 'open',
      draft: true,
      merged: false,
      merged_at: null,
      title: 'Fallback PR',
      html_url: 'https://github.com/makecindy/cindy/pull/85',
      body: 'b',
      user: { login: 'dash' },
      head: { ref: 'feat/opt', sha: 'sha-2' },
      base: { ref: 'main', sha: 'base-2' },
      mergeable: false,
      mergeable_state: 'dirty',
      updated_at: '2026-11-27T01:05:00Z',
    });
    const restState = await fetchPrRemoteWithFallback(client, Q);
    expect(getPullRequest).toHaveBeenCalledTimes(1);
    expect(restState).toMatchObject({
      state: 'open',
      draft: true,
      head_sha: 'sha-2',
      checks: null,
      unresolved_count: null,
      metadata: { mergeable: false, updated_at: '2026-11-27T01:05:00Z' },
    });

    let now = 0;
    let adaptiveTtl: number | undefined = 300_000;
    const fetchPr = vi.fn(async () => remote({ head_sha: 'h1', metadata: { updated_at: '2026-11-27T01:00:00Z' } }));
    const runNow = vi.fn(async () => ({ runId: 'r1', deferred: false }));
    const url = 'https://github.com/makecindy/cindy/pull/85';
    const watch = new PrFollowWatch({
      listActive: async () => [schedule('follow-85', url)],
      inflight: () => 0,
      hasCapacity: () => true,
      autoRunAllowed: () => true,
      runNow,
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      now: () => now,
      staleTtlMs: 0,
      adaptiveCacheTtlMs: () => adaptiveTtl,
      onObserved: (query, result) => watch.observe(query, result),
    });
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(1);
    now = 90_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(1);
    await svc.getStatuses([Q], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(2);
    const cleanupPr = { ...Q, prNumber: 86 };
    fetchPr.mockResolvedValueOnce(remote({ state: 'closed', merged: false, head_sha: 'h86' }));
    const [closedFirst] = await svc.getStatuses([cleanupPr], { waitForFresh: true, refresh: true });
    expect(closedFirst).toMatchObject({ ok: true, status: 'closed' });
    fetchPr.mockResolvedValueOnce(remote({ state: 'open', merged: false, head_sha: 'h86' }));
    const [reopened] = await svc.getStatuses([cleanupPr], { waitForFresh: true, refresh: true });
    expect(reopened).toMatchObject({ ok: true, status: 'open' });
    fetchPr.mockRejectedValueOnce(new Error('rate limited'));
    const [failedRefresh] = await svc.getStatuses([cleanupPr], { waitForFresh: true, refresh: true });
    expect(failedRefresh).toMatchObject({ ok: false, reason: 'fetch-failed' });
    const callsBeforeReset = fetchPr.mock.calls.length;
    adaptiveTtl = undefined;
    now = 151_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(callsBeforeReset + 1);

    await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
    expect(runNow).not.toHaveBeenCalled();

    fetchPr.mockResolvedValueOnce(remote({ head_sha: 'h1', metadata: { updated_at: '2026-11-27T01:10:00Z' } }));
    await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
    expect(runNow).toHaveBeenCalledTimes(1);
    expect(runNow).toHaveBeenLastCalledWith(
      'follow-85',
      { kind: 'watch', source: 'pr-status', detail: url, reason: 'reconcile' },
      expect.objectContaining({ id: 'follow-85' }),
      undefined,
    );
  });

  it('getCachedOrWarmStatuses answers cold/stale reads immediately and only flags changed ok updates', async () => {
    let now = 0;
    let scope = 'account-1';
    let resolveCold!: (value: PrRemoteState) => void;
    const fetchPr = vi.fn<() => Promise<PrRemoteState>>()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveCold = resolve; }));
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      now: () => now,
      cacheTtlMs: 60_000,
      staleTtlMs: 10 * 60_000,
      scope: async () => scope,
    });

    const [cold] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(cold.status).toBeUndefined();
    expect(cold.warmed).toBeDefined();
    expect(fetchPr).toHaveBeenCalledTimes(1);

    resolveCold(remote({ state: 'open', checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 } }));
    expect(await cold.warmed).toMatchObject({ result: { ok: true, status: 'open' }, changed: true });

    const [fresh] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(fresh.status).toMatchObject({ ok: true, status: 'open' });
    expect(fresh.warmed).toBeUndefined();
    expect(fetchPr).toHaveBeenCalledTimes(1);

    now = 90_000;
    fetchPr.mockResolvedValueOnce(remote({ state: 'open', checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 } }));
    const [staleSame] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(staleSame.status).toMatchObject({ ok: true, status: 'open' });
    expect(await staleSame.warmed).toMatchObject({ result: { ok: true, status: 'open' }, changed: false });

    now = 180_000;
    fetchPr.mockResolvedValueOnce(remote({ state: 'closed', merged: true }));
    const [staleMerged] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(staleMerged.status).toMatchObject({ ok: true, status: 'open' });
    expect(await staleMerged.warmed).toMatchObject({ result: { ok: true, status: 'merged' }, changed: true });

    now = 2_000_000;
    const [mergedStillFresh] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(mergedStillFresh.status).toMatchObject({ ok: true, status: 'merged' });
    expect(mergedStillFresh.warmed).toBeUndefined();

    now = 180_000 + DEFAULT_MERGED_TTL_MS + 15 * 60_000;
    fetchPr.mockRejectedValueOnce(new Error('network down'));
    const [coldFail] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(await coldFail.warmed).toEqual({ result: { ok: false, ...Q, reason: 'fetch-failed' }, changed: false });

    let resolveScoped!: (value: PrRemoteState) => void;
    fetchPr.mockImplementationOnce(() => new Promise((resolve) => { resolveScoped = resolve; }));
    const [coldScoped] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    scope = 'account-2';
    resolveScoped(remote({ state: 'closed', merged: true }));
    expect(await coldScoped.warmed).toMatchObject({ result: { ok: false, reason: 'no-token' }, changed: false });
  });

  it('applies lifecycle-tiered TTLs for merged/closed/open PRs and uses LRU eviction', async () => {
    let now = 1_000;
    const mergedPr = { ...Q, prNumber: 501 };
    const closedPr = { ...Q, prNumber: 502 };
    const openPr = { ...Q, prNumber: 503 };
    const states = new Map<number, PrRemoteState>([
      [501, remote({ state: 'closed', merged: true, merged_at: '2026-11-29T00:00:00Z' })],
      [502, remote({ state: 'closed', merged: false })],
      [503, remote({ state: 'open' })],
    ]);
    const fetchPr = vi.fn(async (_tok: string, q: typeof Q) => states.get(q.prNumber)!);
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      staleTtlMs: 0,
      now: () => now,
    });

    await svc.getStatuses([mergedPr, closedPr, openPr]);
    expect(fetchPr).toHaveBeenCalledTimes(3);

    now += 2 * 60_000;
    await svc.getStatuses([mergedPr, closedPr, openPr]);
    expect(fetchPr).toHaveBeenCalledTimes(4);

    now += 23 * 60_000;
    await svc.getStatuses([mergedPr, closedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(4);
    states.set(502, remote({ state: 'open' }));
    const [reopened] = await svc.getStatuses([closedPr], { refresh: true });
    expect(reopened).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(5);

    states.set(502, remote({ state: 'closed', merged: false }));
    await svc.getStatuses([closedPr], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(6);
    now += DEFAULT_CLOSED_TTL_MS + 1_000;
    await svc.getStatuses([mergedPr, closedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(7);

    now = 1_000 + DEFAULT_MERGED_TTL_MS - 60_000;
    await svc.getStatuses([mergedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(7);
    await svc.getStatuses([mergedPr], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(8);
    now += DEFAULT_MERGED_TTL_MS + 1_000;
    await svc.getStatuses([mergedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(9);

    const lruFetch = vi.fn(async () => remote({ state: 'open' }));
    const lru = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: lruFetch,
      staleTtlMs: 0,
      maxCacheEntries: 2,
      now: () => now,
    });
    await lru.getStatuses([mergedPr]);
    await lru.getStatuses([closedPr]);
    await lru.getStatuses([mergedPr]);
    await lru.getStatuses([openPr]);
    expect(lruFetch).toHaveBeenCalledTimes(3);
    await lru.getStatuses([mergedPr, openPr]);
    expect(lruFetch).toHaveBeenCalledTimes(3);
    await lru.getStatuses([closedPr]);
    expect(lruFetch).toHaveBeenCalledTimes(4);
  });

  it('routes directly to REST when GraphQL quota is critical and batches multi-PR GraphQL queries with partial-error handling', async () => {
    const restPr = (n: number) => ({
      state: 'open' as const,
      draft: false,
      merged: false,
      merged_at: null,
      title: `REST #${n}`,
      html_url: `https://github.com/makecindy/cindy/pull/${n}`,
      body: '',
      user: { login: 'dash' },
      head: { ref: `b-${n}`, sha: `sha-rest-${n}` },
      base: { ref: 'main', sha: 'base' },
    });
    const gqlNode = (n: number) => ({
      state: 'OPEN',
      isDraft: false,
      merged: false,
      mergedAt: null,
      title: `GQL #${n}`,
      url: `https://github.com/makecindy/cindy/pull/${n}`,
      body: '',
      updatedAt: '2026-11-30T00:00:00Z',
      headRefName: `b-${n}`,
      headRefOid: `sha-gql-${n}`,
      baseRefName: 'main',
      baseRefOid: 'base',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED',
      author: { login: 'dash' },
      labels: { nodes: [] },
      reviewRequests: { nodes: [] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
      commits: { nodes: [{ commit: { oid: `sha-gql-${n}`, statusCheckRollup: null } }] },
    });

    const graphqlSingle = vi.fn();
    const getPullRequest = vi.fn(async (n: number) => restPr(n));
    const singleClient = { graphql: graphqlSingle, getPullRequest } as unknown as GithubClient;
    const directRest = await fetchPrRemoteWithFallback(singleClient, Q, {
      shouldPreferRest: () => true,
    });
    expect(graphqlSingle).not.toHaveBeenCalled();
    expect(getPullRequest).toHaveBeenCalledTimes(1);
    expect(directRest).toMatchObject({ title: 'REST #85', head_sha: 'sha-rest-85' });

    const batchQueries = [
      ...Array.from({ length: 7 }, (_, i) => ({ owner: 'makecindy', repo: 'cindy', prNumber: i + 1 })),
      ...Array.from({ length: 3 }, (_, i) => ({ owner: 'makecindy', repo: 'plugins', prNumber: i + 10 })),
    ];
    const executeGraphql = vi.fn(
      async (
        _query: string,
        vars: Record<string, unknown>,
      ): Promise<{ data?: Record<string, Record<string, unknown>>; errors?: unknown[] }> => {
      const data: Record<string, Record<string, unknown>> = {};
      const repoIndices = Object.keys(vars).filter((k) => /^o\d+$/.test(k)).map((k) => Number(k.slice(1)));
      let p = 0;
      for (const r of repoIndices) {
        data[`r${r}`] = {};
      }
      const prNums = Object.keys(vars).filter((k) => /^n\d+$/.test(k)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      for (const key of prNums) {
        const num = Number(vars[key]);
        const rAlias = num >= 10 && repoIndices.length > 1 ? 'r1' : 'r0';
        data[rAlias]![`p${p}`] = gqlNode(num);
        p += 1;
      }
      return { data };
    });
    const fetchRest = vi.fn(async (q: typeof Q) => remote({ title: `REST #${q.prNumber}`, head_sha: `sha-rest-${q.prNumber}` }));

    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: vi.fn(),
      fetchPrBatch: async (_token, qs) =>
        fetchPrRemoteBatchWithFallback(qs, { executeGraphql, fetchRest }),
    });
    const batchOut = await svc.getStatuses(batchQueries);
    expect(batchOut).toHaveLength(10);
    expect(batchOut.every((r) => r.ok && r.title.startsWith('GQL #'))).toBe(true);
    expect(executeGraphql).toHaveBeenCalledTimes(Math.ceil(10 / PR_GRAPHQL_BATCH_MAX));
    expect(fetchRest).not.toHaveBeenCalled();

    executeGraphql.mockReset();
    fetchRest.mockReset();
    fetchRest.mockImplementation(async (q) => remote({ title: `REST #${q.prNumber}`, head_sha: `sha-rest-${q.prNumber}` }));
    executeGraphql.mockResolvedValueOnce({
      data: {
        r0: {
          p0: gqlNode(1),
          p1: null,
          p2: null,
        },
      },
      errors: [
        { type: 'NOT_FOUND', path: ['r0', 'p1'], message: 'Could not resolve to a PullRequest' },
        { type: 'FORBIDDEN', path: ['r0', 'p2'], message: 'SAML enforcement' },
      ],
    });
    const partialRes = await fetchPrRemoteBatchWithFallback(
      [
        { owner: 'makecindy', repo: 'cindy', prNumber: 1 },
        { owner: 'makecindy', repo: 'cindy', prNumber: 2 },
        { owner: 'makecindy', repo: 'cindy', prNumber: 3 },
      ],
      { executeGraphql, fetchRest },
    );
    expect(partialRes[0]).toMatchObject({ ok: true, remote: { title: 'GQL #1' } });
    expect(partialRes[1]).toMatchObject({ ok: false, error: { status: 404 } });
    expect(partialRes[2]).toMatchObject({ ok: true, remote: { title: 'REST #3' } });
    expect(fetchRest).toHaveBeenCalledTimes(1);

    executeGraphql.mockRejectedValueOnce(new Error('GITHUB_RATE_LIMITED'));
    fetchRest.mockClear();
    const fallbackAll = await fetchPrRemoteBatchWithFallback(
      [
        { owner: 'makecindy', repo: 'cindy', prNumber: 1 },
        { owner: 'makecindy', repo: 'cindy', prNumber: 2 },
      ],
      { executeGraphql, fetchRest },
    );
    expect(fallbackAll.every((r) => r.ok && r.remote.title.startsWith('REST #'))).toBe(true);
    expect(fetchRest).toHaveBeenCalledTimes(2);

    executeGraphql.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
    fetchRest.mockClear();
    const authFail = await fetchPrRemoteBatchWithFallback(
      [
        { owner: 'makecindy', repo: 'cindy', prNumber: 1 },
        { owner: 'makecindy', repo: 'cindy', prNumber: 2 },
      ],
      { executeGraphql, fetchRest },
    );
    expect(authFail.every((r) => !r.ok && (r.error as { status?: number }).status === 401)).toBe(true);
    expect(fetchRest).not.toHaveBeenCalled();

    const batchSpy = vi.fn(async (_token: string, qs: readonly typeof Q[]) =>
      qs.map((q) => ({ ok: true as const, remote: remote({ head_sha: `h-${q.prNumber}` }) })),
    );
    const singleSpy = vi.fn();
    const overflowSvc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: singleSpy,
      fetchPrBatch: batchSpy,
    });
    const urls = Array.from({ length: 10 }, (_, i) => `https://github.com/makecindy/cindy/pull/${i + 1}`);
    await refreshGithubPrEvents(
      overflowSvc,
      { notify: vi.fn(async () => {}), observedSignature: () => undefined },
      urls,
      () => true,
      { reason: 'overflow', notify: urls },
    );
    expect(batchSpy).toHaveBeenCalledTimes(2);
    expect(batchSpy.mock.calls[0]?.[1]).toHaveLength(PR_GRAPHQL_BATCH_MAX);
    expect(batchSpy.mock.calls[1]?.[1]).toHaveLength(2);
    expect(singleSpy).not.toHaveBeenCalled();
  });

  it('passes eligible busy PR work to the scheduler and retries the deferred model round when the Worker becomes idle', async () => {
    const url = 'https://github.com/makecindy/cindy/pull/551';
    const worker = schedule('worker-follow', url, { targetSessionId: 'worker' });
    const ordinary = schedule('ordinary-follow', url, { targetSessionId: 'ordinary' });
    const custom = schedule('custom-follow', url, { targetSessionId: 'custom' });
    const busy = new Set(['worker', 'ordinary', 'custom']);
    const canPrecheckBusyPrWatch = vi.fn<NonNullable<PrFollowWatchDeps['canPrecheckBusyPrWatch']>>(async task => task.id === 'worker-follow');
    const runNow = vi.fn(async (_id: string) => ({ runId: 'precheck', deferred: true }));
    const watch = new PrFollowWatch({
      listActive: async () => [worker, ordinary, custom],
      inflight: () => 0,
      hasCapacity: () => true,
      autoRunAllowed: () => true,
      isSessionBusy: id => busy.has(id),
      canPrecheckBusyPrWatch,
      runNow,
    });

    try {
      await watch.notify(url);
      expect(canPrecheckBusyPrWatch.mock.calls.map(([task]) => task.id)).toEqual(['worker-follow', 'ordinary-follow', 'custom-follow']);
      expect(runNow).toHaveBeenCalledExactlyOnceWith('worker-follow', { kind: 'watch', source: 'pr-status', detail: url }, worker, undefined);

      runNow.mockResolvedValue({ runId: 'model', deferred: false });
      busy.delete('worker');
      watch.notifySessionIdle('worker');
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(2));
      expect(runNow.mock.calls.map(call => call[0])).toEqual(['worker-follow', 'worker-follow']);
    } finally {
      watch.reset();
    }
  });

  it('backs off repeated busy deferrals, wakes immediately on session idle, and stops looping on handled or grace-expired merged PRs', async () => {
    vi.useFakeTimers();
    try {
      const url = 'https://github.com/makecindy/cindy/pull/550';
      const sessionId = 'sess-550';
      const task = schedule('follow-550', url, {
        targetSessionId: sessionId,
        prTrigger: { url, change: 'any' },
      });
      let sessionBusy = true;
      let handledAfterMerge = false;
      const runNow = vi.fn(async () => ({ runId: 'r-def', deferred: true }));
      const watch = new PrFollowWatch({
        listActive: async () => [task],
        inflight: () => 0,
        hasCapacity: () => true,
        autoRunAllowed: () => true,
        isSessionBusy: (id) => id === sessionId && sessionBusy,
        hasSuccessfulPrRunSince: async () => handledAfterMerge,
        runNow,
      });

      await watch.notify(url);
      expect(runNow).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).not.toHaveBeenCalled();
      sessionBusy = false;
      watch.notifySessionIdle(sessionId);
      await Promise.resolve();
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(1));

      await vi.advanceTimersByTimeAsync(59_000);
      expect(runNow).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(3));

      runNow.mockResolvedValueOnce({ runId: 'r-ok', deferred: false });
      watch.notifySessionIdle(sessionId);
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(4));

      const mergedPr = { owner: 'makecindy', repo: 'cindy', prNumber: 550 };
      const mergedAtIso = new Date(Date.now()).toISOString();
      watch.observe(mergedPr, { ok: true, status: 'open', headSha: 'h1' } as never);
      handledAfterMerge = true;
      watch.observe(mergedPr, {
        ok: true,
        status: 'merged',
        headSha: 'h1',
        metadata: { merged_at: mergedAtIso },
      } as never);
      await vi.advanceTimersByTimeAsync(120_000);
      await watch.notify(url);
      expect(runNow).toHaveBeenCalledTimes(4);

      handledAfterMerge = false;
      await vi.advanceTimersByTimeAsync(PR_FOLLOW_END_GRACE_MS + 1_000);
      await watch.notify(url);
      expect(runNow).toHaveBeenCalledTimes(4);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('suppresses mid-flight CI count ticks and draft CI churn while waking immediately on failures, completion, mergeState, or draft exit', async () => {
    const url = 'https://github.com/makecindy/cindy/pull/85';
    const tasks = (['ci', 'review', 'any'] as const).map((change) =>
      schedule(change, url, { manual: true, preRunHook: undefined, prTrigger: { url, change } }),
    );
    const runNow = vi.fn(async (_id: string) => null);
    let now = 0;
    const watch = new PrFollowWatch({
      listActive: async () => tasks,
      runNow,
      inflight: () => 0,
      autoRunAllowed: () => true,
      hasCapacity: () => true,
      now: () => now,
    });
    const observe = async (patch: Record<string, unknown>) => {
      now += 120_000;
      runNow.mockClear();
      watch.observe(Q, {
        ok: true,
        status: 'open',
        headSha: 'h1',
        mergeState: 'BLOCKED',
        conflicts: false,
        unresolvedCount: 0,
        reviewDecision: 'REVIEW_REQUIRED',
        checks: { total: 40, failed: 0, passed: 0, pending: 40, skipped: 0 },
        ...patch,
      } as never);
      await new Promise((resolve) => setImmediate(resolve));
      return runNow.mock.calls.map(([id]) => id);
    };

    expect(await observe({})).toEqual([]);
    expect(await observe({ checks: { total: 40, failed: 0, passed: 1, pending: 39, skipped: 0 } })).toEqual([]);
    expect(await observe({ checks: { total: 40, failed: 0, passed: 30, pending: 10, skipped: 0 } })).toEqual([]);
    expect(await observe({ checks: { total: 40, failed: 1, passed: 30, pending: 9, skipped: 0 } })).toEqual(['ci', 'any']);
    expect(await observe({ checks: { total: 40, failed: 1, passed: 35, pending: 4, skipped: 0 } })).toEqual([]);
    expect(await observe({ checks: { total: 40, failed: 1, passed: 39, pending: 0, skipped: 0 } })).toEqual(['ci', 'any']);
    expect(await observe({ checks: { total: 40, failed: 1, passed: 38, pending: 1, skipped: 0 } })).toEqual([]);
    expect(await observe({ checks: { total: 40, failed: 0, passed: 38, pending: 2, skipped: 0 } })).toEqual(['ci', 'any']);
    expect(await observe({ mergeState: 'CLEAN', checks: { total: 40, failed: 0, passed: 39, pending: 1, skipped: 0 } })).toEqual(['ci', 'any']);

    expect(await observe({ status: 'draft', headSha: 'd1', mergeState: 'BLOCKED', checks: { total: 2, failed: 0, passed: 0, pending: 2, skipped: 0 } })).toEqual(['ci', 'any']);
    expect(await observe({ status: 'draft', headSha: 'd1', mergeState: 'UNSTABLE', checks: { total: 2, failed: 1, passed: 1, pending: 0, skipped: 0 } })).toEqual([]);
    expect(await observe({ status: 'draft', headSha: 'd1', mergeState: 'UNSTABLE', unresolvedCount: 1, checks: { total: 2, failed: 1, passed: 1, pending: 0, skipped: 0 } })).toEqual(['review', 'any']);
    expect(await observe({ status: 'open', headSha: 'd1', mergeState: 'UNSTABLE', unresolvedCount: 1, checks: { total: 2, failed: 1, passed: 1, pending: 0, skipped: 0 } })).toEqual(['any']);
  });

  it('preserves a GraphQL transport SAML failure for its chunk without retrying REST or skipping later chunks', async () => {
    const transport = new GithubReadTransport(async () => new Response(JSON.stringify({
      data: null,
      errors: [{ type: 'FORBIDDEN', message: 'Resource protected by organization SAML enforcement' }],
    })));
    const executeGraphql = vi.fn()
      .mockImplementationOnce((query, variables) =>
        transport.read('scope', 'synthetic-token', '/graphql', { body: { query, variables }, ttl: 0 }))
      .mockResolvedValueOnce({ data: { r0: null } });
    const fetchRest = vi.fn();
    const result = await fetchPrRemoteBatchWithFallback([
      { owner: 'acme', repo: 'ios', prNumber: 1 },
      { owner: 'other', repo: 'web', prNumber: 2 },
    ], { executeGraphql, fetchRest, batchSize: 1 });
    expect(result).toMatchObject([
      { ok: false, error: { code: 'GITHUB_SAML_SSO_REQUIRED' } },
      { ok: false, error: { status: 404 } },
    ]);
    expect(fetchRest).not.toHaveBeenCalled();
  });

  it('classifies GitHub SAML SSO enforcement as gh-sso-required locally, masks remotely, and clears on focus invalidation', async () => {
    const transport = new GithubReadTransport(async () =>
      new Response('{"message":"Resource protected by organization SAML enforcement"}', {
        status: 403,
        headers: {
          'content-type': 'application/json',
          'x-github-sso': 'required; url=https://github.com/orgs/acme/sso?authorization_request=REQ1',
        },
      }),
    );
    await expect(transport.read('scope-1', 'synthetic-token', '/repos/acme/ios/pulls/1')).rejects.toMatchObject({
      status: 403,
      code: 'GITHUB_SAML_SSO_REQUIRED',
      organization: 'acme',
    });

    const fetchRest = vi.fn();
    const batch = await fetchPrRemoteBatchWithFallback(
      [
        { owner: 'acme', repo: 'web', prNumber: 1 },
        { owner: 'acme', repo: 'ios', prNumber: 2 },
      ],
      {
        executeGraphql: async () => ({
          data: {
            r0: {
              p0: {
                state: 'OPEN',
                isDraft: false,
                merged: false,
                mergedAt: null,
                title: 'Accessible internal PR',
                url: 'https://github.com/acme/web/pull/1',
                headRefName: 'feat/web',
                headRefOid: 'abc123',
                baseRefName: 'main',
                mergeStateStatus: 'CLEAN',
                mergeable: 'MERGEABLE',
                reviewDecision: null,
                reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
                comments: { totalCount: 0 },
                commits: { nodes: [] },
              },
            },
            r1: null,
          },
          errors: [{
            type: 'FORBIDDEN',
            path: ['r1'],
            message: "Resource protected by organization SAML enforcement. The 'acme' organization has enabled or enforced SAML SSO.",
          }],
        }),
        fetchRest,
      },
    );
    expect(batch[0]).toMatchObject({ ok: true, remote: { title: 'Accessible internal PR' } });
    expect(batch[1]).toMatchObject({ ok: false, error: { status: 403, code: 'GITHUB_SAML_SSO_REQUIRED' } });
    expect(fetchRest).not.toHaveBeenCalled();

    const invalidateGithubTokenCache = vi.fn();
    let blocked = true;
    const fetchPr = vi.fn(async () => {
      if (blocked) {
        throw Object.assign(new Error('GITHUB_SAML_SSO_REQUIRED'), {
          status: 403,
          code: 'GITHUB_SAML_SSO_REQUIRED',
          organization: 'acme',
        });
      }
      return remote({ title: 'Unlocked after SSO' });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      invalidateGithubTokenCache,
      fetchPr,
    });
    const [localRes] = await svc.getStatuses([Q]);
    expect(localRes).toMatchObject({ ok: false, reason: 'gh-sso-required' });
    expect(invalidateGithubTokenCache).toHaveBeenCalledOnce();
    const [remoteRes] = await svc.getStatuses([Q], { remote: true });
    expect(remoteRes).toMatchObject({ ok: false, reason: 'no-token' });

    blocked = false;
    svc.invalidateGithubAuthFailures();
    expect(invalidateGithubTokenCache).toHaveBeenCalledTimes(2);
    const [recovered] = await svc.getStatuses([Q]);
    expect(recovered).toMatchObject({ ok: true, title: 'Unlocked after SSO' });
  });

  it('passes schedule into hasCapacity for decoupled precheck slots and debounces sibling conflict refreshes on merge', async () => {
    vi.useFakeTimers();
    try {
      const urlA = 'https://github.com/makecindy/cindy/pull/85';
      const urlB = 'https://github.com/makecindy/cindy/pull/86';
      const hookSchedule = schedule('with-hook', urlA, {
        manual: false,
        preRunHook: { command: 'node gate.mjs' },
        prTrigger: { url: urlA, change: 'any' },
      });
      const agentOnlySchedule = schedule('no-hook', urlA, {
        manual: true,
        preRunHook: undefined,
        prTrigger: { url: urlA, change: 'any' },
      });
      const runNow = vi.fn(async (_id: string) => null);
      const refreshSiblingOpenPrs = vi.fn(async () => {});
      let now = 1_700_000_000_000;
      const watch = new PrFollowWatch({
        listActive: async () => [hookSchedule, agentOnlySchedule],
        runNow,
        inflight: () => 0,
        autoRunAllowed: () => true,
        hasCapacity: (s) => Boolean(s?.preRunHook?.command?.trim()),
        refreshSiblingOpenPrs,
        siblingConflictDebounceMs: 45_000,
        now: () => now,
      });

      const qB = { provider: 'github' as const, owner: 'makecindy', repo: 'cindy', prNumber: 86 };
      watch.observe(Q, { ok: true, status: 'open', headSha: 'h1', mergeState: 'CLEAN', conflicts: false } as never);
      watch.observe(qB, { ok: true, status: 'open', headSha: 'h2', mergeState: 'CLEAN', conflicts: false } as never);
      await vi.advanceTimersByTimeAsync(0);

      now += 60_000;
      watch.observe(Q, { ok: true, status: 'merged', headSha: 'h1', mergeState: 'CLEAN', conflicts: false, metadata: { merged_at: new Date(now).toISOString() } } as never);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runNow).toHaveBeenCalledTimes(1);
      expect(runNow.mock.calls[0]?.[0]).toBe('with-hook');
      expect(refreshSiblingOpenPrs).not.toHaveBeenCalled();

      now += 10_000;
      watch.observe(qB, { ok: true, status: 'merged', headSha: 'h2', mergeState: 'CLEAN', conflicts: false, metadata: { merged_at: new Date(now).toISOString() } } as never);
      await vi.advanceTimersByTimeAsync(44_000);
      expect(refreshSiblingOpenPrs).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(refreshSiblingOpenPrs).toHaveBeenCalledTimes(1);
      expect(refreshSiblingOpenPrs).toHaveBeenCalledWith({
        owner: 'makecindy',
        repo: 'cindy',
        mergedNumber: 86,
      });
      watch.reset();
      refreshSiblingOpenPrs.mockClear();
      watch.observe(qB, { ok: true, status: 'merged', headSha: 'h2', mergeState: 'CLEAN', conflicts: false, metadata: { merged_at: new Date(now).toISOString() } } as never);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(refreshSiblingOpenPrs).toHaveBeenCalledExactlyOnceWith({ owner: 'makecindy', repo: 'cindy', mergedNumber: 86 });
      watch.reset();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PR/MR 403/429 bounded exponential backoff and recovery', () => {
  const gitlabMr = {
    provider: 'gitlab' as const,
    host: 'git.example.com',
    owner: 'group/sub',
    repo: 'project',
    prNumber: 17,
  };

  it('applies bounded exponential backoff to GitLab 403, isolates focus without auth error, and recovers immediately on manual refresh or auth change', async () => {
    let now = 1_000_000;
    let mode: '403' | '401' | 'ok' = '403';
    const invalidateGitlabTokenFailures = vi.fn();
    const fetchGitlab = vi.fn(async () => {
      if (mode === '403') throw Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 403 });
      if (mode === '401') throw Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 401 });
      return remote({ title: 'Recovered MR' });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: vi.fn(),
      readGitlabToken: async () => ({ ok: true, token: 'glpat_fixture' }),
      fetchGitlab,
      invalidateGitlabTokenFailures,
      now: () => now,
    });

    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchGitlab).toHaveBeenCalledTimes(1);

    now += 45_000;
    svc.invalidateGitlabAuthFailures();
    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    const [warmed] = await svc.getCachedOrWarmStatuses([gitlabMr]);
    expect(warmed?.warmed).toBeUndefined();
    expect(warmed?.status).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchGitlab).toHaveBeenCalledTimes(1);

    const expectedDelays = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000];
    let expectedCalls = 1;
    for (const delay of expectedDelays) {
      now = 1_000_000 + expectedDelays.slice(0, expectedCalls).reduce((a, b) => a + b, 0) - 1;
      await svc.getStatuses([gitlabMr]);
      expect(fetchGitlab).toHaveBeenCalledTimes(expectedCalls);

      now += 1;
      await svc.getStatuses([gitlabMr]);
      expectedCalls += 1;
      expect(fetchGitlab).toHaveBeenCalledTimes(expectedCalls);
    }

    const callsBeforeSteadyHour = fetchGitlab.mock.calls.length;
    for (let step = 0; step < 80; step += 1) {
      now += 45_000;
      await svc.getStatuses([gitlabMr]);
    }
    expect(fetchGitlab.mock.calls.length - callsBeforeSteadyHour).toBeLessThanOrEqual(2);

    mode = 'ok';
    expect((await svc.getStatuses([gitlabMr], { refresh: true, waitForFresh: true }))[0]).toMatchObject({
      ok: true,
      title: 'Recovered MR',
    });

    now += 120_000;
    mode = '403';
    expect((await svc.getStatuses([gitlabMr], { waitForFresh: true }))[0]).toMatchObject({
      ok: false,
      reason: 'fetch-failed',
    });
    const callsAfterSecond403 = fetchGitlab.mock.calls.length;
    now += 10_000;
    mode = 'ok';
    svc.invalidate();
    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({ ok: true, title: 'Recovered MR' });
    expect(fetchGitlab).toHaveBeenCalledTimes(callsAfterSecond403 + 1);

    now += 120_000;
    mode = '403';
    await svc.getStatuses([gitlabMr], { waitForFresh: true });
    mode = '401';
    const otherMr = { ...gitlabMr, prNumber: 18 };
    expect((await svc.getStatuses([otherMr]))[0]).toMatchObject({
      ok: false,
      reason: 'glab-not-logged-in',
      authExpired: true,
    });
    mode = 'ok';
    svc.invalidateGitlabAuthFailures();
    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({ ok: true, title: 'Recovered MR' });
  });

  it('distinguishes GitHub permission 403 from rate-limit 403/429 and honors server Retry-After without clearing permission backoff on focus', async () => {
    let now = 2_000_000;
    const invalidateGithubTokenCache = vi.fn();
    const fetchPr = vi.fn(async (_token: string, query: { prNumber: number }) => {
      if (query.prNumber === 101) {
        throw Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 });
      }
      if (query.prNumber === 102) {
        throw Object.assign(new Error('GITHUB_HTTP_429'), {
          status: 429,
          rateLimited: true,
          retryAfterMs: 120_000,
        });
      }
      return remote({ title: 'OK' });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      invalidateGithubTokenCache,
      fetchPr,
      now: () => now,
    });
    const permPr = { owner: 'makecindy', repo: 'cindy', prNumber: 101 };
    const ratePr = { owner: 'makecindy', repo: 'cindy', prNumber: 102 };

    await svc.getStatuses([permPr]);
    expect(fetchPr).toHaveBeenCalledTimes(1);
    now += 20_000;
    svc.invalidateGithubAuthFailures();
    expect(invalidateGithubTokenCache).not.toHaveBeenCalled();
    await svc.getStatuses([permPr]);
    expect(fetchPr).toHaveBeenCalledTimes(1);

    await svc.getStatuses([ratePr]);
    expect(fetchPr).toHaveBeenCalledTimes(2);
    now += 119_000;
    await svc.getStatuses([ratePr]);
    await svc.getStatuses([ratePr], { refresh: true, waitForFresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(2);
    now += 1_000;
    await svc.getStatuses([ratePr]);
    expect(fetchPr).toHaveBeenCalledTimes(3);
  });

  it('propagates rateLimited and retryAfterMs from GitHub transport and GitLab fetch helpers', async () => {
    let now = 5_000_000;
    const transport = new GithubReadTransport(
      async () =>
        new Response('{"message":"secondary rate limit"}', {
          status: 403,
          headers: { 'retry-after': '90' },
        }),
      () => now,
    );
    await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/1')).rejects.toMatchObject({
      message: 'GITHUB_HTTP_403',
      status: 403,
      rateLimited: true,
      retryAfterMs: 90_000,
    });
    await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/2')).rejects.toMatchObject({
      code: 'GITHUB_RATE_LIMITED',
      retryAfterMs: 90_000,
    });

    await expect(
      fetchGitlabMrStatus(
        'glpat_fixture',
        gitlabMr,
        async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '75' } }),
      ),
    ).rejects.toMatchObject({
      status: 429,
      rateLimited: true,
      retryAfterMs: 75_000,
    });

    let captured403: unknown;
    try {
      await fetchGitlabMrStatus(
        'glpat_fixture',
        gitlabMr,
        async () =>
          new Response('Forbidden', {
            status: 403,
            headers: {
              'ratelimit-limit': '2000',
              'ratelimit-remaining': '1999',
              'ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
            },
          }),
      );
    } catch (err) {
      captured403 = err;
    }
    expect(captured403).toMatchObject({ status: 403 });
    expect((captured403 as { rateLimited?: unknown }).rateLimited).toBeUndefined();
    expect((captured403 as { retryAfterMs?: unknown }).retryAfterMs).toBeUndefined();
  });

  it('keeps GitLab 403 with healthy RateLimit-* headers on permission backoff and escalates rate-limit 429 up to 5m cap', async () => {
    let now = 7_000_000;
    const futureReset = String(Math.floor(Date.now() / 1000) + 60);
    let allow403Mr = false;
    const fetchGitlab = vi.fn(async (_token: string, query: { prNumber: number }) => {
      if (query.prNumber === 17 && !allow403Mr) {
        return fetchGitlabMrStatus(
          'glpat_fixture',
          gitlabMr,
          async () =>
            new Response('Forbidden', {
              status: 403,
              headers: {
                'ratelimit-limit': '2000',
                'ratelimit-remaining': '1999',
                'ratelimit-reset': futureReset,
              },
            }),
        );
      }
      if (query.prNumber === 429) {
        throw Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 429, rateLimited: true });
      }
      return remote({ title: 'Permitted MR' });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: vi.fn(),
      readGitlabToken: async () => ({ ok: true, token: 'glpat_fixture' }),
      fetchGitlab,
      now: () => now,
    });

    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    now += 45_000;
    await svc.getStatuses([gitlabMr]);
    expect(fetchGitlab).toHaveBeenCalledTimes(1);
    allow403Mr = true;
    expect((await svc.getStatuses([gitlabMr], { refresh: true, waitForFresh: true }))[0]).toMatchObject({
      ok: true,
      title: 'Permitted MR',
    });

    const rateMr = { ...gitlabMr, prNumber: 429 };
    const startRateNow = now;
    const callsBeforeRate = fetchGitlab.mock.calls.length;
    await svc.getStatuses([rateMr]);
    expect(fetchGitlab).toHaveBeenCalledTimes(callsBeforeRate + 1);
    const rateDelays = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000];
    let elapsed = 0;
    let rateCalls = 1;
    for (const delay of rateDelays) {
      elapsed += delay;
      now = startRateNow + elapsed - 1;
      await svc.getStatuses([rateMr]);
      expect(fetchGitlab).toHaveBeenCalledTimes(callsBeforeRate + rateCalls);
      now = startRateNow + elapsed;
      await svc.getStatuses([rateMr]);
      rateCalls += 1;
      expect(fetchGitlab).toHaveBeenCalledTimes(callsBeforeRate + rateCalls);
    }
  });

  it('prevents late-arriving 401 and SAML SSO responses from poisoning tokens or flags after invalidate or auth reset', async () => {
    let now = 8_000_000;
    let rejectGitlab401!: (err: unknown) => void;
    let rejectGithubSso!: (err: unknown) => void;
    const rejectGitlabToken = vi.fn();
    const invalidateGithubTokenCache = vi.fn();
    let gitlabCalls = 0;
    let githubCalls = 0;
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      invalidateGithubTokenCache,
      readGitlabToken: async () => ({ ok: true, token: 'glpat_new' }),
      rejectGitlabToken,
      fetchGitlab: async () => {
        gitlabCalls += 1;
        if (gitlabCalls === 1) {
          return new Promise<PrRemoteState>((_resolve, reject) => {
            rejectGitlab401 = reject;
          });
        }
        return remote({ title: 'New GitLab token works' });
      },
      fetchPr: async (_token, q) => {
        githubCalls += 1;
        if (githubCalls === 1 && q.prNumber === 301) {
          return new Promise<PrRemoteState>((_resolve, reject) => {
            rejectGithubSso = reject;
          });
        }
        throw Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 });
      },
      now: () => now,
    });

    const staleGitlab = svc.getStatuses([gitlabMr]);
    const pr301 = { owner: 'makecindy', repo: 'cindy', prNumber: 301 };
    const staleGithub = svc.getStatuses([pr301]);
    await vi.waitFor(() => {
      expect(gitlabCalls).toBe(1);
      expect(githubCalls).toBe(1);
    });

    svc.invalidate();

    rejectGitlab401(Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 401 }));
    rejectGithubSso(
      Object.assign(new Error('GITHUB_SAML_SSO_REQUIRED'), {
        status: 403,
        code: 'GITHUB_SAML_SSO_REQUIRED',
      }),
    );
    await Promise.all([staleGitlab, staleGithub]);

    expect(rejectGitlabToken).not.toHaveBeenCalled();
    expect(invalidateGithubTokenCache).not.toHaveBeenCalled();

    const pr302 = { owner: 'makecindy', repo: 'cindy', prNumber: 302 };
    await svc.getStatuses([pr302]);
    const callsAfterPerm403 = githubCalls;
    svc.invalidateGithubAuthFailures();
    expect(invalidateGithubTokenCache).not.toHaveBeenCalled();
    now += 10_000;
    await svc.getStatuses([pr302]);
    expect(githubCalls).toBe(callsAfterPerm403);
    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({
      ok: true,
      title: 'New GitLab token works',
    });
  });

  it('respects active backoff on background refreshes while still allowing explicit manual refresh and bypassing fresh cache when healthy', async () => {
    let now = 3_000_000;
    let fail403 = false;
    let version = 1;
    const fetchPr = vi.fn(async () => {
      if (fail403) throw Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 });
      return remote({ title: `v${version}` });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      cacheTtlMs: 60_000,
      staleTtlMs: 600_000,
      now: () => now,
    });

    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, title: 'v1' });
    version = 2;
    expect(
      (await svc.getStatuses([Q], { waitForFresh: true, refresh: true, respectBackoff: true }))[0],
    ).toMatchObject({ ok: true, title: 'v2' });
    expect(fetchPr).toHaveBeenCalledTimes(2);

    now += 70_000;
    fail403 = true;
    expect((await svc.getStatuses([Q], { waitForFresh: true }))[0]).toMatchObject({
      ok: false,
      reason: 'fetch-failed',
    });
    expect(fetchPr).toHaveBeenCalledTimes(3);

    now += 10_000;
    expect(
      (await svc.getStatuses([Q], { waitForFresh: true, refresh: true, respectBackoff: true }))[0],
    ).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchPr).toHaveBeenCalledTimes(3);

    const url = 'https://github.com/makecindy/cindy/pull/85';
    const notify = vi.fn();
    await expect(
      refreshGithubPrEvents(
        svc,
        { notify, observedSignature: () => undefined },
        [url],
        () => true,
        { reason: 'overflow', notify: [url] },
      ),
    ).resolves.toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(fetchPr).toHaveBeenCalledTimes(3);

    fail403 = false;
    version = 3;
    expect((await svc.getStatuses([Q], { waitForFresh: true, refresh: true }))[0]).toMatchObject({
      ok: true,
      title: 'v3',
    });
    expect(fetchPr).toHaveBeenCalledTimes(4);
  });

  it('prevents a late-arriving 403 from re-lighting backoff after an auth reset and newer success', async () => {
    let now = 4_000_000;
    let rejectSlow!: (err: unknown) => void;
    let loggedIn = false;
    let call = 0;
    const fetchGitlab = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Promise<PrRemoteState>((_resolve, reject) => {
          rejectSlow = reject;
        });
      }
      return remote({ title: 'Fresh after auth reset' });
    });
    const otherMr = { ...gitlabMr, prNumber: 19 };
    const authFailSvc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: vi.fn(),
      readGitlabToken: async () =>
        loggedIn
          ? { ok: true, token: 'glpat_fixture' }
          : { ok: false, reason: 'glab-not-logged-in', authExpired: true },
      fetchGitlab,
      now: () => now,
    });
    expect((await authFailSvc.getStatuses([otherMr]))[0]).toMatchObject({
      ok: false,
      reason: 'glab-not-logged-in',
    });

    loggedIn = true;
    const slowPromise = authFailSvc.getStatuses([gitlabMr]);
    await vi.waitFor(() => expect(fetchGitlab).toHaveBeenCalledTimes(1));

    authFailSvc.invalidateGitlabAuthFailures();
    const freshResult = await authFailSvc.getStatuses([gitlabMr]);
    expect(freshResult[0]).toMatchObject({ ok: true, title: 'Fresh after auth reset' });
    expect(fetchGitlab).toHaveBeenCalledTimes(2);

    rejectSlow(Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 403 }));
    expect((await slowPromise)[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });

    now += 120_000;
    const afterExpiry = await authFailSvc.getStatuses([gitlabMr], { waitForFresh: true });
    expect(afterExpiry[0]).toMatchObject({ ok: true, title: 'Fresh after auth reset' });
    expect(fetchGitlab).toHaveBeenCalledTimes(3);
  });

  it('applies exponential 403 backoff and late-rejection fencing on the batched GitHub path', async () => {
    let now = 6_000_000;
    const prA = { owner: 'makecindy', repo: 'cindy', prNumber: 201 };
    const prB = { owner: 'makecindy', repo: 'cindy', prNumber: 202 };
    let rejectSlowBatch!: (err: unknown) => void;
    let batchCall = 0;
    const fetchPrBatch = vi.fn(async (_token: string, queries: readonly { prNumber: number }[]) => {
      batchCall += 1;
      if (batchCall <= 2) {
        return queries.map((q) =>
          q.prNumber === 201
            ? { ok: false as const, error: Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 }) }
            : { ok: true as const, remote: remote({ title: `PR ${q.prNumber}` }) },
        );
      }
      if (batchCall === 3) {
        return new Promise<
          ReadonlyArray<{ ok: true; remote: PrRemoteState } | { ok: false; error: unknown }>
        >((_resolve, reject) => {
          rejectSlowBatch = reject;
        });
      }
      return queries.map((q) => ({ ok: true as const, remote: remote({ title: `Fresh ${q.prNumber}` }) }));
    });
    const fetchPr = vi.fn(async (_token: string, q: { prNumber: number }) =>
      q.prNumber === 201
        ? (() => {
            throw Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 });
          })()
        : remote({ title: `Single ${q.prNumber}` }),
    );
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      fetchPrBatch,
      cacheTtlMs: 30_000,
      staleTtlMs: 0,
      now: () => now,
    });

    const first = await svc.getStatuses([prA, prB]);
    expect(first[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(first[1]).toMatchObject({ ok: true, title: 'PR 202' });
    expect(fetchPrBatch).toHaveBeenCalledTimes(1);

    now += 40_000;
    const duringFirstBackoff = await svc.getStatuses([prA, prB]);
    expect(duringFirstBackoff[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(duringFirstBackoff[1]).toMatchObject({ ok: true, title: 'Single 202' });
    expect(fetchPrBatch).toHaveBeenCalledTimes(1);
    expect(fetchPr).toHaveBeenCalledTimes(1);

    now += 30_000;
    const secondProbe = await svc.getStatuses([prA, prB]);
    expect(secondProbe[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchPrBatch).toHaveBeenCalledTimes(2);

    now += 119_000;
    await svc.getStatuses([prA]);
    expect(fetchPr).toHaveBeenCalledTimes(1);

    now += 1_000;
    const ssoPr = { owner: 'makecindy', repo: 'cindy', prNumber: 203 };
    fetchPr.mockRejectedValueOnce(
      Object.assign(new Error('GITHUB_SAML_SSO_REQUIRED'), { status: 403, code: 'GITHUB_SAML_SSO_REQUIRED' }),
    );
    expect((await svc.getStatuses([ssoPr]))[0]).toMatchObject({ ok: false, reason: 'gh-sso-required' });

    const slowBatch = svc.getStatuses([prA, prB]);
    await vi.waitFor(() => expect(fetchPrBatch).toHaveBeenCalledTimes(3));
    svc.invalidateGithubAuthFailures();

    const freshBatch = await svc.getStatuses([prA, prB]);
    expect(freshBatch[0]).toMatchObject({ ok: true, title: 'Fresh 201' });
    expect(freshBatch[1]).toMatchObject({ ok: true, title: 'Fresh 202' });
    expect(fetchPrBatch).toHaveBeenCalledTimes(4);

    rejectSlowBatch(Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 }));
    await slowBatch;

    now += 40_000;
    const afterExpiry = await svc.getStatuses([prA, prB]);
    expect(afterExpiry[0]).toMatchObject({ ok: true, title: 'Fresh 201' });
    expect(fetchPrBatch).toHaveBeenCalledTimes(5);
  });

  it('does not let a late headerless 429 shorten an active Retry-After serverUntil or double-count attempts', async () => {
    let now = 9_000_000;
    let rejectStale429!: (err: unknown) => void;
    let mr17Calls = 0;
    const otherMr = { ...gitlabMr, prNumber: 22 };
    const fetchGitlab = vi.fn(async (_token: string, query: { prNumber: number }) => {
      if (query.prNumber === 22) {
        throw Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 401 });
      }
      mr17Calls += 1;
      if (mr17Calls === 1) {
        return new Promise<PrRemoteState>((_resolve, reject) => {
          rejectStale429 = reject;
        });
      }
      if (mr17Calls === 2) {
        throw Object.assign(new Error('GITLAB_QUERY_FAILED'), {
          status: 429,
          rateLimited: true,
          retryAfterMs: 600_000,
        });
      }
      return remote({ title: 'After Retry-After' });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr: vi.fn(),
      readGitlabToken: async () => ({ ok: true, token: 'glpat_fixture' }),
      fetchGitlab,
      now: () => now,
    });

    const staleReq = svc.getStatuses([gitlabMr]);
    await vi.waitFor(() => expect(mr17Calls).toBe(1));

    await svc.getStatuses([otherMr]);
    svc.invalidateGitlabAuthFailures();

    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({
      ok: false,
      reason: 'fetch-failed',
    });
    expect(mr17Calls).toBe(2);

    rejectStale429(Object.assign(new Error('GITLAB_QUERY_FAILED'), { status: 429, rateLimited: true }));
    expect((await staleReq)[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });

    now += 599_000;
    await svc.getStatuses([gitlabMr]);
    await svc.getStatuses([gitlabMr], { refresh: true, waitForFresh: true });
    expect(mr17Calls).toBe(2);

    now += 1_000;
    expect((await svc.getStatuses([gitlabMr]))[0]).toMatchObject({
      ok: true,
      title: 'After Retry-After',
    });
    expect(mr17Calls).toBe(3);
  });

  it('isolates permission-backed-off PRs in refreshGithubPrEvents across batches while preserving transient failure propagation', async () => {
    let now = 10_000_000;
    let transientMode = false;
    const fetchedPrs: number[] = [];
    const fetchPr = vi.fn(async (_token: string, query: { prNumber: number }) => {
      fetchedPrs.push(query.prNumber);
      if (query.prNumber === 1) {
        if (transientMode) throw new Error('offline');
        throw Object.assign(new Error('GITHUB_HTTP_403'), { status: 403 });
      }
      return remote({ title: `PR ${query.prNumber}`, head_sha: `sha-${query.prNumber}` });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      fetchPr,
      now: () => now,
    });

    const pr1 = { owner: 'makecindy', repo: 'cindy', prNumber: 1 };
    expect((await svc.getStatuses([pr1]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    fetchedPrs.length = 0;

    const urls = Array.from({ length: 10 }, (_, i) => `https://github.com/makecindy/cindy/pull/${i + 1}`);
    const notified: string[] = [];
    await expect(
      refreshGithubPrEvents(
        svc,
        {
          notify: async (url) => {
            notified.push(url);
          },
          observedSignature: () => undefined,
        },
        urls,
        () => true,
        { reason: 'overflow', notify: urls },
      ),
    ).resolves.toBeUndefined();

    expect(fetchedPrs).not.toContain(1);
    expect(fetchedPrs).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(notified).toEqual(urls.slice(1));

    now += 70_000;
    svc.invalidate();
    transientMode = true;
    fetchedPrs.length = 0;
    notified.length = 0;
    await expect(
      refreshGithubPrEvents(
        svc,
        {
          notify: async (url) => {
            notified.push(url);
          },
          observedSignature: () => undefined,
        },
        urls,
        () => true,
        { reason: 'overflow', notify: urls },
      ),
    ).rejects.toThrow('PR_VERIFICATION_FAILED');
    expect(notified).toEqual(urls.slice(1));
  });

  it('backs off rate-limited GitLab GraphQL sub-requests while preserving usable REST status', async () => {
    let now = 11_000_000;
    let graphqlCalls = 0;
    let restCalls = 0;
    let graphqlRateLimited = true;
    const mr = { ...gitlabMr, prNumber: 77 };
    const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/graphql')) {
        graphqlCalls += 1;
        if (graphqlRateLimited) {
          return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } });
        }
        return Response.json({
          data: {
            project: {
              mergeRequest: {
                state: 'opened',
                draft: false,
                title: 'Split MR',
                sourceBranch: 'feat/split',
                diffHeadSha: 'head-77',
                resolvableDiscussionsCount: 2,
                resolvedDiscussionsCount: 1,
                headPipeline: null,
              },
            },
          },
        });
      }
      restCalls += 1;
      return Response.json({
        iid: 77,
        title: 'Split MR',
        state: 'opened',
        source_branch: 'feat/split',
        sha: 'head-77',
      });
    });

    const first = await fetchGitlabMrStatus('glpat_split_test', mr, fetchImpl, 'PRIVATE-TOKEN', {
      now: () => now,
    });
    expect(first).toMatchObject({ state: 'open', title: 'Split MR', checks: null, unresolved_count: null });
    expect(restCalls).toBe(1);
    expect(graphqlCalls).toBe(1);

    now += 60_000;
    const duringBackoff = await fetchGitlabMrStatus('glpat_split_test', mr, fetchImpl, 'PRIVATE-TOKEN', {
      now: () => now,
    });
    expect(duringBackoff).toMatchObject({ state: 'open', title: 'Split MR', checks: null });
    expect(restCalls).toBe(2);
    expect(graphqlCalls).toBe(1);

    now += 60_000;
    graphqlRateLimited = false;
    const afterBackoff = await fetchGitlabMrStatus('glpat_split_test', mr, fetchImpl, 'PRIVATE-TOKEN', {
      now: () => now,
    });
    expect(afterBackoff).toMatchObject({
      state: 'open',
      title: 'Split MR',
      unresolved_count: 1,
      checks: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
    });
    expect(restCalls).toBe(3);
    expect(graphqlCalls).toBe(2);
  });

  it('caps excessive server Retry-After in GithubReadTransport to the 1-hour ceiling', async () => {
    let now = 12_000_000;
    let calls = 0;
    const transport = new GithubReadTransport(
      async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '86400' } });
        }
        return Response.json({ ok: true });
      },
      () => now,
    );

    await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/1')).rejects.toMatchObject({
      message: 'GITHUB_HTTP_429',
      status: 429,
      rateLimited: true,
      retryAfterMs: 3_600_000,
    });
    now += 3_599_000;
    await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/2')).rejects.toMatchObject({
      code: 'GITHUB_RATE_LIMITED',
    });
    now += 1_000;
    await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/2')).resolves.toEqual({ ok: true });
  });
});
