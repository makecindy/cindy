import { describe, expect, it, vi } from 'vitest';

import { MY_ISSUES_REPOSITORY } from '../../../shared/myIssues';
import { CINDY_GITHUB_SECRET_KEY, type GithubUserIssueSubmitterDeps } from '../githubUserIssueSubmitter';
import {
  createMyIssuesRuntimeDeps, PLATFORM_MY_ISSUES_PATH, type MyIssuesRequestAdmission, type MyIssuesRuntimePorts,
} from '../myIssuesRuntimeCore';

const issue = (number: number) => ({
  number, title: `Issue ${number}`, html_url: `https://github.com/x/y/issues/${number}`, state: 'open',
  labels: [{ name: 'bug' }], created_at: '2026-12-01T00:00:00Z', updated_at: null, comments: 1,
});

function harness(
  over: Partial<MyIssuesRuntimePorts> = {},
  ghost: { instanceId?: string | null; login?: string | null; search?: unknown } = {},
  admission?: MyIssuesRequestAdmission,
) {
  const hops: string[] = [];
  const callGhostTool = vi.fn<GithubUserIssueSubmitterDeps['callGhostTool']>(async ({ args }) => {
    hops.push(`ghost:${String(args.name)}`);
    if (args.name === 'get_current_user') {
      return ghost.login ? { ok: true, result: { data: { login: ghost.login } } } : { ok: false, errorCode: 'AUTH_REQUIRED', message: 'no login' };
    }
    return { ok: true, result: { data: ghost.search ?? { items: [issue(7)], total_count: 1 } } };
  });
  const ghostDeps: GithubUserIssueSubmitterDeps = {
    resolveInstanceId: () => { hops.push('ghost:resolve'); return ghost.instanceId ?? null; },
    callGhostTool,
  };
  const requestPlatform = vi.fn<MyIssuesRuntimePorts['requestPlatform']>(async (path, init) => {
    hops.push(`platform:${init.baseUrl()}${path}`);
    return { issues: [issue(1)], total: 1 };
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    hops.push(`github:${url.pathname}`);
    if (url.pathname === '/user') return Response.json({ login: 'octo-cat' });
    return Response.json({ items: [issue(9)], total_count: 1 });
  });
  const readGhCliToken = vi.fn(async () => { hops.push('gh:token'); return 'synthetic-gh-token' as string | null; });
  const ports: MyIssuesRuntimePorts = {
    canUseAccountServices: () => true,
    platformBaseUrl: () => 'https://platform.invalid',
    requestPlatform,
    ghostDeps: () => ghostDeps,
    ghostSecretSaved: vi.fn(() => false),
    readGhCliToken,
    fetch,
    readLedger: () => [],
    ...over,
  };
  return { deps: createMyIssuesRuntimeDeps(ports, admission), hops, requestPlatform, fetch, callGhostTool, readGhCliToken, ports };
}

describe('my issues runtime core', () => {
  it('reads the platform list through the injected authenticated request and endpoint', async () => {
    const h = harness();
    await expect(h.deps.fetchPlatformIssues()).resolves.toMatchObject({ ok: true, page: { totalCount: 1, issues: [{ number: 1 }] } });
    expect(h.hops).toEqual([`platform:https://platform.invalid${PLATFORM_MY_ISSUES_PATH}`]);
    expect(Object.keys(h.requestPlatform.mock.calls[0]![1]).sort()).toEqual(['baseUrl', 'method', 'timeoutMs']);
    expect(h.requestPlatform.mock.calls[0]![1]).toMatchObject({ method: 'GET', timeoutMs: 10_000 });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('hands the request admission to the platform request and every GitHub fetch', async () => {
    const controller = new AbortController();
    let open = true;
    const assertCurrent = vi.fn(() => { if (!open) throw new Error('gate closed'); });
    const h = harness({}, { instanceId: null }, { signal: controller.signal, assertCurrent });
    await h.deps.fetchPlatformIssues();
    const init = h.requestPlatform.mock.calls[0]![1];
    expect(init.signal).toBe(controller.signal);
    expect(init.authAdmission!()).toBe(true);
    const calls = assertCurrent.mock.calls.length;
    init.beforeDispatch!();
    expect(assertCurrent).toHaveBeenCalledTimes(calls + 1);
    await h.deps.resolveGithubEnhancement();
    const fetchSignal = h.fetch.mock.calls[0]![1]!.signal!;
    expect(fetchSignal.aborted).toBe(false);
    open = false;
    expect(init.authAdmission!()).toBe(false);
    expect(() => init.beforeDispatch!()).toThrow('gate closed');
    open = true;
    controller.abort();
    expect(fetchSignal.aborted).toBe(true);
    expect(init.authAdmission!()).toBe(false);
    expect(() => init.beforeDispatch!()).toThrow();
  });

  it('maps platform failures and asks nothing while signed out', async () => {
    for (const [statusCode, reason] of [[404, 'platform-unavailable'], [501, 'platform-unavailable'], [401, 'not-signed-in'],
      [403, 'not-signed-in'], [500, 'fetch-failed']] as const) {
      const h = harness({ requestPlatform: async () => { throw Object.assign(new Error('synthetic'), { statusCode }); } });
      await expect(h.deps.fetchPlatformIssues()).resolves.toEqual({ ok: false, reason });
    }
    const signedOut = harness({ canUseAccountServices: () => false });
    await expect(signedOut.deps.fetchPlatformIssues()).resolves.toEqual({ ok: false, reason: 'not-signed-in' });
    expect(signedOut.hops).toEqual([]);
  });

  it('prefers the Cindy GitHub plugin identity and searches the issue repository through it', async () => {
    const h = harness({}, { instanceId: '_root__cindy-github', login: ' octo-cat ' });
    const viewer = await h.deps.resolveGithubEnhancement();
    expect(viewer).toEqual({ source: 'ghost', login: 'octo-cat', instanceId: '_root__cindy-github' });
    const page = await h.deps.searchAuthoredIssues(viewer!, viewer!.login);
    expect(page.issues.map(entry => entry.number)).toEqual([7]);
    const { owner, repo } = MY_ISSUES_REPOSITORY;
    expect(h.callGhostTool.mock.calls[1]![0]).toEqual({ ghostId: '_root__cindy-github', tool: 'call_tool', args: { name: 'search_issues_and_prs',
      args: { q: `repo:${owner}/${repo} is:issue author:octo-cat`, sort: 'created', order: 'desc', per_page: 100 } } });
    expect(h.readGhCliToken).not.toHaveBeenCalled();
  });

  it('falls back to the gh CLI token over the injected fetch when the plugin has no identity', async () => {
    const h = harness({}, { instanceId: null });
    const viewer = await h.deps.resolveGithubEnhancement();
    expect(viewer).toEqual({ source: 'gh-cli', login: 'octo-cat', token: 'synthetic-gh-token' });
    expect((await h.deps.searchAuthoredIssues(viewer!, 'octo-cat')).issues.map(entry => entry.number)).toEqual([9]);
    expect((await h.deps.searchAuthoredIssuesFallback!('octo-cat'))!.issues.map(entry => entry.number)).toEqual([9]);
    expect(h.hops).toEqual(['ghost:resolve', 'gh:token', 'github:/user', 'github:/search/issues', 'gh:token', 'github:/search/issues']);
    const authorization = new Headers(h.fetch.mock.calls[0]![1]?.headers).get('authorization');
    expect(authorization).toContain('synthetic-gh-token');
  });

  it('reports a configured plugin whose every channel failed, and nothing when no channel exists', async () => {
    const saved = harness({ readGhCliToken: async () => null, ghostSecretSaved: (id, key) => id === 'cindy-github' && key === CINDY_GITHUB_SECRET_KEY },
      { instanceId: 'cindy-github', login: null });
    await expect(saved.deps.resolveGithubEnhancement()).rejects.toThrow(/every configured channel/);
    const none = harness({ readGhCliToken: async () => null }, { instanceId: null });
    await expect(none.deps.resolveGithubEnhancement()).resolves.toBeNull();
    await expect(none.deps.searchAuthoredIssuesFallback!('octo-cat')).resolves.toBeNull();
  });

  it('refuses a malformed login before any search', async () => {
    const h = harness({}, { instanceId: null });
    await expect(h.deps.searchAuthoredIssues({ source: 'gh-cli', login: 'bad login', token: 't' }, 'bad login')).rejects.toThrow(/malformed/);
    await expect(h.deps.searchAuthoredIssues({ source: 'gh-cli', login: 'octo-cat' }, 'octo-cat')).rejects.toThrow(/missing its token/);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('runs the request gate before every hop and sends nothing once it refuses', async () => {
    const gate = vi.fn();
    const open = harness({}, { instanceId: '_root__cindy-github', login: 'octo-cat' }, { signal: new AbortController().signal, assertCurrent: gate });
    expect(open.deps.readLedger()).toEqual([]);
    expect(gate).toHaveBeenCalledTimes(1);
    gate.mockClear();
    await open.deps.fetchPlatformIssues();
    const viewer = await open.deps.resolveGithubEnhancement();
    await open.deps.searchAuthoredIssues(viewer!, 'octo-cat');
    await open.deps.searchAuthoredIssuesFallback!('octo-cat');
    expect(gate).toHaveBeenCalledTimes(open.hops.length);

    const readLedger = vi.fn(() => []);
    const shut = harness({ readLedger }, { instanceId: '_root__cindy-github', login: 'octo-cat' },
      { signal: new AbortController().signal, assertCurrent: () => { throw new Error('gate closed'); } });
    expect(() => shut.deps.readLedger()).toThrow('gate closed');
    expect(readLedger).not.toHaveBeenCalled();
    await expect(shut.deps.fetchPlatformIssues()).resolves.toEqual({ ok: false, reason: 'fetch-failed' });
    await expect(shut.deps.resolveGithubEnhancement()).rejects.toThrow('gate closed');
    await expect(shut.deps.searchAuthoredIssues({ source: 'ghost', login: 'octo-cat', instanceId: '_root__cindy-github' }, 'octo-cat'))
      .rejects.toThrow('gate closed');
    await expect(shut.deps.searchAuthoredIssuesFallback!('octo-cat')).rejects.toThrow('gate closed');
    await expect(shut.deps.searchAuthoredIssues({ source: 'gh-cli', login: 'octo-cat', token: 't' }, 'octo-cat')).rejects.toThrow();
    expect(shut.hops).toEqual([]);
    expect(shut.fetch).not.toHaveBeenCalled();
  });
});
