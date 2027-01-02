import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GithubReadService, type Journal } from '../githubReadService';
import { GithubReadTransport as SharedGithubReadTransport, type GithubReadTransportOptions } from '../githubReadTransport';
class GithubReadTransport extends SharedGithubReadTransport {
  constructor(
    fetchImpl: typeof fetch,
    now?: () => number,
    maxConcurrent?: number,
    maxCacheEntries?: number,
    options?: Partial<GithubReadTransportOptions>,
  ) {
    super(fetchImpl, now, maxConcurrent, maxCacheEntries, {
      quotaScope: scope => scope,
      ...options,
    });
  }
}
import { createSharedGithubRateLimitStore } from '../sharedGithubRateLimit';
import { parseGithubPr } from '@cindy/maker-shared';

const host = vi.hoisted(() => ({
  account: null as unknown,
  fetch: vi.fn(),
  tokenRead: null as unknown,
}));
vi.mock('../../authManager', () => ({ getDeviceId: () => 'computer' }));
vi.mock('../../localDb/client/current', () => ({ getCurrentDbClientSnapshot: () => host.account }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: host.fetch }));
vi.mock('../githubToken.desktop.js', () => ({
  readGithubTokenDetailed: async () => host.tokenRead ?? { ok: true, token: 'fake', source: 'gh-cli' },
}));

function setup() {
  const store = new Map<string, Journal>();
  let body = 'old';
  let present = true;
  let partial = false;
  let identity = 'account-a';
  const service = () =>
    new GithubReadService(async () => ({
      scope: identity,
      sourceDevice: 'computer',
      assertCurrent: async () => {},
      status: async (pr) => ({
        ...pr,
        ok: true,
        status: 'open',
        conflicts: true,
        title: 'Test',
        branch: 'branch',
        htmlUrl: 'https://github.com/o/r/pull/1',
        headSha: 'abc',
        baseBranch: 'main',
        observedAt: Date.now(),
        revision: 'r1',
        unresolvedCount: 0,
        checks: { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0 },
      }),
      details: async (_pr, kind) => ({
        items: kind === 'comments' && present ? [{ id: 'c1', body }] : [],
        partial,
        errors: partial ? ['failure'] : [],
        observed_at: Date.now(),
      }),
      readJournal: async (key) => structuredClone(store.get(key) ?? null),
      writeJournal: async (key, state) => {
        store.set(key, structuredClone(state));
      },
    }));
  return {
    service,
    store,
    edit: (value: string) => {
      body = value;
      present = true;
    },
    deleteComment: () => {
      present = false;
    },
    fail: (value: boolean) => {
      partial = value;
    },
    switchAccount: () => {
      identity = 'account-b';
    },
  };
}
const pr = { repo: 'o/r', number: 1 };
describe('shared GitHub read protocol', () => {
  it('requires explicit identities and normalizes PR subpages without interpreting arbitrary text', () => {
    expect(parseGithubPr({ url: 'https://github.com/O/R/pull/12/files' })).toMatchObject({
      owner: 'o',
      repo: 'r',
      prNumber: 12,
    });
    for (const value of [
      12,
      { number: 12 },
      { repo: 'group/project', number: 12, provider: 'gitlab', host: 'git.example.com' },
      { url: 'https://git.example.com/group/project/-/merge_requests/12' },
      { url: 'https://github.com.evil.test/o/r/pull/12' },
      { url: 'https://user@github.com/o/r/pull/12' },
    ])
      expect(() => parseGithubPr(value)).toThrow();
  });
  it('reads a snapshot without writing associations or even a journal baseline', async () => {
    const h = setup();
    expect(await h.service().read('get_pr_status', { pr })).toMatchObject({
      ok: true,
      head_sha: 'abc',
      conflicts: true,
      checks: { total: 0 },
      partial: false,
    });
    expect(h.store.size).toBe(0);
  });
  it('delivers the same stable event to independent readers and survives a new service instance', async () => {
    const h = setup();
    const service = h.service();
    const baseline = await service.read('get_pr_changes', { pr });
    expect(baseline.events).toEqual([]);
    h.edit('edited');
    const first = await service.read('get_pr_changes', { pr, after: baseline.next_cursor });
    const second = await h.service().read('get_pr_changes', { pr, after: baseline.next_cursor });
    expect(first.events).toEqual(second.events);
    expect(first.events).toMatchObject([{ kind: 'comments', fact: { body: 'edited' } }]);
    expect((await service.read('get_pr_changes', { pr, after: first.next_cursor })).events).toEqual(
      [],
    );
  });
  it('records deletions once across restart without confusing incomplete reads or reappearing items', async () => {
    const h = setup();
    const service = h.service();
    const baseline = await service.read('get_pr_changes', { pr });
    h.deleteComment();
    h.fail(true);
    await expect(
      service.read('get_pr_changes', { pr, after: baseline.next_cursor }),
    ).rejects.toThrow('GITHUB_OBSERVATION_INCOMPLETE');
    h.fail(false);
    const removed = await service.read('get_pr_changes', { pr, after: baseline.next_cursor });
    expect(removed.events).toMatchObject([
      { kind: 'comments', item_id: 'c1', fact: { id: 'c1', deleted: true } },
    ]);
    expect(
      (await h.service().read('get_pr_changes', { pr, after: baseline.next_cursor })).events,
    ).toEqual(removed.events);
    expect(
      (await service.read('get_pr_changes', { pr, after: removed.next_cursor })).events,
    ).toEqual([]);
    h.edit('restored');
    expect(
      (await service.read('get_pr_changes', { pr, after: removed.next_cursor })).events,
    ).toMatchObject([{ kind: 'comments', fact: { body: 'restored' } }]);
  });
  it('does not advance failed observations and rejects foreign or expired cursors', async () => {
    const h = setup();
    const service = h.service();
    const baseline = await service.read('get_pr_changes', { pr });
    h.fail(true);
    h.edit('new');
    await expect(
      service.read('get_pr_changes', { pr, after: baseline.next_cursor }),
    ).rejects.toThrow('GITHUB_OBSERVATION_INCOMPLETE');
    h.fail(false);
    const recovered = await service.read('get_pr_changes', { pr, after: baseline.next_cursor });
    expect(recovered.events).toHaveLength(1);
    expect(
      await service.read('get_pr_changes', {
        pr: { repo: 'o/other', number: 1 },
        after: baseline.next_cursor,
      }),
    ).toMatchObject({ errorCode: 'RESYNC_REQUIRED' });
    h.switchAccount();
    expect(await service.read('get_pr_changes', { pr, after: baseline.next_cursor })).toMatchObject(
      { errorCode: 'RESYNC_REQUIRED' },
    );
  });
  it('pages only through returned events and rejects stale detail pagination', async () => {
    const h = setup();
    const service = h.service();
    const baseline = await service.read('get_pr_changes', { pr });
    for (const body of ['a', 'b']) {
      h.edit(body);
      await service.read('get_pr_changes', { pr });
    }
    const first = await service.read('get_pr_changes', {
      pr,
      after: baseline.next_cursor,
      limit: 1,
    });
    expect(first.has_more).toBe(true);
    const second = await service.read('get_pr_changes', { pr, after: first.next_cursor, limit: 1 });
    expect(second).toMatchObject({ has_more: false, events: [{ fact: { body: 'b' } }] });
    const details = await service.read('get_pr_details', { pr, kind: 'comments', limit: 1 });
    h.edit('c');
    expect(
      await service.read('get_pr_details', { pr, kind: 'comments', after: details.next_cursor }),
    ).toMatchObject({ errorCode: 'RESYNC_REQUIRED' });
  });
});

it('shares conditional reads, avoids credential bleed, and honors identity-wide rate backoff', async () => {
  let now = 0;
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response('[{"id":1}]', { headers: { etag: 'v1' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
  const transport = new GithubReadTransport(fetcher, () => now);
  const [a, b] = await Promise.all([
    transport.read('identity', 'fake', '/test'),
    transport.read('identity', 'fake', '/test'),
  ]);
  expect(a).toEqual(b);
  expect(fetcher).toHaveBeenCalledTimes(1);
  now = 61_000;
  expect(await transport.read('identity', 'fake', '/test')).toEqual(a);
  expect(fetcher.mock.calls[1][1].headers['If-None-Match']).toBe('v1');
  await expect(transport.read('other', 'fake-other', '/test')).rejects.toThrow();
  await expect(transport.read('other', 'fake-other', '/different')).rejects.toThrow(
    'GITHUB_RATE_LIMITED',
  );
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('separates secondary retry-after backoff from primary x-ratelimit-reset and buckets primary exhaustion', async () => {
  let now = 1_700_000_000_000;
  const oneHourLaterSec = String(Math.floor((now + 3_600_000) / 1000));
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: {
          'retry-after': '60',
          'x-ratelimit-remaining': '3884',
          'x-ratelimit-reset': oneHourLaterSec,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: 'recovered' }))
    .mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: {
          'x-ratelimit-remaining': '3800',
          'x-ratelimit-reset': String(Math.floor((now + 3_700_000) / 1000)),
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: 'fallback-recovered' }))
    .mockResolvedValueOnce(
      new Response(null, {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '3799',
          'x-ratelimit-reset': String(Math.floor((now + 3_700_000) / 1000)),
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: 'after-403' }))
    .mockResolvedValueOnce(
      new Response(null, {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: 'rest-still-works' }))
    .mockResolvedValueOnce(Response.json({ data: { ok: true } }));

  const transport = new GithubReadTransport(fetcher, () => now);

  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/1')).rejects.toThrow('GITHUB_HTTP_429');
  now += 59_000;
  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/2')).rejects.toThrow('GITHUB_RATE_LIMITED');
  now += 2_000;
  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/2')).resolves.toEqual({ ok: 'recovered' });

  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/3')).rejects.toThrow('GITHUB_HTTP_429');
  now += 61_000;
  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/4')).resolves.toEqual({
    ok: 'fallback-recovered',
  });

  await expect(transport.read('acct', 'tok', '/repos/private/repo/pulls/1')).rejects.toThrow(
    'GITHUB_HTTP_403',
  );
  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/5')).resolves.toEqual({
    ok: 'after-403',
  });

  await expect(
    transport.read('acct', 'tok', '/graphql', { body: { query: '{ viewer { login } }' } }),
  ).rejects.toThrow('GITHUB_HTTP_403');
  now += 120_000;
  await expect(
    transport.read('acct', 'tok', '/graphql', { body: { query: '{ viewer { id } }' } }),
  ).rejects.toThrow('GITHUB_RATE_LIMITED');
  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/6')).resolves.toEqual({
    ok: 'rest-still-works',
  });
  now += 500_000;
  await expect(
    transport.read('acct', 'tok', '/graphql', { body: { query: '{ viewer { id } }' } }),
  ).resolves.toEqual({ data: { ok: true } });
  expect(fetcher).toHaveBeenCalledTimes(9);
});

it('caps in-flight GitHub reads and fails queued reads fast on rate limit or invalidation', async () => {
  let active = 0;
  let peak = 0;
  const gates: Array<() => void> = [];
  const fetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        active += 1;
        peak = Math.max(peak, active);
        gates.push(() => {
          active -= 1;
          resolve(Response.json({ ok: true }));
        });
      }),
  );
  const transport = new GithubReadTransport(fetcher, () => 1_000);
  const batch = Array.from({ length: 10 }, (_, i) =>
    transport.read('acct', 'tok', `/repos/o/r/pulls/${i + 1}`),
  );
  await Promise.resolve();
  expect(peak).toBe(6);
  expect(fetcher).toHaveBeenCalledTimes(6);
  while (gates.length > 0) {
    gates.shift()!();
    await Promise.resolve();
    await Promise.resolve();
  }
  await expect(Promise.all(batch)).resolves.toHaveLength(10);
  expect(peak).toBe(6);

  const rateLimitGates: Array<(response: Response) => void> = [];
  const rateLimitedFetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        rateLimitGates.push(resolve);
      }),
  );
  const limited = new GithubReadTransport(rateLimitedFetcher, () => 1_000, 2);
  const r1 = limited.read('acct', 'tok', '/repos/o/r/pulls/1');
  const r2 = limited.read('acct', 'tok', '/repos/o/r/pulls/2');
  const r3 = limited.read('acct', 'tok', '/repos/o/r/pulls/3');
  await Promise.resolve();
  expect(rateLimitedFetcher).toHaveBeenCalledTimes(2);
  rateLimitGates[0](new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
  rateLimitGates[1](Response.json({ ok: true }));
  await expect(r1).rejects.toThrow('GITHUB_HTTP_429');
  await expect(r2).resolves.toEqual({ ok: true });
  await expect(r3).rejects.toThrow('GITHUB_RATE_LIMITED');
  expect(rateLimitedFetcher).toHaveBeenCalledTimes(2);

  const authGates: Array<(response: Response) => void> = [];
  const authFetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        authGates.push(resolve);
      }),
  );
  const invalidating = new GithubReadTransport(authFetcher, () => 1_000, 1);
  const a1 = invalidating.read('acct', 'tok', '/repos/o/r/pulls/1');
  const a2 = invalidating.read('acct', 'tok', '/repos/o/r/pulls/2');
  await Promise.resolve();
  invalidating.invalidate();
  await expect(a2).rejects.toThrow('GITHUB_AUTH_CHANGED');
  authGates[0](Response.json({ ok: true }));
  await expect(a1).rejects.toThrow('GITHUB_AUTH_CHANGED');
  expect(authFetcher).toHaveBeenCalledTimes(1);
});

it('removes a cancelled queued read and lets the same key queue again', async () => {
  const release = Promise.withResolvers<Response>();
  const paths: string[] = [];
  const transport = new GithubReadTransport(async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === '/first') return release.promise;
    return Response.json({ path });
  }, Date.now, 1);
  const first = transport.read('account', 'fixture-token', '/first');
  const controller = new AbortController();
  const queued = transport.read('account', 'fixture-token', '/queued', { signal: controller.signal });
  const cancelled = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await cancelled;
  const next = transport.read('account', 'fixture-token', '/next');
  const retry = transport.read('account', 'fixture-token', '/queued');
  release.resolve(Response.json({ path: '/first' }));
  await Promise.all([first, next, retry]);
  expect(paths).toEqual(['/first', '/next', '/queued']);
});

it('follows outer and nested review pagination without modifying shared cached responses', async () => {
  const { readGithubDetails } = await import('../githubPrDetails');
  const page = (nodes: unknown[], next: string | null = null) => ({
    nodes,
    pageInfo: { hasNextPage: !!next, endCursor: next },
  });
  const first = { id: 't1', comments: page([{ id: 'c1' }], 'comment-page-2') };
  const fetcher = vi.fn(async (_input, init) => {
    const { query, variables } = JSON.parse(init.body);
    const data = query.includes('node(id:')
      ? { node: { comments: page([{ id: 'c2' }]) } }
      : {
          repository: {
            pullRequest: {
              reviewThreads: variables.after
                ? page([{ id: 't2', comments: page([]) }])
                : page([first], 'thread-page-2'),
            },
          },
        };
    return Response.json({ data });
  });
  const transport = new GithubReadTransport(fetcher as typeof fetch);
  const input = {
    transport,
    scope: 'test',
    token: 'fake',
    pr: { owner: 'o', repo: 'r', prNumber: 1 },
    kind: 'threads' as const,
    head: 'abc',
    base: 'main',
  };
  const a = await readGithubDetails(input);
  const b = await readGithubDetails(input);
  expect(a).toMatchObject({
    partial: false,
    items: [
      { id: 't1', comments: [{ id: 'c1' }, { id: 'c2' }] },
      { id: 't2', comments: [] },
    ],
  });
  expect(b.items).toEqual(a.items);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(b.observed_at).toBe(a.observed_at);
});

it('bounds panel reviews to three GitHub pages and omits review bodies and threads', async () => {
  const { readGithubDetails } = await import('../githubPrDetails');
  let pages = 0;
  const fetcher = vi.fn(async (_input, init) => {
    const { query } = JSON.parse(init.body);
    expect(query).toContain('reviews(first:100');
    expect(query).not.toMatch(/(body|reviewThreads|comments)/);
    pages += 1;
    return Response.json({ data: { repository: { pullRequest: { reviews: {
      nodes: Array.from({ length: 100 }, () => ({ state: 'APPROVED', author: { login: 'reviewer' } })),
      pageInfo: { hasNextPage: true, endCursor: String(pages) },
    } } } } });
  });
  const details = await readGithubDetails({
    transport: new GithubReadTransport(fetcher as typeof fetch),
    scope: 'test', token: 'fake', pr: { owner: 'o', repo: 'r', prNumber: 1 },
    kind: 'reviews', head: 'abc', base: 'main', view: 'panel',
  });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(details.items).toHaveLength(300);
  expect(details).toMatchObject({ partial: true, errors: ['PAGE_LIMIT_REACHED'] });
});

it('rejects an in-flight response after authorization invalidation', async () => {
  let finish!: (response: Response) => void;
  const fetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const transport = new GithubReadTransport(fetcher);
  const pending = transport.read('account', 'fake', '/test');
  transport.invalidate();
  finish(Response.json({ private: true }));
  await expect(pending).rejects.toThrow('GITHUB_AUTH_CHANGED');
});

it('reuses refreshed observation first pages and refreshes only their continuations', async () => {
  const { createGithubReadService } = await import('../githubReadHost');
  let journal: string | undefined;
  host.account = {
    userId: 'account',
    clientEpoch: 1,
    client: {
      drizzle: {
        select: () => ({
          from: () => ({
            where: () => ({ limit: async () => (journal ? [{ state: journal }] : []) }),
          }),
        }),
        insert: () => ({
          values: (row: { state: string }) => ({
            onConflictDoUpdate: async () => {
              journal = row.state;
            },
          }),
        }),
        delete: () => ({ where: async () => {} }),
      },
    },
  };
  let version = 'one';
  const page = (nodes: unknown[], next: string | null = null) => ({
    nodes,
    pageInfo: { hasNextPage: !!next, endCursor: next },
  });
  host.fetch.mockImplementation(async (_input, init) => {
    const { query, variables } = JSON.parse(init.body);
    const comments = page(
      [{ id: variables.after ? 'c2' : 'c1', body: version }],
      variables.after ? null : 'page-2',
    );
    const contexts = page([]);
    const pullRequest = query.includes('threads:reviewThreads')
      ? { threads: page([]), comments, reviews: page([]) }
      : { comments, reviews: page([]), reviewThreads: page([]) };
    return Response.json({
      data: { repository: { pullRequest, object: { statusCheckRollup: { contexts } } } },
    });
  });
  const status = {
    ...pr,
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    ok: true as const,
    status: 'open' as const,
    title: 'Test',
    branch: 'branch',
    htmlUrl: 'https://github.com/o/r/pull/1',
    headSha: 'abc',
    baseBranch: 'main',
    unresolvedCount: 0,
    checks: { total: 0, passed: 0, pending: 0, failed: 0, skipped: 0 },
  };
  const service = createGithubReadService({
    getStatuses: async () => [status],
  } as unknown as import('../prStatusService').PrStatusService);
  const baseline = await service.read('get_pr_changes', { pr, freshness: 'refresh' });
  expect(host.fetch).toHaveBeenCalledTimes(2);
  version = 'two';
  const changed = await service.read('get_pr_changes', {
    pr,
    freshness: 'refresh',
    after: baseline.next_cursor,
  });
  expect(host.fetch).toHaveBeenCalledTimes(4);
  expect(changed.events).toMatchObject([
    { item_id: 'c1', fact: { body: 'two' } },
    { item_id: 'c2', fact: { body: 'two' } },
  ]);
  version = 'three';
  const direct = await service.read('get_pr_details', {
    pr,
    kind: 'comments',
    freshness: 'refresh',
  });
  expect(direct.items).toMatchObject([{ body: 'three' }, { body: 'three' }]);
  expect(host.fetch).toHaveBeenCalledTimes(6);
});

it('keeps REST ETags across >100 interleaved GraphQL ttl:0 status reads and revalidates with 304', async () => {
  const etags = new Map<string, string>();
  const seenIfNoneMatch = new Map<string, string | null>();
  let graphqlCalls = 0;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'POST') {
      graphqlCalls += 1;
      return Response.json({ data: { call: graphqlCalls } });
    }
    const headers = init?.headers as Record<string, string> | undefined;
    const inm = headers?.['If-None-Match'] ?? null;
    seenIfNoneMatch.set(url, inm);
    const expected = etags.get(url);
    if (expected && inm === expected) {
      return new Response(null, { status: 304 });
    }
    const tag = `W/"etag-${url.split('/').pop()}"`;
    etags.set(url, tag);
    return new Response(JSON.stringify({ url, seq: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: tag },
    });
  });

  const transport = new GithubReadTransport(fetcher as typeof fetch, () => 10_000, 12);
  const count = 120;
  for (let i = 1; i <= count; i += 1) {
    await transport.read('acct', 'tok', `/repos/o/r/pulls/${i}`, { ttl: 0 });
    await transport.read('acct', 'tok', '/graphql', {
      body: { query: 'query Summary($n:Int!){}', variables: { n: i } },
      ttl: 0,
    });
  }
  expect(graphqlCalls).toBe(count);

  for (let i = 1; i <= count; i += 1) {
    const path = `/repos/o/r/pulls/${i}`;
    const res = await transport.read('acct', 'tok', path, { ttl: 0 });
    expect(res).toEqual({ url: `https://api.github.com${path}`, seq: 1 });
    expect(seenIfNoneMatch.get(`https://api.github.com${path}`)).toBe(`W/"etag-${i}"`);
  }

  const freshGql = await transport.read('acct', 'tok', '/graphql', {
    body: { query: 'query Summary($n:Int!){}', variables: { n: 1 } },
    ttl: 0,
  });
  expect(freshGql).toEqual({ data: { call: count + 1 } });
});

it('enforces maxCacheEntries when a 304 revalidation reinserts an entry evicted while in flight', async () => {
  let release304!: (response: Response) => void;
  let holdNextA = false;
  const seenIfNoneMatch: Array<{ path: string; inm: string | null }> = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const headers = init?.headers as Record<string, string> | undefined;
    seenIfNoneMatch.push({ path, inm: headers?.['If-None-Match'] ?? null });
    if (path === '/repos/o/r/pulls/1' && holdNextA) {
      holdNextA = false;
      return new Promise<Response>((resolve) => {
        release304 = resolve;
      });
    }
    return new Response(JSON.stringify({ path }), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: `W/"${path}"` },
    });
  });

  const transport = new GithubReadTransport(fetcher as typeof fetch, () => 10_000, 6, 2);
  await transport.read('acct', 'tok', '/repos/o/r/pulls/1', { ttl: 0 });
  await transport.read('acct', 'tok', '/repos/o/r/pulls/2', { ttl: 0 });

  holdNextA = true;
  const revalidating = transport.read('acct', 'tok', '/repos/o/r/pulls/1', { ttl: 0 });
  await Promise.resolve();
  await transport.read('acct', 'tok', '/repos/o/r/pulls/3', { ttl: 0 });
  await transport.read('acct', 'tok', '/repos/o/r/pulls/4', { ttl: 0 });
  release304(new Response(null, { status: 304 }));
  await expect(revalidating).resolves.toEqual({ path: '/repos/o/r/pulls/1' });

  seenIfNoneMatch.length = 0;
  await transport.read('acct', 'tok', '/repos/o/r/pulls/4', { ttl: 0 });
  await transport.read('acct', 'tok', '/repos/o/r/pulls/1', { ttl: 0 });
  await transport.read('acct', 'tok', '/repos/o/r/pulls/3', { ttl: 0 });
  expect(seenIfNoneMatch).toEqual([
    { path: '/repos/o/r/pulls/4', inm: 'W/"/repos/o/r/pulls/4"' },
    { path: '/repos/o/r/pulls/1', inm: 'W/"/repos/o/r/pulls/1"' },
    { path: '/repos/o/r/pulls/3', inm: null },
  ]);
});

it('arms GraphQL rate-limit backoff on HTTP 200 RATE_LIMITED errors and exhausted remaining headers without caching errors', async () => {
  let now = 1_700_000_000_000;
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          errors: [{ type: 'RATE_LIMITED', message: 'API rate limit already exceeded for user' }],
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
          },
        },
      ),
    )
    .mockResolvedValueOnce(Response.json({ ok: 'rest-ok' }))
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          errors: [{ type: 'RATE_LIMITED', message: 'You have exceeded a secondary rate limit.' }],
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'retry-after': '45',
            'x-ratelimit-remaining': '4500',
            'x-ratelimit-reset': String(Math.floor((now + 4_200_000) / 1000)),
          },
        },
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { viewer: { login: 'dash' } } }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor((now + 900_000) / 1000)),
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ data: { viewer: { login: 'dash-recovered' } } }));

  const transport = new GithubReadTransport(fetcher as typeof fetch, () => now);
  const queryA = { body: { query: '{ viewer { login } }' }, ttl: 60_000 };
  const queryB = { body: { query: '{ viewer { id } }' }, ttl: 60_000 };

  await expect(transport.read('acct', 'tok', '/graphql', queryA)).rejects.toThrow('GITHUB_RATE_LIMITED');
  now += 120_000;
  await expect(transport.read('acct', 'tok', '/graphql', queryA)).rejects.toThrow('GITHUB_RATE_LIMITED');
  await expect(transport.read('acct', 'tok', '/graphql', queryB)).rejects.toThrow('GITHUB_RATE_LIMITED');
  await expect(transport.read('acct', 'tok', '/repos/o/r/pulls/1')).resolves.toEqual({ ok: 'rest-ok' });
  expect(fetcher).toHaveBeenCalledTimes(2);

  now += 500_000;
  await expect(transport.read('acct', 'tok', '/graphql', queryA)).rejects.toThrow('GITHUB_RATE_LIMITED');
  now += 30_000;
  await expect(transport.read('acct', 'tok', '/graphql', queryB)).rejects.toThrow('GITHUB_RATE_LIMITED');
  expect(fetcher).toHaveBeenCalledTimes(3);

  now += 20_000;
  await expect(transport.read('acct', 'tok', '/graphql', queryA)).resolves.toEqual({
    data: { viewer: { login: 'dash' } },
  });
  await expect(transport.read('acct', 'tok', '/graphql', queryB)).rejects.toThrow('GITHUB_RATE_LIMITED');
  expect(fetcher).toHaveBeenCalledTimes(4);

  now += 300_000;
  await expect(transport.read('acct', 'tok', '/graphql', queryB)).resolves.toEqual({
    data: { viewer: { login: 'dash-recovered' } },
  });
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it('tracks x-ratelimit pressure per resource bucket and auto-recovers after resetAt or invalidate', async () => {
  let now = 1_700_000_000_000;
  const resetSec = String(Math.floor((now + 1_800_000) / 1000));
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ ok: 1 }, {
        headers: {
          'x-ratelimit-resource': 'core',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '900',
          'x-ratelimit-reset': resetSec,
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ data: { ok: 2 } }, {
        headers: {
          'x-ratelimit-resource': 'graphql',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '100',
          'x-ratelimit-reset': resetSec,
        },
      }),
    );
  const transport = new GithubReadTransport(fetcher as typeof fetch, () => now);
  expect(transport.getCombinedRateLimitPressure('acct')).toBe('normal');

  await transport.read('acct', 'tok', '/repos/o/r/pulls/1', { ttl: 0 });
  expect(transport.getRateLimitPressure('acct', 'rest')).toMatchObject({ level: 'low', remaining: 900, limit: 5000 });
  expect(transport.getRateLimitPressure('acct', 'graphql').level).toBe('normal');
  expect(transport.getCombinedRateLimitPressure('acct')).toBe('low');

  await transport.read('acct', 'tok', '/graphql', { body: { query: '{ viewer { login } }' }, ttl: 0 });
  expect(transport.getRateLimitPressure('acct', 'graphql')).toMatchObject({ level: 'critical', remaining: 100, limit: 5000 });
  expect(transport.getCombinedRateLimitPressure('acct')).toBe('critical');

  now += 1_801_000;
  expect(transport.getRateLimitPressure('acct', 'rest').level).toBe('normal');
  expect(transport.getRateLimitPressure('acct', 'graphql').level).toBe('normal');
  expect(transport.getCombinedRateLimitPressure('acct')).toBe('normal');

  now -= 1_000_000;
  expect(transport.getCombinedRateLimitPressure('acct')).toBe('critical');
  transport.invalidate();
  expect(transport.getCombinedRateLimitPressure('acct')).toBe('normal');
});

it('syncs bucketed cross-process .rate-limit.json across GraphQL and REST without leaking secrets or breaking legacy gates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rl-shared-'));
  const filePath = path.join(tmpDir, '.rate-limit.json');
  try {
    let now = 1_700_000_000_000;

    await fs.writeFile(
      filePath,
      JSON.stringify({
        until: now + 600_000,
        reportedAt: now - 1_000,
        reportedBy: 'external-gate',
        summary: 'GitHub GraphQL API rate limit reached',
        updatedAt: now - 1_000,
      }),
      'utf8',
    );
    const fetcherA = vi.fn(async () =>
      Response.json(
        { ok: 'rest-ok' },
        {
          headers: {
            'x-ratelimit-resource': 'core',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': '4200',
            'x-ratelimit-reset': String(Math.floor((now + 1_800_000) / 1000)),
          },
        },
      ),
    );
    const transportA = new GithubReadTransport(fetcherA as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir: tmpDir }),
    });
    await expect(
      transportA.read('acct', 'ghp_secret_token_never_persisted', '/graphql', {
        body: { query: '{ viewer { login } }' },
        ttl: 0,
      }),
    ).rejects.toThrow('GITHUB_RATE_LIMITED');
    expect(fetcherA).toHaveBeenCalledTimes(0);
    expect(transportA.getRateLimitPressure('acct', 'graphql').level).toBe('exhausted');
    expect(transportA.getRateLimitPressure('acct', 'rest').level).toBe('normal');
    await expect(
      transportA.read('acct', 'ghp_secret_token_never_persisted', '/repos/o/r/pulls/1', { ttl: 0 }),
    ).resolves.toEqual({ ok: 'rest-ok' });
    await transportA.flushSharedRateLimitWrites();
    expect(fetcherA).toHaveBeenCalledTimes(1);

    now += 700_000;
    const restResetMs = now + 900_000;
    const fetcherB = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 403,
          headers: {
            'x-ratelimit-resource': 'core',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(restResetMs / 1000)),
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-resource': 'graphql',
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Math.floor((now + 1_200_000) / 1000)),
            },
          },
        ),
      );
    const transportB = new GithubReadTransport(fetcherB as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir: tmpDir }),
    });
    await expect(
      transportB.read('acct', 'ghp_secret_token_never_persisted', '/repos/o/r/pulls/2', { ttl: 0 }),
    ).rejects.toThrow('GITHUB_HTTP_403');
    await transportB.flushSharedRateLimitWrites();

    const afterRestRaw = await fs.readFile(filePath, 'utf8');
    expect(afterRestRaw).not.toContain('ghp_secret_token_never_persisted');
    expect(afterRestRaw).not.toContain('acct');
    const afterRest = JSON.parse(afterRestRaw) as Record<string, unknown>;
    expect(afterRest.until).toBe(0);
    expect((afterRest.buckets as Record<string, Record<string, unknown>>).rest).toMatchObject({
      until: Math.floor(restResetMs / 1000) * 1000,
      remaining: 0,
      limit: 5000,
    });

    await expect(
      transportB.read('acct', 'ghp_secret_token_never_persisted', '/graphql', {
        body: { query: '{ viewer { id } }' },
        ttl: 0,
      }),
    ).rejects.toThrow('GITHUB_RATE_LIMITED');
    await transportB.flushSharedRateLimitWrites();
    const afterGql = JSON.parse(await fs.readFile(filePath, 'utf8')) as {
      until: number;
      bucket: string;
      reportedBy: string;
      buckets: { graphql: { until: number; remaining: number }; rest: { until: number; remaining: number } };
    };
    expect(afterGql.until).toBe(Math.floor((now + 1_200_000) / 1000) * 1000);
    expect(afterGql.bucket).toBe('graphql');
    expect(afterGql.reportedBy).toBe('cindy-desktop');
    expect(afterGql.buckets.graphql).toMatchObject({ until: afterGql.until, remaining: 0 });
    expect(afterGql.buckets.rest).toMatchObject({
      until: Math.floor(restResetMs / 1000) * 1000,
      remaining: 0,
    });

    if (process.platform !== 'win32') {
      const fileStat = await fs.stat(filePath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const transportC = new GithubReadTransport(vi.fn(async () => Response.json({ ok: true }, {
      headers: {
        'x-ratelimit-resource': 'graphql',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4800',
        'x-ratelimit-reset': String(afterGql.until / 1000),
      },
    })) as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir: tmpDir }),
    });
    await transportC.refreshSharedRateLimit(true);
    expect(transportC.getRateLimitPressure('acct', 'graphql').level).toBe('exhausted');
    expect(transportC.getRateLimitPressure('acct', 'rest').level).toBe('exhausted');
    now += 1_000;
    transportC.invalidate();
    await transportC.refreshSharedRateLimit(true);
    expect(transportC.getCombinedRateLimitPressure('acct')).toBe('normal');
    await transportC.read('new-acct', 'fake-token', '/graphql', { body: { query: '{}' }, ttl: 0 });
    await transportC.flushSharedRateLimitWrites();
    await transportC.refreshSharedRateLimit(true);
    expect(transportC.getCombinedRateLimitPressure('new-acct')).toBe('normal');
    expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toMatchObject({
      until: 0,
      buckets: { graphql: { until: 0, remaining: 4800 } },
    });

    await fs.writeFile(filePath, '{corrupt json', 'utf8');
    const okFetcher = vi.fn(async () => Response.json({ ok: 'survived-corrupt' }));
    const transportD = new GithubReadTransport(okFetcher as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir: tmpDir }),
    });
    await expect(transportD.read('acct', 'tok', '/repos/o/r/pulls/9', { ttl: 0 })).resolves.toEqual({
      ok: 'survived-corrupt',
    });
    expect(okFetcher).toHaveBeenCalledTimes(1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

it('keeps a live legacy shared GraphQL backoff when introducing scoped buckets', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rl-legacy-'));
  try {
    const now = 1_700_000_000_000;
    await fs.writeFile(
      path.join(stateDir, '.rate-limit.json'),
      JSON.stringify({
        until: now + 600_000,
        bucket: 'graphql',
        reportedAt: now - 1_000,
        reportedBy: 'external-gate',
        updatedAt: now - 1_000,
      }),
      'utf8',
    );
    const fetcher = vi.fn(async () => Response.json({ ok: 'rest-ok' }, {
      headers: {
        'x-ratelimit-resource': 'core',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '4200',
        'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
      },
    }));
    const transport = new GithubReadTransport(fetcher as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir }),
    });
    await expect(
      transport.read('scope-a', 'token-a', '/repos/o/r/pulls/1', { ttl: 0 }),
    ).resolves.toEqual({ ok: 'rest-ok' });
    await transport.flushSharedRateLimitWrites();
    await expect(
      transport.read('scope-a', 'token-a', '/graphql', { body: { query: '{ viewer { login } }' }, ttl: 0 }),
    ).rejects.toThrow('GITHUB_RATE_LIMITED');
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it('isolates shared primary quota backoff by credential scope', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rl-scopes-'));
  try {
    const now = 1_700_000_000_000;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 403,
          headers: {
            'x-ratelimit-resource': 'core',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { ok: 'healthy-default-account' },
          {
            headers: {
              'x-ratelimit-resource': 'core',
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '4000',
              'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
            },
          },
        ),
      );
    const transport = new GithubReadTransport(fetcher as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir }),
    });
    await expect(
      transport.read('scope-b', 'token-b', '/repos/o/r/issues/2', { ttl: 0 }),
    ).rejects.toThrow('GITHUB_HTTP_403');
    await transport.flushSharedRateLimitWrites();
    await expect(
      transport.read('scope-a', 'token-a', '/repos/o/r/issues/1', { ttl: 0 }),
    ).resolves.toEqual({ ok: 'healthy-default-account' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const raw = await fs.readFile(path.join(stateDir, '.rate-limit.json'), 'utf8');
    expect(raw).not.toContain('scope-b');
    expect(raw).not.toContain('token-b');
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it('persists shared quota by stable scope even when the cache scope epoch changes', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rl-quota-scope-'));
  try {
    const now = 1_700_000_000_000;
    const fetcher = vi.fn(async () =>
      new Response(null, {
        status: 403,
        headers: {
          'x-ratelimit-resource': 'core',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor((now + 600_000) / 1000)),
        },
      }));
    const quotaScope = (_scope: string, token: string) => `account:${token}`;
    const first = new GithubReadTransport(fetcher as typeof fetch, () => now, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir }),
      quotaScope,
    });
    await expect(first.read('account:1:tok', 'tok', '/repos/o/r/issues/1', { ttl: 0 }))
      .rejects.toThrow('GITHUB_HTTP_403');
    await first.flushSharedRateLimitWrites();

    const second = new GithubReadTransport(fetcher as typeof fetch, () => now + 1_000, 6, 100, {
      sharedRateLimit: createSharedGithubRateLimitStore({ stateDir }),
      quotaScope,
    });
    await second.refreshSharedRateLimit(true);
    await expect(second.read('account:2:tok', 'tok', '/repos/o/r/issues/1', { ttl: 0 }))
      .rejects.toThrow('GITHUB_RATE_LIMITED');
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it('keeps the persisted quota scope stable across db client epochs', async () => {
  const { githubRateLimitScopeForToken, githubReadScopeForToken } = await import('../githubReadHost');
  const previous = host.account;
  try {
    host.account = { userId: 'account', clientEpoch: 1, client: {} };
    const quotaScope = githubRateLimitScopeForToken('token');
    const cacheScope = githubReadScopeForToken('token');
    host.account = { userId: 'account', clientEpoch: 2, client: {} };
    expect(githubRateLimitScopeForToken('token')).toBe(quotaScope);
    expect(githubReadScopeForToken('token')).not.toBe(cacheScope);
  } finally {
    host.account = previous;
  }
});

it('preserves simultaneous GraphQL and REST observations from two stores', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rl-writers-'));
  try {
    const writerA = createSharedGithubRateLimitStore({ stateDir });
    const writerB = createSharedGithubRateLimitStore({ stateDir });
    const now = Date.now();
    const until = now + 60_000;
    await Promise.all([
      writerA.record({ bucket: 'graphql', now, until, immediate: true }),
      writerB.record({ bucket: 'rest', now, remaining: 4000, immediate: true }),
    ]);
    expect(await writerA.refresh(now, true)).toMatchObject({
      until,
      buckets: { graphql: { until }, rest: { remaining: 4000 } },
    });
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

it('keeps the confirmed read scope across transient token failures', async () => {
  const previousAccount = host.account;
  const previousToken = host.tokenRead;
  try {
    host.account = { userId: 'u1', clientEpoch: 1 };
    const { githubReadScope } = await import('../githubReadHost');
    host.tokenRead = { ok: true, token: 'token-a', source: 'gh-cli' };
    const first = await githubReadScope();
    host.tokenRead = { ok: false, reason: 'gh-timeout' };
    expect(await githubReadScope()).toBe(first);
    host.tokenRead = { ok: false, reason: 'gh-exec-failed' };
    expect(await githubReadScope()).toBe(first);
    host.tokenRead = { ok: false, reason: 'gh-not-logged-in' };
    expect(await githubReadScope()).not.toBe(first);
    host.tokenRead = { ok: false, reason: 'gh-timeout' };
    expect(await githubReadScope()).toContain(':no-token');
    host.tokenRead = { ok: true, token: 'token-b', source: 'gh-cli' };
    expect(await githubReadScope()).not.toBe(first);
  } finally {
    host.account = previousAccount;
    host.tokenRead = previousToken;
  }
});
