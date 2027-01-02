import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { createServerApiClient, RequestNotSentError } from '../../../desktop/src/main/serverApiClient.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupChatRequest } from '../agent/group-chat-request.js';
import { createHostGroupEntry } from '../agent/group-entry.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { botDirectoryIpcBindings } from './bot-directory.js';

const channel = findHostIpcEntry('maker:chat-server:hiddenGroups')!;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const target = id(101);
const lost = () => new TypeError('connection lost', { cause: { code: 'ECONNRESET' } });

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-groups-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const db = { drizzle: { select: () => ({ from: () => ({}) }) } } as unknown as DbClient;
  const setOwner = (ownerId: string) => {
    configureHostOwner({ userDataDir: profile, ownerId });
    setCurrentDbClient(db, ownerId);
  };
  setOwner('fixture');
  t.after(() => { clearCurrentDbClient(db); configureHostOwner({ userDataDir: profile, ownerId: null }); });
  async function listen(server: Server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  const state = { hidden: true, revision: 3, staleRoom: false, supports: true, status: 200, pages: 0, refresh: 0, notifications: 0,
    browserOrigin: false, lostUpstream: false, missingRevision: false, windowEpoch: 0, holdEpoch: 0, held: false, oldHost: false, badPage: false };
  const posts: { expectedRevision: number; operationId: string; hidden: boolean }[] = [];
  const hooks = { page: async () => {}, beforePost: async () => {}, afterCommit: () => {},
    receipt: async () => {}, transport: (_url: string) => {} };
  const upstream = await listen(createServer(async (req, res) => {
    const send = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/v1/me') return send({ actor: { id: id(900) }, capabilities: { conversationListStateVersion: Number(state.supports) } });
    if (url.pathname === '/v1/actors') return send([]);
    if (url.pathname === '/v1/conversation-list-state') return send(state.hidden ? [{ conversationId: target, hidden: true, revision: state.revision }] : []);
    if (url.pathname === '/v1/conversations' && !url.searchParams.has('includeHidden')) return send([{
      id: target, name: 'Room', kind: 'group', state: 'joined', archived: true,
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', revision: 1,
    }]);
    if (url.pathname === '/v1/conversations') {
      state.pages++;
      await hooks.page();
      const room = { kind: 'group', state: 'joined', archived: false, name: 'Room', list_hidden: true, list_revision: 3 };
      if (!url.searchParams.has('after')) return send(Array.from({ length: 100 }, (_, n) => ({
        ...room, id: id(n + 1), ...(n % 3 === 0 ? { kind: 'direct' } : n % 3 === 1 ? { archived: true } : { state: 'left' }),
      })));
      return send([{ ...room, id: state.badPage ? id(100) : target,
        list_hidden: state.staleRoom ? false : state.hidden, list_revision: state.staleRoom ? 2 : state.revision }]);
    }
    if (url.pathname === '/v1/conversations/' + target + '/list-state' && req.method === 'POST') {
      const bytes = [];
      for await (const part of req) bytes.push(part);
      posts.push(JSON.parse(Buffer.concat(bytes).toString()));
      if (state.status !== 200) return send({ error: { code: state.status === 401 ? 'TOKEN_EXPIRED' : 'PERMISSION_DENIED' } }, state.status);
      state.hidden = false;
      state.revision++;
      hooks.afterCommit();
      if (state.lostUpstream) return res.destroy();
      if (state.missingRevision) return send({ conversationId: target, hidden: false });
      return send({ conversationId: target, hidden: false, revision: state.revision });
    }
    send({}, 404);
  }));
  const chat = createHostGroupChatRequest({ endpoint: () => upstream, serverApi: createServerApiClient({
    async fetch(url, init) {
      const beforeDispatch = (init as RequestInit & { beforeDispatch?: () => void }).beforeDispatch;
      if (init?.method === 'POST') await hooks.beforePost();
      if (beforeDispatch) {
        try { beforeDispatch(); } catch (error) { throw new RequestNotSentError(error); }
      }
      return fetch(url, init);
    },
    auth: { getAccessToken: () => 'fixture', refresh: async () => { state.refresh++; return true; }, invalidateSession: async () => {} },
    locale: () => 'en', log: { debug() {}, error() {}, warn() {} },
  }) });
  const group = createHostGroupEntry({
    translate: key => key,
    request: (route, ...args) => chat(upstream, route, ...args), endpoint: () => upstream,
    captureAccess() { throw new Error('unexpected remote call'); },
    profileHeld: () => state.held, profileHoldGeneration: () => state.holdEpoch,
    changed() { state.notifications++; },
  });
  t.after(() => group.dispose());
  const readOwner = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const route = createHostIpcRoute({ entries: HOST_IPC_FAMILIES['bot-directory'], instanceId: 'test', readOwnerStamp: readOwner,
    bindings: botDirectoryIpcBindings({ hiddenChatGroups: group.hiddenChatGroups, readDesktopGroups: group.listDesktopGroups }),
    assertWritable: () => { if (state.held) throw new Error('held'); },
  });
  const baseUrl = await listen(createHostServer({ token: 'fixture', instanceId: 'test', isOwnerReady: () => true,
    getAuthState: readOwner, probe: () => ({}), ipcRoute: route }));
  const window = () => createHostIpcProxy({ baseUrl, instanceId: 'test', token: 'fixture', applyAuthState() {},
    readOwner: () => ({ ...readOwner(), ownerGeneration: readOwner().ownerGeneration + state.windowEpoch }),
    async fetch(url, init) {
      hooks.transport(String(url));
      if (state.oldHost && String(url).endsWith('/control/ipc-manifest')) return new Response(null, { status: 404 });
      const headers = new Headers(init?.headers);
      if (state.browserOrigin) headers.set('origin', 'http://localhost');
      const result = await fetch(url, { ...init, headers });
      if (String(url).includes('/api/ipc/') && !String(url).endsWith('/control/ipc-manifest')) {
        await result.clone().text();
        await hooks.receipt();
      }
      return result;
    },
  });
  const client = window();
  return { state, hooks, posts, setOwner, db, window, roster: group.listDesktopGroups, list: () => client.invoke(channel, [{ type: 'list' }]),
    restore: (revision = 3, signal?: AbortSignal) => client.invoke(channel, [{ type: 'restore', id: target, revision }],
      signal ? { signal } : undefined) };
}

test('a cold hidden-group list honors a more recent personal hide than the joined room page', async t => {
  const h = await fixture(t);
  h.state.staleRoom = true;
  assert.deepEqual(await h.list(), { ok: true, groups: [{ id: target, name: 'Room', revision: 3 }] });
  assert.equal(h.posts.length, 0);
  assert.deepEqual(await h.restore(), { ok: true, groups: [] });
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].expectedRevision, 3);
});

test('local hidden groups use raw account capabilities and restore the displayed revision once', async t => {
  const h = await fixture(t);
  h.state.held = true;
  assert.deepEqual(await h.list(), { ok: true, groups: [{ id: target, name: 'Room', revision: 3 }] });
  assert.equal(h.state.pages, 2);
  h.state.held = false;
  const other = h.window();
  await other.invoke(channel, [{ type: 'list' }]);
  assert.deepEqual((await h.roster()).ok, true);
  assert.deepEqual(await h.restore(2), { ok: false, errorCode: 'REVISION_CONFLICT' });
  assert.equal(h.posts.length, 0);
  assert.deepEqual(await h.restore(), { ok: true, groups: [] });
  assert.deepEqual(await other.invoke(channel, [{ type: 'restore', id: target, revision: 3 }]), { ok: true, groups: [] });
  assert.equal(h.posts.length, 1);
  const roster = await h.roster();
  assert.ok(roster.ok);
  assert.deepEqual(roster.groups.map(group => group.id), [target]);
  assert.equal(h.posts[0].expectedRevision, 3);
  assert.equal(h.posts[0].hidden, false);
  assert.match(h.posts[0].operationId, /^[a-f0-9-]{36}$/);
  assert.ok(h.state.notifications > 0);
  h.state.supports = false;
  h.setOwner('next');
  const pages = h.state.pages;
  for (const response of [await h.list(), await h.restore()]) assert.deepEqual(response, { ok: false, errorCode: 'LIFECYCLE_UNAVAILABLE' });
  assert.equal(h.state.pages, pages);
  assert.equal(h.posts.length, 1);
});

test('restore distinguishes known refusals, a lost upstream receipt and a lost window receipt', async t => {
  const h = await fixture(t);
  h.state.status = 401;
  assert.deepEqual(await h.restore(), { ok: false, errorCode: 'TOKEN_EXPIRED' });
  assert.equal(h.posts.length, 1);
  assert.equal(h.state.refresh, 0);
  h.state.status = 403;
  assert.deepEqual(await h.restore(), { ok: false, errorCode: 'PERMISSION_DENIED' });
  h.state.status = 200;
  h.state.lostUpstream = true;
  await assert.rejects(h.restore(), /RESULT_UNKNOWN/);
  assert.deepEqual(await h.list(), { ok: true, groups: [] });
  assert.equal(h.posts.length, 3);
  h.state.hidden = true; h.state.revision++; h.state.lostUpstream = false;
  h.hooks.receipt = async () => { throw lost(); };
  await assert.rejects(h.restore(h.state.revision), /RESULT_UNKNOWN/);
  assert.equal(h.posts.length, 4);
  await assert.rejects(h.list(), /CONNECTION_FAILED/);
  h.hooks.receipt = async () => {};
  assert.deepEqual(await h.list(), { ok: true, groups: [] });
  h.hooks.transport = () => { throw new TypeError('not open', { cause: { code: 'ECONNREFUSED' } }); };
  await assert.rejects(h.restore(), /CONNECTION_FAILED/);
  await assert.rejects(h.window().invoke(channel, [{ type: 'restore', id: target, revision: 5 }]), /CONNECTION_FAILED/);
  assert.equal(h.posts.length, 4);
});

test('hold and database generations fence dispatch while a committed same-account receipt survives hold', async t => {
  const h = await fixture(t);
  const atPost = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  h.hooks.beforePost = async () => { atPost.resolve(); await release.promise; };
  const pending = h.restore();
  await atPost.promise;
  h.state.holdEpoch += 2;
  release.resolve();
  await assert.rejects(pending, /PRECONDITION_FAILED/);
  assert.equal(h.posts.length, 0);
  h.hooks.page = async () => {
    if (h.state.pages % 2 === 0) setCurrentDbClient(h.db, 'fixture');
  };
  await assert.rejects(h.list(), /OWNER_CHANGED/);
  h.hooks.page = async () => {};
  h.hooks.afterCommit = () => { h.state.held = true; h.state.holdEpoch++; };
  assert.deepEqual(await h.restore(), { ok: true, groups: [] });
  h.hooks.receipt = async () => { h.state.windowEpoch += 2; };
  await assert.rejects(h.list(), /OWNER_CHANGED/);
  assert.equal(h.posts.length, 1);
});

test('old contracts, invalid input and page cursors refuse the operation before a write', async t => {
  const h = await fixture(t);
  h.state.oldHost = true;
  await assert.rejects(h.list(), /UNSUPPORTED_CAPABILITY/);
  h.state.oldHost = false;
  const client = h.window();
  h.state.browserOrigin = true;
  await assert.rejects(client.invoke(channel, [{ type: 'list' }]), /PERMISSION_DENIED|CONNECTION_FAILED/);
  h.state.browserOrigin = false;
  for (const action of [{ type: 'list', id: target }, { type: 'restore', id: target, revision: 0 }]) {
    await assert.rejects(client.invoke(channel, [action]), /INVALID_PARAMS/);
  }
  assert.equal(h.state.pages, 0);
  h.state.badPage = true;
  assert.deepEqual(await client.invoke(channel, [{ type: 'list' }]), { ok: false, errorCode: 'INVALID_CHAT_PAGE' });
  h.state.badPage = false;
  h.state.status = 429;
  const limited = await client.invoke(channel, [{ type: 'restore', id: target, revision: 3 }]) as {errorCode: string; retryAt: number};
  assert.equal(limited.errorCode, 'RATE_LIMITED');
  assert.ok(limited.retryAt > Date.now());
  assert.equal(h.posts.length, 1);
});

test('a document closed after commit loses the receipt and a new window can verify the result', async t => {
  const h = await fixture(t);
  const document = new AbortController();
  h.hooks.receipt = async () => { document.abort(); };
  await assert.rejects(h.restore(3, document.signal), /RESULT_UNKNOWN/);
  assert.deepEqual(await h.list(), { ok: true, groups: [] });
  assert.equal(h.posts.length, 1);
});

test('switching away and back after the restore completes refuses the prior window receipt', async t => {
  const h = await fixture(t);
  h.hooks.receipt = async () => { h.setOwner('other'); h.setOwner('fixture'); };
  await assert.rejects(h.restore(), /OWNER_CHANGED/);
  h.hooks.receipt = async () => {};
  assert.deepEqual(await h.list(), { ok: true, groups: [] });
  assert.equal(h.posts.length, 1);
});

for (const receiptFailure of ['missingRevision', 'lostUpstream'] as const) {
  test('a committed restore with ' + receiptFailure + ' refreshes the warm directory without resending', async t => {
    const h = await fixture(t);
    const before = await h.roster();
    assert.ok(before.ok);
    assert.deepEqual(before.groups, []);
    h.state[receiptFailure] = true;
    await assert.rejects(h.restore(), { code: 'RESULT_UNKNOWN' });
    assert.deepEqual(await h.list(), { ok: true, groups: [] });
    const after = await h.roster();
    assert.ok(after.ok);
    assert.deepEqual(after.groups.map(group => group.id), [target]);
    assert.equal(h.posts.length, 1);
  });
}
