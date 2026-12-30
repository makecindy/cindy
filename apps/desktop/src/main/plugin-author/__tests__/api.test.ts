import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../host.js', () => ({ createPluginAuthorApi: vi.fn() }));
vi.mock('../../plugin-contributions/reviewUpdates.js', () => ({ organizationReviewUpdates: vi.fn() }));

import { createServerApiClient, ServerApiError } from '../../serverApiClient.js';
import { PluginAuthorApi, PluginAuthorUnsupportedError, type AuthorFetch } from '../api.js';
import { createOrganizationReviewUpdates, organizationDecision } from '../reviewUpdates.js';
import { createPluginAuthorManagementHandlers, createPluginAuthorPickerHandlers, mapPluginAuthorError } from '../registerIpc.js';

function api(fetch: AuthorFetch, ownerKey: () => string | null = () => 'owner-a') {
  return new PluginAuthorApi({
    fetch,
    pluginBaseUrl: () => 'https://plugins.example.test',
    authBaseUrl: () => 'https://auth.example.test',
    clientVersion: () => '1.2.3',
    ownerKey,
  });
}

const summary = (id: string, ghostId: string) => ({
  id, ghostId, namespace: 'acme', name: ghostId, myRole: 'creator', status: 'active',
});

describe('PluginAuthorApi', () => {
  it('requests counts only when the agent inspects a list', async () => {
    const counts = { type: 'matchAny', emails: 5000, members: 0, departments: 1, roles: 0 };
    const fetch = vi.fn(async () => ({ exists: true, current: counts })) as unknown as AuthorFetch;
    await expect(api(fetch).visibilitySummary('demo')).resolves.toEqual({ exists: true, current: counts });
    expect(fetch).toHaveBeenCalledWith('/api/personal/plugins/publish-context?ghostId=demo&purpose=visibility-summary', expect.anything());
  });

  it('looks up visibility separately from the permission to publish', async () => {
    const details = { exists: true, pluginId: 'p1', canEdit: true, status: 'active', visibilityRevision: 'a'.repeat(64),
      visibilityAuthority: 'author', visibilityAudience: { type: 'all' }, visibilityAudienceMembers: [] };
    const fetch = vi.fn(async () => details) as unknown as AuthorFetch;
    await expect(api(fetch).publishContext('demo', undefined, 'visibility')).resolves.toEqual(details);
    expect(fetch).toHaveBeenCalledWith('/api/personal/plugins/publish-context?ghostId=demo&purpose=visibility', expect.anything());
  });

  it('writes just the reviewed audience and revision through the correct existing permission route', async () => {
    const body = { visibilityAudience: { type: 'matchAny' as const, emails: ['u@example.test'] }, expectedVisibilityRevision: 'b'.repeat(64) };
    const fetch = vi.fn(async () => ({ plugin: body })) as unknown as AuthorFetch;
    for (const [authority, route] of [['author', 'personal'], ['admin', 'org']] as const) {
      await expect(api(fetch).updateVisibility('p1', authority, body)).resolves.toEqual(body.visibilityAudience);
      expect(fetch).toHaveBeenLastCalledWith('/api/' + route + '/plugins/p1', expect.objectContaining({ method: 'PATCH', body }));
    }
  });

  it('reads every page of the author list and tells an old server from a missing plugin', async () => {
    const fetch = vi.fn(async (path: string) => (path.includes('cursor=c2')
      ? { plugins: [summary('p2', 'b')], nextCursor: null }
      : { plugins: [summary('p1', 'a')], nextCursor: 'c2' })) as unknown as AuthorFetch;
    await expect(api(fetch).listPages()).resolves.toMatchObject({ plugins: [{ id: 'p1' }, { id: 'p2' }], nextCursor: null });

    let page = 0;
    const endless = vi.fn(async () => ({ plugins: [summary(`p${page}`, `g${page}`)], nextCursor: `c${++page}` })) as unknown as AuthorFetch;
    const first = await api(endless).listPages();
    expect(first.plugins).toHaveLength(20);
    expect(first.nextCursor).toBe('c20');

    const oldServer = vi.fn(async () => { throw new ServerApiError('NOT_FOUND', 404, '资源不存在'); });
    await expect(api(oldServer as unknown as AuthorFetch).listPages()).rejects.toBeInstanceOf(PluginAuthorUnsupportedError);

    const missingPlugin = vi.fn(async () => { throw new ServerApiError('PLUGIN_NOT_FOUND', 404, 'x'); });
    await expect(api(missingPlugin as unknown as AuthorFetch).detail('p9')).rejects.toMatchObject({ code: 'PLUGIN_NOT_FOUND' });
  });

  it('drops a response that arrives after the account changed', async () => {
    let owner = 'owner-a';
    const fetch = vi.fn(async () => {
      owner = 'owner-b';
      return { departments: [] };
    }) as unknown as AuthorFetch;
    await expect(api(fetch, () => owner).departments()).rejects.toThrow(/OWNER_CHANGED/);
    await expect(api(fetch, () => null).departments()).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('does not resend a write after a refresh switched the account', async () => {
    let owner = 'owner-a';
    const sent: string[] = [];
    const fetch = createServerApiClient({
      fetch: vi.fn(async (_url: unknown, init?: { method?: string }) => {
        sent.push(init?.method ?? 'GET');
        return new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED', message: 'expired' } }), { status: 401 });
      }) as unknown as typeof globalThis.fetch,
      locale: () => 'en',
      auth: {
        getAccessToken: () => `token-${owner}`,
        refresh: vi.fn(async () => { owner = 'owner-b'; return true; }),
        invalidateSession: vi.fn(),
      } as never,
      log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }) as unknown as AuthorFetch;
    await expect(api(fetch, () => owner).update('p1', { status: 'disabled' })).rejects.toThrow(/OWNER_CHANGED/);
    expect(sent).toEqual(['PATCH']);
  });

  it('looks up member names in batches the server accepts', async () => {
    const bodies: unknown[] = [];
    const fetch = vi.fn(async (_path: string, options: { body?: unknown }) => {
      bodies.push(options.body);
      return { members: [] };
    }) as unknown as AuthorFetch;
    await api(fetch).lookupColleagues(Array.from({ length: 150 }, (_, index) => `m${index % 120}`));
    expect(bodies.map((body) => (body as { membershipIds: string[] }).membershipIds.length)).toEqual([100, 20]);
  });
  it('reads a member department when present and treats missing or malformed ones as absent', async () => {
    const fetch = vi.fn(async () => ({ members: [
      { membershipId: 'm1', displayName: '赵晴', email: 'z@acme.com', active: true, department: { id: 'd1', name: '财务部' } },
      { membershipId: 'm2', displayName: '钱多', email: 'q@acme.com', active: true, department: null },
      { membershipId: 'm3', displayName: '孙立', email: 's@acme.com', active: true },
      { membershipId: 'm4', displayName: '李四', email: 'l@acme.com', active: true, department: { id: 'd2' } },
    ] })) as unknown as AuthorFetch;
    const members = await api(fetch).searchColleagues('a');
    expect(members.map((member) => member.department ?? null)).toEqual([{ id: 'd1', name: '财务部' }, null, null, null]);
  });
});

describe('plugin author picker IPC', () => {
  it('validates picker input and maps old servers to UNSUPPORTED_CAPABILITY', async () => {
    const fake = {
      departmentMembers: vi.fn(async () => ({ members: [], total: 0 })),
      searchColleagues: vi.fn(async () => []),
    };
    const handlers = createPluginAuthorPickerHandlers(() => fake as never);
    await handlers.departmentMembers({ departmentId: 'd1', page: 2 });
    expect(fake.departmentMembers).toHaveBeenCalledWith('d1', 2);
    expect(() => handlers.departmentMembers({ departmentId: 'd1', page: 0 })).toThrow();
    expect(() => handlers.searchColleagues('   ')).toThrow();
    expect(() => mapPluginAuthorError(new PluginAuthorUnsupportedError())).toThrow(/UNSUPPORTED_CAPABILITY/);
    expect(() => mapPluginAuthorError(new ServerApiError('RATE_LIMITED', 429, 'x'))).toThrow(/RATE_LIMITED/);
    expect(() => mapPluginAuthorError(new ServerApiError('RELEASE_NOT_FOUND', 404, 'x'))).toThrow(/\[NOT_FOUND\]/);
    expect(() => mapPluginAuthorError(new ServerApiError('NOT_FOUND', 404, 'x'))).toThrow(/\[NOT_FOUND\]/);
    expect(() => mapPluginAuthorError(new ServerApiError('PLUGIN_NOT_FOUND', 404, 'x'))).toThrow(/PLUGIN_NOT_FOUND/);
  });
});

describe('plugin author management', () => {
  it('validates writes and maps the server answers authors need to read', async () => {
    const calls: Array<[string, string | undefined, unknown]> = [];
    const fetch = vi.fn(async (path: string, options: { method?: string; body?: unknown }) => {
      calls.push([path, options.method, options.body]);
      if (path.endsWith('/maintainers') && options.method === 'POST') {
        throw new ServerApiError('PLUGIN_GHOST_ID_CONFLICT', 409, 'x');
      }
      if (options.method === 'DELETE') throw new ServerApiError('EMPTY_RESPONSE', 204, '响应体为空');
      if (options.method === 'PATCH') throw new ServerApiError('PLUGIN_DISABLED_BY_ADMIN', 409, 'x');
      return {};
    }) as unknown as AuthorFetch;
    const handlers = createPluginAuthorManagementHandlers(() => api(fetch));

    expect(() => handlers.updatePlugin({ pluginId: 'p1', update: { visibilityAudience: { type: 'matchAny' } } })).toThrow();
    expect(() => handlers.updatePlugin({ pluginId: 'p1', update: { status: 'archived' } })).toThrow();
    expect(() => handlers.updatePlugin({ pluginId: 'p1', update: { status: 'active', name: 'x' } })).toThrow();
    await expect(handlers.updatePlugin({ pluginId: 'p1', update: { status: 'active' } }))
      .rejects.toMatchObject({ code: 'PLUGIN_DISABLED_BY_ADMIN' });
    expect(() => mapPluginAuthorError(new ServerApiError('PLUGIN_DISABLED_BY_ADMIN', 409, 'x')))
      .toThrow(/PLUGIN_DISABLED_BY_ADMIN/);

    const roleFetch = vi.fn(async (path: string, options: { method?: string }) => {
      if (options.method === 'PATCH') return { plugin: { id: 'p1', ghostId: 'g', name: 'G', myRole: 'creator', status: 'active' } };
      return { plugin: { id: 'p1', ghostId: 'g', name: 'G', myRole: 'creator', status: 'active',
        visibilityAudience: { type: 'matchAny', roles: ['model_admin'], emails: ['a@e.com'] } } };
    }) as unknown as AuthorFetch;
    const roleHandlers = createPluginAuthorManagementHandlers(() => api(roleFetch));
    await expect(roleHandlers.updatePlugin({ pluginId: 'p1', update: { visibilityAudience: { type: 'matchAny', roles: ['model_admin'] } } }))
      .resolves.toMatchObject({ id: 'p1' });
    await expect(roleHandlers.updatePlugin({ pluginId: 'p1', update: { visibilityAudience: { type: 'matchAny', roles: ['admin'] } } }))
      .rejects.toThrow(/不能新增/);
    expect(vi.mocked(roleFetch).mock.calls.filter(([, options]) => (options as { method?: string }).method === 'PATCH')).toHaveLength(1);

    await expect(handlers.addMaintainer({ pluginId: 'p1', membershipId: 'm2' })).rejects.toThrow(/PLUGIN_MAINTAINER_EXISTS/);
    await expect(handlers.removeMaintainer({ pluginId: 'p1', authorizationId: 'a2' })).resolves.toBeUndefined();
    expect(calls.map(([path, method]) => `${method} ${path}`)).toEqual([
      'PATCH /api/personal/plugins/p1',
      'POST /api/personal/plugins/p1/maintainers',
      'DELETE /api/personal/plugins/p1/maintainers/a2',
    ]);
  });
});

describe('organization review updates', () => {
  const base = { id: 'p1', ghostId: 'g', name: 'G', myRole: 'creator' as const, status: 'active' as const };

  it('takes the review result and its key from the server review event', () => {
    const at = '2026-11-20T00:00:00.000Z';
    const event = (id: string, kind: 'approved' | 'rejected' | 'disabled', releaseId: string | null) =>
      ({ id, kind, at, releaseId, actorType: 'organization' });
    expect(organizationDecision({ ...base, latestRelease: { id: 'r2', version: '2', reviewStatus: 'rejected' },
      latestReviewEvent: event('e1', 'rejected', 'r2') }))
      .toMatchObject({ pluginId: 'org:p1', status: 'rejected', key: 'e1', releaseId: 'r2', version: '2', decidedAt: at });
    const delisted = { ...base, status: 'disabled' as const, disabledByAdmin: true, currentRelease: { id: 'r1', version: '1' } };
    expect(organizationDecision({ ...delisted, latestReviewEvent: event('e2', 'disabled', null) }))
      .toMatchObject({ status: 'disabled', key: 'e2', releaseId: 'r1', version: '1' });
    expect(organizationDecision({ ...delisted, latestReviewEvent: event('e3', 'disabled', null) })!.key).toBe('e3');
    expect(organizationDecision({ ...base, latestRelease: { id: 'r2', version: '2', reviewStatus: 'pending' }, latestReviewEvent: null })).toBeNull();
    expect(organizationDecision(base)).toBeNull();
  });

  it('rereads the author list only when the change signal moves', async () => {
    let token: { changedAt: string; eventCount: number; readUpdatedAt?: string | null } = {
      changedAt: '2026-11-20T00:00:00.000Z',
      eventCount: 3,
      readUpdatedAt: null,
    };
    const listPages = vi.fn(async () => ({
      plugins: [{ ...base, latestRelease: { id: 'r2', version: '2', reviewStatus: 'rejected' as const },
        latestReviewEvent: { id: 'e1', kind: 'rejected' as const, at: '2026-11-20T00:00:00.000Z', releaseId: 'r2', actorType: 'organization' } }],
      nextCursor: null,
    }));
    const changes = vi.fn(async () => token);
    const updates = createOrganizationReviewUpdates({ api: () => ({ changes, listPages }), ownerKey: () => 'owner-a' });
    await expect(updates.read()).resolves.toHaveLength(1);
    expect(updates.readUpdatedAt()).toBeNull();
    token = { ...token, readUpdatedAt: '2026-11-21T00:00:00.000Z' };
    await updates.read();
    expect(listPages).toHaveBeenCalledTimes(1);
    expect(updates.readUpdatedAt()).toBe('2026-11-21T00:00:00.000Z');
    expect(updates.isCurrent('org:p1', 'e1')).toBe(true);
    expect(updates.currentDecision('org:p1', 'e1')?.decidedAt).toBe('2026-11-20T00:00:00.000Z');
    token = { ...token, eventCount: 4 };
    await updates.read();
    expect(listPages).toHaveBeenCalledTimes(2);

    changes.mockRejectedValueOnce(new Error('offline'));
    await expect(updates.read()).rejects.toThrow('offline');
    expect(listPages).toHaveBeenCalledTimes(2);
  });

  it('reads and writes organization review read markers', async () => {
    const fetch = vi.fn(async () => ({
      readUpdatedAt: '2026-12-06T00:00:00.000Z',
      reads: { p1: 'e1' },
    })) as unknown as AuthorFetch;
    const client = api(fetch);
    await expect(client.reviewReads()).resolves.toEqual({
      readUpdatedAt: '2026-12-06T00:00:00.000Z',
      reads: { p1: 'e1' },
    });
    expect(fetch).toHaveBeenCalledWith(
      '/api/personal/plugins/review-reads',
      expect.objectContaining({ method: 'GET', expectedErrors: [{ status: 404 }, { status: 405 }] }),
    );
    await expect(client.markReviewReads([{ pluginId: 'p1', key: 'e1', decidedAt: '2026-12-05T00:00:00.000Z' }])).resolves.toEqual({
      readUpdatedAt: '2026-12-06T00:00:00.000Z',
      reads: { p1: 'e1' },
    });
    expect(fetch).toHaveBeenCalledWith(
      '/api/personal/plugins/review-reads',
      expect.objectContaining({
        method: 'PUT',
        body: { reads: [{ pluginId: 'p1', key: 'e1', decidedAt: '2026-12-05T00:00:00.000Z' }] },
        expectedErrors: [{ status: 404 }, { status: 405 }],
      }),
    );
  });

  it('shares one in-flight read per account across callers', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const changes = vi.fn(async () => { await gate; return { changedAt: '2026-11-20T00:00:00.000Z', eventCount: 1 }; });
    const listPages = vi.fn(async () => ({ plugins: [], nextCursor: null }));
    let owner = 'owner-a';
    const updates = createOrganizationReviewUpdates({ api: () => ({ changes, listPages }), ownerKey: () => owner });
    const first = updates.read();
    const second = updates.read();
    owner = 'owner-b';
    const other = updates.read();
    owner = 'owner-a';
    release();
    await Promise.all([first, second, other]);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(listPages).toHaveBeenCalledTimes(1);
  });

  it('reads per-version review results', async () => {
    const fetch = vi.fn(async () => {
      return { nextCursor: null, releases: [
        { id: 'r2', version: '2', reviewStatus: 'rejected', publishedAt: '2026-11-19T00:00:00.000Z',
          review: { outcome: 'rejected', decidedAt: '2026-11-20T00:00:00.000Z', reason: '缺少说明', actorType: 'organization' } },
        { id: 'r1', version: '1', reviewStatus: 'approved', publishedAt: '2026-11-01T00:00:00.000Z' },
      ] };
    }) as unknown as AuthorFetch;
    const page = await api(fetch).releases('p1');
    expect(page.releases[0]?.review).toEqual({ outcome: 'rejected', decidedAt: '2026-11-20T00:00:00.000Z', reason: '缺少说明', actorType: 'organization' });
    expect(page.releases[1]?.review).toBeUndefined();
  });

  it('reads the upload failure of a version and tolerates its absence or a malformed value', async () => {
    const fetch = vi.fn(async () => ({ nextCursor: null, releases: [
      { id: 'r3', version: '3', reviewStatus: 'rejected', review: null,
        uploadFailure: { code: 'SOME_FUTURE_CODE', message: '插件包校验失败' } },
      { id: 'r2', version: '2', reviewStatus: 'rejected', review: null, uploadFailure: null },
      { id: 'r1', version: '1', reviewStatus: 'rejected', review: null, uploadFailure: { code: 7 } },
      { id: 'r0', version: '0', reviewStatus: 'approved' },
    ] })) as unknown as AuthorFetch;
    const page = await api(fetch).releases('p1');
    expect(page.releases.map(release => release.uploadFailure)).toEqual([
      { code: 'SOME_FUTURE_CODE', message: '插件包校验失败' }, null, null, undefined,
    ]);
  });

  it('keeps exact counters and treats malformed ones as missing without rejecting the plugin', async () => {
    const detail = (downloadStatistics: unknown, usageStatistics: unknown) => api(vi.fn(async () => ({
      plugin: { ...summary('p1', 'a'), downloadStatistics, usageStatistics },
    })) as unknown as AuthorFetch).detail('p1');
    const max = '9'.repeat(20);
    await expect(detail({ requestCount: '0', last7DaysRequestCount: max }, { usageCount: max, usageCountLast7Days: '0' }))
      .resolves.toMatchObject({ id: 'p1', downloadStatistics: { requestCount: '0', last7DaysRequestCount: max },
        usageStatistics: { usageCount: max, usageCountLast7Days: '0' } });
    for (const bad of ['01', '1.5', '-1', '1e3', ' 1', '9'.repeat(21), 12, null]) {
      const plugin = await detail({ requestCount: bad }, { usageCount: bad });
      expect(plugin.id).toBe('p1');
      expect(plugin.downloadStatistics).toBeUndefined();
      expect(plugin.usageStatistics).toBeUndefined();
    }
    await expect(detail({ requestCount: '5', last7DaysRequestCount: 'x' }, { usageCount: '6', usageCountLast7Days: 'x' }))
      .resolves.toMatchObject({ downloadStatistics: { requestCount: '5' }, usageStatistics: { usageCount: '6' } });
    const plain = await detail(undefined, 'garbage');
    expect(plain.downloadStatistics).toBeUndefined();
    expect(plain.usageStatistics).toBeUndefined();
  });
});
