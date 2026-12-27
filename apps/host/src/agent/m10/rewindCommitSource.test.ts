import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CodexAgent, Session, type Capabilities, type AgentSessionHandle, type Logger, type RewindCommitOptions } from '@cindy/maker-core';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { bindRewindCommitSource } from './rewindCommitSource.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const appServer = `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
for await (const line of createInterface({input: process.stdin})) {
  const {method, id, params} = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'thread/rollback') appendFileSync('work.txt', '/' + method + '/' + params.numTurns);
  const result = {
    initialize: {userAgent:'fixture/0.153.4', codexHome:process.cwd(), platformOs:process.platform},
    'thread/start': {thread:{id:'48e00000-0000-4000-8000-0000000000a1'},model:'gpt-5.4',modelProvider:'openai',cwd:process.cwd()},
    'thread/resume': {thread:{id:params?.threadId},model:'gpt-5.4',modelProvider:'openai',cwd:process.cwd()},
    'thread/rollback': {thread:{id:params?.threadId}},
    'skills/list': {data:[]}, 'model/list': {data:[],nextCursor:null}, 'mcpServerStatus/list': {data:[],nextCursor:null},
    'config/read': {config:{cli_auth_credentials_store:'ephemeral',features:{memories:false}}},
    'thread/unsubscribe': {status:'unsubscribed'}
  }[method] ?? {};
  process.stdout.write(JSON.stringify({id,result})+'\\n');
}
`;

async function fixture(t: TestContext, mode = 'local') {
  const cwd = process.cwd();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-rewind-')));
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); }
  });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  const db = openForkDatabase(root);
  cleanup.push(() => db.close());
  db.raw.prepare("UPDATE sessions SET agent_kind = 'codex', sdk_session_id = '48e00000-0000-4000-8000-0000000000a1'").run();
  const rows = () => db.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get();
  const file = path.join(root, 'work.txt');
  fs.writeFileSync(file, 'original');
  fs.writeFileSync(path.join(root, 'app-server'), appServer);
  process.chdir(root);
  const agent = new CodexAgent({ binaryPath: process.execPath, logger, runtimeConfig: {}, auth: {
    async getState() { return { authenticated: true }; }, async triggerLogin() { return { authenticated: true }; },
    async getAuthEnv() { return { CODEX_HOME: root }; }, async logout() {},
  } });
  cleanup.push(() => agent.dispose());
  const handle = await agent.startSession({ sessionId: 'source', workingDir: root, model: 'gpt-5.4', resumeSessionId: '48e00000-0000-4000-8000-0000000000a1' });
  const state = { hold: 1, generation: 1, owner: db.owner, document: 'original', entered: 0, dispatched: 0, published: 0,
    onRestore: (check: () => void) => check(), onSend: () => {}, onReply: () => {}, onSql: () => {}, validReply: () => false };
  const controller = new AbortController();
  const native = handle.commitRewindFiles!.bind(handle);
  handle.commitRewindFiles = async (user, prior, options, check) => {
    state.entered++;
    const reply = await native(user, prior, options, () => {
      state.onSend();
      assert.ok(check);
      check();
      state.dispatched++;
    });
    state.onReply();
    return reply;
  };
  if (mode === 'unsupported') Object.defineProperty(handle, 'finalDispatchGuard', { value: undefined });
  const session = new Session({ id: 'source', agentKind: 'codex', workDir: root, handle,
    agentDeviceId: mode === 'remote' ? 'remote' : null, capabilities: agent.capabilities, logger, turnStallMs: 0 });
  cleanup.push(() => session.close());
  const maker = { getSession: (id: string) => id === session.id ? session : undefined };
  const owner = { dataOwnerId: db.owner, ownerGeneration: 1 };
  const run = (restore = false) => bindRewindCommitSource({
    admission: () => lease, getMaker: () => maker,
    readOwner() {
      if (!db.raw.inTransaction && rows()) state.onSql();
      return { dataOwnerId: state.owner, ownerGeneration: state.generation };
    },
    isDocumentCurrent: doc => doc === state.document,
    holdGeneration: () => state.hold, assertWritable() {}, async drain() {},
    restoreWorkspace: mode === 'workspace' ? async (_session, _clientId, check) => {
      await Promise.resolve();
      state.onRestore(check);
    } : undefined,
    async publish(_, ids, check) { check(); assert.deepEqual(ids, ['q', 'reply']); state.published++; },
  })(['source', 'q', { allowFileRestore: restore }], {
    owner, caller: 'local', callerDocument: 'original', signal: controller.signal,
    registerReplyCheck(check) { state.validReply = check; },
  });
  const revoke = (cut: string) => {
    if (cut === 'hold') state.hold++;
    if (cut === 'owner') state.owner = 'other';
    if (cut === 'generation') state.generation++;
    if (cut === 'document') state.document = 'replacement';
    if (cut === 'lease') lease.release();
    if (cut === 'abort') controller.abort();
  };
  return { state, db, session, run, rows, revoke, bytes: () => fs.readFileSync(file, 'utf8') };
}

for (const cut of ['hold', 'owner', 'generation', 'document', 'lease', 'abort']) {
  test('rewind refuses before the final native dispatch on ' + cut, async t => {
    const f = await fixture(t);
    f.state.onSend = () => f.revoke(cut);
    await assert.rejects(f.run());
    assert.equal(f.state.entered, 1);
    assert.equal(f.state.dispatched, 0);
    assert.equal(f.bytes(), 'original');
    assert.equal(f.rows(), 0);
    assert.equal(f.state.published, 0);
  });
}

for (const cut of ['normal', 'hold', 'owner', 'generation', 'document', 'lease', 'abort']) {
  test('rewind checks the original recipient after SQLite commit on ' + cut, async t => {
    const f = await fixture(t);
    f.state.onSql = () => { f.state.onSql = () => {}; f.revoke(cut); };
    const deliver = cut === 'normal' || cut === 'hold';
    if (deliver) assert.deepEqual(await f.run(), ['q', 'reply']);
    else await assert.rejects(f.run());
    assert.equal(f.rows(), 2);
    assert.equal(f.state.dispatched, 1);
    assert.equal(f.bytes(), 'original/thread/rollback/1');
    assert.equal(f.state.published, Number(deliver));
    assert.equal(f.state.validReply(), deliver);
    if (deliver) {
      f.revoke('document');
      assert.equal(f.state.validReply(), false);
    }
  });
}

for (const cut of ['lost reply', 'hold before SQLite']) {
  test('rewind never enters native send twice after ' + cut, async t => {
    const f = await fixture(t);
    f.state.onReply = () => {
      f.state.onReply = () => {};
      if (cut === 'lost reply') throw Error('reply lost');
      f.revoke('hold');
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
      assert.equal(f.rows(), 0);
      assert.equal(f.state.entered, 1);
      assert.equal(f.state.dispatched, 1);
      assert.equal(f.bytes(), 'original/thread/rollback/1');
      assert.equal(f.state.published, 0);
    }
  });
}

for (const mode of ['remote', 'unsupported']) {
  test('rewind refuses a ' + mode + ' handle before any dispatch', async t => {
    const f = await fixture(t, mode);
    await assert.rejects(f.run(), { code: 'UNSUPPORTED_CAPABILITY' });
    await assert.rejects(f.session.commitRewindFiles('', '', { tailTurnsToDrop: 1 }, () => {}));
    assert.equal(f.state.entered, 0);
    assert.equal(f.bytes(), 'original');
    assert.equal(f.rows(), 0);
  });
}

test('a committed receipt does not re-enter the engine or publish twice', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.run(), ['q', 'reply']);
  assert.deepEqual(await f.run(), ['q', 'reply']);
  assert.equal(f.state.entered, 1);
  assert.equal(f.state.published, 1);
  assert.equal(f.bytes(), 'original/thread/rollback/1');
});

test('a stale native target or an unguarded workspace cannot dispatch', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run(true), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.state.entered, 0);
  f.state.onSend = () => {
    f.db.raw.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('q2','q2','source','user','2',3)").run();
  };
  await assert.rejects(f.run(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.state.entered, 1);
  assert.equal(f.bytes(), 'original');
  assert.equal(f.rows(), 0);
});

test('workspace restore must check the idle original session at the write and before the native step', async t => {
  const f = await fixture(t, 'workspace');
  const busy = t.mock.method(f.session, 'isTurnRunning', () => true);
  let writes = 0;
  f.state.onRestore = check => { check(); writes++; };
  await assert.rejects(f.run(true), { code: 'SESSION_RUNNING' });
  assert.equal(writes, 0);
  busy.mock.restore();
  f.state.onRestore = () => {};
  await assert.rejects(f.run(true), { code: 'UNSUPPORTED_CAPABILITY' });
  f.state.onRestore = check => { f.revoke('hold'); check(); writes++; };
  await assert.rejects(f.run(true), { code: 'PRECONDITION_FAILED' });
  assert.equal(writes, 0);
  assert.equal(f.state.entered, 0);
  assert.equal(f.rows(), 0);
  assert.equal(f.bytes(), 'original');
});

test('codex rewind remaps retained native fork anchors when replacing the thread', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-rewind-codex-remap-')));
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission!;
  const db = openForkDatabase(root);
  cleanup.push(() => db.close());
  db.raw.prepare("UPDATE sessions SET agent_kind = 'codex', sdk_session_id = 'source-native' WHERE id = 'source'").run();
  db.raw.prepare("DELETE FROM messages WHERE session_id = 'source'").run();
  const insert = db.raw.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('q0', 'q0', 'source', 'user', '"first"', 1, null);
  insert.run('a0', 'a0', 'source', 'assistant', '"one"', 2, JSON.stringify({
    turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn', id: 'turn-0', sdkSessionId: 'source-native' },
  }));
  insert.run('q1', 'q1', 'source', 'user', '"second"', 3, null);
  insert.run('a1', 'a1', 'source', 'assistant', '"two"', 4, JSON.stringify({
    turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn', id: 'turn-1', sdkSessionId: 'source-native' },
  }));
  insert.run('q2', 'q2', 'source', 'user', '"third"', 5, null);
  insert.run('a2', 'a2', 'source', 'assistant', '"three"', 6, JSON.stringify({
    turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn', id: 'turn-2', sdkSessionId: 'source-native' },
  }));
  let currentSdk = 'source-native';
  const calls: Array<RewindCommitOptions | undefined> = [];
  const handle = {
    get id() { return currentSdk; },
    finalDispatchGuard: true,
    setInteractionResolver() {},
    async commitRewindFiles(_user: string, _prior: string, opts?: RewindCommitOptions, beforeDispatch?: () => void) {
      calls.push(opts);
      beforeDispatch?.();
      if (calls.length === 1) currentSdk = 'forked-native';
      return { sdkSessionId: currentSdk };
    },
    async close() {},
  } as unknown as AgentSessionHandle;
  const capabilities = { rewind: { supported: true } } as Capabilities;
  const session = new Session({ id: 'source', agentKind: 'codex', workDir: root, handle, capabilities, logger, turnStallMs: 0 });
  cleanup.push(() => session.close());
  const maker = { getSession: (id: string) => id === session.id ? session : undefined };
  const owner = { dataOwnerId: db.owner, ownerGeneration: 1 };
  const commit = bindRewindCommitSource({
    admission: () => lease, getMaker: () => maker, readOwner: () => owner, isDocumentCurrent: () => true,
    holdGeneration: () => 1, assertWritable() {}, async drain() {}, async publish(_, _ids, check) { check(); },
  });
  const ctx = () => ({ owner, caller: 'local' as const, callerDocument: 'doc', signal: new AbortController().signal });
  assert.deepEqual(await commit(['source', 'q2', { allowFileRestore: false }], ctx()), ['q2', 'a2']);
  assert.equal(db.raw.prepare("SELECT sdk_session_id FROM sessions WHERE id = 'source'").pluck().get(), 'forked-native');
  const remappedA0 = JSON.parse(db.raw.prepare("SELECT agent_meta FROM messages WHERE id = 'a0'").pluck().get() as string);
  const remappedA1 = JSON.parse(db.raw.prepare("SELECT agent_meta FROM messages WHERE id = 'a1'").pluck().get() as string);
  assert.equal(remappedA0.nativeForkAnchor.sdkSessionId, 'forked-native');
  assert.equal(remappedA1.nativeForkAnchor.sdkSessionId, 'forked-native');
  assert.equal(calls[0]?.lastTurnId, 'turn-1');
  assert.deepEqual(await commit(['source', 'q1', { allowFileRestore: false }], ctx()), ['q1', 'a1']);
  assert.equal(calls[1]?.lastTurnId, 'turn-0');
});

test('claude-code rewind retries a committed receipt and redelivers without re-planning', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-rewind-cc-retry-')));
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission!;
  const db = openForkDatabase(root);
  cleanup.push(() => db.close());
  db.raw.prepare("UPDATE sessions SET agent_kind = 'cc', sdk_session_id = 'cc-native' WHERE id = 'source'").run();
  db.raw.prepare("DELETE FROM messages WHERE session_id = 'source'").run();
  const insert = db.raw.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('q0', 'q0', 'source', 'user', '"first"', 1, JSON.stringify({ uuid: 'user-0', sdkSessionId: 'cc-native' }));
  insert.run('a0', 'a0', 'source', 'assistant', '"one"', 2, JSON.stringify({ uuid: 'asst-0', sdkSessionId: 'cc-native' }));
  insert.run('q1', 'q1', 'source', 'user', '"second"', 3, JSON.stringify({ uuid: 'user-1', transcriptParentUuid: 'asst-0', sdkSessionId: 'cc-native' }));
  insert.run('a1', 'a1', 'source', 'assistant', '"two"', 4, JSON.stringify({ uuid: 'asst-1', sdkSessionId: 'cc-native' }));
  const nativeCalls: Array<[string, string]> = [];
  const handle = {
    id: 'cc-native',
    finalDispatchGuard: true,
    setInteractionResolver() {},
    async commitRewindFiles(user: string, prior: string, _opts?: RewindCommitOptions, beforeDispatch?: () => void) {
      beforeDispatch?.();
      nativeCalls.push([user, prior]);
      return { sdkSessionId: 'cc-native' };
    },
    async close() {},
  } as unknown as AgentSessionHandle;
  const capabilities = { rewind: { supported: true } } as Capabilities;
  const session = new Session({ id: 'source', agentKind: 'claude-code', workDir: root, handle, capabilities, logger, turnStallMs: 0 });
  cleanup.push(() => session.close());
  const maker = { getSession: (id: string) => id === session.id ? session : undefined };
  const owner = { dataOwnerId: db.owner, ownerGeneration: 1 };
  let failPublish = true;
  let published = 0;
  const commit = bindRewindCommitSource({
    admission: () => lease, getMaker: () => maker, readOwner: () => owner, isDocumentCurrent: () => true,
    holdGeneration: () => 1, assertWritable() {}, async drain() {},
    async publish(_, ids, check) {
      check();
      if (failPublish) { failPublish = false; throw new Error('delivery failed'); }
      assert.deepEqual(ids, ['q1', 'a1']);
      published++;
    },
  });
  const ctx = () => ({ owner, caller: 'local' as const, callerDocument: 'doc', signal: new AbortController().signal });
  await assert.rejects(commit(['source', 'q1', { allowFileRestore: true }], ctx()), /delivery failed/);
  assert.deepEqual(nativeCalls, [['user-1', 'asst-0']]);
  assert.equal(published, 0);
  assert.deepEqual(await commit(['source', 'q1', { allowFileRestore: true }], ctx()), ['q1', 'a1']);
  assert.equal(nativeCalls.length, 1);
  assert.equal(published, 1);
  assert.deepEqual(await commit(['source', 'q1', { allowFileRestore: true }], ctx()), ['q1', 'a1']);
  assert.equal(nativeCalls.length, 1);
  assert.equal(published, 1);
});
