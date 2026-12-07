import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

import { PluginMarketApi, PluginMarketEndpointUnsupportedError } from '../api';
import { createDesktopPluginMarketApi } from '../api.desktop';
import sceneFixture from '../../../../../../packages/plugin-protocol/src/__tests__/fixtures/scene-wire.v3.json';
import opsFixture from '../../../../../../packages/plugin-protocol/src/__tests__/fixtures/plugin-operations-contract-v1.json';
import type { PluginUsageOperationInput } from '@cindy/plugin-protocol';

const reviewFixture = JSON.parse(readFileSync(new URL('../../../../../../packages/plugin-protocol/src/__tests__/fixtures/plugin-review-contract-v1.json', import.meta.url), 'utf8'));

describe('Plugin review HTTP contract', () => {
  it('uses explicit identity, parses overwrite responses and never falls back on 404', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reviewFixture.unrated).mockResolvedValueOnce(reviewFixture.created)
      .mockResolvedValueOnce(reviewFixture.replaced).mockResolvedValueOnce(undefined);
    const context = { token: 'test-token', assertCurrent: vi.fn() };
    const api = new PluginMarketApi(fetcher);
    expect((await api.myReview(PLUGIN_A, context)).review).toBeNull();
    expect((await api.putMyReview(PLUGIN_A, { anonymous: true, stars: 5, text: '', installedVersion: '1.0.0' }, context)).summary.count).toBe(5);
    expect((await api.putMyReview(PLUGIN_A, { anonymous: false, stars: 4, text: 'Useful', installedVersion: '1.1.0' }, context)).summary.count).toBe(5);
    await api.deleteMyReview(PLUGIN_A, context);
    expect(fetcher.mock.calls.map(call => call[1].method)).toEqual(['GET', 'PUT', 'PUT', 'DELETE']);
    for (const [, options] of fetcher.mock.calls) expect(options).toMatchObject({ token: 'test-token', skipAutoRefresh: true, skipSessionInvalidation: true });
    fetcher.mockRejectedValueOnce({ statusCode: 404 });
    await expect(api.myReview(PLUGIN_A, context)).rejects.toEqual({ statusCode: 404 });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });
});

const logger = vi.hoisted(() => ({
  warn: vi.fn(),
}));
const serverApi = vi.hoisted(() => ({ serverApiFetch: vi.fn() }));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: logger.warn, error: vi.fn() }),
}));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: serverApi.serverApiFetch }));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://plugins.example.com',
}));

const PLUGIN_A = `c${'a'.repeat(24)}`;
const PLUGIN_B = `c${'b'.repeat(24)}`;

it('reports only the bounded event contract with explicit auth and rechecks before HTTP serialization', async () => {
  const guard = vi.fn();
  const events = [{ eventId: 'event-1', releaseId: 'release-1', occurredAt: '2026-10-12T00:00:00.000Z' }];
  const fetcher = vi.fn().mockImplementation(async (_path, options) => {
    expect(options).toMatchObject({ method: 'POST', token: 'test-token', skipAutoRefresh: true, skipSessionInvalidation: true });
    expect(options.bodyFactory()).toEqual({ events });
    return { accepted: ['event-1'], duplicate: [], rejected: [] };
  });
  expect(await new PluginMarketApi(fetcher).reportUsage('plugin/id', events, { token: 'test-token', assertCurrent: guard }))
    .toMatchObject({ accepted: ['event-1'] });
  expect(fetcher.mock.calls[0][0]).toBe('/api/plugins/plugin%2Fid/usage-events');
  expect(guard).toHaveBeenCalledTimes(3);
});

const buckets = [{ eventId: 'event-1', releaseId: 'release-1', bucketStart: '2026-10-12T00:10:00.000Z', count: 42 }];
const acceptedBucket = { eventId: 'event-1', count: 42 };
const bucketAck = { format: 'usage-buckets-v1', accepted: [acceptedBucket], duplicate: [], rejected: [] };
const usageFixture = JSON.parse(readFileSync(
  new URL('../../../../../../docs/fixtures/plugin-usage-v2.json', import.meta.url), 'utf8',
));

it('sends exact bucket v1 wire with per-hop guards and no implicit sends', async () => {
  const assertCurrent = vi.fn();
  const signal = new AbortController().signal;
  const fetcher = vi.fn().mockImplementation(async (_path, options) => {
    expect(options).toMatchObject({ method: 'POST', token: 'test-token', signal,
      skipAutoRefresh: true, skipSessionInvalidation: true, redirect: 'error' });
    expect(() => options.beforeHop('https://wrong.example')).toThrow('endpoint changed');
    options.beforeHop('https://market.example/');
    expect(options.bodyFactory()).toEqual({ format: 'usage-buckets-v1', buckets });
    return bucketAck;
  });
  const result = await new PluginMarketApi(fetcher).reportUsageBuckets('plugin/id', buckets, {
    token: 'test-token', serverRoot: 'https://market.example', signal, assertCurrent,
  });
  expect(result).toEqual({ accepted: [acceptedBucket], duplicate: [], rejected: [] });
  expect(fetcher.mock.calls[0][0]).toBe('/api/plugins/plugin%2Fid/usage-buckets');
  expect(assertCurrent).toHaveBeenCalledTimes(3);
});

it('sends only the six approved v2 bucket fields even when a caller holds task context', async () => {
  const { request, accepted } = usageFixture.bucketV2;
  const fetcher = vi.fn(async (_path, options) => {
    expect(options.bodyFactory()).toEqual(request);
    return accepted;
  });
  const privateFields = usageFixture.bucketV2.invalidPrivacyFields.request.buckets[0];
  const api = new PluginMarketApi(fetcher);
  await api.reportUsageBuckets('plugin', request.buckets.map((row: { eventId: string }) =>
    ({ taskId: privateFields.taskId, url: privateFields.url, filename: 'local.txt', args: {}, ...row })),
  { token: 'test-token', serverRoot: 'https://market.example', assertCurrent: () => {} }, request.format);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('uses the golden v2 shape with a measured zero and an omitted failure count', async () => {
  const { request, ack } = opsFixture.usage;
  const api = new PluginMarketApi(vi.fn().mockImplementation(async (_path, options) => {
    expect(options?.bodyFactory?.()).toEqual(request);
    return ack;
  }));
  await api.reportUsageBuckets(PLUGIN_A, request.buckets.map(row => ({ ...row, error: 'private' })),
    { token: 'test-token', serverRoot: 'https://market.example', assertCurrent: () => {} }, 'usage-buckets-v2');
});

it('uses the golden lifecycle endpoint and drops any context outside the event whitelist', async () => {
  const { request, ack } = opsFixture.operations;
  const events = request.events.slice(0, 4) as PluginUsageOperationInput[];
  const fetcher = vi.fn().mockImplementation(async (_path, options) => {
    expect(options).toMatchObject({ method: 'POST', token: 'test-token', redirect: 'error', skipSessionInvalidation: true });
    expect(() => options.beforeHop('https://wrong.example')).toThrow('endpoint changed');
    options.beforeHop('https://market.example');
    expect(options.bodyFactory()).toEqual({ format: request.format, events });
    return { ...ack, rejected: [] };
  });
  await expect(new PluginMarketApi(fetcher).reportUsageOperations(events.map(event => ({
    ...event, ownerId: 'private', search: 'private', deviceId: 'private',
  })), { token: 'test-token', serverRoot: 'https://market.example', assertCurrent: () => {} }))
    .resolves.toEqual({ ...ack, rejected: [] });
  expect(fetcher.mock.calls[0]?.[0]).toBe('/api/plugins/usage/operations');
});

it('probes once per owner, hides an unauthorized author read and leaves old servers on legacy usage', async () => {
  const { supported, oldServer } = usageFixture.handshake;
  const { authorized, notAnAuthor } = usageFixture.authorUsage;
  const rejection = (statusCode: number) => Object.assign(new Error('unavailable'), { statusCode });
  const fetcher = vi.fn().mockResolvedValueOnce(supported.body)
    .mockResolvedValueOnce(authorized.body)
    .mockRejectedValueOnce(rejection(notAnAuthor.status))
    .mockRejectedValueOnce(rejection(oldServer.status));
  const api = new PluginMarketApi(fetcher);
  const context = { token: 'test-token', serverRoot: 'https://market.example', ownerScope: 'author', assertCurrent: () => {} };
  await expect(api.authorUsage(PLUGIN_A, context)).resolves.toEqual(authorized.body);
  await expect(api.authorUsage(PLUGIN_B, context)).resolves.toBeNull();
  await expect(api.authorUsage(PLUGIN_A, { ...context, ownerScope: 'different-account' })).resolves.toBeNull();
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
    '/api/plugins/usage/capabilities', `/api/plugins/${PLUGIN_A}/author-usage`,
    `/api/plugins/${PLUGIN_B}/author-usage`, '/api/plugins/usage/capabilities',
  ]);
});

it.each([
  { accepted: ['event-1'], duplicate: [], rejected: [] },
  { ...bucketAck, accepted: [{ eventId: 'event-1', count: 41 }] },
  { ...bucketAck, duplicate: [acceptedBucket] },
  { ...bucketAck, rejected: [{ eventId: 'unknown', code: 'EVENT_ID_CONFLICT' }] },
])('rejects malformed or mismatched bucket receipts without changing routes', async ack => {
  const fetcher = vi.fn().mockResolvedValue(ack);
  await expect(new PluginMarketApi(fetcher).reportUsageBuckets('plugin', buckets, {
    token: 'test-token', serverRoot: 'https://market.example', signal: new AbortController().signal,
    assertCurrent: () => {},
  })).rejects.toThrow('Invalid plugin usage');
  expect(fetcher).toHaveBeenCalledOnce();
});

function summary(id: string, ghostId: string) {
  return {
    id,
    ghostId,
    name: ghostId,
    description: null,
    author: null,
    scope: 'public',
    organizationId: null,
    defaultInstall: false,
    currentRelease: {
      id: `release-${ghostId}`,
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      sizeBytes: 42,
      publishedAt: '2026-07-23T00:00:00.000Z',
    },
  };
}

function removal(pluginId: string, ghostId: string) {
  return {
    pluginId,
    ghostId,
    scope: 'organization',
    organizationId: 'org-1',
    action: 'purge',
    removedAt: '2026-08-03T08:00:00.000Z',
  };
}

/** 依序吐出各页响应（自动补 schemaVersion: 2）的 fetcher mock。 */
function pagedFetcher(...pages: Array<Record<string, unknown>>) {
  const fetcher = vi.fn();
  for (const page of pages) {
    fetcher.mockResolvedValueOnce({ schemaVersion: 2, ...page });
  }
  return fetcher;
}

describe('PluginMarketApi 默认 fetcher 的日志隐私', () => {
  it('⚠️ 默认 fetcher 走 serverApiFetch 时带 redactErrorDetails + logLabel（不外泄插件 ID）', async () => {
    // 2026-08-06 review：plugin 的 path 带用户装的插件 ID,4xx/5xx 日志不得外泄它。
    serverApi.serverApiFetch.mockReset();
    serverApi.serverApiFetch.mockRejectedValueOnce(new Error('nope'));
    await expect(createDesktopPluginMarketApi().detail('cindy-github')).rejects.toBeTruthy();
    const opts = serverApi.serverApiFetch.mock.calls[0]?.[1] ?? {};
    expect(opts.redactErrorDetails).toBe(true);
    expect(opts.logLabel).toBe('/api/plugins');
    expect(opts.allowedRedactedErrorCodes).toEqual([
      'PLUGIN_NAMESPACE_CLIENT_REQUIRED',
      'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
      'PLUGIN_NAMESPACE_CONFIG_REQUIRED',
      'PLUGIN_LIST_CHANGED',
    ]);
  });
});

/** serverApiFetch 抛出的错误形状：脱敏后只剩 HTTP 状态与通用码。 */
function httpError(status: number) {
  return Object.assign(new Error(`请求失败 (${status})`), { code: status === 0 ? 'NETWORK_ERROR' : `HTTP_${status}`, statusCode: status });
}

describe('task scene index transport', () => {
  // Unit, D6: pages are sparse (including an empty intermediate page). A read accepts no matching inputs.
  it('sends only the fixed index route and opaque pagination parameters', async () => {
    const fetcher = vi.fn();
    for (const page of sceneFixture.ranking.pages) fetcher.mockResolvedValueOnce(page);
    const api = new PluginMarketApi(fetcher, () => '2.0.0');
    expect(await api.sceneIndex(() => {})).toEqual(sceneFixture.ranking.pages.map(page => page.plugins).flat());
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      '/api/plugins/catalog/scene-index?limit=50',
      '/api/plugins/catalog/scene-index?limit=50&cursor=opaque-page-two',
      '/api/plugins/catalog/scene-index?limit=50&cursor=opaque-page-three',
    ]);
    for (const [, options] of fetcher.mock.calls) {
      expect(options.body).toBeUndefined();
      expect(options.headers['x-cindy-version']).toBe('2.0.0');
    }
  });

  it('memoizes a missing route without requesting the legacy catalog', async () => {
    const fetcher = vi.fn().mockRejectedValue(httpError(404));
    const api = new PluginMarketApi(fetcher);
    expect(await api.sceneIndex(() => {})).toEqual([]);
    expect(await api.sceneIndex(() => {})).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('discards a partial index when the task-device account changes', async () => {
    const fetcher = vi.fn().mockResolvedValue(sceneFixture.ranking.pages[0]);
    const guard = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('scope changed'); });
    await expect(new PluginMarketApi(fetcher).sceneIndex(guard)).rejects.toThrow('scope changed');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

/** 模拟尚未部署 v7.5 读取接口的旧 plugin-server。 */
function legacyServer(plugins: unknown[], onUnknown: (path: string) => never = (path) => {
  throw httpError(path === '/api/plugins/resolve?usage=none' ? 404 : 400);
}) {
  const fetcher = vi.fn();
  fetcher.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/plugins?')) return { schemaVersion: 2, plugins, nextCursor: null };
    return onUnknown(path);
  });
  return fetcher;
}

describe('PluginMarketApi 旧服务端兼容', () => {
  // unit：客户端 62588f5ff0 先于服务端 eb701e0d4 上线；旧服务端把 defaults 当插件 ID（400），没有 resolve（404）。
  it('reads the full catalog when defaults, resolve and catalog do not exist, and remembers it', async () => {
    const fetcher = legacyServer([summary(PLUGIN_A, 'alpha'), { ...summary(PLUGIN_B, 'beta'), publisherKind: 'personal' }]);
    const api = new PluginMarketApi(fetcher, undefined, () => 'https://plugins.example.com', () => 0);
    await expect(api.defaults()).rejects.toBeInstanceOf(PluginMarketEndpointUnsupportedError);

    const resolved = await api.resolve([{ key: 'a', pluginId: PLUGIN_A }, { key: 'b', ghostId: 'beta', namespace: null },
      { key: 'missing', ghostId: 'gamma', namespace: null }]);
    expect(resolved.results.map(row => [row.key, row.status])).toEqual([['a', 'available'], ['b', 'available'], ['missing', 'unavailable']]);

    const page = await api.catalog({ limit: 1, sort: 'default' });
    expect(page.sort).toBeUndefined();
    expect(page.plugins.map(plugin => plugin.id)).toEqual([PLUGIN_A]);
    expect(page.counts).toMatchObject({ all: 2, public: 2, official: 0, community: 1 });
    expect((await api.catalog({ limit: 1, cursor: page.nextCursor })).plugins.map(plugin => plugin.id)).toEqual([PLUGIN_B]);
    // 记住旧服务端后不再逐个撞 404 / 400。
    expect(fetcher.mock.calls.map(call => String(call[0])).filter(path => !path.startsWith('/api/plugins?')))
      .toEqual(['/api/plugins/defaults?limit=100&usage=none']);
  });

  // Unit: a rollback during paging must signal a restart before using the local offset format.
  it.each([404, 405])('restarts filtered paging after HTTP %i confirms a legacy endpoint', async status => {
    const fetcher = legacyServer([summary(PLUGIN_A, 'alpha')], () => { throw httpError(status); });
    const api = new PluginMarketApi(fetcher);
    const options = { scope: 'public', filter: 'official-model-engines' } as const;
    await expect(api.catalog({ ...options, cursor: 'server-cursor' })).rejects.toMatchObject({ code: 'PLUGIN_LIST_CHANGED' });
    await expect(api.catalog({ ...options, cursor: 'server-cursor' })).rejects.toMatchObject({ code: 'PLUGIN_LIST_CHANGED' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(api.catalog(options)).resolves.toMatchObject({ plugins: [{ id: PLUGIN_A }], nextCursor: null });
  });

  it('falls back when only resolve is missing (404) and probes again after the memo expires', async () => {
    let now = 0;
    const fetcher = legacyServer([summary(PLUGIN_A, 'alpha')]);
    const api = new PluginMarketApi(fetcher, undefined, () => 'https://plugins.example.com', () => now);
    expect((await api.resolve([{ key: 'a', pluginId: PLUGIN_A }])).results[0]!.status).toBe('available');
    now = 11 * 60_000;
    await api.resolve([{ key: 'a', pluginId: PLUGIN_A }]);
    expect(fetcher.mock.calls.filter(call => call[0] === '/api/plugins/resolve?usage=none')).toHaveLength(2);
  });

  it('does not match an organization plugin with unknown namespace to a public target', async () => {
    const org = { ...summary(PLUGIN_A, 'alpha'), scope: 'organization', organizationId: 'org-1' };
    const api = new PluginMarketApi(legacyServer([org]), undefined, () => 'https://plugins.example.com', () => 0);
    const resolved = await api.resolve([{ key: 'root', ghostId: 'alpha', namespace: null }]);
    expect(resolved.results).toEqual([{ key: 'root', status: 'unavailable' }]);
  });

  it.each([0, 401, 403, 500, 503])('does not fall back on HTTP %i', async (status) => {
    const fetcher = legacyServer([summary(PLUGIN_A, 'alpha')], () => { throw httpError(status); });
    const api = new PluginMarketApi(fetcher);
    await expect(api.defaults()).rejects.toMatchObject({ statusCode: status });
    await expect(api.resolve([{ key: 'a', pluginId: PLUGIN_A }])).rejects.toMatchObject({ statusCode: status });
    await expect(api.catalog()).rejects.toMatchObject({ statusCode: status });
    expect(fetcher.mock.calls.some(call => String(call[0]).startsWith('/api/plugins?'))).toBe(false);
  });

  it('keeps a catalog 400 as an error when the server does have defaults', async () => {
    const fetcher = vi.fn();
    fetcher.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/plugins/defaults')) return { schemaVersion: 2, plugins: [], nextCursor: null };
      throw httpError(400);
    });
    await expect(new PluginMarketApi(fetcher).catalog({ query: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    expect(fetcher.mock.calls.some(call => String(call[0]).startsWith('/api/plugins?'))).toBe(false);
  });

  it.each([404, 405, 400])('keeps the absent recommendations route fallback for HTTP %i', async (status) => {
    const fetcher = legacyServer([], () => { throw httpError(status); });
    const api = new PluginMarketApi(fetcher);
    await expect(api.recommendations('public')).rejects.toBeInstanceOf(PluginMarketEndpointUnsupportedError);
    await expect(api.recommendations()).rejects.toBeInstanceOf(PluginMarketEndpointUnsupportedError);
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/plugins/recommendations?publishers=public&usage=none',
      ...(status === 400 ? ['/api/plugins/defaults?limit=100&usage=none'] : []),
    ]);
  });
});

describe('PluginMarketApi', () => {
  // Unit: one HTTP call for either server generation. Verify the existing version
  // and simulator migration signals survive when the recommendation query opts in.
  it.each([false, true])('reads recommendations from servers with public opt-in support %s', async (supportsPublic) => {
    const official = { ...summary(PLUGIN_A, 'alpha'), publisherKind: 'official' };
    const community = { ...summary(PLUGIN_B, 'beta'), publisherKind: 'personal' };
    const unattributed = { ...summary(`c${'c'.repeat(24)}`, 'gamma'), publisherKind: null };
    const oldResponse = { plugins: [official], windowStart: '2026-11-08T08:35:00.000Z', windowEnd: '2026-11-09T08:35:00.000Z' };
    const fetcher = pagedFetcher(oldResponse, supportsPublic ? { ...oldResponse, plugins: [official, community, unattributed] } : oldResponse);
    const api = new PluginMarketApi(fetcher, () => '1.2.3');
    expect((await api.recommendations()).plugins.map(plugin => plugin.id)).toEqual([PLUGIN_A]);
    expect((await api.recommendations('public')).plugins.map(plugin => plugin.id))
      .toEqual(supportsPublic ? [PLUGIN_A, PLUGIN_B, unattributed.id] : [PLUGIN_A]);
    expect(fetcher.mock.calls.map(([path, options]) => [path, options.headers])).toEqual([
      ['/api/plugins/recommendations?usage=none', { 'x-cindy-version': '1.2.3', 'x-cindy-plugin-migrations': 'simulator-id-v1' }],
      ['/api/plugins/recommendations?publishers=public&usage=none', { 'x-cindy-version': '1.2.3', 'x-cindy-plugin-migrations': 'simulator-id-v1' }],
    ]);
  });

  // unit：v7.5 市场必须按页读取；旧 listAll 用例不能证明首屏不会追完整目录。
  it('reads one catalog page and preserves complete query counts without following its cursor', async () => {
    const fetcher = pagedFetcher({ plugins: [summary(PLUGIN_A, 'alpha')], nextCursor: 'next-page',
      counts: { all: 200, public: 200, organization: 0, personal: 0, official: 145, community: 53 } });
    const result = await new PluginMarketApi(fetcher).catalog({ query: 'alpha', limit: 12 });
    expect(result.plugins).toHaveLength(1);
    expect(result.counts).toMatchObject({ all: 200, official: 145, community: 53 });
    expect(result.nextCursor).toBe('next-page');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![0]).toContain('/api/plugins/catalog?');
  });

  // Unit: the optional filter acknowledgement is the compatibility boundary. An ignored query must remain distinguishable.
  it.each([undefined, 'official-model-engines'] as const)('preserves filter acknowledgement %s', async filterApplied => {
    const fetcher = pagedFetcher({ plugins: [{ ...summary(PLUGIN_A, 'alpha'), publisherKind: 'official' }],
      nextCursor: null, counts: null, ...(filterApplied ? { filterApplied } : {}) });
    const result = await new PluginMarketApi(fetcher).catalog({ scope: 'public', filter: 'official-model-engines' });
    expect(result.filterApplied).toBe(filterApplied);
    expect(result.plugins).toHaveLength(1);
    expect(fetcher.mock.calls[0]![0]).toContain('filter=official-model-engines');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  // Response capabilities must match the originating request, including ordinary market sorts.
  it.each([undefined, 'updated'])('rejects a filter acknowledgement for an unfiltered %s request', async sort => {
    const fetcher = pagedFetcher({ plugins: [{ ...summary(PLUGIN_A, 'alpha'), publisherKind: 'official' }],
      nextCursor: null, counts: null, filterApplied: 'official-model-engines' });
    await expect(new PluginMarketApi(fetcher).catalog({ scope: 'public', ...(sort ? { sort } : {}) }))
      .rejects.toThrow(/filter/i);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  // Unit: the HTTP catalog adapter must preserve the new optional wire value
  // without treating legacy responses as sorted.
  it('accepts server-defined sort keys and keeps labels as trimmed text', async () => {
    const sort = 'region_mix_2';
    const sorts = [
      { key: sort, label: '  <b>按地区</b>  ', metric: { kind: 'count', label: '  地区热度  ' } },
      { key: 'updated', label: '最近更新', metric: { kind: 'future', label: '不可展示' } },
    ];
    const fetcher = pagedFetcher(
      { plugins: [{ ...summary(PLUGIN_A, 'alpha'), sortValue: 286849 }, { ...summary(PLUGIN_B, 'beta'), sortValue: '286849' }],
        nextCursor: 'sorted-cursor', counts: null, sort, sorts, metric: { kind: 'date', label: '忽略顶层值' } },
      { plugins: [{ ...summary(PLUGIN_B, 'beta'), sortValue: 0 }], nextCursor: null, counts: null, sort, sorts },
    );
    const api = new PluginMarketApi(fetcher);
    const first = await api.catalog({ sort: 'default', query: 'alpha', counts: false });
    expect(first.sorts).toEqual([
      { key: sort, label: '<b>按地区</b>', metric: { kind: 'count', label: '地区热度' } },
      { key: 'updated', label: '最近更新' },
    ]);
    expect(first.sort).toBe(sort);
    expect(first).not.toHaveProperty('metric');
    expect(first.plugins.map(plugin => plugin.sortValue)).toEqual([286849, undefined]);
    const second = await api.catalog({ sort, cursor: first.nextCursor, query: 'alpha', counts: false });
    expect(second).toMatchObject({ sort, plugins: [{ id: PLUGIN_B, sortValue: 0 }] });
    const paths = fetcher.mock.calls.map(([value]) => new URL(String(value), 'https://example.test'));
    expect(paths.map(path => [path.searchParams.get('sort'), path.searchParams.get('cursor')]))
      .toEqual([['default', null], [sort, 'sorted-cursor']]);
  });

  // Unit: malformed optional values are omitted before the catalog reaches IPC.
  it.each([
    [{ kind: 'count', label: '热度' }, -1, undefined],
    [{ kind: 'count', label: '热度' }, Number.MAX_SAFE_INTEGER + 1, undefined],
    [{ kind: 'count', label: '更'.repeat(25) }, 12, undefined],
    [{ kind: 'unknown', label: '热度' }, 12, undefined],
    [{ kind: 'date', label: '更新时间' }, '2026-11-20T02:41:00.000Z', '2026-11-20T02:41:00.000Z'],
    [{ kind: 'date', label: '更新时间' }, '2026-02-30T00:00:00Z', undefined],
    [{ kind: 'date', label: '更新时间' }, '2026-11-20', undefined],
  ])('projects only valid row metric values for %j and %j', async (metric, sortValue, expected) => {
    const fetcher = pagedFetcher({ plugins: [{ ...summary(PLUGIN_A, 'alpha'), sortValue }],
      nextCursor: null, counts: null, sort: 'rank', sorts: [{ key: 'rank', label: '排序', metric }] });
    const result = await new PluginMarketApi(fetcher).catalog({ sort: 'default' });
    expect(result.sorts).toHaveLength(1);
    expect(result.plugins.map(plugin => plugin.sortValue)).toEqual([expected]);
  });

  // Unit: bad optional metadata hides sorting while preserving usable market rows.
  it.each([
    ['missing', undefined],
    ['empty', []],
    ['oversized', Array.from({ length: 21 }, (_, i) => ({ key: i ? `extra_${i}` : 'updated', label: '选项' }))],
    ['duplicate keys', [{ key: 'updated', label: '更新' }, { key: 'updated', label: '再次更新' }]],
    ['invalid key', [{ key: 'updated', label: '更新' }, { key: 'INVALID', label: '无效' }]],
    ['blank label', [{ key: 'updated', label: '   ' }]],
    ['long label', [{ key: 'updated', label: '更'.repeat(25) }]],
    ['missing effective key', [{ key: 'trending', label: '最近热门' }]],
  ])('ignores %s sort options without discarding the catalog', async (_description, sorts) => {
    const fetcher = pagedFetcher({ plugins: [summary(PLUGIN_A, 'alpha')], nextCursor: 'cursor',
      counts: null, sort: 'updated', sorts });
    const result = await new PluginMarketApi(fetcher).catalog({ sort: 'default', counts: false });
    expect(result.plugins.map(plugin => plugin.id)).toEqual([PLUGIN_A]);
    expect(result.sort).toBe('updated');
    expect(result.sorts).toBeUndefined();
    expect(result.plugins.map(plugin => plugin.sortValue)).toEqual([undefined]);
  });

  it('rejects incomplete target responses instead of interpreting them as missing installations', async () => {
    const fetcher = pagedFetcher({ results: [], currentOrganization: null, removals: [] });
    await expect(new PluginMarketApi(fetcher).resolve([{ key: 'installed', pluginId: PLUGIN_A }])).rejects.toThrow();
    expect(fetcher.mock.calls[0]![0]).toBe('/api/plugins/resolve?usage=none');
  });

  it('paginates with opaque cursors and deduplicates repeated ids', async () => {
    const fetcher = pagedFetcher(
      { plugins: [summary(PLUGIN_A, 'alpha')], nextCursor: PLUGIN_A },
      {
        plugins: [summary(PLUGIN_A, 'alpha'), summary(PLUGIN_B, 'beta')],
        nextCursor: null,
      },
    );
    const api = new PluginMarketApi(fetcher, () => '1.2.3');

    await expect(api.listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_A }, { id: PLUGIN_B }],
      removals: [],
    });
    expect(fetcher.mock.calls[1]?.[0]).toContain(`cursor=${PLUGIN_A}`);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      headers: { 'x-cindy-version': '1.2.3' },
      timeoutMs: 15_000,
    });
  });

  it('sends the client version on detail and download unchanged', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce({
        schemaVersion: 2,
        plugin: {
          ...summary(PLUGIN_A, 'alpha'),
          currentRelease: {
            ...summary(PLUGIN_A, 'alpha').currentRelease,
            manifest: {
              schemaVersion: 2, id: 'alpha', name: 'alpha', version: '1.0.0', kind: 'chip',
              entry: 'index.js', slots: ['tool'], tools: [{ name: 'help', description: 'Help' }],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        url: 'https://downloads.example.test/plugin.cindy',
        expiresAt: '2099-01-01T00:00:00.000Z',
        sha256: 'a'.repeat(64),
        sizeBytes: 42,
      });
    const api = new PluginMarketApi(fetcher, () => '0.0.0-dev');
    await api.detail(PLUGIN_A);
    await api.download(PLUGIN_A, 'release-alpha');
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ headers: { 'x-cindy-version': '0.0.0-dev' } });
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ headers: { 'x-cindy-version': '0.0.0-dev' } });
    expect(fetcher.mock.calls.map((call) => call[1]?.headers?.['x-cindy-version'])).toEqual(['0.0.0-dev', '0.0.0-dev']);
  });

  // Unit: update history is opt-in; invalid optional entries cannot break the detail.
  it('keeps validated top-level update history on detail requests that opt in', async () => {
    const latest = { version: '1.0.0', publishedAt: '2026-07-23T00:00:00.000Z', releaseNotes: '<b>Plain text</b>' };
    const response = {
      plugin: {
        ...summary(PLUGIN_A, 'alpha'),
        currentRelease: {
          ...summary(PLUGIN_A, 'alpha').currentRelease,
          manifest: {
            schemaVersion: 2, id: 'alpha', name: 'alpha', version: '1.0.0', kind: 'chip',
            entry: 'index.js', slots: ['tool'], tools: [{ name: 'help', description: 'Help' }],
          },
        },
      },
      updates: [latest, null, { ...latest, publishedAt: 'invalid' }, { ...latest, releaseNotes: ' ' },
        { ...latest, version: 'a'.repeat(33) }],
    };
    const fetcher = pagedFetcher(response, response, { ...response, updates: {} });
    const api = new PluginMarketApi(fetcher);
    expect(await api.detail(PLUGIN_A)).not.toHaveProperty('updates');
    expect(await api.detail(PLUGIN_A, { readmeLocale: 'zh-CN', includeUpdates: true, usage: 'week' })).toMatchObject({ updates: [latest] });
    expect(await api.detail(PLUGIN_A, { includeUpdates: true })).toMatchObject({ updates: [] });
    expect(fetcher.mock.calls.map(([request]) => request)).toEqual([
      `/api/plugins/${PLUGIN_A}?usage=none`,
      `/api/plugins/${PLUGIN_A}?usage=week&readmeLocale=zh-CN&includeUpdates=true`,
      `/api/plugins/${PLUGIN_A}?usage=none&includeUpdates=true`,
    ]);
  });

  it('deduplicates removals by pluginId across pages keeping the first-seen notice', async () => {
    const fetcher = pagedFetcher(
      {
        plugins: [],
        removals: [removal(PLUGIN_A, 'alpha')],
        nextCursor: PLUGIN_A,
      },
      {
        plugins: [],
        removals: [
          // 同 pluginId 但内容不同的后到通告必须被丢弃(保首见)。
          { ...removal(PLUGIN_A, 'alpha'), removedAt: '2026-08-04T00:00:00.000Z' },
          removal(PLUGIN_B, 'beta'),
        ],
        nextCursor: null,
      },
    );

    await expect(new PluginMarketApi(fetcher).listAll()).resolves.toMatchObject({
      plugins: [],
      removals: [
        { pluginId: PLUGIN_A, removedAt: '2026-08-03T08:00:00.000Z' },
        { pluginId: PLUGIN_B },
      ],
    });
  });

  it('keeps active plugins over conflicting removals across pages', async () => {
    const fetcher = pagedFetcher(
      {
        plugins: [],
        removals: [removal(PLUGIN_A, 'alpha'), removal(PLUGIN_B, 'beta')],
        nextCursor: PLUGIN_A,
      },
      { plugins: [summary(PLUGIN_A, 'alpha')], removals: [], nextCursor: null },
    );

    await expect(new PluginMarketApi(fetcher).listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_A }],
      removals: [{ pluginId: PLUGIN_B }],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'market removal ignored because plugin is active',
      { pluginId: PLUGIN_A },
    );
  });

  it('fails closed when the server still returns schema v1', async () => {
    const api = new PluginMarketApi(
      vi.fn().mockResolvedValue({
        schemaVersion: 1,
        plugins: [],
        nextCursor: null,
      }),
    );

    await expect(api.listAll()).rejects.toThrow('schemaVersion');
  });

  it('rejects a cursor that does not advance', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      schemaVersion: 2,
      plugins: [],
      nextCursor: PLUGIN_A,
    });
    const api = new PluginMarketApi(fetcher);

    await expect(api.listAll()).rejects.toThrow('游标未前进');
  });

  it('surfaces currentOrganization from the completed list response', async () => {
    const fetcher = pagedFetcher(
      {
        plugins: [summary(PLUGIN_A, 'alpha')],
        nextCursor: PLUGIN_A,
        currentOrganization: { organizationId: 'org-acme', pluginPrefix: 'acme' },
      },
      {
        plugins: [summary(PLUGIN_B, 'beta')],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-acme', pluginPrefix: 'acme' },
      },
    );

    await expect(new PluginMarketApi(fetcher).listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_A }, { id: PLUGIN_B }],
      currentOrganization: { organizationId: 'org-acme', pluginPrefix: 'acme' },
    });
  });

  // 服务端是否每页都重复下发 currentOrganization 没有写进契约。若它只在首页带,
  // 逐页覆盖会让后续页的 null 抹掉身份事实,多页目录的组织就永远缓存不到前缀。
  // 上面那条用例两页都带了值,所以在"每页重复"的假设下必过、抓不到这个问题。
  it('keeps the first non-null currentOrganization across later pages that omit it', async () => {
    const fetcher = pagedFetcher(
      {
        plugins: [summary(PLUGIN_A, 'alpha')],
        nextCursor: PLUGIN_A,
        currentOrganization: { organizationId: 'org-acme', pluginPrefix: 'acme' },
      },
      {
        plugins: [summary(PLUGIN_B, 'beta')],
        nextCursor: null,
        currentOrganization: null,
      },
    );

    await expect(new PluginMarketApi(fetcher).listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_A }, { id: PLUGIN_B }],
      currentOrganization: { organizationId: 'org-acme', pluginPrefix: 'acme' },
    });
  });

  it('rejects a later page whose organization namespace conflicts with the first-page identity', async () => {
    const fetcher = pagedFetcher(
      {
        plugins: [], nextCursor: PLUGIN_A,
        currentOrganization: { organizationId: 'org-acme', orgSlug: 'acme', pluginPrefix: 'acme' },
      },
      {
        plugins: [{ ...summary(PLUGIN_B, 'beta'), scope: 'organization',
          organizationId: 'org-other', namespace: 'other' }],
        nextCursor: null,
      },
    );
    await expect(new PluginMarketApi(fetcher).listAll()).rejects.toThrow('namespace');
  });

  it('rejects conflicting organization facts across pages even with empty listings', async () => {
    const fetcher = pagedFetcher(
      { plugins: [], nextCursor: PLUGIN_A,
        currentOrganization: { organizationId: 'org-acme', orgSlug: 'acme', pluginPrefix: 'acme' } },
      { plugins: [], nextCursor: null,
        currentOrganization: { organizationId: 'org-other', orgSlug: 'other', pluginPrefix: 'other' } },
    );
    await expect(new PluginMarketApi(fetcher).listAll()).rejects.toThrow('currentOrganization');
  });

  it('keeps a null currentOrganization as a personal-identity fact', async () => {
    const fetcher = pagedFetcher({
      plugins: [summary(PLUGIN_A, 'alpha')],
      nextCursor: null,
      currentOrganization: null,
    });

    await expect(new PluginMarketApi(fetcher).listAll()).resolves.toMatchObject({
      currentOrganization: null,
    });
  });

  it('keeps one organization access error across pages and rejects a disagreement', async () => {
    const organization = { organizationId: 'org-acme', orgSlug: 'acme', pluginPrefix: 'acme' };
    const accessError = { code: 'PLUGIN_NAMESPACE_CONFIG_REQUIRED', message: '暂不可用' };
    const consistent = pagedFetcher(
      {
        plugins: [summary(PLUGIN_A, 'alpha')],
        nextCursor: 'cursor-1',
        currentOrganization: organization,
        organizationAccessError: accessError,
      },
      {
        plugins: [summary(PLUGIN_B, 'beta')],
        nextCursor: null,
        currentOrganization: organization,
        organizationAccessError: accessError,
      },
    );
    await expect(new PluginMarketApi(consistent).listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_A }, { id: PLUGIN_B }],
      removals: [],
      organizationAccessError: accessError,
    });

    const changedReason = pagedFetcher(
      {
        plugins: [summary(PLUGIN_A, 'alpha')],
        nextCursor: 'cursor-1',
        currentOrganization: organization,
        organizationAccessError: {
          code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
          message: '稍后重试',
        },
      },
      {
        plugins: [summary(PLUGIN_B, 'beta')],
        nextCursor: null,
        currentOrganization: organization,
        organizationAccessError: accessError,
      },
    );
    await expect(new PluginMarketApi(changedReason).listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_A }, { id: PLUGIN_B }],
      organizationAccessError: {
        code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
        message: '稍后重试',
      },
    });

    const disagreed = pagedFetcher(
      {
        plugins: [summary(PLUGIN_A, 'alpha')],
        nextCursor: 'cursor-1',
        currentOrganization: organization,
        organizationAccessError: accessError,
      },
      {
        plugins: [summary(PLUGIN_B, 'beta')],
        nextCursor: null,
        currentOrganization: organization,
      },
    );
    await expect(new PluginMarketApi(disagreed).listAll()).rejects.toThrow('organizationAccessError');
  });

  it('restarts the catalog once after PLUGIN_LIST_CHANGED and does not loop', async () => {
    const changed = Object.assign(new Error('changed'), {
      code: 'PLUGIN_LIST_CHANGED',
      statusCode: 409,
    });
    const restarted = vi.fn()
      .mockResolvedValueOnce({
        schemaVersion: 2,
        plugins: [summary(PLUGIN_A, 'alpha')],
        nextCursor: 'cursor-1',
        currentOrganization: { organizationId: 'org-acme', orgSlug: 'acme', pluginPrefix: 'acme' },
      })
      .mockRejectedValueOnce(changed)
      .mockResolvedValueOnce({
        schemaVersion: 2,
        plugins: [summary(PLUGIN_B, 'beta')],
        nextCursor: null,
        currentOrganization: { organizationId: 'org-acme', orgSlug: 'acme', pluginPrefix: 'acme' },
      });
    await expect(new PluginMarketApi(restarted).listAll()).resolves.toMatchObject({
      plugins: [{ id: PLUGIN_B }],
    });
    expect(restarted).toHaveBeenCalledTimes(3);
    expect(String(restarted.mock.calls[2]?.[0])).not.toContain('cursor=');

    const stuck = vi.fn().mockRejectedValue(changed);
    await expect(new PluginMarketApi(stuck).listAll()).rejects.toMatchObject({
      code: 'PLUGIN_LIST_CHANGED',
    });
    expect(stuck).toHaveBeenCalledTimes(2);
  });
});
