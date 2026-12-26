import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  findHostIpcEntry, HOST_INSTANCE_HEADER, HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { writeMessageContentRow } from '../../../desktop/src/main/localDb/messageMutations.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { holdError } from '../agent/profile-hold.js';
import { createRecentWorkdirsChangedPush } from '../agent/session-move.js';
import type { HostAssemblyEvent } from '../assembly/context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { requiresNativeOwnerEvent } from '../assembly/native-owner-events.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const ownerId = 'record-fixture-owner';
const instanceId = 'batch5g4a-records';
const token = 'synthetic-record-fixture-token';
const session = 'previous-session';
const card = 'previous-card';
const savedAnswer = { text: 'The runtime accepted this answer', acceptedAt: 3 };
const metadata = 'local-db:messages:updateAgentMeta';
const remove = 'local-db:recent-workdirs:remove';
const changed = 'local-db:recent-workdirs:changed';
type EventFrame = { type: string; phase?: string; seq?: number };
const streamReady = (frame: EventFrame) => frame.type === 'host_stream' && frame.phase === 'ready';

const touchSend = 'local-db:sessions:touchUserSend';
const dismissAlerts = 'local-db:sessions:dismiss-pending-alerts';

test('hold entered and released between observed errors preserves the first commit and rejects the remaining work', async t => {
  const h = await fixture(t, 'session-actions');
  h.db.prepare("UPDATE messages SET role='error', content='{}' WHERE id='row'").run();
  h.db.prepare("INSERT INTO sessions (id,title,created_at,updated_at) VALUES ('other','Other',1,1)").run();
  h.db.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('second','c2','other','error','{}',2)").run();
  const ids: string[] = [];
  h.beforeError(async id => {
    ids.push(id);
    if (ids.length === 2) { h.hold(true); h.hold(false); }
  });
  assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session, 'other'], h.stamp()),
    { dismissed: 1, processed: [ids[0]], failed: [ids[1]] });
  assert.equal(h.db.prepare('SELECT content FROM messages WHERE session_id=?').pluck().get(ids[1]), '{}');
  h.beforeError(async () => { h.hold(true); h.hold(false); });
  await assert.rejects(h.nativeInvoke(dismissAlerts, [ids[1]], h.stamp()));
  assert.equal(h.events.length, 1);
});

test('committed reminder and send-time replies survive a later hold and stop at an account boundary', async t => {
  const h = await fixture(t, 'session-actions');
  for (const change of ['hold', 'owner'] as const) {
    for (const channel of [dismissAlerts, touchSend]) {
      h.db.prepare("UPDATE messages SET role='error', content='{}' WHERE id='row'").run();
      const ts = change === 'hold' ? 200 : 300;
      const origin = h.stamp();
      h.atReply(async () => {
        if (change === 'owner') h.advanceOwnerGeneration();
        else h.hold(true);
      });
      const pending = channel === dismissAlerts
        ? h.nativeInvoke(channel, [session], origin)
        : h.nativeInvoke(channel, session, ts, origin);
      if (change === 'owner') await assert.rejects(pending);
      else if (channel === dismissAlerts) assert.deepEqual(await pending, { dismissed: 1, processed: [session], failed: [] });
      else await pending;
      if (channel === dismissAlerts) assert.equal(JSON.parse((h.row() as { content: string }).content).dismissed, true);
      else assert.equal(h.db.prepare('SELECT user_send_at FROM sessions WHERE id=?').pluck().get(session), ts);
      h.hold(false);
    }
  }
});

test('a newer interrupted turn survives the observed batch, and replay delivers only the original owner projection', async t => {
  const h = await fixture(t, 'session-actions');
  h.db.prepare("UPDATE messages SET role='error', content='{}' WHERE id='row'").run();
  h.db.prepare('UPDATE sessions SET active_turn_started_at=100,last_turn_ended_at=NULL WHERE id=?').run(session);
  h.beforeError(async () => {
    h.db.prepare('UPDATE sessions SET active_turn_started_at=200 WHERE id=?').run(session);
  });
  assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session], h.stamp()),
    { dismissed: 0, processed: [], failed: [session] });
  assert.equal(h.db.prepare('SELECT last_turn_ended_at FROM sessions WHERE id=?').pluck().get(session), null);
  const read = await h.subscribe(true);
  assert.ok((await read(streamReady)).some(frame => frame.type === 'message_created'));
  h.advanceOwnerGeneration();
  const stale = await h.subscribe(true);
  const frames = await stale(streamReady);
  assert.ok(frames.some(frame => frame.type === 'host_event_hidden'));
  assert.ok(frames.every(frame => frame.type !== 'message_created'));
});

test('session action writes require the originating account generation and native document before touching SQLite', async t => {
  const h = await fixture(t, 'session-actions');
  const original = h.stamp();
  const changes = h.changes();
  for (const [channel, args] of [[touchSend, [session, 100]], [dismissAlerts, [[session]]]] as const) {
    assert.equal((await h.post(channel, ...args)).status, 403);
    assert.equal((await h.documentRequest(channel, args, false, 'window')).status, 403);
    assert.equal((await h.documentRequest(channel, args, true, 'invalid document')).status, 400);
    await assert.rejects(h.invoke(channel, ...args, h.stamp()));
    h.setOwner({ dataOwnerId: 'other', ownerGeneration: original.ownerGeneration + 1 });
    await assert.rejects(h.nativeInvoke(channel, ...args, original), /account changed/i);
    h.setOwner({ ...original, ownerGeneration: original.ownerGeneration + 2 });
    await assert.rejects(h.nativeInvoke(channel, ...args, original), /account changed/i);
  }
  assert.equal(h.changes(), changes);
  assert.deepEqual(h.events, []);
  for (const input of [null, [session, false], ['x'.repeat(129)], Array(501).fill(session)]) {
    await assert.rejects(h.nativeInvoke(dismissAlerts, input, h.stamp()));
  }
  for (const input of [[], Array(500).fill('x'.repeat(128))]) {
    assert.deepEqual(await h.nativeInvoke(dismissAlerts, input, h.stamp()), { dismissed: 0, processed: [], failed: [] });
  }
  assert.equal(h.changes(), changes);
});

test('old window actions leave both same-named tasks untouched across account switches', async t => {
  const h = await fixture(t, 'session-actions');
  const original = h.stamp();
  const other = await h.openOtherAccount();
  h.db.prepare("UPDATE messages SET role='error',content='original' WHERE id='row'").run();
  other.db.prepare("INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,'Other',1,1)").run(session);
  other.db.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('row',?,?,'error','other',2)").run(card,session);
  for (const activate of [other.activate, other.returnToOriginal]) {
    activate();
    await assert.rejects(h.nativeInvoke(dismissAlerts, [session], original), /account changed/i);
    await assert.rejects(h.nativeInvoke(touchSend, session, 100, original), /account changed/i);
    for (const [db, content] of [[h.db, 'original'], [other.db, 'other']] as const) {
      assert.equal(db.prepare("SELECT content FROM messages WHERE id='row'").pluck().get(), content);
      assert.equal(db.prepare('SELECT user_send_at FROM sessions WHERE id=?').pluck().get(session), null);
    }
  }
  assert.deepEqual(h.events, []);
});

test('touch rejects an unrepresentable timestamp before any write and advances valid times only once', async t => {
  const h = await fixture(t, 'session-actions');
  const limit = 8_640_000_000_000_000;
  h.db.prepare("INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('boundary','Boundary',1,1)").run();
  const beforeInvalid = h.changes();
  await assert.rejects(h.nativeInvoke(touchSend, 'boundary', limit + 1, h.stamp()));
  assert.equal(h.changes(), beforeInvalid);
  assert.equal(h.events.length, 0);
  await h.nativeInvoke(touchSend, 'boundary', 200, h.stamp());
  assert.equal(h.db.prepare("SELECT user_send_at FROM sessions WHERE id='boundary'").pluck().get(), 200);
  await h.nativeInvoke(touchSend, session, limit, h.stamp());
  const after = h.changes();
  await h.nativeInvoke(touchSend, session, limit, h.stamp());
  await h.nativeInvoke(touchSend, session, 100, h.stamp());
  assert.equal(h.changes(), after);
  assert.equal(h.db.prepare('SELECT user_send_at FROM sessions WHERE id=?').pluck().get(session), limit);
  const updates = h.events.filter(event => event.type === 'session_changed');
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1].ownerStamp, h.stamp());
});

test('confirming the observed error preserves concurrent details and publishes only the committed row', async t => {
  const h = await fixture(t, 'session-actions');
  h.db.prepare("UPDATE messages SET role='error', content=? WHERE id='row'").run('{"message":"before"}');
  h.beforeError(async () => {
    h.db.prepare("UPDATE messages SET content=? WHERE id='row'").run('{"message":"later","detail":"keep"}');
  });
  assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session, session], h.stamp()),
    { dismissed: 1, processed: [session], failed: [] });
  assert.deepEqual(JSON.parse((h.row() as { content: string }).content), { message: 'later', detail: 'keep', dismissed: true });
  assert.equal(h.events.filter(event => event.type === 'message_created').length, 1);
  for (const assignment of ["role='assistant'", 'rewind_at=3', 'created_at=4']) {
    h.db.prepare("UPDATE messages SET role='error', rewind_at=NULL, created_at=2, content='{}' WHERE id='row'").run();
    h.beforeError(async () => { h.db.prepare("UPDATE messages SET " + assignment + " WHERE id='row'").run(); });
    assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session], h.stamp()), { dismissed: 0, processed: [], failed: [] });
    assert.equal((h.row() as { content: string }).content, '{}');
  }
  assert.equal(h.events.filter(event => event.type === 'message_created').length, 1);
  h.beforeError(undefined);
  for (const content of ['broken json', '["preserve"]', '"quoted"']) {
    h.db.prepare("UPDATE messages SET role='error', rewind_at=NULL, content=? WHERE id='row'").run(content);
    assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session], h.stamp()),
      { dismissed: 1, processed: [session], failed: [] });
    assert.deepEqual(JSON.parse((h.row() as { content: string }).content), { message: content, dismissed: true });
  }
});

test('send time preserves later activity timestamps and reports the three values actually stored', async t => {
  const h = await fixture(t, 'session-actions');
  h.db.prepare('UPDATE sessions SET last_activity_at=700,updated_at=800 WHERE id=?').run(session);
  await h.nativeInvoke(touchSend, session, 300.9, h.stamp());
  const read = () => h.db.prepare('SELECT user_send_at, last_activity_at, updated_at FROM sessions WHERE id=?').get(session);
  assert.deepEqual(read(), { user_send_at: 300, last_activity_at: 700, updated_at: 800 });
  const event = h.events.find(change => change.type === 'session_changed');
  assert.deepEqual(event?.patch, {
    userSendAt: new Date(300).toISOString(), lastActivityAt: new Date(700).toISOString(), updatedAt: new Date(800).toISOString(),
    lastUserMessageOrigin: null,
  });
  const count = h.events.length;
  await h.nativeInvoke(touchSend, 'missing-task', 600, h.stamp());
  assert.equal(h.events.length, count);
  const before = Date.now();
  await h.nativeInvoke(touchSend, session, h.stamp());
  const stored = read() as { user_send_at: number };
  assert.ok(stored.user_send_at >= before && stored.user_send_at <= Date.now());
});

test('a newer tail or a concurrent confirmation does not redirect a batch to a different error', async t => {
  const h = await fixture(t, 'session-actions');
  h.db.prepare("UPDATE messages SET role='error',content='{}' WHERE id='row'").run();
  h.beforeError(async () => {
    h.db.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('next','next',?,'error','{}',3)").run(session);
  });
  const empty = { dismissed: 0, processed: [], failed: [] };
  assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session], h.stamp()), empty);
  assert.equal((h.row() as { content: string }).content, '{}');
  h.beforeError(async () => {
    h.db.prepare("UPDATE messages SET content=? WHERE id='next'").run('{"dismissed":true,"detail":"kept"}');
  });
  assert.deepEqual(await h.nativeInvoke(dismissAlerts, [session], h.stamp()), empty);
  assert.equal(h.db.prepare("SELECT content FROM messages WHERE id='next'").pluck().get(), '{"dismissed":true,"detail":"kept"}');
  assert.equal(h.events.length, 0);
});

function latch() {
  let release!: () => void;
  const resolved = new Promise<void>(resolve => { release = resolve; });
  return { resolved, release };
}

async function fixture(t: TestContext, family: 'local-db-records' | 'session-actions' = 'local-db-records') {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-local-db-records-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const layout = hostRuntimeLayout();
  const open = () => openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const project = path.join(profileDir, 'old-project');
  fs.mkdirSync(project);
  const parent = await open();
  const oldClient = createDbClientForHandle({ db: parent.db, drizzle: parent.drizzle });
  try {
    await oldClient.drizzle.insert(sessions).values({
      id: session, title: 'Existing task', workingDir: project, createdAt: 1, updatedAt: 1,
    }).run();
    const inserted = await oldClient.tx<{ changes: number }>('message.insert', {
      id: 'row', clientId: card, sessionId: session, content: JSON.stringify({ question: 'Previous prompt' }),
      role: 'ask_user', agentMeta: JSON.stringify({ title: 'old label' }), createdAt: 2,
    });
    assert.equal(inserted.changes, 1);
    await writeMessageContentRow(oldClient, session, card, { answer: 'Recorded' }, savedAnswer);
    assert.equal(await upsertRecentWorkdir(project, 1, process.platform, oldClient), true);
  } finally {
    parent.db.close();
  }
  const opened = await open();
  let beforeWriteAdmission: (() => void) | undefined;
  function reachWriteAdmission() {
    const callback = beforeWriteAdmission;
    beforeWriteAdmission = undefined;
    callback?.();
  }
  const native = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const client: DbClient = {
    ...native,
    get drizzle() {
      reachWriteAdmission();
      return native.drizzle;
    },
    tx: <Result>(name: string, args: unknown, transferList?: unknown[], preSend?: () => void) =>
      native.tx<Result>(name, args, transferList, () => {
        reachWriteAdmission();
        preSend?.();
      }),
  };
  setCurrentDbClient(client, ownerId);
  const otherSqlite = new Database(':memory:');
  const otherClient = createDbClientForHandle({ db: otherSqlite, drizzle: drizzle(otherSqlite) });
  cleanup.after(() => {
    clearCurrentDbClient(getCurrentDbClientSnapshot()?.client);
    otherSqlite.close();
    opened.db.close();
  });
  let owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let held = false;
  let holdEpoch = 0;
  function hold(value: boolean) {
    held = value;
    holdEpoch++;
  }
  const admission = {
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => holdEpoch,
    assertWritable() { if (held) throw holdError('Fixture profile hold'); },
  };
  const events: HostAssemblyEvent[] = [];
  const eventHub = createEventHub();
  let errorBarrier: ((sessionId: string, clientId: string) => Promise<void>) | undefined;
  const assembly = testAssemblyContext({
    waitForSessionError: async (sid: string, cid: string) => errorBarrier?.(sid, cid),
    profileDir, runtime: { owner: ownerId }, localDbAdmission: admission,
    assertWritable: admission.assertWritable,
    eventHub: { publish(event: HostAssemblyEvent) { events.push(event); eventHub.publish(event); } },
  });
  const auth = () => ({ ...owner, authenticated: true, canEnterApp: true, account: { userId: owner.dataOwnerId } });
  const mismatches: string[] = [];
  const route = createHostIpcRoute({
    ...admission, instanceId, entries: HOST_IPC_FAMILIES[family] ?? [],
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)[family] ?? {},
    captureReplyScope: createHostReplyScopes(assembly),
    log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event.channel); },
  });
  let beforeReply: (() => Promise<void>) | undefined;
  const server = createHostServer({
    token, instanceId, getAuthState: auth, isOwnerReady: () => true, events: eventHub,
    requiresNativeOwnerEvent, readSessionOwnerStamp: admission.readOwnerStamp,
    probe: () => ({ runtime: { state: 'ready' } }),
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const result = await route.handle(request);
      await beforeReply?.();
      return result;
    } },
  });
  cleanup.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(mismatches, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const proxyOptions = { baseUrl, token, instanceId, readOwner: auth, applyAuthState() {} };
  const proxy = createHostIpcProxy(proxyOptions);
  const runtime = eventHub.replay({ since: null, runtime: null }).runtime;

  async function subscribe(native: boolean, subscribedOwner = owner) {
    const abort = new AbortController();
    cleanup.after(() => abort.abort());
    const response = await fetch(baseUrl + '/events?protocol=2&since=0&runtime=' + runtime, {
      headers: { authorization: `Bearer ${token}`, ...(native && { [HOST_INSTANCE_HEADER]: instanceId }),
        'x-cindy-host-owner': subscribedOwner.dataOwnerId,
        'x-cindy-host-owner-generation': String(subscribedOwner.ownerGeneration) },
      signal: abort.signal,
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return async (until: (frame: EventFrame) => boolean) => {
      const frames: EventFrame[] = [];
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) {
          const chunk = await reader.read();
          if (chunk.done) return frames;
          buffer += decoder.decode(chunk.value, { stream: true });
          continue;
        }
        const data = buffer.slice(0, end).split('\n').find(line => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (!data) continue;
        const frame = JSON.parse(data.slice(6)) as EventFrame;
        frames.push(frame);
        if (until(frame)) return frames;
      }
    };
  }
  function entry(channel: string) {
    const found = findHostIpcEntry(channel);
    assert.ok(found, `${channel} is missing from the Host contract`);
    return found;
  }
  return {
    events, project, hold, db: opened.db,
    beforeError(fn: typeof errorBarrier) { errorBarrier = fn; },
    documentRequest: (channel: string, args: readonly unknown[], trustedNativeClient: boolean, document: string) =>
      route.handle({ channel, caller: 'local-api:' + instanceId, trustedNativeClient, body: { owner, args },
        headers: { [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry(channel)),
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: document } }),
    async openOtherAccount() {
      const other = await openOwnerDatabase({ userDataDir: profileDir, ownerId: 'other-account', isPackaged: false,
        drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
      const second = createDbClientForHandle({ db: other.db, drizzle: other.drizzle });
      cleanup.after(() => other.db.close());
      function activate(id: string, target: DbClient) {
        owner = { dataOwnerId: id, ownerGeneration: owner.ownerGeneration + 1 };
        setCurrentDbClient(target, id);
      }
      return { db: other.db, activate: () => activate('other-account', second), returnToOriginal: () => activate(ownerId, client) };
    },
    nativeInvoke: (channel: string, ...args: unknown[]) => proxy.invoke(entry(channel), args,
      { id: 'window', signal: new AbortController().signal }),
    stamp: () => ({ ...owner }),
    announceRecentDirectory: createRecentWorkdirsChangedPush(eventHub.publish),
    subscribe,
    setOwner: (next: typeof owner) => { owner = next; },
    proxyWithFetch: (transport: typeof fetch) => createHostIpcProxy({ ...proxyOptions, fetch: transport }),
    entry,
    invoke: (channel: string, ...args: unknown[]) => proxy.invoke(entry(channel), args),
    post: (channel: string, ...args: unknown[]) => fetch(baseUrl + hostIpcPath(channel), {
      method: 'POST', headers: {
        authorization: `Bearer ${token}`, origin: baseUrl, 'content-type': 'application/json',
        [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry(channel)),
      }, body: JSON.stringify({ args, owner }),
    }),
    row: () => opened.db.prepare('SELECT session_id, content, agent_meta FROM messages WHERE id = ?').get('row'),
    projectCount: () => opened.db.prepare('SELECT COUNT(*) FROM recent_workdirs').pluck().get(),
    changes: () => opened.db.prepare('SELECT total_changes()').pluck().get(),
    atWriteAdmission: (callback: () => void) => { beforeWriteAdmission = callback; },
    atReply: (callback: () => Promise<void>) => { beforeReply = callback; },
    replaceDb: () => { setCurrentDbClient(otherClient, ownerId); },
    advanceOwnerGeneration: () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
  };
}

test('Host edits parent metadata without replacing the runtime answer and removes the parent recent directory once', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.invoke(metadata, session, card, { title: 'window edit', autoReviewUserText: { text: 'forged' } });
  const row = h.row() as { session_id: string; content: string; agent_meta: string };
  assert.equal(row.session_id, session);
  assert.deepEqual(JSON.parse(row.content), { answer: 'Recorded' });
  assert.deepEqual(JSON.parse(row.agent_meta), { title: 'window edit', autoReviewUserText: savedAnswer });
  assert.deepEqual(await h.invoke(remove, { path: `  ${h.project}/  ` }), { deleted: true });
  assert.deepEqual(await h.invoke(remove, { path: h.project }), { deleted: false });
  assert.equal(h.projectCount(), 0);
  assert.deepEqual(h.events, [{
    type: 'plugin_push', channel: 'local-db:recent-workdirs:changed',
    ownerStamp: { dataOwnerId: ownerId, ownerGeneration: 1 }, payload: {},
  }]);
});

test('recent directory invalidation frames are private to the current native owner in live delivery and replay',
  { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    const other = { dataOwnerId: 'another-fixture-owner', ownerGeneration: 1 };
    const active = { dataOwnerId: ownerId, ownerGeneration: 3 };
    h.setOwner(other);
    const anotherOwner = await h.subscribe(true);
    await anotherOwner(streamReady);
    h.setOwner({ ...active, ownerGeneration: 2 });
    const staleGeneration = await h.subscribe(true);
    await staleGeneration(streamReady);
    h.setOwner(active);
    const [native, web] = await Promise.all([h.subscribe(true), h.subscribe(false)]);
    await Promise.all([native(streamReady), web(streamReady)]);

    assert.deepEqual(await h.invoke(remove, { path: h.project }), { deleted: true });
    assert.equal(h.projectCount(), 0);
    const seen = (frame: EventFrame) => frame.seq === 1;
    const hidden = [{ type: 'host_event_hidden', seq: 1 }];
    const expected = [{ type: 'plugin_push', channel: changed, ownerStamp: active, payload: {}, seq: 1 }];
    const [otherLive, staleLive, webLive, nativeLive] = await Promise.all([
      anotherOwner(seen), staleGeneration(seen), web(seen), native(seen),
    ]);
    assert.deepEqual(otherLive, [], 'another owner receives no deletion frame');
    assert.deepEqual(staleLive, [], 'an older generation receives no deletion frame');
    assert.deepEqual(webLive, hidden, 'a non-native stream receives only the sequence');
    assert.deepEqual(nativeLive, expected, 'the current native stream receives a pathless refresh');

    async function replay(nativeSubscriber: boolean, subscribedOwner?: typeof active) {
      const read = await h.subscribe(nativeSubscriber, subscribedOwner);
      return (await read(streamReady)).filter(frame => frame.type !== 'host_stream');
    }
    assert.deepEqual(await replay(true), expected);
    assert.deepEqual(await replay(false), hidden);
    assert.deepEqual(await replay(true, other), hidden);
    assert.deepEqual(await replay(true, { ...active, ownerGeneration: 2 }), hidden);
    h.setOwner({ ...active, ownerGeneration: 4 });
    assert.deepEqual(await replay(true), hidden);
    h.setOwner({ ...other, ownerGeneration: 5 });
    assert.deepEqual(await replay(true), hidden);
    const legacyPath = path.join(h.project, 'legacy');
    h.announceRecentDirectory(legacyPath);
    assert.deepEqual(await replay(false), [
      ...hidden, { type: 'plugin_push', channel: changed, payload: { path: legacyPath }, seq: 2 },
    ]);
  });

for (const channel of [metadata, remove]) {
  for (const lost of ['response', 'document'] as const) {
    test(`a committed local DB write has unknown delivery and is never replayed: ${channel} / ${lost}`,
      { timeout: 60_000 }, async t => {
        const h = await fixture(t);
        const document = new AbortController();
        let attempts = 0;
        let submitted = 0;
        const proxy = h.proxyWithFetch(async (url, init) => {
          if (!String(url).endsWith(hostIpcPath(channel))) return fetch(url, init);
          attempts++;
          const response = await fetch(url, init);
          assert.equal(response.status, 200);
          const body = await response.text();
          submitted++;
          if (lost === 'response') throw new TypeError('Fixture discarded the committed response');
          document.abort();
          return new Response(body, { status: response.status, headers: response.headers });
        });
        const args = channel === metadata ? [session, card, { title: 'Committed edit' }] : [{ path: h.project }];
        const outcome = await proxy.invoke(h.entry(channel), args, { id: 'fixture-document', signal: document.signal })
          .then(() => 'OK', (error: { code?: string }) => error.code);
        assert.equal(attempts, 1);
        assert.equal(submitted, 1);
        if (channel === remove) {
          assert.equal(h.projectCount(), 0);
          assert.equal(h.events.length, 1);
        } else {
          assert.match((h.row() as { agent_meta: string }).agent_meta, /Committed edit/);
        }
        assert.equal(outcome, 'RESULT_UNKNOWN');
      });
  }
}

test('a full hold cycle before commit admission prevents both local DB writes', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const changes = h.changes();
  const original = h.row();
  for (const [channel, ...args] of [[metadata, session, card, null], [remove, { path: h.project }]]) {
    h.hold(true);
    const held = await h.post(channel as string, ...args);
    assert.equal(held.status, 409);
    assert.equal((await held.json()).error.code, 'PRECONDITION_FAILED');
    h.hold(false);
    h.atWriteAdmission(() => { h.hold(true); h.hold(false); });
    const reply = await h.post(channel as string, ...args);
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).error.code, 'PRECONDITION_FAILED');
  }
  assert.equal(h.changes(), changes);
  assert.deepEqual(h.row(), original);
  assert.equal(h.projectCount(), 1);
  assert.deepEqual(h.events, []);
});

test('a replacement DB between ingress and statement does not receive writes', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const changes = h.changes();
  h.atWriteAdmission(h.replaceDb);
  const reply = await h.post(remove, { path: h.project });
  assert.equal(reply.status, 409);
  assert.equal((await reply.json()).error.code, 'owner_scope_changed');
  assert.equal(h.changes(), changes);
  assert.equal(h.projectCount(), 1);
  assert.deepEqual(h.events, []);
});

test('completed local DB writes deliver receipts across hold and discard an old owner generation at HTTP write', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  async function pauseAndResume(post: () => Promise<Response>, change: () => void) {
    const reached = latch();
    const resume = latch();
    h.atReply(async () => { reached.release(); await resume.resolved; });
    const result = post();
    try {
      await Promise.race([reached.resolved, result.then(() => assert.fail('Response escaped the HTTP latch'))]);
      change();
    } finally {
      resume.release();
    }
    return result;
  }
  const accepted = await pauseAndResume(() => h.post(remove, { path: h.project }), () => h.hold(true));
  assert.equal(accepted.status, 200);
  assert.deepEqual((await accepted.json()).result, { deleted: true });
  h.hold(false);
  const stale = await pauseAndResume(() => h.post(metadata, session, card, { title: 'committed' }), h.advanceOwnerGeneration);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'owner_scope_changed');
  assert.match((h.row() as { agent_meta: string }).agent_meta, /committed/);
});
