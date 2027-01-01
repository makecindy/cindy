import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { GhostCindySlot } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import { GhostPipeDispatcher } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { GhostPipeToolCall, GhostToolCallResult, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createModelServicesCore } from '../agent/wave4/modelServicesCore.js';
import { createHostPluginCindySearchPorts } from '../assembly/plugin-cindy-search.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  createHostPluginCindySearch,
  type HostPluginCindySearchPorts,
  type HostPluginCindySearchRequest,
} from './pluginCindySearchCore.js';

type Cleanup = ReturnType<typeof lifoCleanup>;
type Page = { isLive(): boolean; signal?: AbortSignal };
type Reply = { status?: number; body: unknown };
type Seen = { path: string; authorization?: string; apiKey?: string; body: { model: string; system: string; messages: { content: string }[]; tools: { type: string; name: string; max_uses: number }[] } };
type SearchResult = { ok: boolean; errorCode?: string; message?: string; provider?: string; results?: { title: string; url: string; snippet: string }[] };

const KEY_A = 'sk-cindy-account-a';

function searchBody(query: string): Reply {
  return {
    body: {
      id: 'msg_search', type: 'message', role: 'assistant', model: 'cindy/web-search',
      content: [
        { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query } },
        { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [
          { type: 'web_search_result', url: 'https://example.com/alpha', title: 'Alpha', encrypted_content: 'a' },
          { type: 'web_search_result', url: 'https://example.org/beta', title: 'Beta', encrypted_content: 'b' },
          { type: 'web_search_result', url: 'https://example.net/gamma', title: 'Gamma', encrypted_content: 'c' },
        ] },
        { type: 'text', text: 'https://example.com/alpha | Alpha explains the query.\nhttps://example.org/beta | Beta disagrees.' },
      ],
      usage: { input_tokens: 120, output_tokens: 40, server_tool_use: { web_search_requests: 1 } },
    },
  };
}

async function openOwnerDb(cleanup: Cleanup, root: string, name: string) {
  const dbPath = path.join(root, `${name}.sqlite`);
  const db = new Database(dbPath);
  cleanup.after(() => db.close());
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const receipts = () => db.prepare(
    'select provider_id as providerId, model, source, transport, input_tokens as inputTokens, output_tokens as outputTokens from auxiliary_usage_receipts',
  ).all();
  return { db, client, receipts };
}

async function gateway(cleanup: Cleanup) {
  const seen: Seen[] = [];
  const closes = new Map<string, Promise<'aborted' | 'finished'>>();
  const arrivals: Array<() => void> = [];
  let reply: (body: Seen['body']) => Reply | Promise<Reply> = body => searchBody(body.messages[0]!.content);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Seen['body'];
      seen.push({
        path: req.url ?? '',
        authorization: req.headers.authorization,
        apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        body,
      });
      closes.set(body.messages[0]!.content, new Promise(resolve => {
        res.on('close', () => resolve(res.writableFinished ? 'finished' : 'aborted'));
      }));
      arrivals.splice(0).forEach(resolve => resolve());
      void Promise.resolve(reply(body)).then(answer => {
        if (res.destroyed) return;
        res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', 'x-request-id': 'req-fixture' });
        res.end(JSON.stringify(answer.body));
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}/litellm`,
    seen,
    closed: (query: string) => closes.get(query) ?? Promise.resolve('never sent' as const),
    setReply(next: typeof reply) { reply = next; },
    arrived: () => new Promise<void>(resolve => arrivals.push(resolve)),
  };
}

async function fixture(t: TestContext, opts: { livenessPollMs?: number } = {}) {
  const cleanup = lifoCleanup(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-search-')));
  const opened: Database.Database[] = [];
  cleanup.after(() => {
    assert.equal(opened.some(db => db.open), false, 'the owner databases are closed before their folder is removed');
    fs.rmSync(root, { recursive: true, force: true });
  });
  configureHostOwner({ userDataDir: root, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(root, 'app-data'));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const accountA = await openOwnerDb(cleanup, root, 'account-a');
  const accountB = await openOwnerDb(cleanup, root, 'account-b');
  opened.push(accountA.db, accountB.db);
  setCurrentDbClient(accountA.client, 'account-a');
  cleanup.after(() => {
    const current = getCurrentDbClientSnapshot();
    if (current) clearCurrentDbClient(current.client);
  });
  const server = await gateway(cleanup);

  const ghost = (id: string, cindy: InstalledGhost['manifest']['cindy'] | undefined, enabled = true) => ({
    id, enabled, approval: { state: 'approved' },
    manifest: { id, name: id, ...(cindy ? { cindy } : {}), tools: [{ name: 'lookup' }] },
  }) as unknown as InstalledGhost;
  const ghosts = new Map<string, InstalledGhost>();
  const register = (value: InstalledGhost) => {
    const part = installedGhostStoragePart(value);
    ghosts.set(part, value);
    return part;
  };
  const searcher = register(ghost('searcher', { search: ['web'] }));
  const other = register(ghost('other-searcher', { search: ['web'] }));
  const silent = register(ghost('no-cindy', undefined));
  const imageOnly = register(ghost('image-only', { search: [] }));
  const asleep = register(ghost('asleep', { search: ['web'] }, false));

  const state = {
    held: false,
    writable: true,
    holdGeneration: 0,
    syncState: 'ok' as ModelAccessStatus['state'],
    credential: KEY_A,
    rejected: [] as string[],
    inflight: null as number | null,
    fetchHook: null as null | (() => void),
  };
  const access = {
    gateway: {
      get endpoint() { return server.endpoint; },
      get credential() { return state.credential; },
    },
    reportRejectedKey: (key: string) => { state.rejected.push(key); },
    sync: {
      rotate: async () => { throw new Error('rotation is not part of search'); },
      getStatus: () => ({ state: state.syncState }) as ModelAccessStatus,
    },
  };
  const services = createModelServicesCore({
    captureWriter: () => (state.held ? null : { assertCurrent() { if (state.held) throw new Error('held'); }, deliver() {} }),
    captureRotation: sync => sync,
    modelAccess: () => access as never,
    billingCurrency: async () => null,
  });
  const assembled = createHostPluginCindySearchPorts({
    gatewayMedia: () => services.gatewayMedia,
    modelAccess: () => access,
    holdGeneration: () => state.holdGeneration,
    assertWritable: () => { if (!state.writable) throw new Error('the Host profile is held by Desktop'); },
  });

  const sent: GhostPipeToolCall[] = [];
  const sentWaiters: Array<() => void> = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => ghosts.get(id) ?? null,
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, payload) => {
      sent.push(payload);
      sentWaiters.splice(0).forEach(resolve => resolve());
      return true;
    },
    timeoutMs: 60_000,
  });
  const toolCalls = new Set<AbortController>();
  cleanup.after(() => { for (const controller of toolCalls) controller.abort(); });
  const startToolCall = async (ghostId = searcher, tool = 'lookup') => {
    const controller = new AbortController();
    toolCalls.add(controller);
    const before = sent.length;
    const arrived = new Promise<void>(resolve => sentWaiters.push(resolve));
    const done: Promise<GhostToolCallResult> = dispatcher.callGhostTool({ ghostId, tool, args: {}, signal: controller.signal });
    await arrived;
    const callId = sent[before]!.callId;
    return {
      callId,
      done,
      finish: () => {
        dispatcher.handleToolResult(ghostId, { callId, ok: true, result: { done: true } });
        toolCalls.delete(controller);
        return done;
      },
      cancel: () => {
        controller.abort();
        toolCalls.delete(controller);
      },
    };
  };

  const ports: HostPluginCindySearchPorts = {
    ...assembled,
    fetch: async (input, init) => {
      const response = await assembled.fetch(input, init);
      state.fetchHook?.();
      return response;
    },
    claims: {
      claim: (...args) => dispatcher.claimPendingCall(...args),
      settle: (...args) => dispatcher.settlePendingCallClaim(...args),
    },
    inflightLimit: ghostId => state.inflight ?? assembled.inflightLimit(ghostId),
    livenessPollMs: opts.livenessPollMs ?? 10,
  };

  const owner = () => {
    if (state.held) return null;
    const db = getCurrentDbClientSnapshot();
    return db ? `${db.userId}:${db.clientEpoch}` : null;
  };
  const calls = new AsyncLocalStorage<Page & { call: AbortSignal | null }>();
  const capture = (): HostPluginCindySearchRequest => {
    const start = owner();
    const call = calls.getStore();
    const isLive = call?.isLive ?? (() => false);
    return {
      refused: () => {
        const current = owner();
        if (start && current && current !== start) return 'account';
        return start && current && isLive() ? null : 'page';
      },
      ...(call?.signal ? { signal: call.signal } : {}),
      call: call?.call ?? null,
    };
  };
  const searchWeb = createHostPluginCindySearch(ports, { owner, capture });
  const slot = new GhostCindySlot({
    getGhost: id => ghosts.get(id) ?? null,
    getOwnerScopeKey: () => owner() ?? '',
    isOwnerBoundaryPending: () => owner() === null,
    invokeMedia: async () => { throw new Error('media is not part of search'); },
    resolveOwnedMedia: async () => null,
    getImageConfig: () => ({ models: [], defaults: null }),
    getVideoConfig: () => ({ models: [], defaults: null }),
    saveGhostMedia: async () => { throw new Error('media is not part of search'); },
    ...searchWeb.shared,
    ...searchWeb.deps,
  });
  const search = (ghostId: string, payload: Record<string, unknown>, page: Page = { isLive: () => true }) => {
    const call = typeof payload.callId === 'string' ? dispatcher.getPendingCallSignal(ghostId, payload.callId) : null;
    const canWrite = () => page.isLive() && state.writable;
    return calls.run({ isLive: canWrite, ...(page.signal ? { signal: page.signal } : {}), call },
      () => slot.handleModelRequest(ghostId, { kind: 'search_web', provider: 'cindy', ...payload })) as Promise<SearchResult>;
  };

  return { state, server, accountA, accountB, ids: { searcher, other, silent, imageOnly, asleep }, startToolCall, search, assembled, access };
}

test('a plugin search on the Host uses the Cindy gateway lease and records usage for the account that asked', async t => {
  const f = await fixture(t);
  const call = await f.startToolCall();

  const found = await f.search(f.ids.searcher, { query: 'host search', limit: 2, callId: call.callId, callerTool: 'lookup' });
  assert.deepEqual(found, {
    ok: true,
    provider: 'cindy',
    results: [
      { title: 'Alpha', url: 'https://example.com/alpha', snippet: 'Alpha explains the query.' },
      { title: 'Beta', url: 'https://example.org/beta', snippet: 'Beta disagrees.' },
    ],
  });
  assert.equal(f.server.seen.length, 1);
  const [request] = f.server.seen;
  assert.equal(request!.path, '/litellm/v1/messages');
  assert.equal(request!.authorization, `Bearer ${KEY_A}`);
  assert.equal(request!.apiKey, KEY_A);
  assert.equal(request!.body.model, 'cindy/web-search');
  assert.equal(request!.body.messages[0]!.content, 'host search');
  assert.deepEqual(request!.body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }]);
  assert.match(request!.body.system, /first 2 results/);
  assert.deepEqual(f.accountA.receipts(), [{
    providerId: 'xd', model: 'cindy/web-search', source: 'web-search', transport: 'anthropic-messages', inputTokens: 120, outputTokens: 40,
  }]);
  assert.deepEqual(f.accountB.receipts(), []);

  const reused = await f.search(f.ids.searcher, { query: 'host search', limit: 2, callId: call.callId, callerTool: 'lookup' });
  assert.equal(reused.ok, false);
  assert.equal(reused.errorCode, 'PERMISSION_DENIED');
  assert.equal(f.server.seen.length, 1);
  assert.deepEqual(await call.finish(), { ok: true, result: { done: true } });
});

test('only a declared plugin inside its own live tool call can search, and bad input never reaches the gateway', async t => {
  const f = await fixture(t);
  const call = await f.startToolCall();
  const valid = { query: 'q', callId: call.callId, callerTool: 'lookup' };
  const refusals: Array<[string, Record<string, unknown>, string]> = [
    [f.ids.silent, valid, 'PERMISSION_DENIED'],
    [f.ids.imageOnly, valid, 'PERMISSION_DENIED'],
    [f.ids.asleep, valid, 'PERMISSION_DENIED'],
    [f.ids.searcher, { ...valid, provider: 'brave' }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, query: '   ' }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, query: 'x'.repeat(2001) }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, limit: 11 }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, limit: 1.5 }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, callId: undefined }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, callId: 'c'.repeat(129) }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, callerTool: 'Bad Tool' }, 'INVALID_PARAMS'],
    [f.ids.searcher, { ...valid, callId: 'not-in-flight' }, 'PERMISSION_DENIED'],
    [f.ids.searcher, { ...valid, callerTool: 'another_tool' }, 'PERMISSION_DENIED'],
    [f.ids.other, valid, 'PERMISSION_DENIED'],
  ];
  for (const [ghostId, payload, errorCode] of refusals) {
    const result = await f.search(ghostId, payload);
    assert.equal(result.ok, false, `${ghostId} ${JSON.stringify(payload).slice(0, 80)}`);
    assert.equal(result.errorCode, errorCode, `${ghostId} ${JSON.stringify(payload).slice(0, 80)}`);
  }
  assert.equal(f.server.seen.length, 0);
  assert.deepEqual(f.accountA.receipts(), []);

  const allowed = await f.search(f.ids.searcher, valid);
  assert.equal(allowed.ok, true);
  assert.equal(f.server.seen.length, 1);
  await call.finish();
});

test('without a usable gateway the search says why, and a call that never reached the gateway may retry once', async t => {
  const f = await fixture(t);
  const call = await f.startToolCall();
  const payload = { query: 'retry me', callId: call.callId, callerTool: 'lookup' };

  f.state.credential = '';
  const missing = await f.search(f.ids.searcher, payload);
  assert.equal(missing.errorCode, 'NOT_CONFIGURED');
  assert.match(missing.message ?? '', /尚未就绪/);

  f.state.syncState = 'syncing';
  const syncing = await f.search(f.ids.searcher, payload);
  assert.equal(syncing.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.notEqual(syncing.message, missing.message);

  f.state.credential = KEY_A;
  f.state.syncState = 'ok';
  const spent = await f.search(f.ids.searcher, payload);
  assert.equal(spent.errorCode, 'PERMISSION_DENIED');
  assert.equal(f.server.seen.length, 0);
  await call.finish();

  const next = await f.startToolCall();
  const ok = await f.search(f.ids.searcher, { ...payload, callId: next.callId });
  assert.equal(ok.ok, true);
  assert.equal(f.server.seen.length, 1);
  await next.finish();
});

test('a rejected key is reported for the captured gateway lease, and quota and upstream failures keep their meaning', async t => {
  const f = await fixture(t);
  const cases: Array<[Reply, string]> = [
    [{ status: 401, body: { error: { type: 'authentication_error' } } }, 'AUTH_REJECTED'],
    [{ status: 402, body: { error: { message: 'insufficient balance' } } }, 'QUOTA_EXHAUSTED'],
    [{ status: 429, body: { error: { message: 'slow down' } } }, 'RATE_LIMITED'],
    [{ status: 503, body: { error: { message: 'down' } } }, 'UPSTREAM_UNAVAILABLE'],
    [{ status: 200, body: { content: 'not a list' } }, 'RESPONSE_INVALID'],
  ];
  for (const [reply, errorCode] of cases) {
    f.server.setReply(() => reply);
    const call = await f.startToolCall();
    const result = await f.search(f.ids.searcher, { query: errorCode, callId: call.callId, callerTool: 'lookup' });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, errorCode);
    const retry = await f.search(f.ids.searcher, { query: errorCode, callId: call.callId, callerTool: 'lookup' });
    assert.equal(retry.errorCode, 'PERMISSION_DENIED', 'a request that reached the gateway is not retried on the same call');
    await call.finish();
  }
  assert.deepEqual(f.state.rejected, [KEY_A]);
  assert.equal(f.server.seen.length, cases.length);
  assert.deepEqual(f.accountA.receipts(), []);
});

test('an account switch during the search stops the gateway request and keeps the receipt out of both accounts', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.server.setReply(body => new Promise<Reply>(resolve => { release = () => resolve(searchBody(body.messages[0]!.content)); }));
  const call = await f.startToolCall();
  const arrived = f.server.arrived();
  const pending = f.search(f.ids.searcher, { query: 'switch during', callId: call.callId, callerTool: 'lookup' });
  await arrived;
  setCurrentDbClient(f.accountB.client, 'account-b');
  const result = await pending;
  assert.equal(await f.server.closed('switch during'), 'aborted');
  release();
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.match(result.message ?? '', /账号已切换/);
  assert.deepEqual(f.accountA.receipts(), []);
  assert.deepEqual(f.accountB.receipts(), []);
  await call.finish();
});

test('an account switch after the gateway answered drops the result and the receipt', async t => {
  const f = await fixture(t, { livenessPollMs: 60_000 });
  const call = await f.startToolCall();
  f.state.fetchHook = () => { setCurrentDbClient(f.accountB.client, 'account-b'); };
  const result = await f.search(f.ids.searcher, { query: 'switch after', callId: call.callId, callerTool: 'lookup' });
  assert.equal(result.ok, false);
  assert.match(result.message ?? '', /账号已切换/);
  assert.equal(await f.server.closed('switch after'), 'finished');
  assert.deepEqual(f.accountA.receipts(), []);
  assert.deepEqual(f.accountB.receipts(), []);
  await call.finish();
});

test('a Host hold stops the search, refuses new ones without touching the gateway, and searching works after the hold', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.server.setReply(body => new Promise<Reply>(resolve => { release = () => resolve(searchBody(body.messages[0]!.content)); }));
  const call = await f.startToolCall();
  const arrived = f.server.arrived();
  const pending = f.search(f.ids.searcher, { query: 'held during', callId: call.callId, callerTool: 'lookup' });
  await arrived;
  f.state.held = true;
  const result = await pending;
  assert.equal(await f.server.closed('held during'), 'aborted');
  release();
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'UPSTREAM_UNAVAILABLE');

  const second = await f.startToolCall();
  const whileHeld = await f.search(f.ids.searcher, { query: 'held again', callId: second.callId, callerTool: 'lookup' });
  assert.equal(whileHeld.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.match(whileHeld.message ?? '', /账号正在切换/);
  assert.equal(f.server.seen.length, 1);
  assert.deepEqual(f.accountA.receipts(), []);

  f.state.held = false;
  f.server.setReply(body => searchBody(body.messages[0]!.content));
  const after = await f.search(f.ids.searcher, { query: 'after hold', callId: second.callId, callerTool: 'lookup' });
  assert.equal(after.ok, true);
  assert.equal(f.accountA.receipts().length, 1);
  await call.finish();
  await second.finish();
});

test('a hold that starts after the gateway answered keeps the receipt out of the database', async t => {
  const f = await fixture(t, { livenessPollMs: 60_000 });
  const call = await f.startToolCall();
  f.state.fetchHook = () => { f.state.held = true; };
  const result = await f.search(f.ids.searcher, { query: 'held after', callId: call.callId, callerTool: 'lookup' });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.deepEqual(f.accountA.receipts(), []);
  f.state.held = false;
  await call.finish();
});

test('when the plugin page goes away or the Host pauses the plugin runtime, the gateway request stops and its result is dropped', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.server.setReply(body => new Promise<Reply>(resolve => { release = () => resolve(searchBody(body.messages[0]!.content)); }));
  const call = await f.startToolCall();
  let live = true;
  const arrived = f.server.arrived();
  const pending = f.search(f.ids.searcher, { query: 'page gone', callId: call.callId, callerTool: 'lookup' }, { isLive: () => live });
  await arrived;
  live = false;
  const gone = await pending;
  assert.equal(await f.server.closed('page gone'), 'aborted');
  release();
  assert.equal(gone.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.match(gone.message ?? '', /插件页面已不可用/);
  await call.finish();

  const second = await f.startToolCall();
  const runtime = new AbortController();
  const secondArrived = f.server.arrived();
  const paused = f.search(f.ids.searcher, { query: 'runtime paused', callId: second.callId, callerTool: 'lookup' },
    { isLive: () => true, signal: runtime.signal });
  await secondArrived;
  runtime.abort();
  const dropped = await paused;
  assert.equal(await f.server.closed('runtime paused'), 'aborted');
  release();
  assert.equal(dropped.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.match(dropped.message ?? '', /插件运行已暂停或停止/);
  assert.deepEqual(f.accountA.receipts(), []);
  await second.finish();
});

test('usage already spent stays with the account when the page goes away after the gateway answered', async t => {
  const f = await fixture(t, { livenessPollMs: 60_000 });
  const call = await f.startToolCall();
  let live = true;
  f.state.fetchHook = () => { live = false; };
  const result = await f.search(f.ids.searcher, { query: 'page gone late', callId: call.callId, callerTool: 'lookup' }, { isLive: () => live });
  assert.equal(result.ok, false);
  assert.match(result.message ?? '', /插件页面已不可用/);
  assert.equal(f.accountA.receipts().length, 1);
  assert.deepEqual(f.accountB.receipts(), []);
  await call.finish();
});

test('cancelling the tool call stops the gateway request and nothing reaches the plugin or the database', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.server.setReply(body => new Promise<Reply>(resolve => { release = () => resolve(searchBody(body.messages[0]!.content)); }));
  const call = await f.startToolCall();
  const arrived = f.server.arrived();
  const pending = f.search(f.ids.searcher, { query: 'call cancelled', callId: call.callId, callerTool: 'lookup' });
  await arrived;
  call.cancel();
  const dropped = await pending;
  assert.equal(await f.server.closed('call cancelled'), 'aborted');
  release();
  assert.equal(dropped.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.match(dropped.message ?? '', /原工具调用已取消/);
  const settled = await call.done;
  assert.equal(settled.ok ? 'ok' : settled.errorCode, 'CANCELLED');
  assert.deepEqual(f.accountA.receipts(), []);
  assert.equal(f.server.seen.length, 1);
});

test('losing write access during the search stops the gateway request, delivers nothing, and the call may search again once', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.server.setReply(body => new Promise<Reply>(resolve => { release = () => resolve(searchBody(body.messages[0]!.content)); }));
  const call = await f.startToolCall();
  const arrived = f.server.arrived();
  const pending = f.search(f.ids.searcher, { query: 'write lost', callId: call.callId, callerTool: 'lookup' });
  await arrived;
  f.state.writable = false;
  const dropped = await pending;
  assert.equal(await f.server.closed('write lost'), 'aborted');
  release();
  assert.equal(dropped.errorCode, 'UPSTREAM_UNAVAILABLE');
  assert.match(dropped.message ?? '', /本机资料曾交给桌面端处理/);

  const second = await f.startToolCall();
  const refused = await f.search(f.ids.searcher, { query: 'still held', callId: second.callId, callerTool: 'lookup' });
  assert.match(refused.message ?? '', /本机资料曾交给桌面端处理/);
  assert.equal(f.server.seen.length, 1, 'a search refused for write access never reaches the gateway');
  assert.deepEqual(f.accountA.receipts(), []);
  assert.deepEqual(f.accountB.receipts(), []);

  f.state.writable = true;
  f.server.setReply(body => searchBody(body.messages[0]!.content));
  const retried = await f.search(f.ids.searcher, { query: 'still held', callId: second.callId, callerTool: 'lookup' });
  assert.equal(retried.ok, true);
  assert.equal(f.accountA.receipts().length, 1);
  await call.finish();
  await second.finish();
});

test('a hold that comes and goes after the gateway answered still drops the result and the receipt', async t => {
  const f = await fixture(t, { livenessPollMs: 60_000 });
  const call = await f.startToolCall();
  f.state.fetchHook = () => { f.state.holdGeneration += 1; };
  const result = await f.search(f.ids.searcher, { query: 'hold blip', callId: call.callId, callerTool: 'lookup' });
  assert.equal(result.ok, false);
  assert.match(result.message ?? '', /本机资料曾交给桌面端处理/);
  assert.equal(await f.server.closed('hold blip'), 'finished');
  assert.deepEqual(f.accountA.receipts(), []);
  assert.deepEqual(f.accountB.receipts(), []);
  await call.finish();
});

test('concurrent searches respect the plugin in-flight limit', async t => {
  const f = await fixture(t);
  f.state.inflight = 1;
  let release!: () => void;
  f.server.setReply(body => new Promise<Reply>(resolve => { release = () => resolve(searchBody(body.messages[0]!.content)); }));
  const first = await f.startToolCall();
  const second = await f.startToolCall();
  const arrived = f.server.arrived();
  const pending = f.search(f.ids.searcher, { query: 'first', callId: first.callId, callerTool: 'lookup' });
  await arrived;
  const limited = await f.search(f.ids.searcher, { query: 'second', callId: second.callId, callerTool: 'lookup' });
  assert.equal(limited.errorCode, 'RATE_LIMITED');
  assert.equal(f.server.seen.length, 1);
  release();
  assert.equal((await pending).ok, true);
  f.server.setReply(body => searchBody(body.messages[0]!.content));
  assert.equal((await f.search(f.ids.searcher, { query: 'second', callId: second.callId, callerTool: 'lookup' })).ok, true);
  await first.finish();
  await second.finish();
});

test('the Host assembly reads the gateway from model services and fails closed when they are missing or broken', async t => {
  const f = await fixture(t);
  assert.equal(f.assembled.modelAccess.ready(), true);
  assert.equal(f.assembled.modelAccess.transient(), false);
  assert.equal(f.assembled.inflightLimit(f.ids.searcher), null);
  const lease = f.assembled.gateway();
  assert.equal(lease?.endpoint, f.server.endpoint);
  assert.equal(lease?.credential, KEY_A);

  f.state.syncState = 'failed';
  f.state.credential = '';
  assert.equal(f.assembled.modelAccess.ready(), false);
  assert.equal(f.assembled.modelAccess.transient(), true);
  assert.equal(f.assembled.gateway(), null);

  const writer = f.assembled.captureWriter();
  writer();
  f.state.holdGeneration += 1;
  assert.throws(writer, /held during the plugin search/, 'a hold that came and went since the search started blocks its writes');
  f.state.writable = false;
  assert.throws(() => f.assembled.captureWriter(), /held by Desktop/);
  f.state.writable = true;

  const unused = { holdGeneration: () => 0, assertWritable: () => {} };
  const missing = createHostPluginCindySearchPorts({ gatewayMedia: () => undefined, modelAccess: () => null, ...unused });
  assert.equal(missing.gateway(), null);
  assert.equal(missing.modelAccess.ready(), false);
  assert.equal(missing.modelAccess.transient(), false);
  const broken = createHostPluginCindySearchPorts({
    gatewayMedia: () => ({ captureGateway: () => { throw new Error('retired'); } }),
    modelAccess: () => f.access,
    ...unused,
  });
  assert.equal(broken.gateway(), null);
});
