// Integration via the Desktop proxy and real Host HTTP/SSE routes. One owner
// DB with duplicate and legacy bindings exercises the read-only projection.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { IM_BINDING_CHANGED, IM_BINDING_LIST, IM_BINDING_RESOLVE, isNativeImBindingChange } from '../../../desktop/src/shared/imClientControl.js';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { createHostServer } from '../server.mjs';
import { createEventHub } from '../events.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostImBindingReads, subscribeHostImBindingChanges } from './im-bindings.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const ownerA = { dataOwnerId: 'fixture-a', ownerGeneration: 1 };
const ownerB = { dataOwnerId: 'fixture-b', ownerGeneration: 2 };
const token = 'synthetic-loopback-token';
const instanceId = 'fixture-host';
const resolveEntry = findHostIpcEntry(IM_BINDING_RESOLVE)!;
const listEntry = findHostIpcEntry(IM_BINDING_LIST)!;

async function fixture(context: TestContext, oldHost = false, prepareReply?: () => Promise<() => void>) {
  const t: TestContext = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-im-read-fixture-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const file = path.join(profile, 'owner.sqlite');
  const sqlite = new Database(file);
  t.after(() => { if (sqlite.open) sqlite.close(); });
  sqlite.exec(`CREATE TABLE im_bindings (
    channel TEXT NOT NULL, bot_context_id TEXT NOT NULL, user_id TEXT NOT NULL, scope_key TEXT NOT NULL,
    target_session_id TEXT NOT NULL, attached_at INTEGER NOT NULL, attached_via_card_message_id TEXT
  )`);
  const insert = sqlite.prepare('INSERT INTO im_bindings VALUES (?, ?, ?, ?, ?, ?, NULL)');
  insert.run('feishu', 'fixture-bot', 'fixture-user', '', 'task', 1);
  insert.run('discord', 'fixture-bot', 'fixture-user', 'thread', 'task', 2);
  insert.run('wechat', 'fixture-legacy-bot', 'fixture-user', '', 'legacy', 1);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  let db: CurrentDbClientSnapshot = { userId: ownerA.dataOwnerId, client, clientEpoch: 1 };
  let owner: typeof ownerA | null = ownerA;
  let held = false;
  let pause: { entered: () => void; wait: Promise<void> } | undefined;
  const reads = createHostImBindingReads({ readOwner: () => owner, readDb: () => db, readDisplayName: () => 'Fixture Owner' });
  const entries = oldHost ? [] : HOST_IPC_FAMILIES['im-bindings']!;
  const assertWritable = () => assert.fail('a read should never enter the write gate');
  const assembly = testAssemblyContext({ profileDir: profile, assertWritable, imBindings: { getImBindingReads: () => reads } });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['im-bindings'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries, bindings: oldHost ? {} : {
      ...bindings,
      ...(prepareReply && {
        [IM_BINDING_RESOLVE]: (args, ctx) => {
          ctx.checkBeforeReply?.(prepareReply);
          return bindings[IM_BINDING_RESOLVE]!(args, ctx);
        },
      }),
    },
    readOwnerStamp: () => owner ?? ownerA,
    isOwnerBoundaryPending: () => owner === null,
    captureReplyScope: createHostReplyScopes(assembly),
    assertWritable,
  });
  const events = createEventHub();
  const server = createHostServer({
    token, instanceId, events,
    isOwnerReady: () => true, profileHold: () => held ? 'Fixture profile hold' : null,
    readOwnerStamp: () => owner ?? ownerA, readSessionOwnerStamp: () => owner,
    requiresNativeOwnerEvent: isNativeImBindingChange,
    getAuthState: () => ({ ...(owner ?? ownerA), canEnterApp: true }),
    ipcRoute: {
      ...route,
      async handle(req: Parameters<typeof route.handle>[0]) {
        const result = await route.handle(req);
        const pending = pause;
        pause = undefined;
        if (pending) {
          pending.entered();
          await pending.wait;
        }
        return result;
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const proxy = createHostIpcProxy({
    baseUrl, token, instanceId,
    readOwner: () => ({ ...ownerA, canEnterApp: true }),
    applyAuthState: () => undefined,
  });
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId };
  const post = (entry = resolveEntry, args: unknown[] = ['task'], native = true) => fetch(baseUrl + hostIpcPath(entry.channel), {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json',
      'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...(!native && { origin: baseUrl }) },
    body: JSON.stringify({ args, owner: ownerA }),
  });
  return {
    t, file, sqlite, baseUrl, events, proxy, post, headers, server,
    hold() { held = true; },
    currentOwner: () => owner,
    setOwner(value: typeof ownerA | null) { owner = value; },
    replaceDb() { db = { ...db, clientEpoch: db.clientEpoch + 1 }; },
    pauseReply() {
      const entered = Promise.withResolvers<void>();
      const wait = Promise.withResolvers<void>();
      pause = { entered: () => entered.resolve(), wait: wait.promise };
      t.after(() => wait.resolve());
      return { entered: entered.promise, release: () => wait.resolve() };
    },
  };
}

test('held binding reads project current SQLite rows over the native proxy without cleanup', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  f.hold();
  const before = fs.readFileSync(f.file);
  assert.deepEqual(await f.proxy.invoke(resolveEntry, ['task']), {
    attached: true, identity: { channel: 'discord', botContextId: 'fixture-bot', userId: 'fixture-user', scopeKey: 'thread' },
    displayName: 'Fixture Owner',
  });
  assert.deepEqual(await f.proxy.invoke(resolveEntry, ['legacy']), {
    attached: true, identity: { channel: 'wechat', botContextId: 'fixture-legacy-bot', userId: 'fixture-user' },
    displayName: 'Fixture Owner',
  });
  assert.deepEqual(await f.proxy.invoke(resolveEntry, ['absent']), { attached: false, identity: null, displayName: null });
  assert.deepEqual(new Set((await f.proxy.invoke(listEntry, []) as { sessionIds: string[] }).sessionIds), new Set(['task', 'legacy']));
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal((await f.post(resolveEntry, ['task'], false)).status, 403);
});

for (const change of ['owner', 'generation', 'database'] as const) {
  test('binding response rejects a late ' + change + ' change at the HTTP exit', { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const latch = f.pauseReply();
    const request = f.post();
    await Promise.race([latch.entered, request.then(res => assert.fail('response escaped latch: ' + res.status))]);
    if (change === 'owner') f.setOwner(ownerB);
    if (change === 'generation') f.setOwner({ ...ownerA, ownerGeneration: 2 });
    if (change === 'database') f.replaceDb();
    latch.release();
    const response = await request;
    assert.equal(response.status, 409);
    const payload = await response.json();
    assert.equal(payload.error.code, 'owner_scope_changed');
    assert.equal(payload.result, undefined);
  });
}

test('an old Host contract refusal cannot look like an unbound task', { timeout: 5000 }, async t => {
  const f = await fixture(t, true);
  await assert.rejects(f.proxy.invoke(resolveEntry, ['task']), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(f.proxy.invoke(listEntry, []), { code: 'UNSUPPORTED_CAPABILITY' });
});

type Frame = { type: string; phase?: string; seq?: number; channel?: string };
test('binding invalidations preserve public cursors and are fenced to the native owner in live and replay', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const runtime = f.events.replay({ since: null, runtime: null }).runtime;
  async function subscribe(owner: typeof ownerA, native: boolean) {
    const abort = new AbortController();
    f.t.after(() => abort.abort());
    const response = await fetch(f.baseUrl + '/events?protocol=2&since=0&runtime=' + runtime, {
      headers: {
        ...(native ? f.headers : { authorization: f.headers.authorization }),
        'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      },
      signal: abort.signal,
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decode = new TextDecoder();
    let buffer = '';
    return async (until: (frame: Frame) => boolean) => {
      const frames: Frame[] = [];
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) {
          const chunk = await reader.read();
          if (chunk.done) return frames;
          buffer += decode.decode(chunk.value, { stream: true });
          continue;
        }
        const data = buffer.slice(0, end).split('\n').find(line => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (!data) continue;
        const frame = JSON.parse(data.slice(6)) as Frame;
        frames.push(frame);
        if (until(frame)) return frames;
      }
    };
  }
  const ready = (frame: Frame) => frame.type === 'host_stream' && frame.phase === 'ready';
  const [native, web] = await Promise.all([subscribe(ownerA, true), subscribe(ownerA, false)]);
  await Promise.all([native(ready), web(ready)]);
  let listener: (() => void) | undefined;
  const publisher = subscribeHostImBindingChanges({
    store: { onChange(callback) { listener = () => callback({
      identity: { channel: 'discord', botContextId: 'fixture-bot', userId: 'fixture-user' }, prevValue: null, value: 'task',
    }); return () => { listener = undefined; }; } },
    owner: ownerA, isCurrent: () => f.currentOwner() === ownerA, publish: f.events.publish,
  });
  listener!();
  listener!();
  const first = { type: 'plugin_push', channel: IM_BINDING_CHANGED, ownerStamp: ownerA, seq: 1 };
  assert.deepEqual(await native(frame => frame.seq === 1), [first]);
  assert.deepEqual(await web(frame => frame.seq === 1), [{ type: 'host_event_hidden', seq: 1 }]);
  listener!();
  assert.deepEqual(await native(frame => frame.seq === 2), [{ ...first, seq: 2 }]);
  listener!();
  f.setOwner(ownerB);
  await Promise.resolve();
  f.setOwner(ownerA);
  listener!();
  publisher.close();
  assert.equal(listener, undefined);
  await Promise.resolve();
  f.setOwner(ownerB);
  const unstamped = f.events.publish({ type: 'plugin_push', channel: IM_BINDING_CHANGED });
  const second = f.events.publish({ type: 'plugin_push', channel: IM_BINDING_CHANGED, ownerStamp: ownerB });
  assert.equal(unstamped.seq, 3);
  assert.deepEqual(await native(() => false), [{ type: 'host_event_hidden', seq: 3 }]);
  const current = await subscribe(ownerB, true);
  assert.deepEqual((await current(ready)).filter(frame => frame.type !== 'host_stream'), [
    { type: 'host_event_hidden', seq: 1 }, { type: 'host_event_hidden', seq: 2 },
    { type: 'host_event_hidden', seq: 3 }, second,
  ]);
});

for (const resumeBeforeReply of [false, true]) {
  test('an in-flight empty projection is retired by production HTTP drain' +
      (resumeBeforeReply ? ' even after resume' : ''), { timeout: 5000 }, async t => {
    const f = await fixture(t);
    const latch = f.pauseReply();
    const result = f.post(resolveEntry, ['no-such-task']);
    await Promise.race([latch.entered, result.then(res => assert.fail('reply escaped latch: ' + res.status))]);
    f.server.freezeOwnerRequests();
    try {
      const newRequest = await f.post(resolveEntry, ['no-such-task']);
      assert.equal(newRequest.status, 409);
      if (resumeBeforeReply) f.server.resumeOwnerRequests();
      latch.release();
      const pending = await result;
      assert.equal(pending.status, 409);
      assert.deepEqual(await pending.json(), {
        ok: false, error: { code: 'owner_runtime_unavailable', message: 'The Host account is not ready' },
      });
      assert.equal(f.currentOwner(), ownerA);
    } finally {
      latch.release();
      f.server.resumeOwnerRequests();
    }
  });
}

test('HTTP rechecks the IM drain generation after asynchronous reply preparation', { timeout: 5000 }, async t => {
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let preparations = 0;
  const f = await fixture(t, false, async () => {
    if (++preparations === 2) {
      preparing.resolve();
      await release.promise;
    }
    return () => {};
  });
  const pending = f.post();
  await Promise.race([preparing.promise, pending.then(response => assert.fail('reply escaped preparation: ' + response.status))]);
  f.server.freezeOwnerRequests();
  f.server.resumeOwnerRequests();
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'owner_runtime_unavailable');
});
