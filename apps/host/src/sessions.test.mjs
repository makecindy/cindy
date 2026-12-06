import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';

import { listActiveSessions, listRunningSessions } from './sessions.mjs';
import { createInputQueue } from './agent/input-queue.mjs';
import { WORKTREE_PROVISIONING_LOCK_ID } from '../../desktop/src/shared/worktreeProvisioning.ts';
import { createHostServer } from './server.mjs';
import { createHostClient, registerHostDelegatedIpc } from '../../desktop/src/main/host-delegation.ts';
import { readHostSessionList, readHostSession } from './session-reads.ts';
import { createHostMessageStore, createHostMessageRecovery } from './message-store.ts';
import { createHostEventPersistence } from './agent/event-persistence.ts';
import { createHostHistoryReader } from './agent/history.ts';
import { createInteractionBroker } from './agent/interactions.mjs';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, mediaRefs, sessionPrRefs, migrationMeta, pluginTaskRequests } from '../../desktop/src/main/localDb/schema.ts';

const row = (id, extra = {}) => ({ id, title: id, agentKind: 'claude-code', model: 'm', workDir: `/w/${id}`, updatedAt: 1, ...extra });

test('hides archived and deleted tasks but keeps active ones', async () => {
  const statuses = new Map([['a', 'active'], ['b', 'archived'], ['c', 'deleted']]);
  const storage = {
    list: async () => [row('a'), row('b'), row('c')],
    getStatus: async (id) => statuses.get(id) ?? null,
  };
  const sessions = await listActiveSessions(storage);
  assert.deepEqual(sessions.map((s) => s.id), ['a']);
  assert.deepEqual(sessions[0], { id: 'a', title: 'a', agentKind: 'claude-code', model: 'm', workDir: '/w/a', updatedAt: 1 });
});

test('a storage without status support keeps every listed task', async () => {
  const sessions = await listActiveSessions({ list: async () => [row('a')] });
  assert.deepEqual(sessions.map((s) => s.id), ['a']);
});

// PR #9246: refresh used persisted task rows, which have no live turn status.
// Unit: the actual runtime projection must preserve both running and idle sessions.
test('restores runtime state using session identities and the negotiated snapshot shape', () => {
  const maker = { listActiveSessions: () => [
    { id: 'running', agentKind: 'codex', workDir: '/w', capabilities: {}, isTurnRunning: () => true },
    { id: 'idle', agentKind: 'pi', workDir: '/w', capabilities: {}, isTurnRunning: () => false },
  ] };
  const sessions = listRunningSessions(maker);
  assert.deepEqual(sessions.map(({ sessionId, isTurnRunning }) => ({ sessionId, isTurnRunning })), [
    { sessionId: 'running', isTurnRunning: true }, { sessionId: 'idle', isTurnRunning: false },
  ]);
  assert.deepEqual(listRunningSessions(maker, { summary: true, snapshotVersion: 2 }), { format: 'active-sessions-v2', sessions });
  assert.deepEqual(listRunningSessions(null), []);
});

// P1-1 unit: Node Host listRunningSessions must surface provisioning/failed worktree
// sessions with mobile-compatible activityPhase plus additive worktreeProvisioning* fields,
// without duplicating sessions already live in Maker.
test('listRunningSessions surfaces worktree provisioning and failure entries without duplicating live sessions', () => {
  const maker = { listActiveSessions: () => [
    { id: 'live-1', agentKind: 'codex', workDir: '/w', capabilities: {}, isTurnRunning: () => true },
  ] };
  const snapshots = () => [
    { sessionId: 'live-1', status: 'provisioning', stage: 'creating', startedAt: 100 },
    { sessionId: 'prov-1', status: 'provisioning', stage: 'queued', startedAt: 200 },
    { sessionId: 'fail-1', status: 'failed', startedAt: 300, error: 'git multibox add failed' },
  ];
  const v2 = listRunningSessions(maker, { summary: true, snapshotVersion: 2 }, () => new Map(), snapshots);
  assert.equal(v2.format, 'active-sessions-v2');
  assert.deepEqual(v2.sessions.map((s) => s.sessionId), ['live-1', 'prov-1', 'fail-1']);
  assert.equal(v2.sessions[0].worktreeProvisioningStatus, 'provisioning');
  assert.deepEqual(v2.sessions[1], {
    sessionId: 'prov-1',
    agentKind: 'claude-code',
    workDir: '',
    capabilities: undefined,
    isTurnRunning: false,
    activityPhase: 'running',
    activityAttention: false,
    worktreeProvisioningStatus: 'provisioning',
    worktreeProvisioningStage: 'queued',
    worktreeProvisioningStartedAt: 200,
  });
  assert.deepEqual(v2.sessions[2], {
    sessionId: 'fail-1',
    agentKind: 'claude-code',
    workDir: '',
    capabilities: undefined,
    isTurnRunning: false,
    activityPhase: 'error',
    activityAttention: true,
    worktreeProvisioningStatus: 'failed',
    worktreeProvisioningStartedAt: 300,
    worktreeProvisioningError: 'git multibox add failed',
  });
});

// P1-1 unit: Node Host createInputQueue holds worktree-provisioning locks across commands,
// refuses direct send/steer and external unlock attempts, and updates queued workingDir on ready.
test('Host input queue enforces worktree-provisioning lock, blocks direct send, and rewrites queued workingDir', async () => {
  const owner = { userId: 'u1', clientEpoch: 1 };
  let blocked = true;
  let workingDir = '/repo';
  const sent = [];
  const queue = createInputQueue({
    getOwner: () => owner,
    getMaker: () => ({
      getSession: () => null,
      createSession: async (opts) => {
        sent.push(opts.workingDir);
        return {
          id: opts.id,
          agentKind: opts.agentKind,
          workDir: opts.workingDir,
          isTurnRunning: () => false,
          send: async () => ({ accepted: true }),
          setEventListener: () => {},
          setInteractionListener: () => {},
        };
      },
    }),
    readSession: async (id) => ({
      id,
      agentKind: 'codex',
      model: 'gpt-5',
      workingDir,
      permissionMode: 'ask',
      planModeEnabled: false,
      status: 'active',
    }),
    isWorktreeProvisioningBlocked: (id) => id === 'prov-task' && blocked,
    loadQueueSnapshot: async () => [],
    persistQueueSnapshot: async () => {},
    getPersistedClientIds: async () => new Set(),
  });

  // External unlock of worktree-provisioning must be refused.
  await assert.rejects(
    queue.setInteractionLock('prov-task', WORKTREE_PROVISIONING_LOCK_ID, false),
    /Worktree provisioning lock is managed by the host/,
  );

  // Direct send while blocked must be refused before reaching the executor.
  await assert.rejects(
    queue.send('prov-task', 'hi', {}, {}),
    /Worktree is not ready yet/,
  );

  // Enqueue holds the item without starting the agent while provisioning is blocked.
  const proj = await queue.enqueue('prov-task', { clientId: 'c1', text: 'first task prompt' });
  assert.equal(proj.pendingQueue.length, 1);
  assert.equal(proj.pendingQueue[0].workingDir, '/repo');
  assert.deepEqual(sent, []);

  // Host updates workingDir on completion and lifts the provisioning lock cleanly.
  workingDir = '/repo/.cindy-worktrees/fresh-wt';
  queue.updateQueuedWorkingDir('prov-task', workingDir);
  const afterRewrite = queue.projection('prov-task');
  assert.equal(afterRewrite.pendingQueue[0].workingDir, workingDir);
  assert.equal(afterRewrite.pendingQueue[0].createOpts.workingDir, workingDir);

  blocked = false;
  queue.setWorktreeProvisioningLock('prov-task', false);
  const unlocked = queue.projection('prov-task');
  assert.ok(!unlocked.queueInteractionLocks.includes(WORKTREE_PROVISIONING_LOCK_ID));
});

function sessionListDb(t) {
  const sqlite = new Database(':memory:');
  t.after(() => { if (sqlite.open) sqlite.close(); });
  for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  return { sqlite, db: drizzle(sqlite) };
}

// §3.2 integration: production HTTP service while held, with the session read
// paused at the storage port. Switch only the generation (same owner and ID)
// and verify the read result cannot cross that boundary.
test('scoped session read works while held and returns 409 after an in-flight owner change', async t => {
  const { db, sqlite } = sessionListDb(t);
  sqlite.exec(`INSERT INTO sessions(id,source,status,created_at,updated_at,hidden_at,title)
    VALUES ('task','desktop','active',0,1,NULL,'Visible'),
      ('background','plugin','active',0,1,2,'Private background'),
      ('private-lane','review','active',0,1,NULL,'Private lane'),
      ('gone','desktop','deleted',0,1,NULL,'Deleted');`);
  sqlite.pragma('query_only = ON');
  const queue = createInputQueue({ send() {} });
  queue.holdForDesktop('profile-in-use');
  const token = 'session-scope-fixture';
  let owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  const ingress = owner;
  let release;
  let entered;
  const pending = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { entered = resolve; });
  let reads = 0;
  const server = createHostServer({
    token,
    instanceId: 'fixture-host',
    readSessionOwnerStamp: () => owner,
    profileHold: queue.profileHoldReason,
    getSession: async (id, ordinaryOnly) => {
      reads++;
      const result = await readHostSession(db, id, ordinaryOnly);
      if (reads === 2) { entered(); await pending; }
      return result;
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const read = (body) => fetch(`${baseUrl}/api/sessions/get`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': 'fixture-host',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sessionId: 'task', ...body }),
  });
  const accepted = await read({ owner: ingress });
  assert.equal(accepted.status, 200);
  const projection = await accepted.json();
  assert.deepEqual(projection.owner, ingress);
  assert.equal(projection.session.id, 'task');
  assert.equal(projection.session.status, 'active');
  const inflight = read({ owner: ingress });
  await reading;
  owner = { ...owner, ownerGeneration: 2 };
  release();
  const changed = await inflight;
  assert.equal(changed.status, 409);
  assert.deepEqual(await changed.json(), { error: 'owner_scope_changed' });
  assert.equal((await read({ owner: ingress })).status, 409);
  assert.equal(reads, 2);
  assert.deepEqual(await (await read({})).json(), projection.session);
  const handlers = new Map();
  registerHostDelegatedIpc({
    client: createHostClient({ baseUrl, token, instanceId: 'fixture-host' }),
    ipcMain: {
      removeHandler: (channel) => handlers.delete(channel),
      handle: (channel, listener) => handlers.set(channel, listener),
    },
    assertTrusted() {},
    readOwnerStamp: () => ingress,
  });
  const desktopGet = handlers.get('local-db:sessions:get');
  await assert.rejects(desktopGet({}, 'task', ingress), { code: 'OWNER_CHANGED' });
  owner = ingress;
  assert.deepEqual(await desktopGet({}, 'task', ingress), projection.session);
  // The scoped route exposes the same ID visibility as the normal task list.
  for (const sessionId of ['background', 'private-lane', 'gone', 'missing']) {
    const response = await read({ owner: ingress, sessionId });
    assert.equal(response.status, 404, sessionId);
    assert.deepEqual(await response.json(), { error: 'NOT_FOUND' });
  }
  assert.equal((await (await read({ sessionId: 'background' })).json()).title, 'Private background');
  assert.equal(sqlite.prepare('SELECT total_changes() AS n').get().n, 4);
});

// Unit, real in-memory SQL: the Host list used to drop older pinned tasks even
// when the renderer requested includePinned. Existing tests only cover the
// maker-core active-list projection, not the sidebar's status/source filters.
// Minimal regression: limit=1, one recent task and one older pinned task.
test('Host lists older pins without duplicating recent pins or exposing hidden tasks', async (t) => {
  const { sqlite, db } = sessionListDb(t);
  const insert = sqlite.prepare(`INSERT INTO sessions
    (id,source,status,created_at,updated_at,pinned_at,hidden_at,list_preview,list_message_count)
    VALUES (?, ?, ?, 0, ?, ?, ?, '', 0)`);
  insert.run('recent', 'desktop', 'active', 30, 1, null);
  insert.run('older-pin', 'desktop', 'active', 10, 1, null);
  insert.run('archived-pin', 'desktop', 'archived', 20, 1, null);
  insert.run('deleted-pin', 'desktop', 'deleted', 50, 1, null);
  insert.run('hidden-pin', 'desktop', 'active', 60, 1, 1);
  insert.run('review-pin', 'review', 'active', 70, 1, null);
  const listed = await readHostSessionList(db, { limit: 1, status: 'active', options: { includePinned: true } });
  assert.deepEqual(listed.map(row => row.id), ['recent', 'older-pin']);
  assert.equal(listed[1].pinnedAt, '1970-01-01T00:00:00.001Z');
  assert.deepEqual(listed[1]._count, { messages: 0 });
  assert.deepEqual((await readHostSessionList(db, { limit: 1, status: 'active' })).map(row => row.id), ['recent']);
  assert.deepEqual((await readHostSessionList(db, { status: 'archived', options: { includePinned: true } })).map(row => row.id), ['archived-pin']);
  assert.deepEqual((await readHostSessionList(db)).map(row => row.id), ['recent', 'archived-pin', 'older-pin']);
});

// Unit: an unavailable owner database must surface an error, not an apparently
// successful active-only list that overwrites the user's archived view.
test('Host list propagates a database failure instead of returning an empty list', async (t) => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.close();
  await assert.rejects(readHostSessionList(db, { status: 'archived' }));
});

// Unit: get used to report zero messages and lose task attribution/tags while
// list returned the actual projection. Two persisted messages expose the mismatch
// without a model, account profile or full history import.
test('Host detail preserves the task-list projection and rejects missing/deleted tasks', async (t) => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec(`INSERT INTO sessions(id,source,status,created_at,updated_at,list_preview)
    VALUES ('task','desktop','active',0,1,'cached preview');
    INSERT INTO messages(id,session_id,role,content,created_at)
    VALUES ('m1','task','user','"hello"',0),('m2','task','assistant','"reply"',1);`);
  const [listed] = await readHostSessionList(db);
  const detail = await readHostSession(db, 'task');
  assert.deepEqual(detail._count, { messages: 2 });
  assert.deepEqual(detail, { ...listed, turnElapsedMs: null, imAttached: false });
  sqlite.exec(`CREATE TABLE IF NOT EXISTS im_bindings (target_session_id TEXT);
    INSERT INTO im_bindings(target_session_id) VALUES ('task');`);
  assert.equal((await readHostSession(db, 'task')).imAttached, true);
  sqlite.exec(`DELETE FROM im_bindings WHERE target_session_id = 'task'`);
  const start = Date.now() - 252_000;
  sqlite.prepare('UPDATE sessions SET active_turn_started_at=? WHERE id=?').run(start, 'task');
  const running = await readHostSession(db, 'task');
  assert.ok(running.turnElapsedMs >= 252_000 && running.turnElapsedMs <= Date.now() - start);
  sqlite.prepare('UPDATE sessions SET last_turn_ended_at=? WHERE id=?').run(start + 252_731, 'task');
  assert.equal((await readHostSession(db, 'task')).turnElapsedMs, 252_731);
  await assert.rejects(readHostSession(db, 'missing'), /session not found/);
  sqlite.exec("UPDATE sessions SET status='deleted' WHERE id='task'");
  await assert.rejects(readHostSession(db, 'task'), /session not found/);
});

// Real SQL regression: direct Host inserts bypassed message.insert and left
// the sidebar's materialized count/preview pointing to the previous conversation.
test('Host message writes invalidate the shared list cache and retain clear/idempotency guards', async (t) => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec(`CREATE UNIQUE INDEX message_delivery ON messages(session_id,client_id);
    INSERT INTO sessions(id,source,status,created_at,updated_at,list_preview,list_message_count)
    VALUES ('task','desktop','active',0,1,'stale preview',0)`);
  const owner = { client: createDbClientForHandle({ db: sqlite, drizzle: db }), userId: 'isolated', clientEpoch: 1 };
  const events = [];
  const write = createHostMessageStore({ getOwner: () => owner, publish: event => events.push(event) });
  const message = { clientId: 'user-a', role: 'user', content: 'new input' };
  const first = await write('task', message);
  assert.equal((await readHostSession(db, 'task'))._count.messages, 1);
  assert.equal((await readHostSessionList(db))[0].preview, 'new input');
  assert.equal((await write('task', message)).id, first.id);
  assert.equal(events.filter(event => event.type === 'message_created').length, 1);
  sqlite.exec("UPDATE sessions SET cleared_at=100 WHERE id='task'");
  await assert.rejects(write('task', { ...message, clientId: 'stale' }, { expectedClearBoundaryMs: null }), /REMOTE_OPTIMISTIC_INPUT_CLEARED/);
  const current = await write('task', { ...message, clientId: 'after-clear' }, { expectedClearBoundaryMs: 100 });
  assert.equal(current.clientId, 'after-clear');
});

// Unit, real Host write and SQL: a late scheduler message cannot hide the
// manual turn that already won the authoritative task-list projection.
test('late scheduler input publishes the current user origin on Host', async (t) => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec(`CREATE UNIQUE INDEX message_delivery ON messages(session_id,client_id);
    INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('task','desktop','active',0,1)`);
  const owner = { client: createDbClientForHandle({ db: sqlite, drizzle: db }), userId: 'isolated', clientEpoch: 1 };
  const events = [];
  const write = createHostMessageStore({ getOwner: () => owner, publish: event => events.push(event) });
  await write('task', { clientId: 'human', role: 'user', content: 'manual', createdAt: 3 });
  await write('task', { clientId: 'answer', role: 'assistant', content: 'reply', createdAt: 4 });
  await write('task', { clientId: 'old', role: 'user', content: 'scheduled', createdAt: 2,
    agentMeta: { origin: { kind: 'scheduler', scheduleId: 'check-pr' } } });
  assert.deepEqual(events.at(-1), {
    type: 'session_changed', sessionId: 'task', patch: { lastUserTurnFromAutomation: false },
  });
  assert.equal((await readHostSessionList(db))[0].lastUserTurnFromAutomation, false);
});

// A byte/ledger failure can follow a committed message insert. Retrying that
// insert must publish its original receipt once, without creating a new row.
test('retry after media bookkeeping failure preserves one row and its publication', async t => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec(`CREATE UNIQUE INDEX message_delivery ON messages(session_id,client_id);
    INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('task','desktop','active',0,1)`);
  const owner = { client: createDbClientForHandle({ db: sqlite, drizzle: db }), userId: 'isolated', clientEpoch: 1 };
  const events = [];
  let failure = true;
  const write = createHostMessageStore({ getOwner: () => owner, publish: event => events.push(event),
    commitMediaRefs: async () => { if (failure) throw new Error('disk full'); } });
  const body = { clientId: 'one', role: 'assistant', content: 'reply' };
  await assert.rejects(write('task', body), /disk full/);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.deepEqual(events, []);
  failure = false;
  const first = await write('task', body);
  assert.equal((await write('task', body)).id, first.id);
  assert.equal(events.length, 1);
});

// Real storage, shared production event reducer: full tool output must update
// one row and one notification; an authoritative empty assistant retracts it.
// The old Host persisted neither tool history nor final-message corrections.
test('Host event history updates and retracts the original rows without duplicate notifications', async t => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec(`CREATE UNIQUE INDEX message_delivery ON messages(session_id,client_id);
    INSERT INTO sessions(id,source,status,created_at,updated_at)
    VALUES ('task','desktop','active',0,1)`);
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, 'isolated');
  t.after(() => clearCurrentDbClient(client));
  const owner = getCurrentDbClientSnapshot();
  const events = [];
  const publish = event => events.push(event);
  const history = createHostEventPersistence({ getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => getCurrentDbClientSnapshot() === owner,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish }),
    publish, onPersistenceError: error => { throw error; } });
  history.noteSessionAgentKind('task', 'cc');
  history.noteTurnStarted('task');
  const session = { id: 'task', workDir: '/tmp', remoteHostId: null };
  const emit = (type, data) => history.event(session, { type, data });
  const draft = emit('text', { text: 'draft', agentMessageId: 'draft-1' }).persistId;
  emit('tool_use', { toolUseId: 'read-1', toolName: 'Read', input: { path: 'file.txt' } });
  const result = emit('tool_result', { toolUseIds: ['read-1'], summary: 'summary' }).persistId;
  await history.drain();
  events.length = 0;
  assert.deepEqual(emit('tool_result_full', { toolUseId: 'read-1', fullText: 'complete contents' }),
    { persistId: result, resolvedContent: 'complete contents' });
  emit('text', { text: 'corrected draft', isFinal: true, isFullText: true, agentMessageId: 'draft-1' });
  await history.drain();
  assert.equal(events.filter(event => event.type === 'message_created' && event.message.clientId === draft).length, 1);
  emit('text', { text: '', isFinal: true, isFullText: true, agentMessageId: 'draft-1' });
  await history.drain();
  assert.equal(history.hasFailedWrites(), false);
  const rows = sqlite.prepare('SELECT client_id,role,content FROM messages ORDER BY rowid').all();
  assert.equal(rows.some(row => row.client_id === draft), false);
  assert.deepEqual(rows.map(row => row.role), ['tool_use', 'tool_result']);
  assert.equal(rows.find(row => row.client_id === result).content, 'complete contents');
  assert.deepEqual(events.filter(event => event.type === 'message_deleted').map(event => event.clientId), [draft]);
  assert.equal((await readHostSession(db, 'task'))._count.messages, 2);

  const broker = createInteractionBroker({ hub: { publish } });
  t.after(() => broker.dispose());
  const interactive = { ...session, setInteractionListener(listener) { this.listener = listener; } };
  broker.attach(interactive, 'task', { history, isCurrent: () => getCurrentDbClientSnapshot() === owner });
  for (const request of [
    { requestId: 'question', kind: 'ask_user_question', questions: [{ question: 'Where?' }] },
    { requestId: 'plan', kind: 'plan_review', plan: 'Write the file' },
  ]) {
    const answer = interactive.listener(request);
    await history.drain();
    const pending = broker.pending('task')[0];
    assert.ok(pending.request.persistId);
    const decision = request.kind === 'ask_user_question'
      ? { kind: request.kind, answers: { Where: 'here' } } : { kind: request.kind, behavior: 'allow' };
    assert.equal(broker.respond('task', request.requestId, decision), true);
    assert.equal(broker.respond('task', request.requestId, decision), false);
    await answer;
    await history.drain();
    const saved = sqlite.prepare('SELECT content FROM messages WHERE client_id=?').get(pending.request.persistId);
    assert.equal(JSON.parse(saved.content).status, request.kind === 'ask_user_question' ? 'answered' : 'approved');
    assert.equal(broker.pending('task').length, 0);
  }

  // A queued old-owner write cannot land after a switch, even if both databases
  // contain the same task id. No external account or profile is involved.
  emit('text', { text: 'old owner reply', isFinal: true });
  clearCurrentDbClient(client);
  await history.drain();
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM messages').get().n, 4);
});

// Real SQL, same task id under two owners: a write's asynchronous readback
// must never fetch the newly selected account's row (unit).
test('session storage readback stays with the owner that accepted the write', async t => {
  const old = sessionListDb(t), next = sessionListDb(t);
  for (const [database, title] of [[old, 'old'], [next, 'new']]) {
    database.sqlite.prepare('INSERT INTO sessions (id,title,agent_kind,status,created_at,updated_at) VALUES (?, ?, ?, ?, 0, 0)')
      .run('same-task', title, 'cc', 'active');
  }
  let reads = 0;
  const storage = new OwnerSessionStorage({ db: () => ({ drizzle: reads++ === 0 ? old.db : next.db }) });
  assert.equal((await storage.update('same-task', { title: 'old updated' })).title, 'old updated');
  assert.equal(next.sqlite.prepare('SELECT title FROM sessions').get().title, 'new');
});


// #13218: delayed callbacks from a previous engine share the local task id.
test('native session writes and clears belong to the engine which opened the task', async t => {
  const { sqlite, db } = sessionListDb(t);
  const providerId = 'acp-plugin:example:engine';
  sqlite.prepare("INSERT INTO sessions (id,agent_kind,provider_id,sdk_session_id) VALUES ('task','acp',?,'native')").run(providerId);
  const storage = new OwnerSessionStorage({ db: () => ({ drizzle: db }) });
  const writer = { agentKind: 'acp', providerId, sdkSessionId: 'native' };
  for (const stale of [{ ...writer, agentKind: 'claude-code' }, { ...writer, providerId: 'acp-plugin:other:engine' }]) {
    await assert.rejects(storage.update('task', { sdkSessionId: 'wrong' }, stale));
    assert.equal(await storage.compareAndClearSdkSessionId('task', 'native', stale), false);
  }
  assert.equal((await storage.update('task', { sdkSessionId: 'rotated' }, writer)).sdkSessionId, 'rotated');
  await assert.rejects(storage.update('task', { sdkSessionId: 'late' }, writer));
  assert.equal((await storage.get('task')).sdkSessionId, 'rotated');
});

// Unit with real in-memory SQL: Host previously left the shared recovery ports
// disconnected. A persisted user row crossing clear must disappear once, retain
// retry identity, and release only its own media refs (or discard a schedule row).
for (const discard of [false, true]) {
  test(`Host clear recovery cleans user history and media (discard=${discard})`, async t => {
    const { sqlite, db } = sessionListDb(t);
    for (const table of [mediaRefs, sessionPrRefs, migrationMeta]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    const hash = 'a'.repeat(64);
    sqlite.exec("INSERT INTO sessions(id,status,created_at,updated_at,list_preview,list_message_count) VALUES ('task','active',0,1,'stale',2)");
    const insert = sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES (?, 'task', ?, 'user', ?, 100)");
    insert.run('row-a', 'user-a', `cindy-media://blobs/${hash}.png`);
    insert.run('row-b', 'user-b', 'unrelated');
    const ref = sqlite.prepare('INSERT INTO media_refs(id,hash,ref_kind,ref_id) VALUES (?,?,?,?)');
    ref.run('ref-row', hash, 'message', 'row-a');
    ref.run('ref-client', hash, 'message', 'user-a');
    ref.run('ref-task', hash, 'session-attachment', 'task');
    ref.run('ref-unrelated', hash, 'message', 'row-b');
    const owner = { client: createDbClientForHandle({ db: sqlite, drizzle: db }), userId: 'isolated', clientEpoch: 1 };
    const events = [];
    const recovery = createHostMessageRecovery({ getOwner: () => owner, publish: event => events.push(event) });
    await recovery.rewindPersistedUserMessageAfterClear('task', 'user-a', { discard });
    const recovered = sqlite.prepare("SELECT rewind_at FROM messages WHERE client_id='user-a'").get();
    if (discard) assert.equal(recovered, undefined);
    else assert.equal(typeof recovered.rewind_at, 'number');
    assert.deepEqual(sqlite.prepare('SELECT id FROM media_refs').all(), [{ id: 'ref-unrelated' }]);
    assert.equal(sqlite.prepare("SELECT rewind_at FROM messages WHERE client_id='user-b'").get().rewind_at, null);
    assert.equal(sqlite.prepare("SELECT list_preview FROM sessions WHERE id='task'").get().list_preview, null);
    assert.deepEqual(events, [{ type: 'message_deleted', sessionId: 'task', clientId: 'user-a', clientIds: ['user-a'] }]);
    await recovery.rewindPersistedUserMessageAfterClear('task', 'user-a', { discard });
    assert.equal(events.length, 1);
  });
}

// Unit: a clear rollback may finish after an account switch. Both accounts use
// the same task/input identifiers; cleanup must not touch or notify the new one.
test('Host clear recovery stops cleanup when the owner changes during the tombstone write', async t => {
  const old = sessionListDb(t), next = sessionListDb(t);
  for (const database of [old, next]) {
    database.sqlite.exec(`CREATE TABLE media_refs (${Object.values(getTableColumns(mediaRefs))
      .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    database.sqlite.exec("INSERT INTO sessions(id,status,list_preview) VALUES ('task','active','preview')");
    database.sqlite.exec("INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES ('row','task','input','user','hello',100)");
    database.sqlite.prepare('INSERT INTO media_refs(id,hash,ref_kind,ref_id) VALUES (?,?,?,?)')
      .run('ref', 'b'.repeat(64), 'message', 'row');
  }
  const oldClient = createDbClientForHandle({ db: old.sqlite, drizzle: old.db });
  const nextOwner = { client: createDbClientForHandle({ db: next.sqlite, drizzle: next.db }), userId: 'next', clientEpoch: 2 };
  let owner = { client: oldClient, userId: 'old', clientEpoch: 1 };
  const tx = oldClient.tx;
  oldClient.tx = async (...args) => {
    const result = await tx(...args);
    owner = nextOwner;
    return result;
  };
  const events = [];
  const recovery = createHostMessageRecovery({ getOwner: () => owner, publish: event => events.push(event) });
  await recovery.rewindPersistedUserMessageAfterClear('task', 'input');
  assert.equal(typeof old.sqlite.prepare('SELECT rewind_at FROM messages').get().rewind_at, 'number');
  assert.equal(next.sqlite.prepare('SELECT rewind_at FROM messages').get().rewind_at, null);
  assert.equal(next.sqlite.prepare('SELECT list_preview FROM sessions').get().list_preview, 'preview');
  for (const database of [old, next]) assert.deepEqual(database.sqlite.prepare('SELECT id FROM media_refs').all(), [{ id: 'ref' }]);
  assert.deepEqual(events, []);
});

// Pi retry must reuse a native entry only while its Cindy row remains visible.
// The old Host had neither linking nor lookup; same text cannot be a retry key.
test('Host Pi recovery preserves message metadata and excludes cleared or rewound entries', async t => {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,created_at,agent_meta) VALUES ('row','task','input','user','hello',100,?)")
    .run(JSON.stringify({ uuid: 'native-message', delivery: 'turn', autoReviewUserText: 'hello' }));
  const owner = { client: createDbClientForHandle({ db: sqlite, drizzle: db }), userId: 'isolated', clientEpoch: 1 };
  const recovery = createHostMessageRecovery({ getOwner: () => owner, publish() {} });
  assert.equal(await recovery.readPiUserEntry('task', 'input'), undefined);
  assert.equal(await recovery.linkPiUserEntry('task', 'input', 'pi-entry'), true);
  assert.equal(await recovery.readPiUserEntry('task', 'input'), 'pi-entry');
  assert.deepEqual(JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='row'").get().agent_meta),
    { uuid: 'native-message', delivery: 'turn', autoReviewUserText: 'hello', piEntryId: 'pi-entry' });
  sqlite.exec("UPDATE sessions SET cleared_at=100 WHERE id='task'");
  assert.equal(await recovery.readPiUserEntry('task', 'input'), undefined);
  sqlite.exec("UPDATE sessions SET cleared_at=NULL WHERE id='task'; UPDATE messages SET rewind_at=200 WHERE id='row'");
  assert.equal(await recovery.readPiUserEntry('task', 'input'), undefined);
  assert.equal(await recovery.linkPiUserEntry('task', 'missing', 'pi-entry'), false);
});

// The Host history view as main.ts binds it (agent/history.ts createHostHistoryReader, the desktop's
// localHistoryViewReader.ts) over a real in-memory owner database.
function hostHistoryFixture(t, rows) {
  const { sqlite, db } = sessionListDb(t);
  sqlite.exec(rows);
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, 'isolated');
  t.after(() => clearCurrentDbClient(client));
  return { sqlite };
}

// Contract of the shared reader (historyViewReader.ts:55): `anchor` must reject anchors in cleared
// or rewound history. The Host's own anchor once took a message from before the clear line: as a
// work-details range it handed back the cleared body (the /api/messages/work-details route, main.ts
// workDetails), as a page cursor it was taken instead of refused. The Host now uses the desktop's
// anchor (localHistoryViewReader.ts), which answers NOT_FOUND. Minimal failing input: one message
// before the task's clear line, one rewound message, each used as the anchor. Tier: unit, real
// in-memory SQL through the reader main.ts binds.
test('Host history refuses a message from before the clear line, or rewound, as an anchor', async t => {
  hostHistoryFixture(t, `INSERT INTO sessions(id,source,status,created_at,updated_at,cleared_at)
    VALUES ('task','desktop','active',0,300,200);
    INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at)
    VALUES ('old','c-old','task','assistant','"cleared reply"',100,NULL),('new','c-new','task','user','"after the clear"',300,NULL),
      ('undone','c-undone','task','assistant','"rewound reply"',400,500);`);
  const reader = createHostHistoryReader({ running: () => false, live: () => [] });
  const range = id => ({ key: 'work', firstMessageId: id, lastMessageId: id });
  assert.deepEqual((await reader.details('task', range('new'))).messages.map(row => row.id), ['new']);
  for (const id of ['old', 'undone']) {
    await assert.rejects(reader.details('task', range(id)), { code: 'NOT_FOUND' });
    await assert.rejects(reader.page('task', id, true), { code: 'NOT_FOUND' });
  }
});

// A clear while the page is being read: the reader re-checks the page's endpoints after the scan
// (historyViewReader.ts, "A clear/rewind during the scan invalidates the whole snapshot") and refuses
// the page. The Host's own anchor once ignored the clear line, so the page went out with the rows
// just cleared. Minimal failing input: the clear lands between the read and the projection (the
// reader asks for the in-flight rows in between). Tier: unit, as above.
test('Host history refuses a page whose rows were cleared while it was read', async t => {
  const { sqlite } = hostHistoryFixture(t, `INSERT INTO sessions(id,source,status,created_at,updated_at)
    VALUES ('task','desktop','active',0,300);
    INSERT INTO messages(id,client_id,session_id,role,content,created_at)
    VALUES ('m1','c-1','task','user','"question"',100),('m2','c-2','task','assistant','"answer"',200);`);
  const reader = createHostHistoryReader({ running: () => false, live: () => {
    sqlite.exec("UPDATE sessions SET cleared_at=250 WHERE id='task'");
    return [];
  } });
  await assert.rejects(reader.page('task', undefined, true), { code: 'NOT_FOUND' });
});

// Release table section 6, Host history reader ②: the Host's reader had no outline and hydrate, so
// a page scanned at most 2000 full rows (historyViewReader.ts MAX_HISTORY_SCAN_ROWS) and one long
// turn answered UNSUPPORTED_CAPABILITY. The desktop reads bodies-free outlines (budget 100000) and
// loads bodies on demand. Minimal failing input: one turn of 2100 thinking rows after its user row.
// Tier: unit, real in-memory SQL through the reader main.ts binds.
test('Host history reads a task longer than the full-row scan budget', async t => {
  const { sqlite } = hostHistoryFixture(t, `INSERT INTO sessions(id,source,status,created_at,updated_at)
    VALUES ('task','desktop','active',0,3000);
    INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('u','c-u','task','user','"go"',1);`);
  const insert = sqlite.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES (?,?,'task','thinking',?,?)");
  sqlite.transaction(() => { for (let n = 0; n < 2100; n++) insert.run(`t${n}`, `c-t${n}`, JSON.stringify(`step ${n}`), 10 + n); })();
  const reader = createHostHistoryReader({ running: () => false, live: () => [] });
  const page = await reader.page('task', undefined, true);
  assert.deepEqual(page.items.map(item => item.type === 'work'
    ? [item.summary.firstMessageId, item.summary.lastMessageId, item.summary.messageCount] : item.messages.map(row => row.id)),
  [['u'], ['t0', 't2099', 2100]]);
  const work = page.items[1].summary;
  const details = await reader.details('task', work);
  assert.equal(details.messages[0].id, 't0');
  assert.equal(details.messages[0].content, 'step 0', 'the body is read when the work is opened');
});

/*
 * Task PR references (release table 甲, section 二 item 任务的 PR 关联).
 * Test value
 * - Production entries and observable results: createHostMessageStore (the Host's message write) and
 *   createHostEventPersistence's updateDbMessageContent / discardPersistedAssistantMessage, observed in the
 *   session_pr_refs rows of a real in-memory database.
 * - Rule, and which side is right: the desktop's message paths (localDb/ipc/messages.ts createMessage,
 *   updateMessageContent, discardPersistedAssistantMessage) record and recompute these rows through
 *   localDb/messagePrRefs.ts; the Host must keep the same rows for the same history.
 * - Coverage gap: the Host wrote messages without recording PR references and recomputed them only after a
 *   clear recovery, so a PR a Host task mentioned never reached session_pr_refs.
 * - Minimal failing input: one user message naming https://github.com/o/r/pull/7 gives no row; an
 *   assistant reply updated to name pull/9 gives none; a retracted reply keeps its PR.
 * - Tier: unit (node:test, in-memory SQL, the desktop PR store; no account, network or engine).
 * The comparison uses the two calls the desktop createMessage makes for PR references (writeMessageRow, then
 * trackMessagePrRefs): localDb/ipc/messages.ts itself imports Electron and does not load under Node.
 */
function prRefsDb(t) {
  const database = sessionListDb(t);
  for (const table of [sessionPrRefs, migrationMeta]) {
    database.sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  database.sqlite.exec(`CREATE UNIQUE INDEX pr_identity ON session_pr_refs(session_id,provider,host,owner,repo,pr_number);
    CREATE UNIQUE INDEX message_delivery ON messages(session_id,client_id);
    INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES ('task','desktop','active',0,1)`);
  const client = createDbClientForHandle({ db: database.sqlite, drizzle: database.db });
  const refs = () => database.sqlite.prepare(`SELECT provider,host,owner,repo,pr_number AS pr,url,association_source AS source
    FROM session_pr_refs WHERE removed_at IS NULL ORDER BY provider,pr_number`).all();
  return { ...database, client, refs };
}
// The record is fire-and-forget, as on the desktop; better-sqlite3 settles it within a few turns.
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const prText = 'see https://github.com/o/r/pull/7 and https://gitlab.com/g/p/-/merge_requests/3, again https://github.com/o/r/pull/7';

test('Host message writes record task PR references as the desktop does, only into the writing owner', async t => {
  const host = prRefsDb(t);
  setCurrentDbClient(host.client, 'isolated');
  t.after(() => clearCurrentDbClient(host.client));
  const write = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: () => {} });
  await write('task', { clientId: 'u1', role: 'user', content: prText, createdAt: 1000 }, { shouldBroadcast: () => false });
  await write('task', { clientId: 't1', role: 'tool_result', content: 'https://github.com/o/r/pull/99', createdAt: 1001 });
  await settle();
  const hostRows = host.refs();
  assert.deepEqual(hostRows.map(row => `${row.provider}:${row.owner}/${row.repo}#${row.pr}`), ['github:o/r#7', 'gitlab:g/p#3']);

  // The desktop createMessage's PR steps on the same input, in another database.
  const desktop = prRefsDb(t);
  const { writeMessageRow } = await import('../../desktop/src/main/localDb/messageWrite.ts');
  const { messageToCamel } = await import('../../desktop/src/main/localDb/mapper.ts');
  const { trackMessagePrRefs } = await import('../../desktop/src/main/localDb/messagePrRefs.ts');
  clearCurrentDbClient(host.client);
  setCurrentDbClient(desktop.client, 'isolated');
  t.after(() => clearCurrentDbClient(desktop.client));
  for (const input of [{ clientId: 'u1', role: 'user', content: prText, createdAt: 1000 },
    { clientId: 't1', role: 'tool_result', content: 'https://github.com/o/r/pull/99', createdAt: 1001 }]) {
    const { row } = await writeMessageRow(desktop.client, 'task', input);
    trackMessagePrRefs(desktop.client, messageToCamel(row));
  }
  await settle();
  assert.deepEqual(hostRows, desktop.refs());

  // A switch right after the write: the record stays with the owner that wrote, never the next one.
  const next = prRefsDb(t);
  clearCurrentDbClient(desktop.client);
  setCurrentDbClient(host.client, 'isolated');
  await write('task', { clientId: 'u2', role: 'user', content: 'https://github.com/o/r/pull/8', createdAt: 1002 });
  clearCurrentDbClient(host.client);
  setCurrentDbClient(next.client, 'next');
  t.after(() => clearCurrentDbClient(next.client));
  await settle();
  assert.deepEqual(next.refs(), []);
});

test('Host reply corrections and retractions recompute task PR references as the desktop does', async t => {
  const db = prRefsDb(t);
  setCurrentDbClient(db.client, 'isolated');
  t.after(() => clearCurrentDbClient(db.client));
  const owner = getCurrentDbClientSnapshot();
  const publish = () => {};
  const history = createHostEventPersistence({ getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => getCurrentDbClientSnapshot() === owner,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish }),
    publish, onPersistenceError: error => { throw error; } });
  history.noteSessionAgentKind('task', 'cc');
  history.noteTurnStarted('task');
  const session = { id: 'task', workDir: '/tmp', remoteHostId: null };
  const emit = (type, data) => history.event(session, { type, data });
  const numbers = () => db.refs().map(row => row.pr);

  // The streamed draft names no PR (a tool call stores it); the final full text does: a correction of
  // the original row.
  emit('text', { text: 'working on it', agentMessageId: 'reply-1' });
  emit('tool_use', { toolUseId: 'read-1', toolName: 'Read', input: { path: 'file.txt' } });
  emit('tool_result', { toolUseIds: ['read-1'], summary: 'https://github.com/o/r/pull/99' });
  await history.drain();
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM messages WHERE role='assistant'").get().n, 1);
  await settle();
  assert.deepEqual(numbers(), []);
  emit('text', { text: 'opened https://github.com/o/r/pull/9', isFinal: true, isFullText: true, agentMessageId: 'reply-1' });
  await history.drain();
  assert.deepEqual(numbers(), [9]);

  // An empty authoritative final retracts the reply, and with it the PR only it mentioned.
  emit('text', { text: '', isFinal: true, isFullText: true, agentMessageId: 'reply-1' });
  await history.drain();
  assert.equal(history.hasFailedWrites(), false);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM messages WHERE role='assistant'").get().n, 0);
  assert.deepEqual(numbers(), []);
});

// Release table 甲 (the PR reference gap's family): the desktop updateMessageContent releases, on a final
// correction, the images of the original content that no live message uses any more
// (reconcileAssistantDerivedState → reconcileAssistantMediaRefs). The Host only committed the new content's
// references, so a picture the correction removed stayed on the task until it was deleted. Same unit tier
// and entry as above (the event stream); the image is a ledger row only, no blob is read.
test('a Host reply correction releases the images it no longer shows, as the desktop does', async t => {
  const db = prRefsDb(t);
  db.sqlite.exec(`CREATE TABLE "${getTableName(mediaRefs)}" (${Object.values(getTableColumns(mediaRefs))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  setCurrentDbClient(db.client, 'isolated');
  t.after(() => clearCurrentDbClient(db.client));
  const owner = getCurrentDbClientSnapshot();
  const publish = () => {};
  const history = createHostEventPersistence({ getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => getCurrentDbClientSnapshot() === owner,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish }),
    publish, onPersistenceError: error => { throw error; } });
  history.noteSessionAgentKind('task', 'cc');
  history.noteTurnStarted('task');
  const session = { id: 'task', workDir: '/tmp', remoteHostId: null };
  const emit = (type, data) => history.event(session, { type, data });
  const kept = 'b'.repeat(64), dropped = 'c'.repeat(64);
  const attached = () => db.sqlite.prepare("SELECT hash FROM media_refs WHERE ref_kind='session-attachment' AND ref_id='task' ORDER BY hash").all()
    .map(row => row.hash);

  emit('text', { text: `![a](cindy-media://blobs/${kept}.png) ![b](cindy-media://blobs/${dropped}.png)`, agentMessageId: 'reply-1' });
  emit('tool_use', { toolUseId: 'read-1', toolName: 'Read', input: { path: 'file.txt' } });
  emit('tool_result', { toolUseIds: ['read-1'], summary: 'done' });
  await history.drain();
  const ref = db.sqlite.prepare("INSERT INTO media_refs(id,hash,ref_kind,ref_id) VALUES (?,?,'session-attachment','task')");
  for (const hash of [kept, dropped]) if (!attached().includes(hash)) ref.run(`ref-${hash[0]}`, hash);
  assert.deepEqual(attached(), [kept, dropped]);

  emit('text', { text: `![a](cindy-media://blobs/${kept}.png) only`, isFinal: true, isFullText: true, agentMessageId: 'reply-1' });
  await history.drain();
  assert.equal(history.hasFailedWrites(), false);
  assert.deepEqual(attached(), [kept]);
});
