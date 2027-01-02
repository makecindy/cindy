import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicCompatProxy, type ProxyHandle } from '@cindy/anthropic-compat-proxy';
import {
  buildCodexModelsCacheKey,
  createCodexModelsCatalogCache,
  createCodexModelsCatalogObserver,
  etagMatchesIfNoneMatch,
  isCodexModelsCatalogPath,
  parseValidatedModelsCatalogBody,
  wrapRoutingWithCodexModelsCache,
  type CodexModelsInFlightLeader,
} from '../codex-models-cache.js';

const SAMPLE_CATALOG = {
  models: [
    {
      slug: 'gpt-6.3-astra',
      context_window: 272000,
      effective_context_window_percent: 95,
      supports_search_tool: true,
      tool_mode: 'code_mode_only',
    },
  ],
};

function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('unexpected address'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resClose) => server.close(() => resClose())),
      });
    });
  });
}

describe('codex-models-cache', () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      if (dispose) await dispose();
    }
  });

  async function spawnCachedProxy(
    upstreamUrl: string,
    cache: ReturnType<typeof createCodexModelsCatalogCache>,
    inFlightLeaders: WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>,
  ): Promise<ProxyHandle> {
    const handle = await createAnthropicCompatProxy({
      upstream: upstreamUrl,
      routingTransform: wrapRoutingWithCodexModelsCache(() => null, {
        cache,
        defaultUpstream: () => upstreamUrl,
        inFlightLeaders,
      }),
      responseObserver: createCodexModelsCatalogObserver({
        cache,
        inFlightLeaders,
      }),
    });
    disposers.push(() => handle.dispose());
    return handle;
  }

  it('recognizes standard /models paths and rejects custom provider paths', () => {
    expect(isCodexModelsCatalogPath('/models')).toBe(true);
    expect(isCodexModelsCatalogPath('/models?client_version=0.177.1')).toBe(true);
    expect(isCodexModelsCatalogPath('/v1/models')).toBe(true);
    expect(isCodexModelsCatalogPath('/v1/models/?client_version=0.177.1')).toBe(true);
    expect(isCodexModelsCatalogPath('/cindy-provider/p1/models')).toBe(false);
    expect(isCodexModelsCatalogPath('/responses')).toBe(false);
  });

  it('isolates cache keys by upstream, query, and auth identity without caching unauthenticated requests', () => {
    const base = 'https://chatgpt.com/backend-api/codex';
    const url = '/models?client_version=0.177.1';
    const k1 = buildCodexModelsCacheKey(base, url, {
      authorization: 'Bearer token-a',
      'chatgpt-account-id': 'acct-1',
    });
    const k1TrailingSlash = buildCodexModelsCacheKey(`${base}/`, '/models/?client_version=0.177.1', {
      Authorization: 'Bearer token-a',
      'ChatGPT-Account-Id': 'acct-1',
    });
    const kDiffToken = buildCodexModelsCacheKey(base, url, {
      authorization: 'Bearer token-b',
      'chatgpt-account-id': 'acct-1',
    });
    const kDiffAccount = buildCodexModelsCacheKey(base, url, {
      authorization: 'Bearer token-a',
      'chatgpt-account-id': 'acct-2',
    });
    const kDiffQuery = buildCodexModelsCacheKey(base, '/models?client_version=0.178.0', {
      authorization: 'Bearer token-a',
      'chatgpt-account-id': 'acct-1',
    });
    const kUnauth = buildCodexModelsCacheKey(base, url, {});

    expect(k1).not.toBeNull();
    expect(k1).toBe(k1TrailingSlash);
    expect(k1).not.toBe(kDiffToken);
    expect(k1).not.toBe(kDiffAccount);
    expect(k1).not.toBe(kDiffQuery);
    expect(kUnauth).toBeNull();
  });

  it('validates gzipped and plain JSON catalogs and rejects malformed or empty lists', () => {
    const plain = Buffer.from(JSON.stringify(SAMPLE_CATALOG), 'utf8');
    expect(parseValidatedModelsCatalogBody(plain, undefined)?.toString('utf8')).toBe(plain.toString('utf8'));
    expect(parseValidatedModelsCatalogBody(gzipSync(plain), 'gzip')?.toString('utf8')).toBe(plain.toString('utf8'));
    expect(parseValidatedModelsCatalogBody(Buffer.from(JSON.stringify({ data: [{ id: 'm1' }] })), undefined)).not.toBeNull();
    expect(parseValidatedModelsCatalogBody(Buffer.from(JSON.stringify({ models: [] })), undefined)).toBeNull();
    expect(parseValidatedModelsCatalogBody(Buffer.from('not json'), undefined)).toBeNull();
  });

  it('matches weak and strong etags for If-None-Match', () => {
    expect(etagMatchesIfNoneMatch('W/"abc"', 'W/"abc"')).toBe(true);
    expect(etagMatchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(etagMatchesIfNoneMatch('"abc"', '"other", W/"abc"')).toBe(true);
    expect(etagMatchesIfNoneMatch('"abc"', '*')).toBe(true);
    expect(etagMatchesIfNoneMatch('"abc"', '"xyz"')).toBe(false);
    expect(etagMatchesIfNoneMatch(undefined, '"abc"')).toBe(false);
  });

  it('shares cached GET /models responses across separate ephemeral proxy ports and decompresses gzip', async () => {
    let upstreamHits = 0;
    const upstream = await startMockUpstream((req, res) => {
      upstreamHits += 1;
      const body = gzipSync(Buffer.from(JSON.stringify(SAMPLE_CATALOG), 'utf8'));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        etag: 'W/"cat-v1"',
      });
      res.end(body);
    });
    disposers.push(() => upstream.close());

    const cache = createCodexModelsCatalogCache();
    const leaders = new WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>();
    const proxyA = await spawnCachedProxy(upstream.url, cache, leaders);
    const proxyB = await spawnCachedProxy(upstream.url, cache, leaders);
    expect(proxyA.url).not.toBe(proxyB.url);

    const headers = {
      authorization: 'Bearer oauth-token-1',
      'chatgpt-account-id': 'acct-shared',
    };

    const first = await fetch(`${proxyA.url}/models?client_version=0.177.1`, { headers });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual(SAMPLE_CATALOG);
    expect(upstreamHits).toBe(1);

    const second = await fetch(`${proxyB.url}/models?client_version=0.177.1`, { headers });
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).toBe('W/"cat-v1"');
    expect(await second.json()).toEqual(SAMPLE_CATALOG);
    expect(upstreamHits).toBe(1);

    const notModified = await fetch(`${proxyB.url}/models?client_version=0.177.1`, {
      headers: { ...headers, 'if-none-match': 'W/"cat-v1"' },
    });
    expect(notModified.status).toBe(304);
    expect(upstreamHits).toBe(1);

    const differentAccount = await fetch(`${proxyB.url}/models?client_version=0.177.1`, {
      headers: {
        authorization: 'Bearer oauth-token-2',
        'chatgpt-account-id': 'acct-other',
      },
    });
    expect(differentAccount.status).toBe(200);
    expect(upstreamHits).toBe(2);

    const bypassed = await fetch(`${proxyB.url}/models?client_version=0.177.1`, {
      headers: { ...headers, 'cache-control': 'no-cache' },
    });
    expect(bypassed.status).toBe(200);
    expect(upstreamHits).toBe(3);
  });

  it('coalesces concurrent cold-start GET /models requests across proxies into one upstream call', async () => {
    let upstreamHits = 0;
    let markUpstreamEntered!: () => void;
    const upstreamEntered = new Promise<void>((resolve) => {
      markUpstreamEntered = resolve;
    });
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    const upstream = await startMockUpstream((_req, res) => {
      upstreamHits += 1;
      markUpstreamEntered();
      void upstreamGate.then(() => {
        res.writeHead(200, { 'content-type': 'application/json', etag: 'W/"burst"' });
        res.end(JSON.stringify(SAMPLE_CATALOG));
      });
    });
    disposers.push(() => upstream.close());

    const cache = createCodexModelsCatalogCache();
    const leaders = new WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>();
    const proxyA = await spawnCachedProxy(upstream.url, cache, leaders);
    const proxyB = await spawnCachedProxy(upstream.url, cache, leaders);
    const headers = {
      authorization: 'Bearer oauth-burst',
      'chatgpt-account-id': 'acct-burst',
    };

    const firstReq = fetch(`${proxyA.url}/models?client_version=0.177.1`, { headers });
    await upstreamEntered;
    const secondReq = fetch(`${proxyB.url}/models?client_version=0.177.1`, { headers });
    const thirdReq = fetch(`${proxyB.url}/models?client_version=0.177.1`, { headers });
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseUpstream();

    const responses = await Promise.all([firstReq, secondReq, thirdReq]);

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(SAMPLE_CATALOG);
    }
    expect(upstreamHits).toBe(1);
  });

  it('evicts cached entries on 401 and does not hide auth failures from followers', async () => {
    let currentTime = 1_000;
    let statusToReturn = 200;
    let upstreamHits = 0;
    const upstream = await startMockUpstream((_req, res) => {
      upstreamHits += 1;
      if (statusToReturn === 401) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('token_expired');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(SAMPLE_CATALOG));
    });
    disposers.push(() => upstream.close());

    const cache = createCodexModelsCatalogCache({
      ttlMs: 1_000,
      now: () => currentTime,
    });
    const leaders = new WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>();
    const proxy = await spawnCachedProxy(upstream.url, cache, leaders);
    const headers = { authorization: 'Bearer expiring-token' };

    const ok = await fetch(`${proxy.url}/models?client_version=0.177.1`, { headers });
    expect(ok.status).toBe(200);
    expect(cache.size()).toBe(1);

    currentTime += 2_000;
    statusToReturn = 401;

    const expired = await fetch(`${proxy.url}/models?client_version=0.177.1`, { headers });
    expect(expired.status).toBe(401);
    expect(cache.size()).toBe(0);
    expect(upstreamHits).toBe(2);
  });

  it('refreshes TTL on upstream 304 revalidation and enforces LRU maxEntries', async () => {
    let currentTime = 10_000;
    let upstreamHits = 0;
    const upstream = await startMockUpstream((req, res) => {
      upstreamHits += 1;
      if (req.headers['if-none-match'] === 'W/"v1"') {
        res.writeHead(304, { etag: 'W/"v1"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', etag: 'W/"v1"' });
      res.end(JSON.stringify(SAMPLE_CATALOG));
    });
    disposers.push(() => upstream.close());

    const cache = createCodexModelsCatalogCache({
      ttlMs: 5_000,
      maxEntries: 2,
      now: () => currentTime,
    });
    const leaders = new WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>();
    const proxy = await spawnCachedProxy(upstream.url, cache, leaders);
    const headers = { authorization: 'Bearer revalidate-token' };

    expect((await fetch(`${proxy.url}/models?client_version=0.177.1`, { headers })).status).toBe(200);
    expect(upstreamHits).toBe(1);

    currentTime += 6_000;
    const revalidated = await fetch(`${proxy.url}/models?client_version=0.177.1`, {
      headers: { ...headers, 'if-none-match': 'W/"v1"' },
    });
    expect(revalidated.status).toBe(304);
    expect(upstreamHits).toBe(2);

    currentTime += 1_000;
    const cachedAgain = await fetch(`${proxy.url}/models?client_version=0.177.1`, { headers });
    expect(cachedAgain.status).toBe(200);
    expect(await cachedAgain.json()).toEqual(SAMPLE_CATALOG);
    expect(upstreamHits).toBe(2);

    cache.set('k-1', { body: Buffer.from('{"models":[{"slug":"a"}]}') });
    cache.set('k-2', { body: Buffer.from('{"models":[{"slug":"b"}]}') });
    expect(cache.size()).toBe(2);
  });

  it('preserves existing localHandler and dispatchGenerationValid guards without intercepting', async () => {
    const cache = createCodexModelsCatalogCache();
    const leaders = new WeakMap<Readonly<Record<string, string>>, CodexModelsInFlightLeader>();
    const upstream = 'https://chatgpt.com/backend-api/codex';
    const headers = { authorization: 'Bearer guarded-token' };
    const key = buildCodexModelsCacheKey(upstream, '/models?client_version=0.177.1', headers)!;
    cache.set(key, { body: Buffer.from(JSON.stringify(SAMPLE_CATALOG), 'utf8') });

    const existingHandler = async () => {};
    const wrappedLocal = wrapRoutingWithCodexModelsCache(() => ({ localHandler: existingHandler }), {
      cache,
      defaultUpstream: () => upstream,
      inFlightLeaders: leaders,
    });
    const localDecision = await wrappedLocal(undefined, {
      reqId: 1,
      method: 'GET',
      url: '/models?client_version=0.177.1',
      headers,
    });
    expect(localDecision?.localHandler).toBe(existingHandler);

    const invalidGeneration = () => false;
    const wrappedInvalid = wrapRoutingWithCodexModelsCache(
      () => ({ upstreamOverride: upstream, dispatchGenerationValid: invalidGeneration }),
      {
        cache,
        defaultUpstream: () => upstream,
        inFlightLeaders: leaders,
      },
    );
    const invalidDecision = await wrappedInvalid(undefined, {
      reqId: 2,
      method: 'GET',
      url: '/models?client_version=0.177.1',
      headers,
    });
    expect(invalidDecision?.localHandler).toBeUndefined();
    expect(invalidDecision?.dispatchGenerationValid).toBe(invalidGeneration);
  });
});
