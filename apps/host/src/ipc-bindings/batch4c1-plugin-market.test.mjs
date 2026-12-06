/*
 * 测试价值
 * - 生产入口：Host 通用 IPC route → 生产 plugin-market 绑定 → Host 市场读核心 → 共享
 *   PluginMarketApi → createServerApiClient（生产 logger 配置），上游是真实回环 HTTP 替身。
 * - 依据／缺口：4C-1 只发布 author-usage 与 git-preflight。既有 route 测试没有市场读通道，
 *   也没有「读路径零业务写」「hold 期间 401 不写凭据」「切号统一 owner_scope_changed」
 *   「断连后不再发上游请求」「允许列表业务码穿透」这些反例。
 * - 最小失败输入：上游 401/403/500、读途中换 owner、boundary pending、capabilities 挂起后 abort。
 * - tier：进程内联调，隔离 HOME、临时 profile 与临时 Host 日志目录，零真实市场、零 Electron。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_INSTANCE_HEADER,
  HOST_IPC_FAMILIES, checkHostIpcValue, hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
const PLUGIN_MARKET_IPC = HOST_IPC_FAMILIES['plugin-market'];
import { createLogger, flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.ts';
import { createServerApiClient } from '../../../desktop/src/main/serverApiClient.ts';
import { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostPluginMarketFetcher, createHostPluginMarketReads } from '../plugins/plugin-market-reads.ts';
import { pluginMarketIpcBindings } from './plugin-market.ts';

function tree(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const info = fs.lstatSync(path.join(root, file), { bigint: true });
    return [file, info.isFile() ? createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex') : null];
  });
}

/** Seven UTC days ending today, every count unavailable: a valid aggregate the authors can publish. */
function authorUsageFixture() {
  const asOf = new Date().toISOString();
  const today = Date.parse(`${asOf.slice(0, 10)}T00:00:00.000Z`);
  const unavailable = { state: 'unavailable' };
  const counts = () => ({ total: unavailable, byKind: Object.fromEntries(
    ['tool', 'execution', 'main-view', 'panel', 'task-view', 'card-action', 'control-point', 'engine-turn']
      .map(kind => [kind, unavailable])) });
  return {
    schemaVersion: 1, timeZone: 'UTC', asOf,
    days: Array.from({ length: 7 }, (_, index) => ({
      date: new Date(today - (7 - index) * 86_400_000).toISOString().slice(0, 10), ...counts(),
    })),
    dailyAverage: counts(),
  };
}

const PLUGIN_ID = 'c0f1a2b3c4d5e6f7a8b9c0d1e';

test('Plugin market reads keep the contract, the owner and the profile intact', { timeout: 30_000 }, async context => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-market-reads-')));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const hostLogDir = path.join(root, 'host-logs');
  fs.mkdirSync(profile, { recursive: true });
  // The Host profile is its own directory (CindyHost/<region>), separate from the desktop
  // profile; its diagnostics go to this Host log directory and nowhere else.
  initLogger({ logDir: hostLogDir, level: 'debug', isPackaged: true, version: 'batch4c1-fixture' });

  const requests = [];
  let usageStatus = 200;
  let capabilitiesFailure = null;
  let delayCapabilities = false;
  let capabilitiesArrived;
  let delayedCapabilitiesClosed;
  const upstream = http.createServer(async (request, response) => {
    requests.push({ method: request.method, url: request.url });
    const json = (status, body) => {
      if (response.writableEnded) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.url === '/api/plugins/usage/capabilities') {
      capabilitiesArrived?.();
      capabilitiesArrived = undefined;
      if (delayCapabilities) {
        const closed = Promise.withResolvers();
        delayedCapabilitiesClosed = closed;
        request.on('close', () => closed.resolve());
        await closed.promise;
        return;
      }
      if (capabilitiesFailure) return json(capabilitiesFailure.status, capabilitiesFailure.body);
      return json(200, { schemaVersion: 1, authorUsageSchemaVersion: 1 });
    }
    if (request.url === `/api/plugins/${PLUGIN_ID}/author-usage`) {
      if (usageStatus !== 200) return json(usageStatus, { error: usageStatus === 401 ? 'UNAUTHORIZED' : 'INTERNAL' });
      return json(200, authorUsageFixture());
    }
    return json(500, { error: 'unexpected fixture route' });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  context.after(() => upstream.closeAllConnections?.() ?? upstream.close());
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const count = prefix => requests.filter(request => request.url?.startsWith(prefix)).length;

  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let boundaryPending = false;
  let beforeRead = async () => {};
  let refreshCalls = 0;
  let invalidateCalls = 0;
  const client = createServerApiClient({
    fetch: globalThis.fetch, locale: () => 'zh-CN', random: () => 0.5,
    log: createLogger('serverApiClient'),
    auth: {
      getAccessToken: () => 'fixture-token',
      refresh: async () => { refreshCalls += 1; return false; },
      invalidateSession: async () => { invalidateCalls += 1; },
    },
  });
  const fetchOptions = [];
  const api = new PluginMarketApi(
    createHostPluginMarketFetcher(async (apiPath, options) => {
      fetchOptions.push(options);
      await beforeRead();
      return client(apiPath, options);
    }, () => baseUrl),
    () => '0.0.0-test',
    () => baseUrl,
  );
  const reads = createHostPluginMarketReads({
    api,
    endpoint: () => baseUrl,
    token: () => 'fixture-token',
    owner: () => ({ mode: 'cloud', ...owner }),
    assertCurrent: () => {
      if (boundaryPending) throw Object.assign(new Error('[PRECONDITION_FAILED] boundary pending'), {
        code: 'PRECONDITION_FAILED',
      });
    },
  });
  const bindings = pluginMarketIpcBindings({ pluginMarket: {
    reads, owner: () => owner, isBoundaryPending: () => boundaryPending,
  } });
  const logs = [];
  const route = createHostIpcRoute({
    instanceId: 'fixture-host', readOwnerStamp: () => owner, isOwnerBoundaryPending: () => boundaryPending,
    bindings, entries: PLUGIN_MARKET_IPC, log: event => logs.push(event),
  });
  const exercised = new Set();
  function invoke(name, args = [], signal) {
    const channel = `plugin-market:${name}`;
    exercised.add(channel);
    const entry = PLUGIN_MARKET_IPC.find(item => item.channel === channel);
    assert.ok(entry, channel);
    return route.handle({ channel, caller: 'local-api:fixture', headers: {
      [HOST_INSTANCE_HEADER]: 'fixture-host',
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'document-a',
    }, signal, body: { args, owner } });
  }
  async function call(name, ...args) {
    const response = await invoke(name, args);
    assert.equal(response.body.ok, true, `${name} ${JSON.stringify(response.body)} ${JSON.stringify(logs.slice(-2))}`);
    const entry = PLUGIN_MARKET_IPC.find(item => item.channel === `plugin-market:${name}`);
    assert.equal(checkHostIpcValue(entry.result, response.body.result, 'result'), null, `${name} result shape`);
    return response.body.result;
  }

  const before = tree(profile);
  const usageResult = await call('author-usage', PLUGIN_ID);
  assert.equal(usageResult.timeZone, 'UTC');
  assert.equal(usageResult.days.length, 7);
  const preflight = await call('git-preflight');
  assert.equal(typeof preflight.ok, 'boolean');
  assert.deepEqual(tree(profile), before, 'market reads must not write the profile');
  assert.deepEqual(before, [], 'the fixture profile has no state to begin with');

  // Every market request goes through the shared redacted fetcher.
  assert.ok(fetchOptions.length > 0);
  for (const options of fetchOptions) {
    assert.equal(options.redactErrorDetails, true);
    assert.equal(options.baseUrl(), baseUrl);
  }

  // A read that straddles an account switch answers the wire code the desktop proxy refreshes on,
  // never the previous owner's result or business code.
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  beforeRead = async () => { entered.resolve(); await release.promise; };
  owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
  const pending = invoke('author-usage', [PLUGIN_ID]);
  await entered.promise;
  owner = { dataOwnerId: 'owner-c', ownerGeneration: 3 };
  release.resolve();
  const switched = await pending;
  assert.equal(switched.status, 409);
  assert.equal(switched.body.error?.code, 'owner_scope_changed');
  assert.equal('result' in switched.body, false);
  beforeRead = async () => {};
  owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

  // Boundary pending refuses before any upstream request.
  boundaryPending = true;
  const beforeBoundary = requests.length;
  const boundary = await invoke('author-usage', [PLUGIN_ID]);
  assert.equal(boundary.status, 409);
  assert.equal(boundary.body.error?.code, 'owner_scope_changed');
  boundaryPending = false;
  assert.equal(requests.length, beforeBoundary);

  // A 401 is a read result (null), never a credential refresh or session invalidation, and its
  // only diagnostic is a redacted line in the Host log directory.
  usageStatus = 401;
  const beforeAggregate401 = count(`/api/plugins/${PLUGIN_ID}/author-usage`);
  assert.equal(await call('author-usage', PLUGIN_ID), null);
  assert.equal(count(`/api/plugins/${PLUGIN_ID}/author-usage`), beforeAggregate401 + 1);
  assert.equal(refreshCalls, 0);
  assert.equal(invalidateCalls, 0);
  flushMainLogSync();
  const logText = fs.readdirSync(hostLogDir)
    .filter(name => name.endsWith('.log'))
    .map(name => fs.readFileSync(path.join(hostLogDir, name), 'utf8')).join('');
  assert.match(logText, /serverApiFetch\.redacted_not_ok/);
  assert.match(logText, /path=\/api\/plugins/);
  assert.match(logText, /status=401/);
  assert.equal(logText.includes(PLUGIN_ID), false, 'the log must not carry the Plugin ID');
  assert.equal(logText.includes('fixture-token'), false, 'the log must not carry the token');
  assert.deepEqual(tree(profile), before, 'diagnostics live outside the business profile');
  usageStatus = 200;

  // An allowlisted market business code survives the Host transport (desktop registerIpc parity).
  // A new owner scope forces a fresh capabilities probe.
  owner = { dataOwnerId: 'owner-d', ownerGeneration: 4 };
  capabilitiesFailure = { status: 403, body: { error: { code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE' } } };
  const passthrough = await invoke('author-usage', [PLUGIN_ID]);
  assert.equal(passthrough.body.ok, false);
  assert.equal(passthrough.body.error?.code, 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE');
  capabilitiesFailure = null;
  owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

  // An unknown failure stays INTERNAL and never carries upstream text.
  usageStatus = 500;
  const internal = await invoke('author-usage', [PLUGIN_ID]);
  assert.equal(internal.body.ok, false);
  assert.deepEqual(internal.body.error, { code: 'INTERNAL', message: 'Host handler failed' });
  usageStatus = 200;

  // Disconnecting a read stops the upstream work: the capabilities probe is the only request.
  owner = { dataOwnerId: 'owner-e', ownerGeneration: 5 };
  delayCapabilities = true;
  const beforeAbort = count('/api/plugins/usage/capabilities');
  const beforeAggregate = count(`/api/plugins/${PLUGIN_ID}/author-usage`);
  const controller = new AbortController();
  const optionsBeforeAbort = fetchOptions.length;
  const arrived = Promise.withResolvers();
  capabilitiesArrived = arrived.resolve;
  const aborted = invoke('author-usage', [PLUGIN_ID], controller.signal);
  await arrived.promise;
  assert.equal(count('/api/plugins/usage/capabilities'), beforeAbort + 1);
  assert.notEqual(fetchOptions.at(-1).signal, controller.signal,
    'the shared probe owns the physical signal instead of borrowing the first caller signal');
  assert.ok(fetchOptions.length > optionsBeforeAbort);
  const abortStarted = Date.now();
  controller.abort();
  const abortResponse = await aborted;
  assert.ok(Date.now() - abortStarted < 2000, 'the abort is immediate, not a later timeout');
  assert.equal(abortResponse.status, 499);
  assert.equal(abortResponse.body.error?.code, 'ABORTED');
  assert.equal(fetchOptions.at(-1).signal?.aborted, true, 'the last caller cancel also aborts the physical probe');
  await delayedCapabilitiesClosed.promise;
  assert.equal(count('/api/plugins/usage/capabilities'), beforeAbort + 1);
  assert.equal(count(`/api/plugins/${PLUGIN_ID}/author-usage`), beforeAggregate);
  delayCapabilities = false;
  owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  assert.equal(refreshCalls, 0);
  assert.equal(invalidateCalls, 0);

  // Both channels answered against their declared shape: the route logs result_mismatch as an outcome.
  assert.ok(logs.length > 0);
  assert.ok(logs.every(event => typeof event.outcome === 'string'), JSON.stringify(logs));
  assert.equal(logs.some(event => event.outcome === 'result_mismatch'), false, JSON.stringify(logs));
  for (const name of ['author-usage', 'git-preflight'])
    assert.equal(exercised.has(`plugin-market:${name}`), true, name);
});

/*
 * 复审反例：共享 capabilities 探针此前直接使用第一个窗口的 ctx.signal。
 * 取消第一笔会连带取消第二笔正在等待的探针（第二笔 500 INTERNAL）；取消第二笔则要等
 * 第一笔的探针跑完才返回。下面两个方向都经过真实 Host 路由与共享 PluginMarketApi。
 */
test('concurrent author-usage callers cancel independently', { timeout: 30_000 }, async context => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-market-usage-cancel-')));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  initLogger({ logDir: path.join(root, 'host-logs'), level: 'debug', isPackaged: true, version: 'batch4c1-fixture' });

  const requests = [];
  let gate = null;
  let capabilitiesClosedEarly = 0;
  const upstream = http.createServer(async (request, response) => {
    requests.push(request.url);
    const json = (status, body) => {
      if (response.writableEnded) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.url === '/api/plugins/usage/capabilities') {
      response.on('close', () => { if (!response.writableFinished) capabilitiesClosedEarly += 1; });
      const waiting = gate;
      if (waiting) await waiting.promise;
      return json(200, { schemaVersion: 1, authorUsageSchemaVersion: 1 });
    }
    if (request.url === `/api/plugins/${PLUGIN_ID}/author-usage`) return json(200, authorUsageFixture());
    return json(500, { error: 'unexpected fixture route' });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  context.after(() => upstream.closeAllConnections?.() ?? upstream.close());
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const count = prefix => requests.filter(url => url?.startsWith(prefix)).length;
  const settle = async predicate => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('fixture condition not reached');
  };
  const makeGate = () => {
    const held = Promise.withResolvers();
    return { promise: held.promise, release: held.resolve };
  };

  let owner = { dataOwnerId: 'owner-cancel-a', ownerGeneration: 1 };
  const client = createServerApiClient({
    fetch: globalThis.fetch, locale: () => 'zh-CN', random: () => 0.5,
    log: createLogger('serverApiClient'),
    auth: { getAccessToken: () => 'fixture-token', refresh: async () => false, invalidateSession: async () => {} },
  });
  const api = new PluginMarketApi(
    createHostPluginMarketFetcher(async (apiPath, options) => client(apiPath, options), () => baseUrl),
    () => '0.0.0-test',
    () => baseUrl,
  );
  const reads = createHostPluginMarketReads({
    api,
    endpoint: () => baseUrl,
    token: () => 'fixture-token',
    owner: () => ({ mode: 'cloud', ...owner }),
    assertCurrent: () => {},
  });
  const route = createHostIpcRoute({
    instanceId: 'fixture-host', readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    bindings: pluginMarketIpcBindings({ pluginMarket: {
      reads, owner: () => owner, isBoundaryPending: () => false,
    } }),
    entries: PLUGIN_MARKET_IPC,
  });
  const entry = PLUGIN_MARKET_IPC.find(item => item.channel === 'plugin-market:author-usage');
  const invoke = signal => route.handle({
    channel: 'plugin-market:author-usage',
    caller: 'local-api:fixture',
    headers: {
      [HOST_INSTANCE_HEADER]: 'fixture-host',
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'document-a',
    },
    signal,
    body: { args: [PLUGIN_ID], owner },
  });

  // Direction 1: cancelling the first caller must not cancel the probe the second caller still waits on.
  gate = makeGate();
  const first = new AbortController();
  const second = new AbortController();
  const firstCall = invoke(first.signal);
  const secondCall = invoke(second.signal);
  await settle(() => count('/api/plugins/usage/capabilities') === 1);
  const firstAbortedAt = Date.now();
  first.abort();
  const firstResponse = await firstCall;
  assert.ok(Date.now() - firstAbortedAt < 2000, 'the first caller returns 499 promptly');
  assert.equal(firstResponse.status, 499);
  assert.equal(capabilitiesClosedEarly, 0, 'the physical probe stays alive while another caller waits');
  gate.release();
  const secondResponse = await secondCall;
  assert.equal(secondResponse.status, 200, JSON.stringify(secondResponse.body));
  assert.equal(secondResponse.body.result.days.length, 7);
  assert.equal(count('/api/plugins/usage/capabilities'), 1, 'same owner still shares one probe');
  assert.equal(count(`/api/plugins/${PLUGIN_ID}/author-usage`), 1);

  // Direction 2: cancelling the second caller returns 499 at once, without waiting for the probe.
  owner = { dataOwnerId: 'owner-cancel-b', ownerGeneration: 2 };
  gate = makeGate();
  const third = new AbortController();
  const fourth = new AbortController();
  const thirdCall = invoke(third.signal);
  const fourthCall = invoke(fourth.signal);
  await settle(() => count('/api/plugins/usage/capabilities') === 2);
  const fourthAbortedAt = Date.now();
  fourth.abort();
  const fourthResponse = await fourthCall;
  assert.ok(Date.now() - fourthAbortedAt < 2000, 'the last waiter cancel is not held by the probe');
  assert.equal(fourthResponse.status, 499);
  assert.equal(capabilitiesClosedEarly, 0, 'the surviving caller keeps the probe alive');
  gate.release();
  const thirdResponse = await thirdCall;
  assert.equal(thirdResponse.status, 200, JSON.stringify(thirdResponse.body));
  assert.equal(thirdResponse.body.result.days.length, 7);
  assert.equal(count('/api/plugins/usage/capabilities'), 2);
  assert.equal(count(`/api/plugins/${PLUGIN_ID}/author-usage`), 2);
  assert.deepEqual(tree(profile), [], 'the fixture profile stays untouched');
});
