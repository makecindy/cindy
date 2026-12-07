import { createGlabCliTokenSource, readGitlabStatusToken } from '../git-context/glabCliTokenSource';
import { fetchGitlabMr, fetchGitlabMrStatus } from '../git-context/gitlabPrSummary';
import { normalizePrTrigger } from '@cindy/maker-scheduler/pr-trigger';
import { remotePrStatuses } from '@cindy/maker-shared';
/**
 * git-context/prStatusService 单测 — 状态映射、TTL 缓存、in-flight 去重、
 * gh 缺失/未登录降级(不缓存,远端归一 no-token)、404/网络错误映射。依赖全注入,零网络零 Electron。
 */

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
import { createRepoAccountResolver } from '../git-context/repoAccountResolver';
import {
  PR_GRAPHQL_BATCH_MAX,
  fetchPrRemoteBatchWithFallback,
  fetchPrRemoteGraphql,
  fetchPrRemoteWithFallback,
  fetchPrSummary,
  summarizeChecks,
} from '../git-context/prSummary';
import { PrFollowWatch, prStatusSignature } from '../git-context/prFollowWatch';
import { GithubReadTransport } from '../git-context/githubReadTransport';
import { PR_FOLLOW_END_GRACE_MS } from '../scheduler-host/prFollowEnd';
import { admitTaskAction, assertTaskActionCurrent } from '../maker-ipc/taskActionAuthorization';
import { followedGithubPrs } from '../scheduler-host/webhook/github';
import { cachedGithubPrHeads, refreshGithubPrEvents } from '../git-context/githubPrEvents';
import type { GithubClient } from '@cindy/github-client';

const Q = { owner: 'makecindy', repo: 'cindy', prNumber: 85 };
const TOKEN_OK = async (): Promise<GhCliTokenReadResult> => ({ ok: true, token: 'ghp_x' });

// Real shared status cache/event reader, synthetic clock and network. Verify request
// counts and current facts, not implementation strings: healthy vs failed delivery,
// explicit refresh, account switching and an overflow larger than the API batch cap.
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
    expect(fetchPr).toHaveBeenCalledTimes(3); // only the uncovered PR polls
    now = 180_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(3);
    now = 300_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(4); // bounded read even on a quiet socket
    now = 390_000;
    healthy = false;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(5); // original 60s TTL, no extended stale window
    healthy = true;
    await svc.getStatuses([Q], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(6); // user/event force refresh bypasses TTL
  });

  // Unit: one review changes the summary and supplies an explicit doorbell. The real
  // observer and event reader must produce one run, not a deferred duplicate at 60s.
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
    expect(fetchPr).toHaveBeenCalledTimes(12); // head lookup never polls
    notify.mockClear();
    await refreshGithubPrEvents(svc, { notify, observedSignature: () => undefined }, [urls[0]!], () => current, { reason: 'event', notify: [] });
    expect(notify).not.toHaveBeenCalled(); // unchanged CI does not force the gate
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

// Production summary + cache entry points. New counts must cover both GitHub APIs,
// truncated and unavailable results, absent from the prior four-state tests.
// Minimal inputs are one failed commit status and an incomplete thread page (unit).
describe('PR summary', () => {
  it('counts current rollup check runs and commit statuses once, without passing skipped checks', () => {
    expect(summarizeChecks({ totalCount: 5,
      checkRunCountsByState: [{ state: 'SUCCESS', count: 2 }, { state: 'SKIPPED', count: 1 }, { state: 'IN_PROGRESS', count: 1 }],
      statusContextCountsByState: [{ state: 'FAILURE', count: 1 }],
    })).toEqual({ total: 5, passed: 2, skipped: 1, pending: 1, failed: 1 });
    expect(summarizeChecks({ totalCount: 1, checkRunCountsByState: null, statusContextCountsByState: [] })).toBeNull();
    expect(summarizeChecks({ totalCount: 1, checkRunCountsByState: [{ state: 'FUTURE_STATE', count: 1 }], statusContextCountsByState: [] })).toBeNull();
  });

  // Bug: #8476's head reported failed=1 because a concurrency-cancelled duplicate of a job that
  // later passed stayed in GitHub's rollup counts; AI tools and automation read it as a CI failure.
  // Minimal input: the same workflow job cancelled, then rerun successfully (unit). Workflow display
  // names are not unique, so a same-named job of another workflow (or one without an id) stays separate;
  // same-named jobs of one execution (one check suite, e.g. fixed-name matrix shards) all count.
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

  it('keeps one GraphQL request and reports truncated reviews as unknown', async () => {
    // The PR card's live strip also needs merge readiness; it rides on the same request.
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

  // Protocol (git-context:pr-status / mr-status answer): status chips never read `metadata`
  // (PR body, author/reviewer objects). Logs showed ~11 KB per answer over device-link, the
  // second-largest result stream. The channel answer drops it; the service result keeps it for
  // the main-process GitHub read tools (get_pr_changes).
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

  // 过期但未超 stale 窗:立即用旧值回答,后台复核一次;下一次查询拿到新值。
  // 修复前每 60s 过期都让一次 ~1.2s 的 GitHub 往返挡在侧栏 / 手机的状态查询前面。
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
    // Stale answer returns without waiting for the slow revalidation.
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    await vi.waitFor(() => expect(fetchPr).toHaveBeenCalledTimes(2));
    // A second stale read joins the same in-flight revalidation.
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(2);
    resolveFetch(remote({ draft: true }));
    await vi.waitFor(async () => expect((await svc.getStatuses([Q]))[0]).toMatchObject({ status: 'draft' }));
    // Beyond the stale window the read waits for GitHub again.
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
    // readToken 是 async,等微任务推进到 fetchPr 真正被调用后再放行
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
    // 网络恢复后,无需等 TTL,下一次查询直接成功
    failing = false;
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });

  // 回归依据：无效/缺权限凭证返回 403 时无退避会导致 20 小时内数千次重复 403 请求风暴。
  // 覆盖缺口：原单测仅覆盖瞬时网络错不缓存，未覆盖 403 短退避窗、stale 保护及 invalidate/refresh 穿透。
  // 最小失败输入：连续两次 getStatuses 命中 403，第二次在退避窗内仍重新打 fetchPr（tier: unit）。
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
    // 退避窗内普通查询与 getCachedOrWarmStatuses 均不再重复打远端
    now += 10_000;
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    const warmed = await svc.getCachedOrWarmStatuses([Q]);
    expect(warmed[0].warmed).toBeUndefined();
    expect(warmed[0].status).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchPr).toHaveBeenCalledTimes(1);

    // 显式 refresh 立即穿透退避窗
    should403 = false;
    expect((await svc.getStatuses([Q], { refresh: true }))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(2);

    // 已有缓存进入 stale 后后台复核遇 403：保留原 stale 值，退避窗内不再触发后台复核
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

    // invalidate（切换凭证/重新登录）立即清退避窗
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

  it('换账号没查成时不把这次 404 缓存成 not-found', async () => {
    // 预检/账号列表没给出结论(限流、钥匙串读不到)时,不能把「PR 不存在」钉进缓存:
    // 那会让本机另一个能读的账号在 60 秒内都看不到这条 PR。
    const fetchPr = vi.fn(async () => {
      throw Object.assign(new Error('nf'), { status: 404 });
    });
    const svc = new PrStatusService({
      readToken: TOKEN_OK,
      recoverToken: async () => ({ ok: false, reason: 'unknown' }),
      fetchPr,
    });
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    // 不缓存:下一次查询立即重新探测。
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(fetchPr).toHaveBeenCalledTimes(2);
  });

  it('账号列表先超时后成功时,第二次查询能换到能读的账号', async () => {
    // issue #12854 的验收口径:预检拒绝活跃账号 A、第一次列账号只拿到不完整结果(B 超时),
    // 第二次列账号成功且 B 能读这条 PR。两次普通 getStatuses 之间不强刷、不推进时钟:
    // 第一次必须是 fetch-failed(不能把 404 缓存成 not-found),第二次要真的换成 B。
    const listLogins = vi.fn()
      .mockResolvedValueOnce({ logins: [], complete: false })
      .mockResolvedValue({ logins: ['work'], complete: true });
    const resolver = createRepoAccountResolver({
      readToken: TOKEN_OK,
      listLogins,
      readTokenForLogin: async (login: string) => (login === 'work' ? 'work-token' : null),
      repoAccess: async (token: string) => token === 'work-token',
    });
    const fetchPr = vi.fn(async (token: string) => {
      if (token !== 'work-token') throw Object.assign(new Error('nf'), { status: 404 });
      return remote({});
    });
    const svc = new PrStatusService({
      readToken: resolver.tokenFor,
      recoverToken: resolver.recover,
      fetchPr,
    });

    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(listLogins).toHaveBeenCalledTimes(2);
    expect(fetchPr.mock.calls.map(([token]) => token)).toEqual(['ghp_x', 'ghp_x', 'work-token']);
  });

  it('活跃账号 404 时换本机另一个账号再读,读不到仍是 not-found', async () => {
    // 私有仓库对没权限的账号回 404;同机另一个 gh 账号能看到它。
    const fetchPr = vi.fn(async (token: string) => {
      if (token !== 'work-token') throw Object.assign(new Error('nf'), { status: 404 });
      return remote({});
    });
    const recoverToken = vi.fn(async () => ({ ok: true as const, token: 'work-token' }));
    const svc = new PrStatusService({ readToken: TOKEN_OK, recoverToken, fetchPr });
    expect((await svc.getStatuses([Q]))[0]).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr.mock.calls.map(([token]) => token)).toEqual(['ghp_x', 'work-token']);

    const none = new PrStatusService({
      readToken: TOKEN_OK,
      recoverToken: async () => null,
      fetchPr: async () => {
        throw Object.assign(new Error('nf'), { status: 404 });
      },
    });
    expect((await none.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'not-found' });

    // 403/限流不换账号:凭证与配额问题不能靠换身份掩盖。
    const recover403 = vi.fn(async () => ({ ok: true as const, token: 'work-token' }));
    const blocked = new PrStatusService({
      readToken: TOKEN_OK,
      recoverToken: recover403,
      fetchPr: async () => {
        throw Object.assign(new Error('rate'), { status: 403 });
      },
    });
    expect((await blocked.getStatuses([Q]))[0]).toMatchObject({ ok: false, reason: 'fetch-failed' });
    expect(recover403).not.toHaveBeenCalled();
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

// Unit: REST mergeable already reaches metadata, but a passing CI summary hid conflicts.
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

// Unit: production MR fetch + shared status service, not a copied mapper.
// GitHub fixtures cannot detect GitLab pipeline selection/paging or credentials crossing hosts.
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

  // The title bar should remain usable on self-managed instances with an older GraphQL schema.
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
  // Unit regression for #12168: an unresponsive optional endpoint withheld a valid MR badge on mobile.
  // The schema-error case above returns immediately and cannot catch a blocked supplement.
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
  // Unit: use the same GraphQL response; omitted fields from older hosts remain unknown.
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
  // Unit regression: the focus handler used full invalidation, discarding successful
  // GitHub/GitLab caches and in-flight reads. Existing auth tests never crossed a
  // window focus. One cached PR, one pending PR and two MR hosts expose the loss.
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
  // Unit regression: transport failures must not claim an old host, or retry MRs as PRs.
  // The existing legacy-host test only exercised CHANNEL_NOT_ALLOWED.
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

// Rule (Dash, 2026-11-06): a PR follow-up should react when the title-bar refresh already saw the
// PR change, instead of waiting for its next cron look; no test covered status → schedule.
// Production entry: PrStatusService.getStatuses feeding the real PrFollowWatch (unit, fake clock).
// Minimal inputs: one head change, a schedule for #8 next to one for #85, one in flight.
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

  // Unit regression: a PR event delivered from an expired tool context used to pass
  // its pre-check but fail the session send. Ordinary tests run without a caller.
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

  // Review (Greptile P1 on #9022): run-now skips the scheduler's concurrency cap, so a burst of PR
  // changes could start more agents than maxConcurrentRuns. Minimal input: one change while no slot is
  // free, then a later refresh once a slot opens (unit).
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

  // 2026-11-24: a specific GitLab MR is a prTrigger followed by timed status reads. It must never be
  // sent to the GitHub App subscription, and a verified merge observed by the shared reader runs it.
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

  // #11309: a failed timed check can advance lastFiredAt without handling the merge.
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

  // #14157 review: a cached merge may retire an old follower, but a routine
  // created after that merge must still receive later notifications (unit).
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

  // #12168: consecutive REST reads of the same head can have a missing GraphQL
  // summary. Losing and regaining detail must not dispatch an otherwise idle task.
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

  // Restart the watcher between reads; only the successful run's dispatch facts survive.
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
    await restart(2, 1); // failed or interrupted execution: the receipt does not advance
    last = await restart(2, 1);
    await restart(2, 1);
    expect(runNow).toHaveBeenCalledTimes(3);
    last = await restart(2, 1, 2); // another failed pipeline on the same commit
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

  // Review (Codex P2 on #9022): a passive instance shares data with another one that owns automatic runs.
  it('never starts runs on a passive scheduler instance', async () => {
    const { look, runNow, autoRunAllowed } = setup();
    autoRunAllowed.mockReturnValue(false);
    await look(10);
    await look(100_000, 'b2');
    expect(runNow).not.toHaveBeenCalled();
  });

  // App comments can be new without changing the PR summary. Queued wakeups retain owner guards.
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

  // Explicit PR pre-run checks keep their existing event wakeup. Busy peers must
  // recover without another GitHub read, and must not rerun siblings that already handled the bell.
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

  // PR 11309, unit: the bound runner can discover a busy session after admission.
  // A successful status sample with the same signature would never wake the task again.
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

  // PR #9378 security review: a PR URL in an ordinary script is not event consent.
  // Unit: subscription discovery + real comment/status wakeups, including deferred work;
  // the previous script-only happy path did not distinguish consent from incidental URLs.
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

      // Removing a genuine follower's gate while it waits must also revoke its wakeup.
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

  // 测试价值
  // - 生产入口与可观察结果：refreshGithubPrEvents + PrStatusService + PrFollowWatch 在连续 overflow 批次与忙顺延下的触发次数与参数。
  // - 规则依据：docs/product-rules/github-status-and-associations.md（omitted > 0 补查找回评论变化）与 docs/dev-rules/server-channel-review.md（无关仓库高频 CI 溢出不得每分钟拉起全部跟进任务）。
  // - 现有覆盖缺口：既有 overflow 用例仅验证单次调用，未覆盖同一 updated_at 连续溢出静默、评论推进 updated_at 立即补查，以及旧式无 prTrigger 跟进任务的 runner 顺延保留。
  // - 最小失败输入：同一 PR 连续三次 overflow（第二次无变化、第三次仅 updated_at 推进）+ 首次执行返回 deferred。
  // - tier：unit（fake timers，纯内存替身）。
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
      // First overflow without prior baseline reconciles once; runner defers, and legacy task retains the retry.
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

      // Subsequent overflow batches from busy sibling repos with identical summary + updated_at stay quiet.
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(2);

      // A new issue comment during overflow advances updated_at without changing status counts -> wakes immediately.
      updatedAt = '2026-11-25T02:05:00Z';
      await vi.advanceTimersByTimeAsync(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      expect(runNow).toHaveBeenCalledTimes(3);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 Scheduler + executePreRunHook(stdin trigger 管道) + PrStatusService + PrFollowWatch + refreshGithubPrEvents 全链路下，验证 waiting(human) 长期无事件退避、显式评论即时唤醒、updated_at 缺失节流兜底以及 overflow 丢评论的双重恢复（updated_at 推进即时补查 + 定时 probe 兜底）。
  // - 规则依据：docs/product-rules/github-status-and-associations.md 与 docs/dev-rules/server-channel-review.md。
  // - 现有覆盖缺口：既有测试用 mock runNow 替身，未打通真实 preRunHook 子进程 stdin trigger 与 gate 状态机的退避/唤醒闭环，也未覆盖 updated_at 缺失与同秒漏更新的 probe 兜底。
  // - 最小失败输入：waiting(human) 基线后经历 25 分钟定时 tick + 无关 overflow、显式评论、缺失 updated_at 的连续 overflow 及丢事件的评论更新。
  // - tier：unit（临时目录真实门禁脚本 + FakeClock）。
  it('verifies waiting(human) backoff, instant explicit-comment wakeup, missing-updated_at fallback, and overflow dropped-comment recovery through real executePreRunHook', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pr-gate-e2e-'));
    const stateFile = path.join(tmpDir, 'gate-state.json');
    const worldFile = path.join(tmpDir, 'pr-world.json');
    const gateScript = path.join(tmpDir, 'pr-heartbeat-gate.mjs');
    const url = 'https://github.com/makecindy/cindy/pull/85';

    // Mirrors official pr-heartbeat-gate.mjs + follow-pacing.mjs contract:
    // reads stdin JSON { trigger }, enforces 30m waiting(human) pace unless triggered,
    // runs cheap remarks probe when due, and passes (exit 0) only on new remarks.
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
        runNow: (id, trigger) => {
          const p = scheduler.runNow(id, { deferToCaller: true, trigger });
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

      // Initial reconnect baseline (mirrors ScheduleWebhookRemote.recoverGithubPrs on welcome):
      // establishes waiting(human) state (agentWakeups = 1) and anchors updated_at.
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'reconnect', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(1);
      expect(readWorld()).toMatchObject({ notDueSkips: 0, probes: 0, triggeredReads: 1 });

      // (1) Long-term no events in waiting(human): across +10m and +20m timed ticks AND repeated
      // unrelated overflow batches, 0 probes/snapshots and 0 agent wakeups occur!
      for (const stepMinutes of [10, 10]) {
        clock.advance(2 * 60_000);
        await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
        await flushWatchRun();
        clock.advance((stepMinutes - 2) * 60_000);
        await scheduler.tick();
      }
      expect(agentWakeups).toBe(1);
      expect(readWorld()).toMatchObject({ notDueSkips: 2, probes: 0, triggeredReads: 1 });

      // (2) Explicit new comment mid-backoff (+22m): bypasses waiting(human) immediately via stdin trigger,
      // wakes agent once, and merges/resets the 5m timer so +25m does not duplicate-fire!
      clock.advance(2 * 60_000);
      writeWorld({ remarks: 'human-comment-1' });
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'event', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(2);
      expect(readWorld().triggeredReads).toBe(2);
      clock.advance(3 * 60_000);
      await scheduler.tick(); // original +25m slot skipped because explicit watch reset intervalMs to +27m
      expect(agentWakeups).toBe(2);

      // (3) Missing updated_at fallback: an unseen PR with no updated_at reconciles immediately once,
      // while a recently reconciled PR stays throttled until the 30m fallback window elapses, then reconciles once and throttles again.
      expect(watch.needsCommentReconcile({ ...Q, prNumber: 999 }, undefined)).toBe(true);
      updatedAt = undefined;
      const triggeredBeforeMissing = readWorld().triggeredReads;
      clock.advance(60_000); // +4m since step (2) reconcile -> still within 30m fallback window
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(readWorld().triggeredReads).toBe(triggeredBeforeMissing);
      clock.advance(27 * 60_000); // +31m since step (2) -> bounded 30m fallback reconciles once
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(readWorld().triggeredReads).toBe(triggeredBeforeMissing + 1);
      clock.advance(5 * 60_000); // +5m after fallback reconcile -> throttled again
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(readWorld().triggeredReads).toBe(triggeredBeforeMissing + 1);

      // (4a) Overflow dropped comment when updated_at advances -> immediate reconcile wakes agent!
      updatedAt = '2026-11-25T01:10:00Z';
      writeWorld({ remarks: 'dropped-comment-with-updated-at' });
      clock.advance(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(3);

      // (4b) Overflow dropped comment even when updated_at failed to advance -> retained timed check
      // stays backed off at +15m, then runs probe once waiting(human) 30m window matures and wakes agent!
      writeWorld({ remarks: 'dropped-comment-stale-updated-at' });
      clock.advance(60_000);
      await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
      await flushWatchRun();
      expect(agentWakeups).toBe(3); // unchanged updated_at did not trigger immediate reconcile
      clock.advance(14 * 60_000);
      await scheduler.tick();
      expect(agentWakeups).toBe(3); // still within 30m waiting(human) backoff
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

  // 测试价值：
  // - 防退化点：主干推进触发 GitHub 重算可合并性时，mergeState 在 CLEAN↔UNKNOWN、conflicts 在 false↔null
  //   间抖动（或 GraphQL 摘要临时降级），曾导致每个打开 PR 触发两次 pr-status 误唤醒。
  // - 触发条件：同一 headSha 下连续观测 CLEAN/false → UNKNOWN/null → GraphQL 降级 → CLEAN/false，
  //   以及 UNKNOWN/null 基线分别收敛为 CLEAN/false 与 DIRTY/true。
  // - 生产入口与可观察结果：真实 PrStatusService + PrFollowWatch.observe 链路，断言瞬态抖动与无害基线收敛
  //   产生 0 次 runNow 唤醒，真实冲突 DIRTY/true（无论从 CLEAN 还是从 UNKNOWN 基线进入）立即唤醒。
  // - 依赖策略：仅替换 fetchPr 与内存 runNow 回调，无真实网络或真实时钟等待。
  // - 对应规则或根因：docs/dev-rules/server-channel-review.md（状态签名稳定，避免伪变更唤醒风暴）。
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
    // PR #201: CLEAN/false -> UNKNOWN/null -> GraphQL degraded null -> CLEAN/false -> 0 wakeups.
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

    // PR #202: baseline observed during recomputation (UNKNOWN/null) -> resolves benign CLEAN/false -> 0 wakeups.
    responses.set(202, remote({ head_sha: 'h2', merge_state: 'UNKNOWN', checks, unresolved_count: 0, metadata: { mergeable: null } }));
    await refresh(pr2);
    responses.set(202, remote({ head_sha: 'h2', merge_state: 'CLEAN', checks, unresolved_count: 0, metadata: { mergeable: true } }));
    await refresh(pr2);
    await Promise.resolve();
    expect(runNow).not.toHaveBeenCalled();

    // PR #201 then hits a real conflict (DIRTY / mergeable: false) -> wakes immediately.
    responses.set(201, remote({ head_sha: 'h1', merge_state: 'DIRTY', checks, unresolved_count: 0, review_decision: 'APPROVED', metadata: { mergeable: false } }));
    await refresh(pr1);
    await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(1));
    expect(runNow.mock.calls[0]?.[0]).toBe('follow-201');

    // PR #203: baseline observed during recomputation (UNKNOWN/null) -> resolves to real conflict (DIRTY/true) -> wakes immediately!
    responses.set(203, remote({ head_sha: 'h3', merge_state: 'UNKNOWN', checks, unresolved_count: 0, metadata: { mergeable: null } }));
    await refresh(pr3);
    responses.set(203, remote({ head_sha: 'h3', merge_state: 'DIRTY', checks, unresolved_count: 0, metadata: { mergeable: false } }));
    await refresh(pr3);
    await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(2));
    expect(runNow.mock.calls[1]?.[0]).toBe('follow-203');
  });

  // Unit regression: GitHub App push refreshes PrStatusService in main, but without a
  // main→renderer broadcast gate the UI waited up to 90s for its next polling tick (or
  // would spam identical revisions / heavy metadata). Tests production PrStatusService +
  // refreshGithubPrEvents + createPrStatusBroadcastGate with minimal changed/unchanged states.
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

    // Initial fetch broadcasts once with metadata stripped.
    await svc.getStatuses([Q]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ ok: true, status: 'open', checks: { passed: 1, pending: 1 } });
    expect(pushed[0]).not.toHaveProperty('metadata');

    // Identical content on a forced refresh (new observedAt/revision) must not re-broadcast.
    now += 10_000;
    await refreshGithubPrEvents(svc, { notify: vi.fn(), observedSignature: () => undefined }, [url], () => true, { reason: 'event', notify: [] });
    expect(pushed).toHaveLength(1);

    // Real check/status transition via GitHub App push broadcasts immediately without metadata.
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

    // Transient fetch failure must not broadcast; definitive not-found must broadcast once.
    current = 'error';
    await svc.getStatuses([Q], { refresh: true });
    expect(pushed).toHaveLength(2);
    current = 'not-found';
    await svc.getStatuses([Q], { refresh: true });
    expect(pushed).toHaveLength(3);
    expect(pushed[2]).toMatchObject({ ok: false, reason: 'not-found' });

    // Invalidation (account/token switch) resets the gate so the next identical state broadcasts again.
    svc.invalidate();
    await svc.getStatuses([Q], { refresh: true });
    expect(pushed).toHaveLength(4);
  });

  // Unit regression (security): if the active account/scope changes while a fetch is in flight
  // and before any new query triggers invalidation, revalidate must re-verify scope BEFORE
  // caching or invoking onObserved, preventing old-account PR metadata from broadcasting to the
  // new account.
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

    // Switch account before Account A's network response lands (no manual invalidate call).
    activeScope = 'account-b';
    resolveFetch(remote({ title: 'Account A secret', branch: 'secret-a' }));

    expect(await pendingA).toEqual([{ ...Q, ok: false, reason: 'no-token' }]);
    expect(pushed).toEqual([]);
    expect(await svc.cachedStatuses([Q])).toEqual([undefined]);

    // Subsequent fetch under Account B succeeds and broadcasts normally.
    fetchPr.mockImplementationOnce(async () => remote({ title: 'Account B PR', branch: 'feat-b' }));
    const [resB] = await svc.getStatuses([Q]);
    expect(resB).toMatchObject({ ok: true, title: 'Account B PR', branch: 'feat-b' });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ ok: true, title: 'Account B PR', branch: 'feat-b' });
  });

  // 测试价值：
  // - 防退化点：PrFollowWatch.retryPending() 若并发遍历全部待重试任务且不重检容量，
  //   会在一次状态刷新或 5 秒重试时把所有积压 PR 同时打进 runNow，击穿 maxConcurrentRuns。
  // - 触发条件：在无空槽时向 5 个不同 PR 投递变更使它们进入 pending 队列，随后开放 2 个槽位，
  //   并在每次 runNow 时即时占槽、完成后释放槽位。
  // - 生产入口与可观察结果：PrFollowWatch.notify + 5 秒 retryPending 队列排空，断言任一时刻并发占槽严格 <= 2，
  //   且所有 5 个待办任务最终各执行一次无丢失。
  // - 依赖策略：vi.useFakeTimers + 内存槽位计数，无网络与真实等待（unit tier）。
  // - 对应规则或根因：线上 PR 监听积压集中回放导致数十条心跳同毫秒并发触发。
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

      // Open capacity (2 slots): first drain wave must admit at most 2 schedules, leaving 3 queued.
      capacityOpen = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toHaveLength(2);
      expect(peak).toBe(2);

      // Release 2 slots -> next 5s wave admits the next 2 schedules.
      releases.splice(0).forEach((fn) => fn());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toHaveLength(4);
      expect(peak).toBe(2);

      // Release again -> final 5th schedule drains cleanly and no duplicates fire afterwards.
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

  // Invariant: a schedule's parked wakeup is consumed at most once — by the drain, or by a
  // newer trigger that runs (or re-parks) the schedule first. The drain iterated a snapshot of
  // the pending map across awaits, so an entry a fresh trigger had already consumed was replayed:
  // B ran for its new event while the drain awaited A, then the drain re-ran B's stale wakeup,
  // which re-parked and ran B a second time a minute later for the same change.
  // tier: unit (fake timers, in-memory deps). Minimal: two capacity-parked schedules, one
  // fresh event for the second while the first is being retried.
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
      await vi.advanceTimersByTimeAsync(5_000); // drain starts retrying A and waits in listActive
      await watch.notify(urlB); // a fresh event for B runs it now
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

  // 测试价值：
  // - 生产入口与可观察结果：真实 fetchPrRemoteWithFallback、PrStatusService(adaptiveCacheTtlMs) 与 PrFollowWatch.observe 链路。
  // - 规则依据：docs/dev-rules/server-channel-review.md（减少 GitHub REST core 消耗、低配额退避自恢复、避免首次基线后的伪 reconcile 唤醒）。
  // - 现有覆盖缺口：旧实现并发打 REST + GraphQL，无低配额动态拉长 TTL，且首次 baseline 未写入 reconciledUpdatedAt。
  // - 最小失败输入：1 次 GraphQL 正常读 / 1 次 GraphQL 故障回落 REST / 1 次 404 / 低配额 TTL 窗口 / 首次基线后的未变更 overflow。
  // - tier：unit（纯内存 fake client + FakeClock）。
  it('fetches PR status via single GraphQL query with REST fallback, adapts background TTL under low quota, and seeds reconcile baseline on first observation', async () => {
    // 1. GraphQL-first returns full PrRemoteState with 0 REST calls.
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

    // Clean GraphQL null -> 404 without calling REST; 401 short-circuits without calling REST.
    graphql.mockResolvedValueOnce({ repository: { pullRequest: null } });
    await expect(fetchPrRemoteWithFallback(client, Q)).rejects.toMatchObject({ status: 404 });
    expect(getPullRequest).not.toHaveBeenCalled();
    graphql.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
    await expect(fetchPrRemoteWithFallback(client, Q)).rejects.toMatchObject({ status: 401 });
    expect(getPullRequest).not.toHaveBeenCalled();

    // GraphQL failure (e.g. legacy fine-grained token) falls back to REST cleanly.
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

    // 2. Adaptive low-quota TTL stretches background polling and auto-recovers once pressure clears.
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
    expect(fetchPr).toHaveBeenCalledTimes(1); // held by adaptive 5m TTL
    await svc.getStatuses([Q], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(2); // explicit refresh still bypasses adaptive TTL
    // Destructive cleanup safety (PR #13359): cached closed PR under extended adaptive TTL
    // must still observe a reopened PR on { waitForFresh: true, refresh: true }, and a live
    // fetch failure must return ok:false rather than the stale closed cache entry.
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
    adaptiveTtl = undefined; // quota reset restores normal 60s TTL immediately
    now = 151_000;
    await svc.getStatuses([Q]);
    expect(fetchPr).toHaveBeenCalledTimes(callsBeforeReset + 1);

    // 3. Initial baseline seeded reconciledUpdatedAt -> overflow with unchanged updated_at does NOT emit reconcile.
    await refreshGithubPrEvents(svc, watch, [url], () => true, { reason: 'overflow', notify: [url] });
    expect(runNow).not.toHaveBeenCalled();

    // Once updated_at actually advances (new comment), overflow reconcile triggers immediately.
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

  // 测试价值
  // - 生产入口与可观察结果: PrStatusService.getCachedOrWarmStatuses;冷缓存时立即返回 undefined 不阻塞卡片首屏,
  //   后台预热完成后报告 changed=true 供宿主推送一次刷新;命中新鲜缓存不发 GitHub 请求;stale 仅在可见字段变化时报告 changed=true;
  //   失败或切账号(scope 变化)后 changed=false,绝不制造无限推送循环。
  // - Bug/规则依据: 手机首次加载冷 PR 卡被同步 GitHub 查询阻塞 1~2s;server-channel-review.md 防止失败/无变化推送循环。
  // - 现有覆盖缺口: 原有测试只覆盖同步阻塞等待的 getStatuses,未覆盖非阻塞冷路径与可见变更判定。
  // - 最小失败输入: 空缓存发起非阻塞读取,fetchPr 挂起时调用必须立即返回且 warmed 落定后才触发一次更新。
  // - tier: unit (纯内存 fake,无外网)。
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

    // Cold miss: returns immediately without awaiting GitHub, while warming in background.
    const [cold] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(cold.status).toBeUndefined();
    expect(cold.warmed).toBeDefined();
    expect(fetchPr).toHaveBeenCalledTimes(1);

    resolveCold(remote({ state: 'open', checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 } }));
    expect(await cold.warmed).toMatchObject({ result: { ok: true, status: 'open' }, changed: true });

    // Fresh hit: returns status immediately with zero background fetch or push trigger.
    const [fresh] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(fresh.status).toMatchObject({ ok: true, status: 'open' });
    expect(fresh.warmed).toBeUndefined();
    expect(fetchPr).toHaveBeenCalledTimes(1);

    // Stale hit with unchanged visual fields: answers stale immediately, background warm reports changed=false.
    now = 90_000;
    fetchPr.mockResolvedValueOnce(remote({ state: 'open', checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 } }));
    const [staleSame] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(staleSame.status).toMatchObject({ ok: true, status: 'open' });
    expect(await staleSame.warmed).toMatchObject({ result: { ok: true, status: 'open' }, changed: false });

    // Stale hit where PR merged: answers stale immediately, background warm reports changed=true.
    now = 180_000;
    fetchPr.mockResolvedValueOnce(remote({ state: 'closed', merged: true }));
    const [staleMerged] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(staleMerged.status).toMatchObject({ ok: true, status: 'open' });
    expect(await staleMerged.warmed).toMatchObject({ result: { ok: true, status: 'merged' }, changed: true });

    // Merged PR remains fresh within its 24h terminal TTL (0 network calls at +30m).
    now = 2_000_000;
    const [mergedStillFresh] = await svc.getCachedOrWarmStatuses([Q], { remote: true });
    expect(mergedStillFresh.status).toMatchObject({ ok: true, status: 'merged' });
    expect(mergedStillFresh.warmed).toBeUndefined();

    // Cold fetch failure / scope change never reports changed=true (prevents push loops and cross-account leaks).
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

  // 测试价值
  // - 生产入口与可观察结果：PrStatusService.getStatuses；验证生命周期分层 TTL（merged 24h / closed 30m / open 60s）、
  //   显式 { refresh: true } 强刷穿透终态缓存，以及 LRU 读取升级淘汰策略。
  // - Bug／规则依据：侧栏与多端每 90s 持续用 GraphQL 重查已合并/已关闭历史 PR 耗尽配额；docs/dev-rules/server-channel-review.md。
  // - 现有覆盖缺口：旧实现所有状态共用 60s TTL 且 FIFO 200 容量，无生命周期分层与 LRU 覆盖。
  // - 最小失败输入：merged PR 在 23h 后重查、closed PR 在 25m 后重查、cap=2 下读取旧键后插入新键。
  // - tier：unit（虚拟时钟 + 纯内存 fake fetch）。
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

    // At +2m: open PR expires and re-fetches, while merged and closed stay cached.
    now += 2 * 60_000;
    await svc.getStatuses([mergedPr, closedPr, openPr]);
    expect(fetchPr).toHaveBeenCalledTimes(4);

    // At +25m: closed PR is still cached (30m TTL); explicit refresh forces a live fetch (e.g. reopen webhook).
    now += 23 * 60_000;
    await svc.getStatuses([mergedPr, closedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(4);
    states.set(502, remote({ state: 'open' }));
    const [reopened] = await svc.getStatuses([closedPr], { refresh: true });
    expect(reopened).toMatchObject({ ok: true, status: 'open' });
    expect(fetchPr).toHaveBeenCalledTimes(5);

    // Put closedPr back to closed, verify it expires after DEFAULT_CLOSED_TTL_MS (30m) while mergedPr stays cached up to 24h.
    states.set(502, remote({ state: 'closed', merged: false }));
    await svc.getStatuses([closedPr], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(6);
    now += DEFAULT_CLOSED_TTL_MS + 1_000;
    await svc.getStatuses([mergedPr, closedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(7); // only closedPr refetched

    // At +23h total: mergedPr still cached; explicit refresh bypasses; after 24h it expires naturally.
    now = 1_000 + DEFAULT_MERGED_TTL_MS - 60_000;
    await svc.getStatuses([mergedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(7);
    await svc.getStatuses([mergedPr], { refresh: true });
    expect(fetchPr).toHaveBeenCalledTimes(8);
    now += DEFAULT_MERGED_TTL_MS + 1_000;
    await svc.getStatuses([mergedPr]);
    expect(fetchPr).toHaveBeenCalledTimes(9);

    // LRU promotion: with maxCacheEntries=2, touching #501 keeps #501 and evicts #502 when #503 arrives.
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
    await lru.getStatuses([mergedPr]); // promote #501 to MRU
    await lru.getStatuses([openPr]); // evicts LRU (#502), keeps #501 and #503
    expect(lruFetch).toHaveBeenCalledTimes(3);
    await lru.getStatuses([mergedPr, openPr]);
    expect(lruFetch).toHaveBeenCalledTimes(3); // both still cached
    await lru.getStatuses([closedPr]);
    expect(lruFetch).toHaveBeenCalledTimes(4); // #502 was evicted
  });

  // 测试价值
  // - 生产入口与可观察结果：fetchPrRemoteWithFallback / fetchPrRemoteBatchWithFallback + PrStatusService + refreshGithubPrEvents；
  //   验证 GraphQL 临界/耗尽时跳过 GraphQL 直走 REST ETag、多 PR 按安全上限(8)合批为别名查询、单条 NOT_FOUND 不影响同批兄弟、
  //   单条局部错误仅对该 PR 回落 REST、整批失败自动回落 REST、401 短路。
  // - Bug／规则依据：批量补查逐条发单条 GraphQL 且限流前未提前切 REST ETag；docs/dev-rules/server-channel-review.md。
  // - 现有覆盖缺口：旧实现无 GraphQL 别名合批及 shouldPreferRest 提前分流。
  // - 最小失败输入：10 条跨仓库 PR 批量查询 + 1 条 NOT_FOUND + 1 条局部错误 + GraphQL critical 时直走 REST。
  // - tier：unit（纯内存 fake GraphQL/REST 执行器）。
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

    // 1. Single-PR proactive REST routing when GraphQL is critical/exhausted and REST is healthy.
    const graphqlSingle = vi.fn();
    const getPullRequest = vi.fn(async (n: number) => restPr(n));
    const singleClient = { graphql: graphqlSingle, getPullRequest } as unknown as GithubClient;
    const directRest = await fetchPrRemoteWithFallback(singleClient, Q, {
      shouldPreferRest: () => true,
    });
    expect(graphqlSingle).not.toHaveBeenCalled();
    expect(getPullRequest).toHaveBeenCalledTimes(1);
    expect(directRest).toMatchObject({ title: 'REST #85', head_sha: 'sha-rest-85' });

    // 2. Multi-PR aliased batching across 10 PRs (2 repos) -> chunks into 8 + 2 = 2 GraphQL calls, 0 REST calls.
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
      // Reconstruct response dynamically from variable numbers so we verify repo grouping + aliases.
      const repoIndices = Object.keys(vars).filter((k) => /^o\d+$/.test(k)).map((k) => Number(k.slice(1)));
      let p = 0;
      for (const r of repoIndices) {
        data[`r${r}`] = {};
      }
      // Map each PR variable back to its repo alias by matching chunk ordering.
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

    // 3. Partial NOT_FOUND stays 404 (no REST fallback), partial non-NOT_FOUND falls back to REST ONLY for that PR.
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

    // 4. Whole-batch GraphQL failure falls back to REST per PR; 401 short-circuits without REST.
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

    // 5. refreshGithubPrEvents overflow with 10 URLs batches into 2 calls (8 + 2) instead of 10 individual calls.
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

  // 测试价值
  // - 生产入口与可观察结果：`refreshGithubPrEvents` 的批量分支；一次批量里有不同仓库时,
  //   每个仓库用自己账号的 token 各发一次 aliased 查询。
  // - Bug／规则依据：#12767 按仓库选账号 + 主干把批量读并入一次 GraphQL 查询,两者合并后
  //   不能把一个仓库的 token 用到另一个仓库（否则私有仓库 404）。
  // - 现有覆盖缺口：既有批量用例都在单仓库,只验证合批次数,没有跨仓库 token 的断言。
  // - 最小失败输入：两个仓库各两条 PR 事件,`readToken` 按 owner/repo 返回不同 token。
  // - tier：unit（纯内存替身）。
  it('batches per repo account instead of reusing one token across repos', async () => {
    const batchSpy = vi.fn(async (token: string, qs: readonly typeof Q[]) =>
      qs.map((q) => ({ ok: true as const, remote: remote({ title: `by-${token}-${q.prNumber}`, head_sha: `h-${q.prNumber}` }) })),
    );
    const seen: string[] = [];
    const svc = new PrStatusService({
      readToken: async (q) => {
        seen.push(`${q.owner}/${q.repo}`);
        return { ok: true, token: q.repo === 'cindy' ? 'ghp_cindy' : 'ghp_other' };
      },
      fetchPr: vi.fn(),
      fetchPrBatch: batchSpy,
    });
    const urls = [1, 2].map((n) => `https://github.com/makecindy/cindy/pull/${n}`)
      .concat([3, 4].map((n) => `https://github.com/makecindy/other/pull/${n}`));
    await refreshGithubPrEvents(
      svc,
      { notify: vi.fn(async () => {}), observedSignature: () => undefined },
      urls,
      () => true,
      { reason: 'overflow', notify: urls },
    );
    expect(seen).toEqual(expect.arrayContaining(['makecindy/cindy', 'makecindy/other']));
    expect(batchSpy.mock.calls.map((call) => call[0]).sort()).toEqual(['ghp_cindy', 'ghp_other']);
    expect(batchSpy.mock.calls.map((call) => call[1].map((q) => q.repo).sort()))
      .toEqual([['cindy', 'cindy'], ['other', 'other']]);
  });

  // 测试价值
  // - 生产入口与可观察结果：`PrStatusService.revalidateGithubBatch` 的凭证批读；账号/设置在
  //   读凭证期间换掉时，这一批必须在发网络请求之前作废，而不是拿上一个代次的 token 去查。
  // - Bug／规则依据：#12767 审查 P2：单条读有代次围栏，但先读完的那份 token 会留在
  //   `reads` 里，`Promise.all` 之后仍会发请求；由此拿到的 401 还会经 `mapFetchError`
  //   把刚重置的凭证源标成失败。
  // - 现有覆盖缺口：既有用例只覆盖单条读期间的 invalidate，没有「同一批里另一仓库还在读」。
  // - 最小失败输入：两个仓库的批量读，第二个仓库的 `readToken` 挂起，期间 `svc.invalidate()`。
  // - tier：unit（纯内存替身，零网络）。
  it('aborts a batch that read credentials before an account reset', async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const batchSpy = vi.fn(async (_token: string, qs: readonly typeof Q[]) =>
      qs.map((q) => ({ ok: true as const, remote: remote({ head_sha: `h-${q.prNumber}` }) })));
    const svc = new PrStatusService({
      readToken: async (q) => {
        if (q.repo === 'other') await secondGate;
        return { ok: true, token: `ghp_${q.repo}` };
      },
      fetchPr: vi.fn(),
      fetchPrBatch: batchSpy,
    });

    const pending = svc.getStatuses([
      { owner: 'makecindy', repo: 'cindy', prNumber: 85 },
      { owner: 'makecindy', repo: 'other', prNumber: 86 },
    ]);
    // 第一个仓库的凭证已经读到，第二个还挂着——此时换账号（ipc changed 回调会 invalidate）。
    await vi.waitFor(() => expect(batchSpy).not.toHaveBeenCalled());
    svc.invalidate();
    releaseSecond();

    expect(await pending).toEqual([
      expect.objectContaining({ ok: false, reason: 'no-token' }),
      expect.objectContaining({ ok: false, reason: 'no-token' }),
    ]);
    expect(batchSpy).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：`refreshGithubPrEvents` 的批量分支；一个仓库取不到凭证时,
  //   同批里另一个仓库的 PR 仍要读到（不能整批降级成 no-token）。
  // - Bug／规则依据：#12767 审查 P2：按仓库取 token 后,单个仓库的 `gh auth token` 超时
  //   只应影响它自己的条目。
  // - 现有覆盖缺口：既有批量用例只覆盖单仓库或全部成功的路径。
  // - 最小失败输入：两个仓库各两条 PR 事件,其中一个仓库的 `readToken` 拒绝。
  // - tier：unit（纯内存替身）。
  it('keeps a readable repository when the other repository has no credential', async () => {
    const batchSpy = vi.fn(async (_token: string, qs: readonly typeof Q[]) =>
      qs.map((q) => ({ ok: true as const, remote: remote({ head_sha: `h-${q.prNumber}` }) })),
    );
    const svc = new PrStatusService({
      readToken: async (q) => q.repo === 'available'
        ? { ok: true, token: 'ghp_available' }
        : { ok: false, reason: 'gh-timeout' },
      fetchPr: vi.fn(),
      fetchPrBatch: batchSpy,
    });
    const queries = [1, 2].map((n) => ({ owner: 'makecindy', repo: 'available', prNumber: n }))
      .concat([3, 4].map((n) => ({ owner: 'makecindy', repo: 'unreadable', prNumber: n }))) as never;
    const results = await svc.getStatuses(queries);
    expect(results.map((r) => r.ok)).toEqual([true, true, false, false]);
    expect(results[2]).toMatchObject({ reason: 'no-token' });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0]?.[1].map((q) => q.repo)).toEqual(['available', 'available']);
  });

  // 测试价值
  // - 生产入口与可观察结果：`getStatuses` 的批量分支；批量查询对私有仓库返回 404 时,
  //   要像单条读一样换本机另一个账号再读,不能直接记成 not-found。
  // - Bug／规则依据：#12767 审查 P2：批量路径绕过了 `fetchOne` 的账号恢复。
  // - 现有覆盖缺口：既有批量用例只覆盖成功、凭证缺失与跨仓库 token；没有 404 恢复。
  // - 最小失败输入：批量对 cindy 的 PR 回 404,`recoverToken` 提供可读的另一个账号。
  // - tier：unit（纯内存替身）。
  it('recovers a batched 404 through another local account instead of caching not-found', async () => {
    const batchSpy = vi.fn(async (token: string, qs: readonly typeof Q[]) => qs.map(() => (
      token === 'ghp_other'
        ? { ok: true as const, remote: remote({ title: 'read by the other account' }) }
        : { ok: false as const, error: Object.assign(new Error('Not Found'), { status: 404 }) }
    )));
    const singleSpy = vi.fn(async (token: string) => {
      if (token === 'ghp_active') throw Object.assign(new Error('Not Found'), { status: 404 });
      return remote({ title: 'read by the other account' });
    });
    const svc = new PrStatusService({
      readToken: async () => ({ ok: true, token: 'ghp_active', source: 'gh-cli' }),
      fetchPr: singleSpy,
      fetchPrBatch: batchSpy,
      recoverToken: async () => ({ ok: true, token: 'ghp_other' }),
    });
    const results = await svc.getStatuses([
      { owner: 'makecindy', repo: 'cindy', prNumber: 7 },
      { owner: 'makecindy', repo: 'cindy', prNumber: 8 },
    ] as never);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(results[0].ok && results[0].title).toBe('read by the other account');
    // One batch per account: the rejected token, then the recovered one — not one single read
    // per 404 with the rejected token first.
    expect(batchSpy.mock.calls.map((call) => call[0])).toEqual(['ghp_active', 'ghp_other']);
    expect(batchSpy.mock.calls[1]?.[1]).toHaveLength(2);
    expect(singleSpy).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：`getStatuses` 的批量分支；一个仓库的凭证读取抛错时
  //   只影响它自己的条目，另一个仓库照常读到。
  // - Bug／规则依据：#12767 审查 P2：凭证解析并发后，单个 rejection 不能把整批变成 no-token。
  // - 现有覆盖缺口：既有用例只覆盖「返回 ok:false」的凭证失败，没有 throw。
  // - 最小失败输入：两个仓库各一条 PR，其中一个 `readToken` 抛错。
  // - tier：unit（纯内存替身）。
  it('keeps other repositories when one credential read throws', async () => {
    const batchSpy = vi.fn(async (_token: string, qs: readonly typeof Q[]) =>
      qs.map((q) => ({ ok: true as const, remote: remote({ head_sha: `h-${q.prNumber}` }) })),
    );
    const svc = new PrStatusService({
      readToken: async (q) => {
        if (q.repo === 'throws') throw new Error('gh blew up');
        return { ok: true, token: 'ghp_ok' };
      },
      fetchPr: vi.fn(),
      fetchPrBatch: batchSpy,
    });
    const results = await svc.getStatuses([
      { owner: 'makecindy', repo: 'readable', prNumber: 1 },
      { owner: 'makecindy', repo: 'throws', prNumber: 2 },
    ] as never);
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(results[1]).toMatchObject({ reason: 'no-token' });
    expect(batchSpy).toHaveBeenCalledTimes(1);
  });

  // 测试价值
  // - 生产入口与可观察结果：PrFollowWatch.observe / notify / notifySessionIdle；验证目标会话忙时零 runNow 空转、
  //   连续 deferred 指数退避（60s→120s→240s）、会话空闲事件立即唤醒、以及已合并且已处理/超宽限期 PR 停止循环唤醒。
  // - Bug／规则依据：线上 xdt#550 / #14116 / #14119 忙态顺延每 60s 反复触发 preRunHook 烧干 GraphQL 配额。
  // - 现有覆盖缺口：既有测试仅验证单次 60s 顺延重放，未覆盖连续顺延退避、会话忙预检/空闲唤醒及已合并 PR 防循环。
  // - 最小失败输入：目标会话忙时触发 notify、连续两次 deferred、以及已合并 PR 在 hasSuccessfulPrRunSince=true 与超 2h 后再次触发。
  // - tier：unit（vi.useFakeTimers + 纯内存替身）。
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

      // 1. Target session is busy -> 0 runNow calls while busy; notifySessionIdle wakes immediately!
      await watch.notify(url);
      expect(runNow).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).not.toHaveBeenCalled(); // still busy, backed off to 120s without calling runNow
      sessionBusy = false;
      watch.notifySessionIdle(sessionId);
      await Promise.resolve();
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(1));

      // 2. Runner returned deferred -> 1st retry at +60s, 2nd retry backs off to +120s (NOT +60s!).
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runNow).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(2));
      // 2nd attempt also returned deferred -> next retry must wait 120s, not 60s.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runNow).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(3));

      // Idle wakeup clears backoff and wakes immediately without waiting 240s.
      runNow.mockResolvedValueOnce({ runId: 'r-ok', deferred: false });
      watch.notifySessionIdle(sessionId);
      await vi.waitFor(() => expect(runNow).toHaveBeenCalledTimes(4));

      // 3. Merged PR: once post-merge run succeeded, further notify/reconcile calls do NOT wake it.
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

      // 4. Merged PR whose grace period (2h) elapsed also stops retrying even if no post-merge run succeeded.
      handledAfterMerge = false;
      await vi.advanceTimersByTimeAsync(PR_FOLLOW_END_GRACE_MS + 1_000);
      await watch.notify(url);
      expect(runNow).toHaveBeenCalledTimes(4);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：PrFollowWatch.observe 收到 GitHub PR 状态更新时，决定是否经 runNow 唤醒跟进任务。
  // - Bug／规则依据：docs/dev-rules/server-channel-review.md（40 项 CI 跑动期间每分钟 pending 递减与草稿 PR CI 变动触发高频全量快照风暴）。
  // - 现有覆盖缺口：既有测试仅验证单次 pending 1 -> passed 1 完结触发，未覆盖运行中 pending 递减静默、失败新增/全完/合并态变化即时唤醒、以及草稿态 CI 静默与转正/评论唤醒边界。
  // - 最小失败输入：同 head 上 pending 从 40→39→38 的运行中计数跳动，及 draft 状态下 checks 计数变化。
  // - tier：unit（纯内存 PrFollowWatch，无 I/O 或真实等待）。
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

    // Baseline establishes initial state without waking.
    expect(await observe({})).toEqual([]);
    // Mid-flight CI count ticks (pending 40 -> 39 -> 10) stay quiet.
    expect(await observe({ checks: { total: 40, failed: 0, passed: 1, pending: 39, skipped: 0 } })).toEqual([]);
    expect(await observe({ checks: { total: 40, failed: 0, passed: 30, pending: 10, skipped: 0 } })).toEqual([]);
    // New check failure while other jobs remain pending wakes immediately.
    expect(await observe({ checks: { total: 40, failed: 1, passed: 30, pending: 9, skipped: 0 } })).toEqual(['ci', 'any']);
    // Subsequent passing ticks while failure count stays 1 and pending > 0 stay quiet.
    expect(await observe({ checks: { total: 40, failed: 1, passed: 35, pending: 4, skipped: 0 } })).toEqual([]);
    // All remaining checks finishing (pending: 4 -> 0) wakes immediately.
    expect(await observe({ checks: { total: 40, failed: 1, passed: 39, pending: 0, skipped: 0 } })).toEqual(['ci', 'any']);
    // Starting a rerun (pending: 0 -> 1 with same failed count) stays quiet until result lands.
    expect(await observe({ checks: { total: 40, failed: 1, passed: 38, pending: 1, skipped: 0 } })).toEqual([]);
    // Rerun clears the failure (failed: 1 -> 0) -> wakes immediately even if another check is pending.
    expect(await observe({ checks: { total: 40, failed: 0, passed: 38, pending: 2, skipped: 0 } })).toEqual(['ci', 'any']);
    // Required checks passing flips mergeState BLOCKED -> CLEAN while optional check still pending -> wakes immediately.
    expect(await observe({ mergeState: 'CLEAN', checks: { total: 40, failed: 0, passed: 39, pending: 1, skipped: 0 } })).toEqual(['ci', 'any']);

    // Draft PR: CI and mergeState churn stay quiet; review/thread changes and leaving draft wake immediately.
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

  // Production entry: GithubReadTransport.read, fetchPrRemoteBatchWithFallback, and PrStatusService.
  // Bug/rule: SAML SSO 403s previously surfaced as generic fetch-failed with no refresh guidance and stayed
  // in 30s backoff even after regaining window focus. Minimal failing input: HTTP 403 with X-GitHub-SSO header,
  // GraphQL SAML error in both single and mixed-batch responses, and remote masking (tier: unit).
  it('classifies GitHub SAML SSO enforcement as gh-sso-required locally, masks remotely, and clears on focus invalidation', async () => {
    // 1) Transport throws structured GITHUB_SAML_SSO_REQUIRED on HTTP 403 with X-GitHub-SSO header.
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

    // 2) Mixed GraphQL batch maps the SAML-blocked PR without discarding accessible sibling PRs or calling REST.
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

    // 3) PrStatusService exposes gh-sso-required locally, masks to no-token remotely, and resets on focus invalidation.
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
});
