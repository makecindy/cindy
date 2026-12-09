import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostMessageTurn } from '../assembly/maker-message-turn.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.js';
import { createInputQueue } from './input-queue.mjs';
import { createEventHub } from '../events.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostSessionClose } from './session-close.js';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'message-turn-'));
  const owner = 'delete-test';
  const activate = (id: string | null) => configureHostOwner({ userDataDir: root, ownerId: id });
  configureAppDataDir(path.join(root, 'app'));
  activate(owner);
  const layout = hostRuntimeLayout();
  const open = async (ownerId: string) => {
    const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
    return createDbClientForHandle({ ...opened, dispose: async () => { opened.db.close(); } });
  };
  const db = await open(owner);
  setCurrentDbClient(db, owner);
  t.after(async () => { clearCurrentDbClient(); activate(null); await db.dispose(); fs.rmSync(root, { force: true, recursive: true }); });
  const sid = 'task';
  await db.drizzle.insert(sessions).values({ id: sid, createdAt: 1, updatedAt: 1, sdkSessionId: 'native', workingDir: root }).run();
  for (const [id, role] of [['keep', 'user'], ['remove', 'assistant']]) {
    await db.exec('INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,?,?,?,1)',
      [id, id, sid, role, JSON.stringify('text-' + id)]);
  }
  const events: Record<string, unknown>[] = [];
  const publish = (event: Record<string, unknown>) => { events.push(event); };
  const log = { warn() {}, info() {} };
  const pending = () => createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish, log });
  const state = { busy: false, live: true, closes: 0, generation: 1, draining: async () => {} };
  const close = createHostSessionClose({ maker: () => ({ closeSession: async () => { state.live = false; state.closes++; } }),
    isBusyForIdleClose: () => state.busy, captureCurrent: () => () => {}, captureInteractionCleanup: () => () => {} });
  const turn = createHostMessageTurn({ admission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation, assertWritable() {} }, stop: { close, busy: { forIdleClose: () => state.busy } },
    getLive: () => state.live ? { isTurnRunning: () => state.busy } : null,
    suspend: (_id, work) => work(), drain: () => state.draining(), window: async () => null, pending: pending(), publish, log });
  return { db, open, sid, root, owner, state, events, pending, activate, ...turn };
}

test('deletion commits one durable handoff and refuses a second request for the tombstone', async t => {
  const r = await fixture(t);
  const answers = await Promise.allSettled([r.erase(r.sid, 'remove'), r.erase(r.sid, 'remove')]);
  assert.equal(answers.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(String(answers.find(item => item.status === 'rejected')?.reason), /NOT_FOUND|不存在/);
  assert.equal(r.state.closes, 1);
  assert.equal(r.events.filter(event => event.type === 'message_deleted').length, 1);
  const restored = r.pending();
  const handoff = await restored.peek(r.sid);
  assert.match(handoff!, /text-keep/);
  assert.doesNotMatch(handoff!, /text-remove/);
  const maker = createFakeMaker();
  const queue = createInputQueue({
    hub: createEventHub(), getOwner: activeOwnerScopeKey, getMaker: () => maker, pendingHandoff: restored,
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
      providerId: 'xd', workingDir: r.root, permissionMode: 'ask', planModeEnabled: false }),
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
  });
  try {
    await queue.enqueue(r.sid, { clientId: 'next', text: 'next' });
    await t.waitFor(() => assert.equal(maker.getSession(r.sid)?.sent.length, 1));
    const session = maker.getSession(r.sid)!;
    assert.deepEqual(session.sent, [handoff + '\n\nnext']);
    session.emit({ type: 'done', data: {}, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
    await t.waitFor(() => assert.ok(!queue.projection(r.sid).running));
    await queue.enqueue(r.sid, { clientId: 'again', text: 'again' });
    await t.waitFor(() => assert.equal(session.sent.length, 2));
    assert.equal(session.sent[1], 'again');
  } finally { await queue.dispose(); }
});

test('while delete waits on the send lock, an owner, hold or device authorization change blocks close and commit', async t => {
  const r = await fixture(t);
  let authEpoch = 0;
  for (const change of ['hold', 'account', 'device', 'visibility', 'busy']) {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const locking = withSendToSessionLock(r.sid, async () => { entered.resolve(); await resume.promise; });
    await entered.promise;
    const epoch = authEpoch;
    let visible = true;
    const waiting = r.erase(r.sid, 'remove', undefined, {
      assert: () => assert.equal(authEpoch, epoch), recheck: async () => { assert.ok(visible); },
    });
    if (change === 'account') { r.activate('other'); r.activate(r.owner); }
    if (change === 'hold') r.state.generation++;
    if (change === 'device') authEpoch++;
    if (change === 'visibility') visible = false;
    if (change === 'busy') r.state.busy = true;
    resume.resolve();
    await locking;
    await assert.rejects(waiting);
    assert.equal(r.state.closes, 0);
    assert.deepEqual(await r.db.queryOne("SELECT content FROM messages WHERE id='remove'"), { content: '"text-remove"' });
  }
});

test('rollback at marker insertion preserves message content, SDK identity and the previous marker', async t => {
  const r = await fixture(t);
  await r.db.exec("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('old','old','task','context_rebuild','{}',0)");
  const before = () => r.db.query('SELECT * FROM messages ORDER BY rowid');
  const rows = await before();
  await r.db.exec("CREATE TRIGGER reject_marker BEFORE INSERT ON messages WHEN NEW.role='context_rebuild' BEGIN SELECT RAISE(ABORT,'reject marker'); END");
  await assert.rejects(r.erase(r.sid, 'remove'), /reject marker/);
  assert.deepEqual(await before(), rows);
  assert.deepEqual(await r.db.queryOne("SELECT sdk_session_id FROM sessions WHERE id='task'"), { sdk_session_id: 'native' });
  assert.equal(r.events.length, 0);
});

test('failed media cleanup can sweep the original database without removing a shared blob or another account reference', async t => {
  const r = await fixture(t);
  const other = await r.open('other');
  try {
    for (const client of [r.db, other]) {
      await client.exec("INSERT INTO media_blobs(hash,ext,mime_type,bytes,created_at,last_access_at) VALUES ('shared','png','image/png',8,1,1)");
      for (const id of ['keep', 'remove']) await client.exec(
        "INSERT INTO media_refs(id,hash,ref_kind,ref_id,origin_session_id,created_at) VALUES (?,'shared','message',?,'task',1)", [id, id]);
    }
    await r.db.exec("CREATE TRIGGER fail_media BEFORE DELETE ON media_refs BEGIN SELECT RAISE(ABORT, 'media cleanup'); END");
    const refs = (client: typeof r.db) => client.query("SELECT * FROM media_refs ORDER BY id");
    const otherRefs = await refs(other);
    assert.deepEqual((await r.erase(r.sid, 'remove')).clientIds, ['remove']);
    setCurrentDbClient(other, 'other');
    r.activate('other');
    await r.sweep();
    assert.deepEqual(await refs(other), otherRefs);
    setCurrentDbClient(r.db, r.owner);
    r.activate(r.owner);
    await r.db.exec('DROP TRIGGER fail_media');
    await r.sweep();
    await r.sweep();
    assert.deepEqual(await r.db.query("SELECT id FROM media_refs ORDER BY id"), [{ id: 'keep' }]);
    assert.deepEqual(await r.db.query("SELECT hash FROM media_blobs"), [{ hash: 'shared' }]);
    assert.deepEqual(await refs(other), otherRefs);
    assert.equal(r.events.filter(event => event.type === 'message_deleted').length, 1);
    assert.equal((await r.db.query("SELECT id FROM messages WHERE role='context_rebuild'")).length, 1);
  } finally { await other.dispose(); }
});
