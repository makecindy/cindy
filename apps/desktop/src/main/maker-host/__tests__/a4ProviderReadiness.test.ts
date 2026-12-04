import { listenFetchLoopback } from '../../../../../../packages/maker-core/scripts/performance/fetch-loopback.mjs';
import { createServer } from 'node:http';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setImmediate as afterResponseIo } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { loadCatalogWithSource } from '@cindy/model-providers';
import { createCatalogCache } from '../catalogCache.js';
import { createGenericOAuthService } from '../generic-oauth.js';
import { fetchProviderModels } from '../provider-model-fetch.js';
import { outboundFetch } from '../outbound-fetch.desktop.js';

const inputs = [
  'apps/desktop/src/main/maker-host/__tests__/a4ProviderReadiness.test.ts',
  ...['generic-oauth', 'generic-oauth.desktop', 'catalogCache', 'provider-model-fetch',
    'model-discovery-pages', 'model-source-snapshots', 'outbound-fetch', 'outbound-fetch.desktop',
    'createDesktopProviderService'].map(name => 'apps/desktop/src/main/maker-host/' + name + '.ts'),
  'apps/desktop/src/main/maker-ipc/register.ts', 'packages/model-providers/src/source.ts',
  'apps/desktop/vitest.config.ts', 'pnpm-lock.yaml',
];
async function fingerprint() {
  const root = path.resolve(__dirname, '../../../../../..');
  return Object.fromEntries(await Promise.all(inputs.map(async file => [
    file, createHash('sha256').update(await readFile(path.join(root, file))).digest('hex'),
  ])));
}

// Local integration benchmark for A4. A cold directory request must connect once,
// then reuse its loopback socket. Cold/warm OAuth and registry/cache controls guard
// against attributing setup or failed discovery to connection time.
// §3.2 value: exercise real fetchProviderModels/outboundFetch cold/warm reuse,
// including invalid responses. The former 30 ms sleeps guessed completion of
// the loopback probe's close and the response I/O turn. Minimal input: a closed
// readiness probe followed by two measured requests. Existing performance tier.
it.each(['claude-code', 'codex', 'pi'] as const)('attributes isolated provider preparation for %s', async agent => {
  const before = await fingerprint();
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-a4-'));
  const cache = createCatalogCache(() => directory);
  let registryFails = false;
  let invalid = false;
  const sockets = new Set<object>();
  let discoveryRequests = 0;
  let unsafeRequests = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization || req.headers['x-api-key']) unsafeRequests++;
    if (req.url === '/registry') {
      res.writeHead(registryFails ? 503 : 200);
      res.end(JSON.stringify({ version: 'test', providers: [{
        id: 'fixture', name: 'Fixture', source: 'builtin', agents: ['codex'],
        auth: { method: 'oauth' }, routing: { codex: { upstream: 'http://127.0.0.1', authStrategy: 'oauth-passthrough' } },
        models: { codex: [] },
      }] }));
    } else if (req.url === '/v1/models') {
      sockets.add(req.socket);
      discoveryRequests++;
      res.end(invalid ? '!' : '{"data":[{"id":"synthetic"}]}');
    } else { res.writeHead(404); res.end(); }
  });
  const measurements: Record<string, unknown>[] = [];
  let passed = false;
  let active = false;
  let startConnect: number | undefined;
  const connectMs: number[] = [];
  let port = 0;
  function isFixture(event: unknown) {
    const params = (event as { connectParams?: { hostname?: string; port?: string | number } }).connectParams;
    return active && params?.hostname === '127.0.0.1' && Number(params.port) === port;
  }
  const onStart = (event: unknown) => { if (isFixture(event)) startConnect = performance.now(); };
  const onConnected = (event: unknown) => {
    if (isFixture(event) && startConnect !== undefined) {
      connectMs.push(performance.now() - startConnect);
      startConnect = undefined;
    }
  };
  const begin = channel('undici:client:beforeConnect');
  const end = channel('undici:client:connected');
  let probeSocketClosed!: () => void;
  const probeClosed = new Promise<void>(resolve => { probeSocketClosed = resolve; });
  const onProbeConnected = (event: unknown) => {
    const { connectParams, socket } = event as {
      connectParams?: { hostname?: string; port?: string | number };
      socket?: { once(name: 'close', callback: () => void): void };
    };
    const address = server.address();
    if (address && typeof address !== 'string' && connectParams?.hostname === '127.0.0.1' &&
      Number(connectParams.port) === address.port) socket?.once('close', probeSocketClosed);
  };
  end.subscribe(onProbeConnected);
  try {
    port = await listenFetchLoopback(server);
    // The helper's readiness HEAD deliberately sends Connection: close. Wait for
    // that actual client socket close, so it cannot race the first cold request.
    await probeClosed;
    end.unsubscribe(onProbeConnected);
    const origin = 'http://127.0.0.1:' + port;
    let reads = 0;
    const oauth = createGenericOAuthService({ fetchImpl: async () => { throw new Error('unexpected fetch'); } });
    oauth.configureGenericOAuth({ storage: {
      read: () => { reads++; return '{"access_token":"fixture"}'; },
      readStrict: () => null, write: () => false, remove: () => false,
    } });
    for (const condition of ['cold', 'warm']) {
      const prior = reads;
      const start = performance.now();
      const connected = oauth.hasGenericOAuthLogin('fixture');
      measurements.push({ stage: 'oauth_state', condition, ms: performance.now() - start,
        connected, storageReads: reads - prior });
      expect(connected).toBe(true);
      expect(reads - prior).toBe(condition === 'cold' ? 1 : 0);
    }
    // The provider discovery origin has not yet handled any requests.
    begin.subscribe(onStart);
    end.subscribe(onConnected);
    for (const condition of ['cold', 'warm', 'invalid']) {
      invalid = condition === 'invalid';
      // The previous response body is fully consumed; release its I/O turn,
      // without introducing a wall-clock performance delay.
      if (condition !== 'cold') await afterResponseIo();
      const count = connectMs.length;
      const prior = discoveryRequests;
      let headersMs: number | null = null;
      active = true;
      const start = performance.now();
      const result = await fetchProviderModels({ agent, baseUrl: origin, authMethod: 'none', apiKey: null },
        async (url, init) => {
          if (String(url) !== origin + '/v1/models') throw new Error('unexpected fixture route');
          const sent = performance.now();
          const response = await outboundFetch(url, init);
          headersMs = performance.now() - sent;
          return response;
        });
      const elapsed = performance.now() - start;
      active = false;
      const valid = result.ok && result.models?.length === 1 && result.models[0].id === 'synthetic';
      measurements.push({ stage: 'provider_directory', condition, valid: Boolean(valid),
        validResponseMs: valid ? elapsed : null, headersMs, connectMs: connectMs.slice(count),
        requests: discoveryRequests - prior, cumulativeSockets: sockets.size });
      expect(Boolean(valid)).toBe(!invalid);
      expect(result.ok).toBe(!invalid);
      expect(discoveryRequests - prior).toBe(1);
      expect(headersMs).not.toBeNull();
      expect(sockets.size).toBe(1);
      expect(connectMs.length - count).toBe(condition === 'cold' ? 1 : 0);
    }
    for (const condition of ['empty', 'populated', 'remote_failure']) {
      registryFails = condition === 'remote_failure';
      const cacheReads: {hit: boolean; ms: number}[] = [];
      const requests: {ok: boolean; ms: number}[] = [];
      const start = performance.now();
      const result = await loadCatalogWithSource({ url: origin + '/registry' }, {
        fetchText: async url => {
          if (url !== origin + '/registry') throw new Error('unexpected registry route');
          const start = performance.now();
          const res = await outboundFetch(url);
          const body = await res.text();
          requests.push({ ok: res.ok, ms: performance.now() - start });
          if (!res.ok) throw new Error('synthetic registry failure');
          return body;
        },
        readCache: async scope => {
          const start = performance.now();
          const value = await cache.readCatalogLkg(scope);
          cacheReads.push({ hit: value !== null, ms: performance.now() - start });
          return value;
        },
        writeCache: cache.writeCatalogLkg,
      });
      measurements.push({ stage: 'registry', condition, source: result.source,
        ms: performance.now() - start, cacheReads, requests });
      expect(result.source).toBe(registryFails ? 'cache' : 'remote');
      expect(requests.map(r => r.ok)).toEqual([!registryFails]);
      expect(cacheReads.map(r => r.hit)).toEqual([condition !== 'empty']);
    }
    expect(unsafeRequests).toBe(0);
    expect(await fingerprint()).toEqual(before);
    passed = true;
  } finally {
    begin.unsubscribe(onStart);
    end.unsubscribe(onConnected);
    end.unsubscribe(onProbeConnected);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    if (process.env.CINDY_A4_JSON) {
      await writeFile(process.env.CINDY_A4_JSON + '.' + agent + '.json', JSON.stringify({
        passed, agent, node: process.version, inputs: before, after: await fingerprint(),
        measurements, unsafeRequests, discoveryRequests,
      }, null, 2), { flag: 'wx' });
    }
  }
});
