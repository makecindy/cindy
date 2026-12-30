import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { Session } from '../../../../../packages/maker-core/src/session.js';
import { createConsoleLogger } from '../../../../../packages/maker-core/src/interfaces/logger.js';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { writeSessionContextWindowBudget } from '../../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { acquireSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { createForkOrchestration } from '../../../../desktop/src/main/maker-orchestration/fork.js';
import { ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { forkRequest, openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { restoredAcp, stripForkNativeFixture } from '../../test-support/session-history-create-fixture.js';
import { createHostAgentHandoffPending } from '../handoff-pending.js';
import { HistoryWriteIsolation, physicalHistoryDirectory } from '../history-write-isolation.js';
import { createTurnExecutor } from '../turn-executor.mjs';
import { openSessionHistoryForkSources } from './sessionHistoryForkSources.js';

const log = createConsoleLogger('history-test');

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'history-leaves-')));
  const empty = async (profile: string) => {
    assert.equal(profile, root);
    assert.deepEqual(fs.readdirSync(profile).filter(name => !name.startsWith('writer-admission.sqlite') && name !== WRITER_ADMISSION_MARKER_FILE), []);
  };
  const lease = await acquireHostAdmission(root, { verifyRetirement: empty, fenceDatabases: empty }, true);
  const f = openForkDatabase(root);
  const isolation = new HistoryWriteIsolation(path.join(root, 'targets.db'));
  const events: unknown[] = [];
  const publish = (event: unknown) => events.push(event);
  const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, log, publish });
  const state = { generation: 0, authorized: true, task: 1, sends: 0, lose: false, live: undefined as Session | undefined };
  const getSession = () => state.live;
  const executor = createTurnExecutor({
    getMaker: () => ({ getSession }), getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => getCurrentDbClientSnapshot()?.client === f.client, hub: { publish },
  });
  const remote = async (): Promise<never> => { throw new Error('Unexpected remote execution'); };
  const branches = createForkOrchestration({
    getMaker: () => ({
      async forkSdkSession() {
        state.sends++;
        await fs.promises.appendFile(path.join(root, 'native'), 'created\n');
        if (state.lose) throw new Error('Native reply lost');
        return { newSdkSessionId: 'child-native', uuidMap: new Map<string, string>() };
      },
    }),
    resolveHandoffWindow: async () => null,
    sharedTask: { authorizeHistory: remote, authorizeExecutor: remote, release: remote, invoke: remote },
  });
  const runtime = { branches, executor, getSession, pendingHandoff, hasPending: () => false };
  const open = () => openSessionHistoryForkSources({
    admission: { profile: root, current: () => lease.admission },
    isolation, runtime: () => runtime, profileHoldGeneration: () => state.generation,
    assertWritable() { lease.admission!.assertCurrent(); },
    assertEmbeddedWriterQuiesced() { assert.equal(f.raw.open, true); },
    captureTaskAuthority(_call, id) {
      assert.ok(['source', 'other'].includes(id));
      const revision = state.task;
      return () => { if (state.task !== revision) throw new Error('Task authority changed'); };
    },
    historyDirectory: () => root, admitTarget: remote, publish, log,
  });
  let api = await open();
  const call = {
    owner: { dataOwnerId: f.owner, ownerGeneration: 1 }, callerDocument: 'doc-1', signal: new AbortController().signal,
    assertCallerAuthorized() { if (!state.authorized) throw new Error('Document retired'); },
  };
  t.after(async () => {
    await api.close();
    await state.live?.close();
    isolation.close();
    await f.close();
    lease.release();
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const children = () => f.raw.prepare("SELECT count(*) FROM sessions WHERE parent_session_id IS NOT NULL").pluck().get();
  const onCommit = (action: () => void) => {
    const tx = f.client.tx.bind(f.client);
    t.mock.method(f.client, 'tx', async (...args: Parameters<typeof tx>) => {
      const result = await tx(...args);
      assert.equal(f.raw.inTransaction, false);
      action();
      return result;
    });
  };
  return {
    ...f, isolation, api, call, state, events, executor, runtime, root, children, lease, onCommit,
    async reopen() { await api.close(); api = await open(); return api; },
    fork: () => api['maker:fork'](call, forkRequest),
    chat: (child: string, parent = 'source') => api['maker:side-chat:v1'](call, parent, child),
    strip: () => api['maker:fork-strip-encrypted'](call, 'source'),
    compact: () => api['maker:compact-session'](call, 'source', 'focus'),
    async acp() {
      f.raw.exec("UPDATE sessions SET agent_kind='acp', sdk_session_id='existing', status='active'");
      const native = await restoredAcp(root);
      native.advertise();
      state.live = new Session({ id: 'source', workDir: root, agentKind: 'acp', handle: native.session,
        capabilities: native.session.capabilities, logger: log });
      return native;
    },
  };
}

test('all three branches refuse custom and unreadable budgets before reservations or native writes', async t => {
  const f = await fixture(t);
  const file = ownerScopedPath('session-context-budget-prefs.json');
  writeSessionContextWindowBudget('source', 64000);
  const receipts = () => fs.readdirSync(ownerScopedPath('fork-requests')).sort();
  const original = receipts();
  for (const bad of [false, true]) {
    if (bad) fs.writeFileSync(file, '{"budgets":');
    const bytes = fs.readFileSync(file);
    const stat = fs.statSync(file, { bigint: true });
    for (const run of [f.fork, () => f.chat(randomUUID()), f.strip]) {
      await assert.rejects(run(), { code: 'PRECONDITION_FAILED', message: bad ? /unreadable/ : /custom context budget/ });
    }
    assert.deepEqual(fs.readFileSync(file), bytes);
    const after = fs.statSync(file, { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs], [stat.ino, stat.mtimeNs]);
    assert.deepEqual(receipts(), original);
    assert.equal(fs.existsSync(ownerScopedPath('side-chat-requests')), false);
    assert.deepEqual([f.state.sends, f.children()], [0, 0]);
  }
});

test('queued branches recheck the physical budget even if it was absent at admission', async t => {
  const f = await fixture(t);
  const release = await acquireSendToSessionLock('source');
  const operation = f.fork();
  try { writeSessionContextWindowBudget('source', 32000); } finally { release(); }
  await assert.rejects(operation, /custom context budget/);
  assert.deepEqual([f.state.sends, f.children()], [0, 0]);
});

for (const cause of ['hold', 'account', 'task', 'document', 'lease', 'instance'] as const) {
  test('queued history refuses ' + cause + ' changes before dispatch', async t => {
    const f = await fixture(t);
    const release = await acquireSendToSessionLock('source');
    const attempts = [f.fork(), f.chat(randomUUID()), f.strip(), f.compact()];
    const rejected = Promise.all(attempts.map(p => assert.rejects(p, {
      hold: /writer changed/, account: /owner changed/, task: /Task authority changed/,
      document: /Document retired/, lease: /HANDOVER_UNVERIFIED/, instance: /original session changed/,
    }[cause])));
    try {
      if (cause === 'hold') f.state.generation++;
      if (cause === 'account') setCurrentDbClient(f.client, 'successor');
      if (cause === 'task') f.state.task++;
      if (cause === 'document') f.state.authorized = false;
      if (cause === 'lease') f.lease.release();
      if (cause === 'instance') await f.acp();
    } finally { release(); }
    await rejected;
    assert.deepEqual([f.state.sends, f.children(), f.events.length], [0, 0, 0]);
    assert.equal(fs.readdirSync(ownerScopedPath('fork-requests')).some(name => name.endsWith('.json')), false);
  });
}

test('fork survives lost delivery and writer reopen without a second child', async t => {
  const f = await fixture(t);
  f.onCommit(() => { f.state.authorized = false; });
  await assert.rejects(f.fork(), /Document retired/);
  assert.equal(f.children(), 1);
  assert.equal(f.isolation.pending(physicalHistoryDirectory(f.root)), undefined);
  f.state.authorized = true;
  const api = await f.reopen();
  const status = { ...forkRequest, action: 'status' as const };
  const reloaded = await api['maker:fork']({ ...f.call, callerDocument: 'doc-2' }, status);
  const receipt = await api['maker:fork'](f.call, status);
  assert.equal(receipt.state, 'complete');
  assert.deepEqual([reloaded.state, reloaded.session?.id], ['complete', receipt.session?.id]);
  assert.equal((await f.fork()).session?.id, receipt.session?.id);
  assert.deepEqual([f.state.sends, f.children()], [1, 1]);
});

test('unknown native outcome stays unknown across reopen without replay', async t => {
  const f = await fixture(t);
  f.state.lose = true;
  await assert.rejects(f.fork(), { code: 'RESULT_UNKNOWN' });
  await f.reopen();
  await assert.rejects(f.fork(), { code: 'RESULT_UNKNOWN' });
  assert.equal(fs.readFileSync(path.join(f.root, 'native'), 'utf8'), 'created\n');
  assert.equal(f.children(), 0);
});

test('two parents contend for one side chat and only its parent can replay the child', async t => {
  const f = await fixture(t);
  for (const table of ['sessions', 'messages']) {
    const columns = (f.raw.pragma('table_info(' + table + ')') as { name: string }[]).map(c => c.name);
    f.raw.exec('INSERT INTO ' + table + ' SELECT ' + columns.map(key =>
      key === 'id' ? (table === 'sessions' ? "'other'" : "id || '-other'") : key === 'session_id' ? "'other'" : '"' + key + '"').join(',') + ' FROM ' + table);
  }
  const id = randomUUID();
  const outcomes = await Promise.allSettled([f.chat(id), f.chat(id, 'other')]);
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
  const parent = f.raw.prepare('SELECT parent_session_id FROM sessions WHERE id=?').pluck().get(id) as string;
  assert.equal((await f.chat(id, parent)).id, id);
  await assert.rejects(f.chat(id, parent === 'source' ? 'other' : 'source'));
  assert.deepEqual([f.state.sends, f.children()], [1, 1]);
});

for (const kind of ['fork', 'chat', 'strip', 'compact'] as const) {
  test('committed ' + kind + ' survives hold generation alone', async t => {
    const f = await fixture(t);
    f.onCommit(() => { f.state.generation++; });
    if (kind === 'strip') {
      const native = await stripForkNativeFixture(f.root, () => {});
      t.after(() => native.close());
      f.raw.exec("UPDATE sessions SET agent_kind='codex'");
      f.runtime.branches = native.branches;
      assert.equal((await f.strip()).parentSessionId, 'source');
      assert.doesNotMatch(fs.readFileSync(native.child, 'utf8'), /fixture-secret/);
      assert.equal(native.sends(), 1);
    } else if (kind === 'compact') {
      f.raw.exec("UPDATE sessions SET agent_kind='acp', sdk_session_id=NULL, status='active'");
      await f.compact();
      assert.equal(f.events.length, 1);
      assert.match(await f.runtime.pendingHandoff.peek('source') ?? '', /focus/);
      await f.compact();
      assert.equal(f.events.length, 1);
    } else if (kind === 'fork') {
      writeSessionContextWindowBudget('unrelated', 48000);
      assert.equal((await f.fork()).state, 'complete');
    } else assert.equal((await f.chat(randomUUID())).parentSessionId, 'source');
    assert.equal(f.state.generation, 1);
    const disk = new Database(path.join(f.root, 'sessions.db'), { readonly: true });
    try {
      const query = kind === 'compact' ? "SELECT count(*) FROM messages WHERE role='context_rebuild'"
        : 'SELECT count(*) FROM sessions WHERE parent_session_id IS NOT NULL';
      assert.equal(disk.prepare(query).pluck().get(), 1);
    } finally { disk.close(); }
  });
}

test('ACP native compaction waits for durable history and sends once on the original transport', async t => {
  const f = await fixture(t);
  const acp = await f.acp();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const writing = f.executor.enqueueDurableWrite('source', 'prior', async () => { entered.resolve(); await gate.promise; });
  await entered.promise;
  const history = f.executor.autoResumeHistory('source');
  const drain = history.drain.bind(history);
  const draining = Promise.withResolvers<void>();
  t.mock.method(history, 'drain', () => { draining.resolve(); return drain(); });
  const request = f.api['maker:compact-session'](f.call, 'source');
  try {
    await Promise.race([draining.promise, request.then(() => assert.fail('Skipped durable writes'))]);
    assert.equal(acp.requests.includes('session/prompt'), false);
  } finally { gate.resolve(); }
  await writing;
  await request;
  assert.equal(acp.requests.filter(method => method === 'session/prompt').length, 1);
  assert.deepEqual(f.events, []);
});

for (const cause of ['account', 'lease'] as const) {
  test('committed side chat refuses delivery after ' + cause + ' change', async t => {
    const f = await fixture(t);
    f.onCommit(() => {
      if (cause === 'lease') f.lease.release();
      else setCurrentDbClient(f.client, 'successor');
    });
    await assert.rejects(f.chat(randomUUID()), cause === 'lease' ? /HANDOVER_UNVERIFIED/ : /owner changed/);
    assert.deepEqual([f.state.sends, f.children()], [1, 1]);
  });
}

test('strip fork rechecks the original writer at native dispatch', async t => {
  const f = await fixture(t);
  const native = await stripForkNativeFixture(f.root, phase => {
    if (phase === 'dispatch') f.state.generation++;
  });
  t.after(() => native.close());
  f.raw.exec("UPDATE sessions SET agent_kind='codex'");
  f.runtime.branches = native.branches;
  await assert.rejects(f.strip(), /writer changed/);
  assert.deepEqual([native.sends(), f.children(), fs.existsSync(native.child)], [0, 0, false]);
});
