import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CodexAgent, Session, type ActiveNativeTurn, type Capabilities, type AgentSessionHandle, type Logger, type RewindCommitOptions, type SessionTreeSnapshot } from '@cindy/maker-core';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { createHostMakerLifecycleHooks } from '../runtime.js';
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
    'thread/start': {thread:{id:'source-native'},model:'gpt-5.4',modelProvider:'openai',cwd:process.cwd()},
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
  db.raw.prepare("UPDATE sessions SET agent_kind = 'codex'").run();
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
  const handle = await agent.startSession({ sessionId: 'source', workingDir: root, model: 'gpt-5.4', resumeSessionId: 'source-native' });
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

async function restartPoint(resumeSessionId: string) {
  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {}, preparePersonalization: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0], {});
  const options = { agentKind: 'claude-code', resumeSessionId } as Parameters<NonNullable<typeof hooks.prepareStartOptions>>[1];
  await hooks.prepareStartOptions!('source', options);
  const point = options.vendorOptions?._cindyNativeRewindPoint as { sdkSessionId: string; uuid: string } | undefined;
  if (point) assert.equal(point.sdkSessionId, resumeSessionId);
  return point?.uuid;
}

type Row = [id: string, role: string, content: string, meta?: object];
const claudeRows: Row[] = [
  ['q0', 'user', 'first', { uuid: 'user-0', sdkSessionId: 'cc-native' }],
  ['a0', 'assistant', 'one', { uuid: 'asst-0', sdkSessionId: 'cc-native' }],
  ['q1', 'user', 'second', { uuid: 'user-1', transcriptParentUuid: 'asst-0', sdkSessionId: 'cc-native' }],
  ['a1', 'assistant', 'two', { uuid: 'asst-1', sdkSessionId: 'cc-native' }],
];

async function claudeFixture(t: TestContext, rows: Row[] = claudeRows, sdk: string | null = 'cc-native') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-rewind-cc-')));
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
  db.raw.exec('CREATE UNIQUE INDEX identity ON messages(session_id,client_id)');
  db.raw.prepare("UPDATE sessions SET agent_kind = 'cc', sdk_session_id = ? WHERE id = 'source'").run(sdk);
  db.raw.prepare("DELETE FROM messages WHERE session_id = 'source'").run();
  const insert = db.raw.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)');
  rows.forEach(([id, role, content, meta], index) =>
    insert.run(id, id, 'source', role, JSON.stringify(content), index + 1, meta ? JSON.stringify(meta) : null));
  const file = path.join(root, 'work.txt');
  fs.writeFileSync(file, 'changed');
  const state = { native: [] as Array<[string, string]>, closes: 0, published: [] as string[][], checkpoint: true as boolean | Error,
    onSend: () => {}, onNative: () => {}, onPublish: () => {}, busy: false };
  const handle = {
    id: 'cc-native',
    finalDispatchGuard: true,
    setInteractionResolver() {},
    async commitRewindFiles(user: string, prior: string, _opts?: RewindCommitOptions, beforeDispatch?: () => void) {
      state.onSend();
      if (user && state.checkpoint instanceof Error) throw state.checkpoint;
      beforeDispatch?.();
      const restored = state.checkpoint ? user : '';
      state.native.push([restored, prior]);
      if (restored) fs.writeFileSync(file, 'original');
      state.onNative();
      return undefined;
    },
    async close() { state.closes++; },
  } as unknown as AgentSessionHandle;
  const capabilities = { rewind: { supported: true } } as Capabilities;
  const session = new Session({ id: 'source', agentKind: 'claude-code', workDir: root, handle, capabilities, logger, turnStallMs: 0 });
  cleanup.push(() => session.close());
  let live: Session | undefined = sdk ? session : undefined;
  const maker = { getSession: (id: string) => id === 'source' ? live : undefined };
  const owner = { dataOwnerId: db.owner, ownerGeneration: 1 };
  const commit = bindRewindCommitSource({
    admission: () => lease, getMaker: () => maker, readOwner: () => owner, isDocumentCurrent: () => true,
    holdGeneration: () => 1, async drain() {},
    assertWritable() { if (state.busy) throw Object.assign(new Error('running'), { code: 'SESSION_RUNNING' }); },
    async publish(_, ids, check) {
      check();
      state.onPublish();
      state.published.push([...ids].sort());
    },
    conversation: {
      getSessionMeta: async () => null as never,
      resolveHandoffWindow: async () => 200_000,
      async closeRuntime(target) { assert.equal(target, live); await target.close(); live = undefined; },
      rewound() {},
    },
  });
  const read = <T>(sql: string) => db.raw.prepare(sql).pluck().all() as T[];
  return {
    db, state, session,
    run: async (clientId: string, options: object = { allowFileRestore: false }) => (await commit(['source', clientId, options], {
      owner, caller: 'local', callerDocument: 'doc', signal: new AbortController().signal,
    }, !live) as string[]).slice().sort(),
    live: () => live,
    work: () => fs.readFileSync(file, 'utf8'),
    rewound: () => read<string>('SELECT client_id FROM messages WHERE rewind_at IS NOT NULL ORDER BY client_id'),
    sdk: () => read<string | null>("SELECT sdk_session_id FROM sessions WHERE id = 'source'")[0],
    markers: () => read<string>("SELECT content FROM messages WHERE role = 'context_rebuild' ORDER BY created_at")
      .map(content => JSON.parse(content) as { reason?: string; consumed?: boolean; handoff?: string }),
  };
}

test('claude-code rewind retries a committed receipt and redelivers without re-planning', async t => {
  const f = await claudeFixture(t);
  f.state.onPublish = () => { f.state.onPublish = () => {}; throw new Error('delivery failed'); };
  await assert.rejects(f.run('q1', { allowFileRestore: true }), /delivery failed/);
  assert.deepEqual(f.state.native, [['user-1', 'asst-0']]);
  assert.deepEqual(f.state.published, []);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await f.run('q1', { allowFileRestore: true }), ['a1', 'q1']);
    assert.equal(f.state.native.length, 1);
    assert.deepEqual(f.state.published, [['a1', 'q1']]);
  }
  assert.equal(f.work(), 'original');
});

for (const [name, options, checkpoint] of [
  ['the caller kept the files', { allowFileRestore: false }, true],
  ['the turn has no file checkpoint', { allowFileRestore: true }, false],
] as const) {
  test('claude-code rewinds only the conversation when ' + name, async t => {
    const f = await claudeFixture(t);
    f.state.checkpoint = checkpoint;
    assert.deepEqual(await f.run('q1', options), ['a1', 'q1']);
    assert.deepEqual(f.state.native, [['', 'asst-0']]);
    assert.equal(f.work(), 'changed');
    assert.deepEqual(f.rewound(), ['a1', 'q1']);
    assert.equal(f.live(), f.session);
    assert.equal(f.sdk(), 'cc-native');
    assert.equal(await restartPoint('cc-native'), 'asst-0');
    assert.equal(await restartPoint('cc-forked'), undefined);
  });
}

test('claude-code rewind changes nothing when the engine cannot check the files, and a retry finishes', async t => {
  const f = await claudeFixture(t);
  f.state.checkpoint = new Error('control request failed');
  for (const target of ['q1', 'q0']) {
    await assert.rejects(f.run(target, { allowFileRestore: true }), /control request failed/);
    assert.deepEqual([f.state.native, f.rewound(), f.work(), f.sdk()], [[], [], 'changed', 'cc-native']);
  }
  f.state.checkpoint = true;
  assert.deepEqual(await f.run('q1', { allowFileRestore: true }), ['a1', 'q1']);
  assert.equal(f.work(), 'original');
});

test('claude-code rewinding twice before sending restarts from the earlier point', async t => {
  const f = await claudeFixture(t, [...claudeRows,
    ['q2', 'user', 'third', { uuid: 'user-2', transcriptParentUuid: 'asst-1', sdkSessionId: 'cc-native' }]]);
  await f.run('q2');
  assert.equal(await restartPoint('cc-native'), 'asst-1');
  await f.run('q1');
  assert.equal(await restartPoint('cc-native'), 'asst-0');
  assert.deepEqual(f.state.native, [['', 'asst-1'], ['', 'asst-0']]);
});

test('claude-code rewinding to the first message restarts the native conversation', async t => {
  const f = await claudeFixture(t);
  assert.deepEqual(await f.run('q0'), ['a0', 'a1', 'q0', 'q1']);
  assert.deepEqual(f.state.native, []);
  assert.equal(f.work(), 'changed');
  assert.deepEqual([f.live(), f.state.closes, f.sdk()], [undefined, 1, null]);
  assert.deepEqual(f.markers().map(({ reason, consumed, handoff }) => [reason, consumed, handoff]), [['message-rewind', false, '']]);
});

test('claude-code rewinding to the first message restores its files only when allowed', async t => {
  const f = await claudeFixture(t);
  await f.run('q0', {});
  assert.deepEqual(f.state.native, [['user-0', '']]);
  assert.equal(f.work(), 'original');
  assert.deepEqual([f.live(), f.sdk()], [undefined, null]);
});

for (const role of ['agent_switch', 'context_rebuild']) {
  test('claude-code rewind across ' + role + ' restarts from the kept messages', async t => {
    const f = await claudeFixture(t, [...claudeRows.slice(0, 3), ['s', role, '{}'], claudeRows[3]!]);
    const ids = await f.run('q1');
    assert.ok(ids.includes('q1') && ids.includes('a1') && !ids.includes('q0') && !ids.includes('a0'));
    assert.deepEqual(f.state.native, []);
    assert.deepEqual([f.live(), f.sdk()], [undefined, null]);
    const marker = f.markers().at(-1);
    assert.equal(marker?.reason, 'message-rewind');
    assert.match(marker?.handoff ?? '', /first[\s\S]*one/);
    assert.doesNotMatch(marker?.handoff ?? '', /second/);
  });
}

test('claude-code rewinding to the first message after switching back does not reuse a reply from before the switch', async t => {
  const f = await claudeFixture(t, [...claudeRows.slice(0, 2), ['s1', 'agent_switch', '{}'], ['s2', 'agent_switch', '{}'],
    ['q1', 'user', 'second', { uuid: 'user-1', sdkSessionId: 'cc-native' }], claudeRows[3]!]);
  assert.deepEqual(await f.run('q1'), ['a1', 'q1']);
  assert.deepEqual([f.state.native, f.live(), f.sdk()], [[], undefined, null]);
  assert.match(f.markers().at(-1)?.handoff ?? '', /first[\s\S]*one/);
});

test('claude-code can rewind again before the restarted conversation has a native session', async t => {
  const f = await claudeFixture(t, claudeRows, null);
  assert.deepEqual(await f.run('q1'), ['a1', 'q1']);
  assert.deepEqual(f.state.native, []);
  assert.equal(f.markers().at(-1)?.reason, 'message-rewind');
  assert.deepEqual(await f.run('q0'), ['a0', 'q0']);
  assert.equal(f.state.closes, 0);
});

for (const target of ['q1', 'q0']) {
  test('a failed claude-code rewind to ' + target + ' keeps every message and can be retried', async t => {
    const f = await claudeFixture(t);
    const fail = () => { throw new Error('native failed'); };
    f.state.onNative = fail;
    await assert.rejects(f.run(target, { allowFileRestore: true }), /native failed/);
    assert.deepEqual([f.rewound(), f.state.published, f.sdk(), f.markers()], [[], [], 'cc-native', []]);
    assert.equal(f.live(), undefined);
    assert.equal(await restartPoint('cc-native'), undefined);
  });

  test('a claude-code rewind to ' + target + ' whose history write fails drops the native rewind', async t => {
    const f = await claudeFixture(t);
    f.db.raw.exec("CREATE TRIGGER refuse BEFORE UPDATE OF rewind_at ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await assert.rejects(f.run(target), /disk full/);
    assert.deepEqual([f.rewound(), f.state.published, f.sdk(), f.markers()], [[], [], 'cc-native', []]);
    assert.deepEqual([f.live(), f.state.closes], [undefined, 1]);
  });
}

test('claude-code rewind refuses before touching the engine when the task is busy or its history moved', async t => {
  const f = await claudeFixture(t);
  f.state.busy = true;
  await assert.rejects(f.run('q1'), { code: 'SESSION_RUNNING' });
  f.state.busy = false;
  f.state.onSend = () => {
    f.db.raw.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('q2','q2','source','user','\"late\"',9)").run();
  };
  await assert.rejects(f.run('q1'), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual([f.state.native, f.rewound(), f.live()], [[], [], f.session]);
  await assert.rejects(f.run('q1', { allowFileRestore: false, requireLatestUser: true }), { code: 'REWIND_TARGET_NOT_LATEST' });
});

async function codexOrPiBoundaryFixture(
  t: TestContext,
  agentKind: 'codex' | 'pi',
  boundaryRole: 'agent_switch' | 'context_rebuild',
  opts: {
    withConversation: boolean;
    secondTurn?: boolean;
    priorDepartureSwitch?: Record<string, unknown>;
    unansweredUserBeforeBoundary?: boolean;
    switchContent?: Record<string, unknown>;
    rebuildContent?: Record<string, unknown>;
    replayedAssistantAfterBoundary?: boolean;
    failedReplayAgentMeta?: Record<string, unknown>;
    hiddenTurnAfterBoundary?: 'completed' | 'incomplete' | 'accepted-pi-no-output';
    targetAgentMeta?: Record<string, unknown>;
    targetAssistantAgentMeta?: Record<string, unknown>;
    activeBranchUserEntryIds?: string[];
    activeNativeTurns?: ActiveNativeTurn[];
    sessionTree?: SessionTreeSnapshot;
    sessionTreeError?: Error;
  },
) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `guarded-rewind-${agentKind}-boundary-`)));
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
  db.raw.prepare("UPDATE sessions SET agent_kind = ?, sdk_session_id = 'source-native' WHERE id = 'source'").run(agentKind);
  db.raw.prepare("DELETE FROM messages WHERE session_id = 'source'").run();
  const insert = db.raw.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  insert.run('q0', 'q0', 'source', 'user', JSON.stringify({ text: '前序对话主题' }), 1000, null, null);
  insert.run('a0', 'a0', 'source', 'assistant', JSON.stringify('前序对话答复'), 2000, null, null);
  if (opts.priorDepartureSwitch) {
    insert.run('b0', 'b0', 'source', 'agent_switch', JSON.stringify(opts.priorDepartureSwitch), 2500, null, null);
  }
  if (opts.unansweredUserBeforeBoundary) {
    insert.run(
      'q-src',
      'q-src',
      'source',
      'user',
      JSON.stringify({ text: '带图重发源消息', images: [{ path: '/tmp/shared-recovery.png' }], files: [] }),
      2800,
      null,
      null,
    );
  }
  if (boundaryRole === 'agent_switch') {
    insert.run(
      'b1',
      'b1',
      'source',
      'agent_switch',
      JSON.stringify(
        opts.switchContent ?? {
          fromAgentKind: 'cc',
          toAgentKind: agentKind,
          fromSdkSessionId: 'cc-old',
          handoff: 'old',
          consumed: true,
        },
      ),
      3000,
      null,
      null,
    );
    if (opts.replayedAssistantAfterBoundary) {
      insert.run(
        'a-replay',
        'a-replay',
        'source',
        'assistant',
        JSON.stringify('切换重发后的真实回复'),
        3500,
        null,
        agentKind === 'codex'
          ? JSON.stringify({
              turnCompleted: true,
              nativeForkAnchor: {
                agentKind: 'codex',
                kind: 'turn',
                sdkSessionId: 'source-native',
                id: 'turn-replay-1',
              },
            })
          : null,
      );
    }
    if (opts.hiddenTurnAfterBoundary) {
      insert.run(
        'u-hidden',
        'u-hidden',
        'source',
        'user',
        JSON.stringify({ text: '自动重试图片消息' }),
        3300,
        null,
        JSON.stringify({
          autoResume: true,
          ...(opts.hiddenTurnAfterBoundary === 'accepted-pi-no-output' ? { piEntryId: 'pi-entry-1' } : {}),
        }),
      );
      if (opts.hiddenTurnAfterBoundary === 'completed') {
        insert.run(
          'a-hidden',
          'a-hidden',
          'source',
          'assistant',
          JSON.stringify('自动重试完成回复'),
          3600,
          null,
          agentKind === 'codex'
            ? JSON.stringify({
                turnCompleted: true,
                nativeForkAnchor: {
                  agentKind: 'codex',
                  kind: 'turn',
                  sdkSessionId: 'source-native',
                  id: 'turn-hidden-1',
                },
              })
            : null,
        );
      }
    }
  } else {
    insert.run(
      'b1',
      'b1',
      'source',
      'context_rebuild',
      JSON.stringify(
        opts.rebuildContent ?? { reason: 'model-window-switch', handoff: 'old', consumed: true },
      ),
      3000,
      3000,
      null,
    );
    insert.run(
      'context-rebuild-card:b1',
      'context-rebuild-card:b1',
      'source',
      'assistant',
      '',
      3001,
      null,
      JSON.stringify({ contextRebuild: { reason: 'context-overflow', handoff: 'old' } }),
    );
    if (opts.replayedAssistantAfterBoundary) {
      insert.run(
        'a-replay',
        'a-replay',
        'source',
        'assistant',
        JSON.stringify('溢出重放后的真实回复'),
        3500,
        null,
        agentKind === 'codex'
          ? JSON.stringify({
              turnCompleted: true,
              nativeForkAnchor: {
                agentKind: 'codex',
                kind: 'turn',
                sdkSessionId: 'source-native',
                id: 'turn-replay-1',
              },
            })
          : null,
      );
    } else if (opts.failedReplayAgentMeta) {
      insert.run(
        'a-replay-failed',
        'a-replay-failed',
        'source',
        'assistant',
        JSON.stringify('部分输出后失败'),
        3500,
        null,
        JSON.stringify(opts.failedReplayAgentMeta),
      );
    }
  }
  insert.run(
    'q1',
    'q1',
    'source',
    'user',
    JSON.stringify({ text: '边界后首条消息' }),
    4000,
    null,
    opts.targetAgentMeta ? JSON.stringify(opts.targetAgentMeta) : null,
  );
  insert.run(
    'a1',
    'a1',
    'source',
    'assistant',
    JSON.stringify('边界后首条回复'),
    5000,
    null,
    opts.targetAssistantAgentMeta ? JSON.stringify(opts.targetAssistantAgentMeta) : null,
  );
  if (opts.secondTurn) {
    insert.run('q2', 'q2', 'source', 'user', JSON.stringify({ text: '边界后第二条消息' }), 6000, null, null);
    insert.run('a2', 'a2', 'source', 'assistant', JSON.stringify('边界后第二条回复'), 7000, null, null);
  }
  const nativeCalls: Array<RewindCommitOptions | undefined> = [];
  let closes = 0;
  const handle = {
    id: 'source-native',
    finalDispatchGuard: true,
    setInteractionResolver() {},
    ...(opts.activeBranchUserEntryIds
      ? { async getActiveBranchUserEntryIds() { return opts.activeBranchUserEntryIds!; } }
      : {}),
    ...(opts.activeNativeTurns
      ? { async getActiveNativeTurns() { return opts.activeNativeTurns!; } }
      : {}),
    ...(opts.sessionTree
      ? { async getSessionTree() { return opts.sessionTree!; } }
      : opts.sessionTreeError
        ? { async getSessionTree(): Promise<SessionTreeSnapshot> { throw opts.sessionTreeError; } }
        : {}),
    async commitRewindFiles(_user: string, _prior: string, callOpts?: RewindCommitOptions, beforeDispatch?: () => void) {
      nativeCalls.push(callOpts);
      beforeDispatch?.();
      return { sdkSessionId: 'source-native' };
    },
    async close() { closes += 1; },
  } as unknown as AgentSessionHandle;
  const capabilities = {
    rewind: { supported: true },
    ...(opts.sessionTree || opts.sessionTreeError ? { sessionTree: { supported: true } } : {}),
  } as Capabilities;
  const session = new Session({ id: 'source', agentKind, workDir: root, handle, capabilities, logger, turnStallMs: 0 });
  cleanup.push(() => session.close());
  let live: Session | undefined = session;
  const maker = { getSession: (id: string) => id === 'source' ? live : undefined };
  const owner = { dataOwnerId: db.owner, ownerGeneration: 1 };
  const commit = bindRewindCommitSource({
    admission: () => lease,
    getMaker: () => maker,
    readOwner: () => owner,
    isDocumentCurrent: () => true,
    holdGeneration: () => 1,
    assertWritable() {},
    async drain() {},
    async publish(_, _ids, check) { check(); },
    ...(opts.withConversation
      ? {
          conversation: {
            getSessionMeta: async () => null as never,
            resolveHandoffWindow: async () => 200_000,
            async closeRuntime(target) { assert.equal(target, live); await target.close(); live = undefined; },
            rewound() {},
          },
        }
      : {}),
  });
  const read = <T>(sql: string) => db.raw.prepare(sql).pluck().all() as T[];
  return {
    nativeCalls,
    closes: () => closes,
    live: () => live,
    sdk: () => read<string | null>("SELECT sdk_session_id FROM sessions WHERE id = 'source'")[0],
    markers: () => read<string>("SELECT content FROM messages WHERE role = 'context_rebuild' ORDER BY created_at, rowid")
      .map(content => JSON.parse(content) as { reason?: string; consumed?: boolean; handoff?: string }),
    run: (clientId: string) => commit(['source', clientId, { allowFileRestore: false, requireLatestUser: true }], {
      owner, caller: 'local', callerDocument: 'doc', signal: new AbortController().signal,
    }),
  };
}

for (const agentKind of ['codex', 'pi'] as const) {
  for (const boundaryRole of ['agent_switch', 'context_rebuild'] as const) {
    test(`${agentKind} host rewind rebuilds context for the first user message after ${boundaryRole}`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, boundaryRole, { withConversation: true });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 0);
      assert.equal(f.closes(), 1);
      assert.equal(f.live(), undefined);
      assert.equal(f.sdk(), null);
      const latest = f.markers().at(-1);
      assert.equal(latest?.reason, 'message-rewind');
      assert.equal(latest?.consumed, false);
      assert.match(latest?.handoff ?? '', /前序对话主题[\s\S]*前序对话答复/);
      assert.doesNotMatch(latest?.handoff ?? '', /边界后首条消息/);
    });
  }

  test(`${agentKind} host rewind keeps native rollback for the second user message after agent_switch`, async t => {
    const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', { withConversation: true, secondTurn: true });
    await f.run('q2');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 0);
  });

  test(`${agentKind} host native-only rewind refuses first user message after agent_switch without conversation rebuild`, async t => {
    const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', { withConversation: false });
    await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.sdk(), 'source-native');
  });

  for (const withConversation of [true, false] as const) {
    test(`${agentKind} host rewind keeps native rollback after intact relocation (withConversation=${withConversation})`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
        withConversation,
        switchContent: {
          fromAgentKind: agentKind,
          toAgentKind: agentKind,
          fromSdkSessionId: 'source-native',
          toSdkSessionId: 'source-native',
          resumed: true,
          nativeHistory: 'restored',
          handoff: '[Session location changed]',
          consumed: true,
        },
      });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 0);
    });
  }

  test(`${agentKind} host native-only rewind refuses first user message after fallback relocation`, async t => {
    const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
      withConversation: false,
      switchContent: {
        fromAgentKind: agentKind,
        toAgentKind: agentKind,
        fromSdkSessionId: 'old-native',
        resumed: false,
        nativeHistory: 'fallback',
        handoff: 'fallback summary',
        consumed: true,
      },
    });
    await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.sdk(), 'source-native');
  });

  for (const withConversation of [true, false] as const) {
    test(`${agentKind} host rewind keeps native rollback after successful overflow source replay (withConversation=${withConversation})`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, 'context_rebuild', {
        withConversation,
        rebuildContent: {
          reason: 'context-overflow',
          sourceUserClientId: 'q0',
          handoff: 'overflow summary',
          consumed: true,
        },
        replayedAssistantAfterBoundary: true,
      });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
      if (agentKind === 'codex') {
        assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-replay-1');
      }
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 1);
    });
  }

  test(`${agentKind} host native-only rewind still refuses when overflow source replay has no completed native output`, async t => {
    const f = await codexOrPiBoundaryFixture(t, agentKind, 'context_rebuild', {
      withConversation: false,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      ...(agentKind === 'pi'
        ? { activeBranchUserEntryIds: ['entry-q1'] }
        : { activeNativeTurns: [{ id: 'turn-q1', startedAt: 5 }] }),
    });
    await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.sdk(), 'source-native');
  });

  for (const withConversation of [true, false] as const) {
    test(`${agentKind} host rewind keeps native rollback after completed hidden turn following agent_switch (withConversation=${withConversation})`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
        withConversation,
        hiddenTurnAfterBoundary: 'completed',
      });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
      if (agentKind === 'codex') {
        assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-hidden-1');
      }
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 0);
    });
  }

  test(`${agentKind} host native-only rewind still refuses when hidden turn after agent_switch has no completed output`, async t => {
    const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
      withConversation: false,
      hiddenTurnAfterBoundary: 'incomplete',
      ...(agentKind === 'pi'
        ? { activeBranchUserEntryIds: ['entry-q1'] }
        : { activeNativeTurns: [{ id: 'turn-q1', startedAt: 5 }] }),
    });
    await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.sdk(), 'source-native');
  });
}

for (const withConversation of [true, false] as const) {
  test(`pi host rewind keeps native rollback when an accepted piEntryId hidden turn emitted no output (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'agent_switch', {
      withConversation,
      hiddenTurnAfterBoundary: 'accepted-pi-no-output',
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 0);
  });
}

test('codex host native-only rewind does not treat piEntryId on an outputless hidden turn as a retained native turn', async t => {
  const f = await codexOrPiBoundaryFixture(t, 'codex', 'agent_switch', {
    withConversation: false,
    hiddenTurnAfterBoundary: 'accepted-pi-no-output',
    activeNativeTurns: [{ id: 'turn-q1', startedAt: 5 }],
  });
  await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.nativeCalls.length, 0);
  assert.equal(f.sdk(), 'source-native');
});

for (const agentKind of ['pi', 'codex'] as const) {
  for (const withConversation of [true, false] as const) {
    test(`${agentKind} host rewind keeps native rollback after intact parked session return (withConversation=${withConversation})`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
        withConversation,
        priorDepartureSwitch: {
          fromAgentKind: agentKind,
          toAgentKind: 'cc',
          fromSdkSessionId: 'source-native',
          handoff: 'switch away',
          resumed: false,
          consumed: false,
        },
        switchContent: {
          fromAgentKind: 'cc',
          toAgentKind: agentKind,
          fromSdkSessionId: null,
          handoff: '',
          handoffChars: 0,
          handoffTokens: 0,
          handoffWorkLedgerCount: 0,
          resumed: true,
          consumed: true,
        },
      });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 0);
    });
  }
}

test('pi host native-only rewind refuses first user message after parked return carrying a delta handoff', async t => {
  const f = await codexOrPiBoundaryFixture(t, 'pi', 'agent_switch', {
    withConversation: false,
    priorDepartureSwitch: {
      fromAgentKind: 'pi',
      toAgentKind: 'cc',
      fromSdkSessionId: 'source-native',
      handoff: 'switch away',
      resumed: false,
      consumed: true,
    },
    switchContent: {
      fromAgentKind: 'cc',
      toAgentKind: 'pi',
      fromSdkSessionId: 'cc-1',
      parkedReplayWatermark: { sdkSessionId: 'source-native', createdAt: 2500, rowid: 3 },
      handoff: 'delta from cc',
      handoffChars: 13,
      resumed: true,
      consumed: true,
    },
  });
  await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.nativeCalls.length, 0);
  assert.equal(f.sdk(), 'source-native');
});

const piRetainedSourceTree: SessionTreeSnapshot = {
  leafId: 'pi-entry-a1',
  activePathIds: ['pi-entry-q0-replay', 'pi-entry-empty-error', 'pi-entry-q1', 'pi-entry-a1'],
  roots: [
    {
      id: 'pi-entry-q0-replay',
      parentId: null,
      kind: 'message',
      role: 'user',
      preview: '前序对话主题',
      children: [
        {
          id: 'pi-entry-empty-error',
          parentId: 'pi-entry-q0-replay',
          kind: 'message',
          role: 'assistant',
          preview: '',
          children: [
            {
              id: 'pi-entry-q1',
              parentId: 'pi-entry-empty-error',
              kind: 'message',
              role: 'user',
              preview: '边界后首条消息',
              children: [
                {
                  id: 'pi-entry-a1',
                  parentId: 'pi-entry-q1',
                  kind: 'message',
                  role: 'assistant',
                  preview: '边界后首条回复',
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

for (const withConversation of [true, false] as const) {
  test(`pi host rewind keeps native rollback when an outputless overflow source replay is retained on active branch (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      targetAgentMeta: { piEntryId: 'pi-entry-q1' },
      sessionTree: piRetainedSourceTree,
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });
}

test('pi host native-only rewind refuses when an outputless overflow source replay is absent from active branch', async t => {
  const f = await codexOrPiBoundaryFixture(t, 'pi', 'context_rebuild', {
    withConversation: false,
    rebuildContent: {
      reason: 'context-overflow',
      sourceUserClientId: 'q0',
      handoff: 'overflow summary',
      consumed: true,
    },
    replayedAssistantAfterBoundary: false,
    targetAgentMeta: { piEntryId: 'pi-entry-q1' },
    sessionTree: {
      leafId: 'pi-entry-a1',
      activePathIds: ['pi-entry-q1', 'pi-entry-a1'],
      roots: [
        {
          id: 'pi-entry-q1',
          parentId: null,
          kind: 'message',
          role: 'user',
          preview: '边界后首条消息',
          children: [
            {
              id: 'pi-entry-a1',
              parentId: 'pi-entry-q1',
              kind: 'message',
              role: 'assistant',
              preview: '边界后首条回复',
              children: [],
            },
          ],
        },
      ],
    },
  });
  await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.nativeCalls.length, 0);
  assert.equal(f.sdk(), 'source-native');
});

for (const withConversation of [true, false] as const) {
  test(`pi host rewind keeps native rollback when an unlinked outputless hidden turn after agent_switch is retained on active branch (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'agent_switch', {
      withConversation,
      hiddenTurnAfterBoundary: 'incomplete',
      targetAgentMeta: { piEntryId: 'pi-entry-q1' },
      sessionTree: piRetainedSourceTree,
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 0);
  });
}

test('pi host native-only rewind refuses when an unlinked outputless hidden turn after agent_switch is absent from active branch', async t => {
  const f = await codexOrPiBoundaryFixture(t, 'pi', 'agent_switch', {
    withConversation: false,
    hiddenTurnAfterBoundary: 'incomplete',
    targetAgentMeta: { piEntryId: 'pi-entry-q1' },
    sessionTree: {
      leafId: 'pi-entry-a1',
      activePathIds: ['pi-entry-q1', 'pi-entry-a1'],
      roots: [
        {
          id: 'pi-entry-q1',
          parentId: null,
          kind: 'message',
          role: 'user',
          preview: '边界后首条消息',
          children: [
            {
              id: 'pi-entry-a1',
              parentId: 'pi-entry-q1',
              kind: 'message',
              role: 'assistant',
              preview: '边界后首条回复',
              children: [],
            },
          ],
        },
      ],
    },
  });
  await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.nativeCalls.length, 0);
  assert.equal(f.sdk(), 'source-native');
});

for (const withConversation of [true, false] as const) {
  test(`pi host rewind keeps native rollback when target piEntryId is stale but active branch retains source replay (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      targetAgentMeta: { piEntryId: 'stale-replaced-q1-entry' },
      sessionTree: piRetainedSourceTree,
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`pi host rewind uses bounded active-branch user probe when getSessionTree would fail (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      targetAgentMeta: { piEntryId: 'pi-entry-q1' },
      activeBranchUserEntryIds: ['pi-entry-q0-replay', 'pi-entry-q1'],
      sessionTreeError: new Error('pi get_tree failed: RPC response exceeded 16 MiB and was discarded.'),
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`pi host rewind aborts without closing or rebuilding when active-branch probe fails (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      targetAgentMeta: { piEntryId: 'pi-entry-q1' },
      sessionTreeError: new Error('pi get_tree failed: RPC response exceeded 16 MiB and was discarded.'),
    });
    await assert.rejects(f.run('q1'), { code: 'REWIND_UNSUPPORTED_HISTORY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`pi host rewind aborts without closing or rebuilding when active-branch probe is unsupported (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'pi', 'agent_switch', {
      withConversation,
      hiddenTurnAfterBoundary: 'incomplete',
      targetAgentMeta: { piEntryId: 'pi-entry-q1' },
    });
    await assert.rejects(f.run('q1'), { code: 'REWIND_UNSUPPORTED_HISTORY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 0);
  });

  test(`codex host rewind keeps native rollback when an overflow replay emitted failedSamplingAttempt on the live thread (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'codex', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      failedReplayAgentMeta: {
        failedSamplingAttempt: {
          threadId: 'source-native',
          turnId: 'turn-replay-failed',
          attempt: 1,
          itemId: 'partial-1',
        },
        samplingAttemptPending: false,
        turnCompleted: false,
      },
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-replay-failed');
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`codex host rewind keeps native rollback when an unattributed failed overflow replay is verified retained by live turn probe (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'codex', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      failedReplayAgentMeta: { failedSamplingAttempt: true },
      targetAssistantAgentMeta: {
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          kind: 'turn',
          sdkSessionId: 'source-native',
          id: 'turn-q1',
        },
      },
      activeNativeTurns: [
        { id: 'turn-replay-failed', startedAt: 3 },
        { id: 'turn-q1', startedAt: 4 },
      ],
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
    assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-replay-failed');
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`codex host rewind aborts without closing or rebuilding when an unattributed failed overflow replay cannot be probed (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'codex', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      failedReplayAgentMeta: { failedSamplingAttempt: true },
    });
    await assert.rejects(f.run('q1'), { code: 'REWIND_UNSUPPORTED_HISTORY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`codex host rewind anchors before all native attempts of a retried target turn (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'codex', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      activeNativeTurns: [
        { id: 'turn-replay-failed', startedAt: 3 },
        { id: 'turn-q1-failed', startedAt: 5 },
        { id: 'turn-q1-retry', startedAt: 6 },
      ],
    });
    await f.run('q1');
    assert.equal(f.nativeCalls.length, 1);
    assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 2);
    assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-replay-failed');
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  test(`codex host rewind rejects native-only or rebuilds when overflow source was not accepted and target retried (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'codex', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      activeNativeTurns: [
        { id: 'turn-q1-failed', startedAt: 5 },
        { id: 'turn-q1-retry', startedAt: 6 },
      ],
    });
    if (withConversation) {
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 0);
      assert.equal(f.closes(), 1);
      assert.equal(f.sdk(), null);
      assert.equal(f.markers().length, 2);
    } else {
      await assert.rejects(f.run('q1'), { code: 'UNSUPPORTED_CAPABILITY' });
      assert.equal(f.nativeCalls.length, 0);
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 1);
    }
  });

  test(`codex host rewind aborts without dropping a same-second hidden turn when an older replay anchor also exists (withConversation=${withConversation})`, async t => {
    const f = await codexOrPiBoundaryFixture(t, 'codex', 'context_rebuild', {
      withConversation,
      rebuildContent: {
        reason: 'context-overflow',
        sourceUserClientId: 'q0',
        handoff: 'overflow summary',
        consumed: true,
      },
      replayedAssistantAfterBoundary: false,
      targetAssistantAgentMeta: {
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          kind: 'turn',
          sdkSessionId: 'source-native',
          id: 'turn-q1',
        },
      },
      activeNativeTurns: [
        { id: 'turn-replay', startedAt: 3 },
        { id: 'turn-hidden', startedAt: 4 },
        { id: 'turn-q1', startedAt: 4 },
      ],
    });
    await assert.rejects(f.run('q1'), { code: 'REWIND_UNSUPPORTED_HISTORY' });
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.closes(), 0);
    assert.equal(f.sdk(), 'source-native');
    assert.equal(f.markers().length, 1);
  });

  for (const agentKind of ['codex', 'pi'] as const) {
    test(`${agentKind} host rewind keeps native rollback after completed shared-account switch source replay (withConversation=${withConversation})`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
        withConversation,
        unansweredUserBeforeBoundary: true,
        switchContent: {
          fromAgentKind: agentKind,
          toAgentKind: agentKind,
          fromSdkSessionId: 'old-shared-native',
          resumed: false,
          nativeHistory: 'fallback',
          handoff: 'shared recovery handoff',
          consumed: true,
          attribution: { at: '2026-12-28T00:00:00.000Z', by: 'provider-group', reason: 'unavailable' },
        },
        replayedAssistantAfterBoundary: true,
      });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
      if (agentKind === 'codex') {
        assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-replay-1');
      }
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 0);
    });

    test(`${agentKind} host rewind keeps native rollback when outputless shared-account switch source replay is verified retained (withConversation=${withConversation})`, async t => {
      const f = await codexOrPiBoundaryFixture(t, agentKind, 'agent_switch', {
        withConversation,
        unansweredUserBeforeBoundary: true,
        switchContent: {
          fromAgentKind: agentKind,
          toAgentKind: agentKind,
          fromSdkSessionId: 'old-shared-native',
          resumed: false,
          nativeHistory: 'fallback',
          handoff: 'shared recovery handoff',
          consumed: true,
          attribution: { at: '2026-12-28T00:00:00.000Z', by: 'provider-group', reason: 'unavailable' },
        },
        ...(agentKind === 'codex'
          ? {
              targetAssistantAgentMeta: {
                turnCompleted: true,
                nativeForkAnchor: {
                  agentKind: 'codex',
                  kind: 'turn',
                  sdkSessionId: 'source-native',
                  id: 'turn-q1',
                },
              },
              activeNativeTurns: [
                { id: 'turn-shared-replay', startedAt: 3 },
                { id: 'turn-q1', startedAt: 4 },
              ],
            }
          : {
              activeBranchUserEntryIds: ['pi-entry-shared-replay', 'pi-entry-q1'],
            }),
      });
      await f.run('q1');
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0]?.tailTurnsToDrop, 1);
      if (agentKind === 'codex') {
        assert.equal(f.nativeCalls[0]?.lastTurnId, 'turn-shared-replay');
      }
      assert.equal(f.closes(), 0);
      assert.equal(f.sdk(), 'source-native');
      assert.equal(f.markers().length, 0);
    });
  }
}

test('claude-code rewinds a queued batch only after every message was confirmed', async t => {
  const batch = { queuedBatchHeadClientId: 'q1', origin: { kind: 'session' } };
  const f = await claudeFixture(t, [...claudeRows.slice(0, 2),
    ['q1', 'user', 'second', { ...claudeRows[2]![3], ...batch }], ['q2', 'user', 'third', batch], claudeRows[3]!]);
  await assert.rejects(f.run('q2'), { code: 'REWIND_UNSUPPORTED_HISTORY' });
  assert.deepEqual(f.state.native, []);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await f.run('q2', { allowFileRestore: false, confirmedBatchClientIds: ['q1', 'q2'] }), ['a1', 'q1', 'q2']);
    assert.deepEqual([f.state.native, f.state.published], [[['', 'asst-0']], [['a1', 'q1', 'q2']]]);
  }
});
