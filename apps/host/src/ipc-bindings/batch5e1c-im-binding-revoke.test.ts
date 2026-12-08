import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { activateImAccountBoundary, deactivateImAccountBoundary } from '../../../desktop/src/main/im/accountBoundary.js';
import { SqliteBindingStore } from '../../../desktop/src/main/im/binding.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { imBindings } from '../../../desktop/src/main/localDb/schema.js';
import { IM_BINDING_CHANGED, IM_BINDING_LIST, IM_BINDING_RESOLVE, IM_BINDING_REVOKE } from '../../../desktop/src/shared/imClientControl.js';
import { holdError } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostImBindingWrites, subscribeHostImBindingChanges } from './im-bindings.js';
import { assembleHostFamilies, createHostNativeOwnerEvents, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
const token = 'fixture-token';
const instanceId = 'fixture-host';
const entry = findHostIpcEntry(IM_BINDING_REVOKE)!;
const row = {
  channel: 'discord', botContextId: 'fixture-bot', userId: 'fixture-user',
  targetSessionId: 'task', scopeKey: 'fixture-thread', attachedAt: 2,
};

type RetryWait = (delayMs: number, signal: AbortSignal) => Promise<void>;

async function fixture(context: TestContext, waitForReloadRetry?: RetryWait, useOwnerDatabase = false) {
  const t: TestContext = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-im-revoke-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const opened = useOwnerDatabase ? await openOwnerDatabase({
    userDataDir: root, ownerId: owner.dataOwnerId, isPackaged: false,
    drizzleDir: hostRuntimeLayout().drizzleDir, sqliteVecExtPath: hostRuntimeLayout().sqliteVecPath,
  }) : null;
  const sqlite = opened?.db ?? new Database(path.join(root, 'owner.sqlite'));
  t.after(() => sqlite.close());
  if (!opened) sqlite.exec(`CREATE TABLE im_bindings (
    channel TEXT NOT NULL, bot_context_id TEXT NOT NULL, user_id TEXT NOT NULL, scope_key TEXT NOT NULL,
    target_session_id TEXT NOT NULL, attached_at INTEGER NOT NULL, attached_via_card_message_id TEXT,
    PRIMARY KEY (channel, bot_context_id, user_id, scope_key)
  )`);
  const sqliteDrizzle = opened?.drizzle ?? drizzle(sqlite, { schema });
  if (opened) sqliteDrizzle.insert(schema.sessions).values({
    id: row.targetSessionId, createdAt: 1, updatedAt: 1,
  }).run();
  sqliteDrizzle.insert(imBindings).values(row).run();
  const client = createDbClientForHandle({ db: sqlite, drizzle: sqliteDrizzle });
  const db = { client, userId: owner.dataOwnerId, clientEpoch: 1 };
  let currentDb = db;
  let currentOwner = owner;
  let held = false;
  let holdGeneration = 0;
  let onlineBot: string | null = row.botContextId;
  let beforeCommit: (() => void) | undefined;
  const commit = client.drizzle.delete.bind(client.drizzle);
  t.mock.method(client.drizzle, 'delete', (table: typeof imBindings) => {
    const builder = commit(table);
    beforeCommit?.();
    return builder;
  });
  const notices: unknown[] = [];
  const order: string[] = [];
  const warnings: string[] = [];
  const posted = Promise.withResolvers<void>();
  const settleNotice = Promise.withResolvers<void>();
  t.after(() => settleNotice.resolve());
  const events = createEventHub();
  const store = new SqliteBindingStore();
  const isCurrent = () => currentOwner === owner && currentDb === db;
  const assertWritable = () => {
    if (held) throw holdError('fixture profile hold');
  };
  const writes = createHostImBindingWrites({
    store, owner: db, isCurrent, assertWritable,
    canWrite: () => !held, holdGeneration: () => holdGeneration,
    warn: message => warnings.push(message), waitForReloadRetry,
    getOrchestrator: channel => {
      if (channel !== 'discord') return;
      return { adapter: {
        im: {
          getStatus: () => onlineBot ? { kind: 'connected', appId: onlineBot } : { kind: 'idle' },
          sendText: async (userId, text, options) => {
            notices.push({ userId, text, options });
            order.push('notify');
            posted.resolve();
            await settleNotice.promise;
            throw new Error('synthetic platform offline');
          },
        },
        ui: { slash: { detachedByRevoke: 'Taken back' } },
      } };
    },
  });
  const rows = (id = 'task') => sqliteDrizzle.select().from(imBindings).where(eq(imBindings.targetSessionId, id)).all();
  const change = subscribeHostImBindingChanges({
    store, owner, isCurrent,
    cleanup(identity, previous) {
      assert.equal(identity.channel, 'discord');
      assert.equal(store.findByTarget(previous), null);
      assert.deepEqual(rows(previous), []);
      order.push('cleanup');
    },
    publish(event) {
      order.push('invalidate');
      events.publish(event);
    },
  });
  t.after(change.close);
  const assembly = testAssemblyContext({
    profileDir: root, assertWritable,
    imBindings: {
      readOwner: () => currentOwner, readDb: () => currentDb, readDisplayName: () => null,
      getImBindingWrites: () => writes,
    },
  });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['im-bindings'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['im-bindings'],
    bindings,
    readOwnerStamp: () => currentOwner, assertWritable,
    captureReplyScope: createHostReplyScopes(assembly),
  });
  let entered: ((signal: AbortSignal) => void) | undefined;
  const server = createHostServer({
    token, instanceId, events, isOwnerReady: () => true,
    profileHold: () => held ? 'fixture hold' : null,
    readOwnerStamp: () => currentOwner, readSessionOwnerStamp: () => currentOwner,
    requiresNativeOwnerEvent: createHostNativeOwnerEvents(),
    ipcRoute: {
      ...route,
      handle(request: Parameters<typeof route.handle>[0]) {
        if (request.channel === IM_BINDING_REVOKE && request.trustedNativeClient && request.signal) entered?.(request.signal);
        return route.handle(request);
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId };
  const proxy = createHostIpcProxy({
    baseUrl, token, instanceId,
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
  });
  t.after(writes.stop);
  const start = () => writes.start(() => { activateImAccountBoundary(); change.refresh(); });
  await start();
  order.length = 0;
  return {
    t, root, sqlite, store, rows, notices, warnings, order, events, writes, proxy, baseUrl, headers,
    posted: posted.promise, finishNotice: () => settleNotice.resolve(),
    list: () => proxy.invoke(findHostIpcEntry(IM_BINDING_LIST)!, []),
    resolve: (id: string) => proxy.invoke(findHostIpcEntry(IM_BINDING_RESOLVE)!, [id]),
    revoke: (id = 'task') => proxy.invoke(entry, [id]),
    post: (native: boolean, signal?: AbortSignal) => fetch(baseUrl + hostIpcPath(entry.channel), {
      method: 'POST', headers: {
        ...headers, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...(!native && { origin: baseUrl }),
      },
      body: JSON.stringify({ args: ['task'], owner }),
      signal,
    }),
    insert: (data: typeof row) => sqliteDrizzle.insert(imBindings).values(data).run(),
    fingerprint: () => fs.readdirSync(root).sort().map(name => [name, createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex')]),
    beforeCommit: (fn: () => void) => { beforeCommit = fn; },
    entered: (fn: typeof entered) => { entered = fn; },
    freeze: () => server.freezeOwnerRequests(),
    replaceDb: () => { currentDb = { ...db, clientEpoch: db.clientEpoch + 1 }; },
    switchOwner: () => { currentOwner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    rehold: () => { holdGeneration += 2; },
    hold() { held = true; holdGeneration++; writes.stop(); deactivateImAccountBoundary(); },
    release() { held = false; holdGeneration++; return start(); },
    setBot: (bot: string | null) => { onlineBot = bot; },
  };
}

test('concurrent native revokes commit once, invalidate immediately, then notify the original thread once', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.insert({ ...row, userId: 'stale-fixture-user', attachedAt: 1 });
  const controller = new AbortController();
  f.t.after(() => controller.abort());
  const stream = await fetch(f.baseUrl + '/events?protocol=2', {
    headers: { ...f.headers, 'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': '1' },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const first = f.revoke();
  await Promise.race([f.posted, first.then(() => assert.fail('notification was skipped'))]);
  assert.deepEqual(await f.revoke(), { ok: true, alreadyDetached: true });
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(await f.list(), { sessionIds: [] });
  assert.deepEqual(await f.resolve('task'), { attached: false, identity: null, displayName: null });
  assert.deepEqual(f.order, ['cleanup', 'invalidate', 'notify']);
  assert.deepEqual(f.notices, [{ userId: row.userId, text: 'Taken back', options: { threadTs: row.scopeKey } }]);
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('"channel":"binding:changed"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(text, /"ownerStamp":\{"dataOwnerId":"fixture-owner","ownerGeneration":1\}/);
  f.finishNotice();
  assert.deepEqual(await first, { ok: true, alreadyDetached: false });
  assert.deepEqual(f.warnings, ['IM revoke notification did not complete']);
});

test('SQLite failure and unsupported callers preserve the binding, index and event feed', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.insert({ ...row, targetSessionId: 'legacy', channel: 'wechat' });
  f.sqlite.exec("CREATE TEMP TRIGGER block_revoke BEFORE DELETE ON im_bindings BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  const fingerprint = f.fingerprint();
  assert.equal((await f.post(false)).status, 403);
  await assert.rejects(f.revoke('legacy'), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(f.revoke(), { code: 'INTERNAL' });
  assert.deepEqual(f.fingerprint(), fingerprint);
  assert.equal(f.store.get(row), 'task');
  assert.equal(f.events.currentSeq(), 1);
  assert.deepEqual(f.notices, []);
});

test('releasing hold refreshes the index before admission and reconciles offline bindings', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.hold();
  const before = f.fingerprint();
  await assert.rejects(f.revoke(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.fingerprint(), before);
  f.sqlite.prepare('UPDATE im_bindings SET user_id = ? WHERE target_session_id = ?').run('handoff-user', 'task');
  const enter = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.t.after(() => resume.resolve());
  const reload = f.store.reloadFromSnapshot.bind(f.store);
  f.t.mock.method(f.store, 'reloadFromSnapshot', async (...args: Parameters<typeof reload>) => {
    enter.resolve();
    await resume.promise;
    return reload(...args);
  });
  f.setBot(null);
  const starting = f.release();
  await Promise.race([enter.promise, starting.then(() => assert.fail('ingress opened without a reload'))]);
  assert.equal(f.store.findByTarget('task')?.userId, row.userId);
  await assert.rejects(f.revoke(), { code: 'PRECONDITION_FAILED' });
  resume.resolve();
  await starting;
  assert.equal(f.store.findByTarget('task')?.userId, 'handoff-user');
  assert.deepEqual(await f.revoke(), { ok: true, alreadyDetached: false });
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.notices, []);
});

for (const change of ['hold', 'owner', 'database', 'drain'] as const) {
  test('DELETE is refused when ' + change + ' changes during statement construction', { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const before = f.fingerprint();
    f.beforeCommit(() => {
      if (change === 'hold') f.rehold();
      if (change === 'owner') f.switchOwner();
      if (change === 'database') f.replaceDb();
      if (change === 'drain') f.writes.stop();
    });
    const response = await f.post(true);
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.error.code, change === 'database' || change === 'owner' ? 'owner_scope_changed' : 'PRECONDITION_FAILED');
    assert.deepEqual(f.fingerprint(), before);
    assert.deepEqual(f.order, []);
    assert.equal(f.store.get(row), 'task');
  });
}

test('disconnecting the HTTP caller while waiting for the binding queue leaves zero writes', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.store.resetRuntime();
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  f.t.after(() => release.resolve());
  const preload = f.store.preload(async () => {
    blocked.resolve();
    await release.promise;
    return [f.rows()[0]!];
  });
  await blocked.promise;
  const before = f.fingerprint();
  f.entered(entered.resolve);
  const abort = new AbortController();
  f.t.after(() => abort.abort());
  const response = f.post(true, abort.signal);
  const serverSignal = await Promise.race([entered.promise, response.then(res => assert.fail('unexpected ' + res.status))]);
  const cancelled = once(serverSignal, 'abort');
  abort.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await cancelled;
  release.resolve();
  await preload;
  await f.store.reloadFromSnapshot(() => ({ winnersByTarget: new Map(), staleIdentities: [] }));
  assert.deepEqual(f.fingerprint(), before);
  assert.deepEqual(f.order, []);
});

test('a replacement bot never receives the original thread notification', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.setBot('replacement-bot');
  f.finishNotice();
  assert.deepEqual(await f.revoke(), { ok: true, alreadyDetached: false });
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.order, ['cleanup', 'invalidate']);
});

test('the IM family claims the revoke reply scope exactly once', () => {
  const claims = HOST_FAMILY_ASSEMBLY.filter(family => family.replyChannels?.includes(IM_BINDING_REVOKE));
  assert.deepEqual(claims.map(claim => claim.family), ['im-bindings']);
  const scope = createHostReplyScopes(testAssemblyContext());
  assert.equal(typeof scope(IM_BINDING_REVOKE), 'function');
});

for (const transition of ['hold', 'switchOwner', 'replaceDb'] as const) {
  test(`the registered scope finalizes a committed IM revoke after ${transition}`, { timeout: 8000 }, async t => {
    const f = await fixture(t);
    const reply = f.post(true);
    await Promise.race([f.posted, reply.then(res => assert.fail('reply escaped notification latch: ' + res.status))]);
    assert.deepEqual(f.rows(), []);
    f[transition]();
    f.finishNotice();
    const response = await reply;
    const envelope = await response.json();
    if (transition === 'hold') {
      assert.equal(response.status, 200);
      assert.deepEqual(envelope, { ok: true, result: { ok: true, alreadyDetached: false } });
    } else {
      assert.equal(response.status, 409);
      assert.equal(envelope.error.code, 'owner_scope_changed');
    }
    assert.deepEqual(f.rows(), []);
    assert.equal(f.notices.length, 1);
  });
}

test('HTTP drain retires a revoke reply while the original notification is in flight', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const reply = f.post(true);
  await Promise.race([f.posted, reply.then(res => assert.fail('reply escaped latch: ' + res.status))]);
  f.freeze();
  assert.equal((await f.post(true)).status, 409);
  f.finishNotice();
  const response = await reply;
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    ok: false, error: { code: 'owner_runtime_unavailable', message: 'The Host account is not ready' },
  });
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.order, ['cleanup', 'invalidate', 'notify']);
});

test('hold handoff retries a locked WAL repair and opens ingress only after it succeeds', { timeout: 8000 }, async t => {
  const retry = [Promise.withResolvers<{ signal: AbortSignal; delayMs: number }>(),
    Promise.withResolvers<{ signal: AbortSignal; delayMs: number }>()];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  gates.forEach(gate => t.after(() => gate.resolve()));
  let waits = 0;
  const f = await fixture(t, (delayMs, signal) => {
    const index = waits++;
    assert.ok(retry[index], 'two backoffs are sufficient');
    retry[index].resolve({ signal, delayMs });
    return gates[index].promise;
  });
  f.hold();
  f.sqlite.pragma('journal_mode = WAL');
  f.sqlite.pragma('busy_timeout = 0');
  f.insert({ ...row, userId: 'held-desktop-user', attachedAt: 3 });
  const competing = new Database(f.sqlite.name, { timeout: 0 });
  f.t.after(() => competing.close());
  competing.exec('BEGIN IMMEDIATE');
  const before = f.events.currentSeq();
  const queued = Promise.withResolvers<void>();
  f.t.after(f.events.subscribe((event: { channel?: string }) => {
    if (event.channel === IM_BINDING_CHANGED) queued.resolve();
  }));

  await f.release();
  assert.equal(waits, 1, 'the failed release schedules a retry');
  const first = await retry[0].promise;
  assert.equal(first.signal.aborted, false);
  assert.equal((await f.post(true)).status, 409);
  assert.equal(f.rows().length, 2);
  assert.equal(f.store.findByTarget('task')?.userId, row.userId);
  assert.equal(f.events.currentSeq(), before);

  gates[0].resolve();
  const second = await retry[1].promise;
  assert.ok(second.delayMs > first.delayMs);
  assert.equal(f.events.currentSeq(), before);
  competing.exec('ROLLBACK');
  gates[1].resolve();
  await queued.promise;

  assert.equal(f.store.findByTarget('task')?.userId, 'held-desktop-user');
  assert.deepEqual(f.rows().map(binding => binding.userId), ['held-desktop-user']);
  f.setBot(null);
  assert.deepEqual(await f.revoke(), { ok: true, alreadyDetached: false });
  assert.deepEqual(f.rows(), []);
});

test('a new hold cancels a queued WAL reload before it can repair or open ingress', { timeout: 8000 }, async t => {
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const wait = t.mock.fn((_delayMs: number, signal: AbortSignal) => {
    entered.resolve(signal);
    return release.promise;
  });
  const f = await fixture(t, wait);
  f.hold();
  f.sqlite.pragma('journal_mode = WAL');
  f.sqlite.pragma('busy_timeout = 0');
  f.insert({ ...row, userId: 'held-desktop-user', attachedAt: 3 });
  const competing = new Database(f.sqlite.name, { timeout: 0 });
  f.t.after(() => competing.close());
  competing.exec('BEGIN IMMEDIATE');
  await f.release();
  assert.equal(wait.mock.callCount(), 1);
  const signal = await entered.promise;

  f.hold();
  assert.equal(signal.aborted, true);
  competing.exec('ROLLBACK');
  release.resolve();
  assert.equal((await f.post(true)).status, 409);
  assert.equal(f.rows().length, 2);
  assert.deepEqual(f.order, []);
  assert.equal(wait.mock.callCount(), 1);
});

test('owner database WAL repair leaves HTTP and cancellation responsive under its production busy timeout', { timeout: 16000 }, async t => {
  const attempts = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  gates.forEach(gate => t.after(() => gate.resolve()));
  let waits = 0;
  const f = await fixture(t, (_delay, signal) => {
    const index = waits++;
    assert.ok(attempts[index], 'only two repair attempts are expected');
    attempts[index].resolve(signal);
    return gates[index].promise;
  }, true);
  f.hold();
  const busyTimeout = () => f.sqlite.pragma('busy_timeout', { simple: true });
  assert.equal(busyTimeout(), 5000);
  f.insert({ ...row, userId: 'held-desktop-user', attachedAt: 3 });
  const competing = new Database(f.sqlite.name, { timeout: 0 });
  f.t.after(() => competing.close());
  competing.exec('BEGIN IMMEDIATE');

  const firstStarted = performance.now();
  const starting = f.release();
  const firstRequest = f.post(true);
  await starting;
  await attempts[0].promise;
  assert.equal((await firstRequest).status, 409);
  assert.ok(performance.now() - firstStarted < 2500, 'HTTP must run before the SQLite busy timeout');
  assert.equal(busyTimeout(), 5000);

  const retryStarted = performance.now();
  gates[0].resolve();
  const retryRequest = f.post(true);
  const retrySignal = await attempts[1].promise;
  const cancelled = once(retrySignal, 'abort');
  f.hold();
  await cancelled;
  assert.equal((await retryRequest).status, 409);
  assert.ok(performance.now() - retryStarted < 2500, 'retry must not block cancellation for the SQLite busy timeout');
  assert.equal(busyTimeout(), 5000);
  assert.equal(f.rows().length, 2);
  assert.deepEqual(f.order, []);
});
