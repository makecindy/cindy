import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsSync from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.ts';
import { createOfficialModelPager } from '../../../desktop/src/main/plugin-market/officialModelPageCore.ts';
import { pluginMarketIpcError } from '../../../desktop/src/main/plugin-market/ipcError.ts';
import { createServerApiClient } from '../../../desktop/src/main/serverApiClient.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { MODEL_PAGE, CANCEL_MODEL_PAGE, MODEL_CONNECTION_HEADER } from '../../../desktop/src/shared/officialModelPaging.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { pluginMarketIpcBindings } from '../ipc-bindings/plugin-market.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServer } from '../server.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostOfficialModelPages } from './official-model-pages.ts';
import { createHostPluginMarketFetcher } from './plugin-market-reads.ts';

const endpoint = () => 'https://market.invalid';
const version = () => '1.0.0';
const owner = { dataOwnerId: 'fixture', ownerGeneration: 1 };
const entries = HOST_IPC_FAMILIES['plugin-market'];
import { market, official, row, rows, scenarios } from '../../../desktop/src/main/plugin-market/__tests__/officialModelMarketFixture.ts';

async function host(t, upstream, intercept, clientVersion = version) {
  const profile = process.env.CINDY_MODEL_RESTART_FIXTURE ?? await fs.mkdtemp(path.join(os.tmpdir(), 'model-page-'));
  configureUserDataDir(profile);
  if (!process.env.CINDY_MODEL_RESTART_FIXTURE) t.after(() => fs.rm(profile, { recursive: true, force: true }));
  t.mock.method(hostOutbound, 'outboundFetch', (url, init, check) => { check(); return upstream.fetch(url, init); });
  const request = createHostServerApi({ token: upstream.auth.getAccessToken, refresh: upstream.auth.refresh,
    invalidate: upstream.auth.invalidateSession, locale: () => 'en' });
  const pages = createHostOfficialModelPages({ request, endpoint, version, ownerKey: () => 'fixture-1' });
  const bindings = pluginMarketIpcBindings({ pluginMarket: { pages, owner: () => owner, isBoundaryPending: () => false } });
  const instance = randomUUID();
  const ipcRoute = createHostIpcRoute({ entries, bindings, instanceId: instance, readOwnerStamp: () => owner });
  const server = createHostServer({ instanceId: instance, token: 'local-fixture', ipcRoute, officialModelPages: pages,
    events: { replay: () => ({ events: [] }), subscribe: () => () => {} } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const life = new AbortController();
  const stream = { id: randomUUID(), instance, owner, signal: life.signal };
  const headers = { authorization: 'Bearer local-fixture', 'x-cindy-host-instance': instance,
    [MODEL_CONNECTION_HEADER]: stream.id, 'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': '1' };
  t.after(async () => { life.abort(); server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const connected = await fetch(baseUrl + '/events?protocol=2', { signal: life.signal, headers });
  assert.equal(connected.status, 200);
  // Consume the event stream through disconnect, as the native bridge does.
  void connected.body.pipeTo(new WritableStream(), { signal: life.signal }).catch(() => {});
  const proxy = createHostIpcProxy({ modelConnection: () => stream, readClientVersion: clientVersion, readUiLocale: () => 'zh-CN', baseUrl,
    ...(intercept && { fetch: intercept }), token: 'local-fixture', instanceId: instance, readOwner: () => ({ ...owner, canEnterApp: true }) });
  const window = () => {
    const lifetime = new AbortController();
    const document = { id: randomUUID(), signal: lifetime.signal };
    const invoke = (key, args = []) => proxy.invoke(entries.find(entry => entry.channel === key), args, document);
    return { id: document.id, close: () => lifetime.abort(), read: () => invoke(MODEL_PAGE), cancel: () => invoke(CANCEL_MODEL_PAGE) };
  };
  return { window, profile, pages, headers, stream, baseUrl };
}

for (const scenario of [...scenarios, 'mixedVersion']) test('official model page parity: ' + scenario, async t => {
  const upstream = market(scenario);
  let desktopVersion = scenario === 'mixedVersion' ? '2.0.0' : version();
  const clientVersion = () => desktopVersion;
  const { window } = await host(t, upstream, undefined, clientVersion);
  const reference = market(scenario);
  const client = createServerApiClient({ fetch: reference.fetch, locale: () => 'zh-CN', auth: reference.auth,
    log: { warn() {}, info() {}, error() {} } });
  const api = new PluginMarketApi(createHostPluginMarketFetcher(client, endpoint), clientVersion, endpoint);
  const read = createOfficialModelPager();
  const expected = await read(null, 'embedded', { catalog: options => api.catalog(options), detail: id => api.detail(id) },
    () => true, () => {}).then(value => ({ value }), error => ({ error: pluginMarketIpcError(error)?.code ?? 'INTERNAL' }));
  const actual = await window().read().then(value => ({ value }), error => ({ error: error.code }));
  assert.deepEqual(upstream.calls, reference.calls);
  assert.equal(upstream.refreshes(), scenario === 'legacy401' ? 1 : 0);
  assert.equal(reference.refreshes(), upstream.refreshes());
  if (scenario === 'mixedVersion') {
    desktopVersion = '3.0.0';
    assert.deepEqual(await window().read(), expected.value);
    assert.deepEqual(upstream.calls.slice(3).map(call => call[3]), Array(3).fill(desktopVersion));
  }
  if (scenario === 'defaults200' || scenario === 'defaults403') {
    assert.deepEqual(actual, expected);
    assert.ok(actual.error);
    assert.equal(upstream.calls.length, 2);
  } else {
    assert.deepEqual(actual, expected);
    if (scenario === 'catalog403' || scenario === 'legacy403') assert.equal(actual.error, 'PERMISSION_DENIED');
    else {
      assert.deepEqual(actual.value.officialIds, official.map(i => i.id));
      assert.deepEqual(actual.value.items.map(i => i.pluginId), scenario === 'detail403' ? [] : [rows[100].id]);
      assert.equal(actual.value.incomplete, scenario === 'detail403');
      assert.equal(actual.value.totalOfficial, ['modern', 'detail403', 'mixedVersion'].includes(scenario) ? null : 2);
    }
  }
});

test('retired registrations do not hold the live picker behind the first acknowledgement', { timeout: 10_000 }, async t => {
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  let posts = 0, settled = 0;
  const { window } = await host(t, market('modern'), async (url, init) => {
    const response = await fetch(url, init);
    if (url.endsWith('/control/official-model-document') && ++posts === 1) {
      first.resolve();
      await release.promise;
    }
    return response;
  });
  const retire = async (hold = false) => {
    const doc = window();
    const pending = assert.rejects(doc.read()).then(() => settled++);
    if (hold) await first.promise;
    doc.close();
    return pending;
  };
  t.after(() => release.resolve());
  const calls = [retire(true)];
  await first.promise;
  for (let i = 0; i < 150; i++) calls.push(retire());
  const live = window().read();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, 151);
    assert.equal((await live).items.length, 1);
    assert.ok(posts <= 3, `expected bounded registration work, got ${posts}`);
  } finally {
    release.resolve();
    await Promise.allSettled([...calls, live]);
  }
});

test('three separate eleven-second detail reads finish through the native proxy', async t => {
  const details = [row(100), row(200), row(300)];
  // real-wait: exercise the production HTTP header wait and the proxy's real 30-second page deadline.
  const fixture = market('modern', details, (_item, signal) => delay(11_000, undefined, { signal }));
  const { window } = await host(t, fixture);
  assert.deepEqual((await window().read()).items.map(i => i.pluginId), details.map(i => i.id));
});

for (const order of ['before first request', 'before first reply']) test('retired picker ' + order, async t => {
  const latch = Promise.withResolvers();
  const release = Promise.withResolvers();
  const retired = Promise.withResolvers();
  let block = true;
  const fixture = market('modern');
  const { window } = await host(t, fixture, async (url, init) => {
    if (url.endsWith('/control/official-model-document')) {
      const response = await fetch(url, init);
      if (JSON.parse(init.body).documents.length === 0) retired.resolve();
      return response;
    }
    if (!block || !decodeURIComponent(url).endsWith(MODEL_PAGE)) return fetch(url, init);
    block = false;
    // The old transport can still complete after the native document aborts.
    if (order === 'before first request') {
      latch.resolve();
      await release.promise;
    }
    const response = await fetch(url, { ...init, signal: undefined });
    if (order === 'before first reply') {
      latch.resolve();
      await release.promise;
    }
    return response;
  });
  const first = window();
  const pending = first.read();
  await latch.promise;
  first.close();
  await retired.promise;
  release.resolve();
  await assert.rejects(pending);
  assert.equal(fixture.calls.length, order === 'before first request' ? 0 : 3);
  const replacement = window();
  assert.equal((await replacement.read()).items.length, 1);
  for (let i = 0; i < 130; i++) {
    // Each closed document gives its slot back, including after its first reply.
    const temporary = window();
    await temporary.read();
    temporary.close();
  }
  for (let i = 1; i < 128; i++) await window().read();
  await assert.rejects(window().read(), { code: 'PRECONDITION_FAILED' });
  assert.equal((await replacement.read()).items.length, 1);
});

test('only the last picker cancellation aborts the shared detail', async t => {
  const started = Promise.withResolvers();
  const both = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let catalogs = 0;
  const fixture = market('modern', official, async (item, signal) => {
    if (item !== rows[0]) return;
    started.resolve();
    await finish.promise;
    signal.throwIfAborted();
  });
  const upstream = fixture.fetch;
  fixture.fetch = async (url, init) => {
    if (url.includes('/catalog?') && ++catalogs === 2) both.resolve();
    return upstream(url, init);
  };
  const { window } = await host(t, fixture);
  const a = window(), b = window();
  const abandoned = assert.rejects(a.read());
  await started.promise;
  const live = b.read();
  await both.promise;
  await a.cancel();
  finish.resolve();
  await abandoned;
  assert.equal((await live).items.length, 1);
  assert.equal(fixture.calls.filter(([url]) => url.startsWith('/api/plugins/c0')).length, 2);
});

if (process.env.CINDY_MODEL_RESTART_FIXTURE) {
  test('cold picker child', async t => {
    const fixture = market('modern');
    const { window, profile } = await host(t, fixture);
    const attempts = [];
    for (const [api, suffix] of [[fsSync, 'Sync'], [fsSync, ''], [fs, '']]) {
      for (const operation of ['writeFile', 'appendFile', 'mkdir', 'rename', 'rm', 'unlink', 'copyFile', 'open']) {
        const name = operation + suffix;
        const original = api[name];
        t.mock.method(api, name, function (file, ...args) {
          if (typeof file === 'string' && (file === profile || file.startsWith(profile + path.sep))
            && (operation !== 'open' || /[wa+]/.test(String(args[0])))) attempts.push([operation, file]);
          return original.call(this, file, ...args);
        });
      }
    }
    syncBuiltinESMExports();
    const document = window();
    for (const count of [3, 4]) {
      assert.equal((await document.read()).items.length, 1);
      assert.equal(fixture.calls.length, count);
    }
    await document.cancel();
    assert.equal(fixture.calls.length, 4);
    assert.deepEqual(attempts, []);
  });
} else test('process restart reads details again and preserves installed state', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'model-restart-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const files = ['cindy-brain/example/ghost.json', 'ghost-install-state/example.json', 'plugin-market/ledger.v1.json'];
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(profile, file)), { recursive: true });
    await fs.writeFile(path.join(profile, file), '{}');
  }
  const inventory = async () => Promise.all((await fs.readdir(profile, { recursive: true })).sort().map(async name =>
    [name, (await fs.stat(path.join(profile, name), { bigint: true })).mtimeNs]));
  const originalFiles = await inventory();
  for (let restart = 0; restart < 2; restart++) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      ...process.execArgv.filter(arg => !arg.startsWith('--test')), '--test', '--test-name-pattern=cold picker child', import.meta.filename,
    ], { env: { ...process.env, CINDY_MODEL_RESTART_FIXTURE: profile, NODE_TEST_CONTEXT: undefined } });
    assert.match(stdout, /# pass 1/);
  }
  assert.deepEqual(await inventory(), originalFiles);
  for (const file of files) assert.equal(await fs.readFile(path.join(profile, file), 'utf8'), '{}');
});
