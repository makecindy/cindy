import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { WorkerThreadTransport } from '../../../desktop/src/main/localDb/client/WorkerThreadTransport.js';
import { tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { openHostForkRequests } from '../agent/fork-request-recovery.js';
import { HistoryWriteIsolation } from '../agent/history-write-isolation.js';
import { createTurnExecutor } from '../agent/turn-executor.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openForkDatabase, openForkFixture } from '../test-support/fork-receipt-fixture.js';
import { restoredAcp } from '../test-support/session-history-create-fixture.js';

const testDirectories: string[] = [];

function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-history-create-'));
  testDirectories.push(dir);
  return dir;
}

test('A1 ACP delivers once with a current lease and exposes no compact turn after withdrawal', async t => {
  const f = await restoredAcp(directory());
  t.after(() => f.session.close());
  const events: unknown[] = [];
  const collect = (async () => { for await (const event of f.session.events()) events.push(event); })();
  for (const failAt of [1, 2, 0]) {
    let checks = 0;
    const hook = Object.assign(async () => {}, { assertCurrent() {
      if (++checks === failAt) throw new Error('retired writer');
    } });
    const pending = f.session.compactSession(undefined, hook);
    f.advertise();
    const outcome = await pending.catch(error => String(error));
    assert.equal(f.requests.filter(method => method === 'session/prompt').length, failAt ? 0 : 1);
    assert.equal(f.session.isTurnRunning(), false);
    if (failAt) {
      assert.match(String(outcome), /retired writer/);
      assert.ok(!events.some(event => JSON.stringify(event).includes('Compacting')));
    }
  }
  await f.session.close();
  await collect;
});

test('Host compactControl rechecks ACP authority at native dispatch', async t => {
  const root = directory();
  const fixture = openForkDatabase(root);
  fixture.raw.prepare("UPDATE sessions SET agent_kind='acp',status='active',sdk_session_id='existing'").run();
  const acp = await restoredAcp(root);
  acp.advertise();
  const { Session } = await import('../../../../packages/maker-core/src/session.js');
  const { createConsoleLogger } = await import('../../../../packages/maker-core/src/interfaces/logger.js');
  const live = new Session({ id: 'source', workDir: root, agentKind: 'acp', handle: acp.session,
    capabilities: acp.session.capabilities, logger: createConsoleLogger('test') });
  const maker = { getSession: () => live, closeSession: () => live.close() };
  const queue = createInputQueue({ getOwner: getCurrentDbClientSnapshot, getMaker: () => maker,
    readSession: async () => ({ id: 'source', agentKind: 'acp' }),
    hub: { publish() {} },
    pendingHandoff: { readGeneration: () => 0, set: () => true } });
  t.after(async () => {
    try { await queue.dispose(); } finally { await live.close(); await fixture.close(); }
  });
  let current = true;
  const check = () => { if (!current) throw new Error('compact authorization expired'); };
  const admitted = async () => {};
  await assert.rejects(queue.compactControl('source', undefined, admitted, async () => { current = false; }, check),
    /compact authorization expired/);
  assert.equal(acp.requests.includes('session/prompt'), false);
  assert.equal(live.isTurnRunning(), false);
  current = true;
  await queue.compactControl('source', undefined, admitted, admitted, check);
  assert.equal(acp.requests.filter(method => method === 'session/prompt').length, 1);
});

test('original Host admission follows the compact command through the façade to the ACP transport', async t => {
  const { createSessionHistoryCommands } = await import('./session-history-create.js');
  const { Session } = await import('../../../../packages/maker-core/src/session.js');
  const { createConsoleLogger } = await import('../../../../packages/maker-core/src/interfaces/logger.js');
  const root = directory();
  const fixture = await openForkFixture(root);
  t.after(() => fixture.close());
  fixture.raw.prepare("UPDATE sessions SET agent_kind='acp',status='active',sdk_session_id='existing'").run();
  const acp = await restoredAcp(root);
  acp.advertise();
  const logger = createConsoleLogger('test');
  const live = new Session({ id: 'source', workDir: root, agentKind: 'acp', handle: acp.session,
    capabilities: acp.session.capabilities, logger });
  t.after(() => live.close());
  let active: typeof live | undefined = live;
  let projections = 0;
  let handoffs = 0;
  let retire = true;
  let armed = false;
  let current = true;
  const unexpected = async (): Promise<never> => { throw new Error('unexpected fixture operation'); };
  const profile = fs.realpathSync.native(root);
  const commands = createSessionHistoryCommands({ profile, ownerDatabase: () => fixture.raw, receipts: fixture.requests, forkExecution: () => fixture.ports,
    branches: { createSideChat: unexpected, forkSessionStripEncrypted: unexpected }, enqueue: (_, run) => run(), drain: async () => {},
    publish: () => { projections++; }, pendingHandoff: { readGeneration: () => 0, set: () => { handoffs++; return true; } },
    runtime: () => ({ session: () => active, hasPending: () => false, binding: () => active,
      restore: unexpected, close: unexpected, beforeMutation: async () => {}, log: logger,
      beforeDispatch: async () => { armed = retire; } }),
  });
  const request = { lease: { profile, assertCurrent() { if (!current) throw new Error('original lease retired'); } },
    assertOwner() {}, assertReply() {}, assertHistoryWriter() {
      if (armed) { armed = false; queueMicrotask(() => { current = false; }); }
    } };
  await assert.rejects(commands.compact('source', undefined, request), /original lease retired/);
  assert.equal(acp.requests.includes('session/prompt'), false);
  assert.equal(live.isTurnRunning(), false);
  assert.equal(fixture.raw.prepare("SELECT COUNT(*) FROM messages WHERE role='context_rebuild'").pluck().get(), 0);
  retire = false;
  current = true;
  await commands.compact('source', undefined, request);
  assert.equal(acp.requests.filter(method => method === 'session/prompt').length, 1);
  const { forkRequest } = await import('../test-support/fork-receipt-fixture.js');
  const budget = await import('../../../desktop/src/main/maker-host/session-context-budget-store.js');
  fixture.raw.prepare("UPDATE sessions SET agent_kind='pi',sdk_session_id='source-native' WHERE id='source'").run();
  budget.writeSessionContextWindowBudget('source', 64000);
  current = false;
  await assert.rejects(commands.fork(forkRequest, request), /original lease retired/);
  assert.equal(fs.existsSync(fixture.calls), false);
  current = true;
  const forked = await commands.fork(forkRequest, request);
  assert.equal(forked.state, 'complete');
  assert.ok(forked.session);
  assert.equal(budget.readSessionContextWindowBudget(forked.session.id), 64000);
  const replay = await commands.fork(forkRequest, request);
  assert.equal(replay.state, 'complete');
  assert.equal(replay.session?.id, forked.session.id);
  assert.equal(fs.readFileSync(fixture.calls, 'utf8'), 'native\n');
  active = undefined;
  fixture.raw.prepare("UPDATE sessions SET agent_kind='acp',sdk_session_id=NULL WHERE id='source'").run();
  const rejectCommittedReply = { ...request, assertReply() {
    if (!fixture.raw.inTransaction && fixture.raw.prepare("SELECT 1 FROM messages WHERE role='context_rebuild'").pluck().get()) {
      throw new Error('reply superseded');
    }
  } };
  await assert.rejects(commands.compact('source', undefined, rejectCommittedReply), /reply superseded/);
  assert.equal(projections, 0);
  assert.equal(handoffs, 1);
  await commands.compact('source', undefined, request);
  assert.equal(handoffs, 1);
  const marker = fixture.raw.prepare("SELECT MAX(created_at) FROM messages").pluck().get() as number;
  const audioData = 'UklGRgAAAABXQVZF';
  fixture.raw.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES (?,?,?,?,?,?)")
    .run('audio-tr', 'audio-tr', 'source', 'tool_result', JSON.stringify({
      fullText: JSON.stringify({
        content: [
          { type: 'text', text: 'receipt 42' },
          { type: 'audio', mimeType: 'audio/wav', transcript: 'spoken receipt', data: audioData },
        ],
      }, null, 2),
    }), marker + 1);
  fixture.raw.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES (?,?,?,?,?,?)")
    .run('later', 'later', 'source', 'user', JSON.stringify('next question'), marker + 2);
  await commands.compact('source', undefined, request);
  assert.equal(handoffs, 2);
  assert.equal(projections, 1);
  const latestRebuild = fixture.raw.prepare(
    "SELECT content FROM messages WHERE session_id='source' AND role='context_rebuild' ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).pluck().get() as string;
  const rebuildPayload = JSON.parse(latestRebuild) as { handoff: string };
  assert.equal(rebuildPayload.handoff.includes(audioData), false);
  assert.equal(rebuildPayload.handoff.includes('[audio omitted]'), true);
  assert.equal(rebuildPayload.handoff.includes('spoken receipt'), true);
  assert.equal(rebuildPayload.handoff.includes('receipt 42'), true);
});

test('concurrent fork budget inheritance and rollback preserve other children', async t => {
  const fixture = openForkDatabase(directory());
  t.after(() => fixture.close());
  const budgets = await import('../../../desktop/src/main/maker-host/session-context-budget-store.js');
  budgets.writeSessionContextWindowBudget('source', 64_000);
  const check = () => {};
  const [rollback, retained] = await Promise.all([
    budgets.inheritForkBudget('source', 'first-child', check),
    budgets.inheritForkBudget('source', 'second-child', check),
  ]);
  assert.ok(rollback && retained);
  assert.equal(budgets.readSessionContextWindowBudget('first-child'), 64_000);
  budgets.writeSessionContextWindowBudget('unrelated', 32_000);
  await rollback();
  assert.equal(budgets.readSessionContextWindowBudget('first-child'), null);
  assert.equal(budgets.readSessionContextWindowBudget('second-child'), 64_000);
  assert.equal(budgets.readSessionContextWindowBudget('unrelated'), 32_000);
});

for (const inline of [false, true]) {
  test('A2 concurrent manual handoffs leave a single visible marker, inline=' + inline, async t => {
    const root = directory();
    const f = openForkDatabase(root);
    t.after(() => f.close());
    f.raw.prepare("UPDATE sessions SET agent_kind='acp', sdk_session_id=NULL, status='active'").run();
    assert.equal(f.raw.pragma('journal_mode = WAL', { simple: true }), 'wal');
    const dbPath = path.join(root, 'sessions.db');
    const second = new Database(dbPath);
    t.after(() => second.close());
    const workers = inline ? [0, 1].map(() => new WorkerThreadTransport({ useInlineWorker: true, dbPath, drizzleDir: root })) : [];
    t.after(async () => { for (const worker of workers) await worker.close(); });
    const request = (index: number, marker: string) => {
      const args = { name: 'context.rebuild', args: { sessionId: 'source', markerId: marker, markerClientId: marker,
        markerCreatedAt: 10, updatedAt: 10, expectedClearedAt: null, manualAcp: { sdkSessionId: null },
        markerContent: JSON.stringify({ handoff: 'resume', consumed: false }) } };
      return inline ? workers[index]!.send('tx', args) : tx(index ? second : f.raw, args);
    };
    if (inline) {
      const guarded = { name: 'context.rebuild', args: { sessionId: 'source', markerId: 'retired', markerClientId: 'retired',
        markerCreatedAt: 10, updatedAt: 10, expectedClearedAt: null, manualAcp: { sdkSessionId: null },
        markerContent: JSON.stringify({ handoff: 'resume', consumed: false }) } };
      let checks = 0;
      await assert.rejects(workers[0]!.send('tx', guarded, undefined, () => {
        if (++checks === 3) throw new Error('retired worker writer');
      }), /transaction expired/);
      assert.equal(checks, 3);
      assert.equal(f.raw.prepare("SELECT count(*) FROM messages WHERE role='context_rebuild'").pluck().get(), 0);
    }
    await Promise.all([request(0, 'one'), request(1, 'two')]);
    const count = () => f.raw.prepare("SELECT count(*) FROM messages WHERE role='context_rebuild'").pluck().get();
    assert.equal(count(), 1);
    f.raw.prepare("INSERT INTO messages(id,client_id,session_id,role,created_at) VALUES ('new','new','source','user',20)").run();
    await request(1, 'three');
    assert.equal(count(), 2);
  });
}

test('A3 a cold compact cleanup leaves a replacement live object and its binding intact', async () => {
  const original = { id: 'cold', hasStartedClosing: () => true };
  let live = { id: 'cold' };
  const closed: object[] = [];
  const detached: string[] = [];
  const executor = createTurnExecutor({ getMaker: () => ({
    getSession: () => live,
    closeSession: async () => { closed.push(live); },
    closeSessionIfCurrent: async (target: object) => { if (target === live) closed.push(target); return 'closed'; },
  }), interactions: { detach: (id: string) => detached.push(id) } });
  await Reflect.apply(executor.closeRuntime, executor, ['cold', original]);
  assert.deepEqual(closed, []);
  assert.deepEqual(detached, []);
  live = original;
  await Reflect.apply(executor.closeRuntime, executor, ['cold', original]);
  assert.deepEqual(closed, [original]);
  assert.deepEqual(detached, ['cold']);
});

test('A4 fork reservation retains the owner directory admitted before writer arbitration', async t => {
  const root = directory();
  const ownerDirectory = path.join(root, 'owner');
  fs.mkdirSync(ownerDirectory);
  const isolation = new HistoryWriteIsolation(path.join(root, 'history.db'));
  t.after(() => isolation.close());
  let changed = false;
  const operation = openHostForkRequests({ owner: 'fixture', profileRoot: root, ownerDirectory, isolation, assertOwner() {},
    assertEmbeddedWriterQuiesced() {
      if (changed) return;
      changed = true;
      fs.renameSync(ownerDirectory, path.join(root, 'retired'));
      fs.mkdirSync(ownerDirectory);
    } });
  const result = await operation.catch(() => null);
  if (result) await result.close();
  assert.deepEqual(fs.readdirSync(ownerDirectory), []);
  assert.equal(result, null);
});

test('A5 two independent parents contend for one side chat before native creation', { timeout: 120000 }, async t => {
  const root = directory();
  const db = openForkDatabase(root);
  t.after(() => db.close());
  const clone = (table: string, replaced: Record<string, string>) => {
    const columns = (db.raw.pragma('table_info(' + table + ')') as { name: string }[]).map(col => col.name);
    db.raw.exec('INSERT INTO ' + table + ' SELECT ' + columns.map(col => replaced[col] ?? '"' + col + '"').join(',') + ' FROM ' + table);
  };
  clone('sessions', { id: "'other'" });
  clone('messages', { id: "id || '-other'", session_id: "'other'" });
  function start(source: string, mode = 'authenticated') {
    const child = fork(fileURLToPath(new URL('../test-support/session-history-create-fixture.ts', import.meta.url)),
      ['create-side-chat-fixture', root, source, mode], { execArgv: process.execArgv.filter(arg => !arg.startsWith('--test')), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    function receive() {
      return Promise.race([once(child, 'message').then(([value]) => value), exited.then(() => { throw new Error('Missing side chat result'); })]);
    }
    return { child, receive };
  }
  const first = start('source');
  const firstResult = await first.receive();
  assert.equal(firstResult.native, true);
  assert.equal(firstResult.claim.owner, db.owner);
  assert.equal(path.relative(fs.realpathSync.native(root), firstResult.claim.file).split(path.sep)[0], 'owners');
  const second = start('other');
  const result = await second.receive();
  const calls = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['source']);
  assert.match(result.error, /creation request/);
  assert.deepEqual(result.claim, firstResult.claim);
  const signedOut = start('other', 'signed-out');
  const refused = await signedOut.receive();
  assert.deepEqual(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n'), ['source']);
  assert.match(refused.error, /owner/);
  assert.equal(refused.claim, null);
  assert.equal(fs.existsSync(path.join(root, 'cindy-no-session')), false);
  const done = first.receive();
  first.child.send('continue');
  assert.equal((await done).parent, 'source');
  assert.deepEqual(db.raw.prepare("SELECT parent_session_id, forked_at_message_id FROM sessions WHERE source='side-chat'").raw().all(),
    [['source', 'reply']]);
});

after(() => {
  const started = performance.now();
  for (const root of testDirectories) fs.rmSync(root, { recursive: true, force: true });
  const elapsed = performance.now() - started;
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const stamp = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  assert.ok(stamp);
  assert.ok(stamp.first.some(delay => delay > 0), 'real filesystem operations must incur a delay');
  assert.ok(elapsed >= Number(process.env.CINDY_TEST_SLOW_FS_MIN_MS ?? 0) * testDirectories.length);
  console.log('observed-fs-delays-ms', JSON.stringify(stamp.first), 'cleanup-elapsed-ms', elapsed);
});

for (const [scenario, expected] of [
  ['initial', { scheduled: true, rejected: true, files: 0 }],
  ['temporary', { scheduled: true, rejected: true, files: 0 }],
  ['after-claim', { rejected: true, sends: 0, budget: null, broadcasts: 0 }],
  ['before-broadcast', { rejected: true, sends: 1, budget: 64000, broadcasts: 0 }],
  ['current', { rejected: false, sends: 1, budget: 64000, broadcasts: 1 }],
] as const) {
  test('Desktop fork boundary: ' + scenario, { timeout: 120000 }, async t => {
    const child = fork(fileURLToPath(new URL('../test-support/session-history-create-fixture.ts', import.meta.url)),
      ['desktop-fork-boundary', directory(), scenario], { execArgv: process.execArgv.filter(arg => !arg.startsWith('--test')), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    });
    const result = await Promise.race([once(child, 'message').then(([value]) => value), exit.then(() => { throw new Error('Missing Desktop fork result'); })]);
    assert.deepEqual(result, expected);
  });
}

for (const mode of ['current', 'dispatch', 'created', 'staging', 'publish', 'commit', 'owner-commit', 'admission-change', 'replacement', 'unknown', 'reply'] as const) {
  test('strip fork through local Codex and SQLite: ' + mode, async t => {
    const { createSessionHistoryCommands } = await import('./session-history-create.js');
    const { stripForkNativeFixture } = await import('../test-support/session-history-create-fixture.js');
    const root = directory();
    const f = await openForkFixture(root);
    t.after(() => f.close());
    f.raw.exec("UPDATE sessions SET agent_kind='codex'");
    let valid = true;
    const native = await stripForkNativeFixture(root, at => {
      if (at === mode || (mode === 'staging' && at === 'closed')) valid = false;
    });
    t.after(() => native.close());
    const count = () => Number(f.raw.prepare("SELECT count(*) FROM sessions WHERE parent_session_id='source'").pluck().get());
    if (mode === 'owner-commit') {
      f.raw.function('switch_owner', () => { setCurrentDbClient(f.ports.db, 'another-owner'); return 0; });
      f.raw.exec('CREATE TEMP TRIGGER switch_after_child AFTER INSERT ON sessions BEGIN SELECT switch_owner(); END;');
    }
    const assertWriter = () => {
      if (mode === 'admission-change' && f.raw.inTransaction && count() === 1) setCurrentDbClient(f.ports.db, 'another-owner');
      if (mode === 'publish' && fs.readdirSync(native.dir).some(name => name.endsWith('.tmp'))) valid = false;
      if ((mode === 'commit' || mode === 'replacement') && f.raw.inTransaction && count() === 1) {
        valid = false;
        if (mode === 'replacement') {
          fs.renameSync(native.child, native.child + '.original');
          fs.writeFileSync(native.child, 'successor');
        }
      }
      if (!valid) throw new Error('test lease retired');
    };
    const client = f.ports.db;
    if (mode === 'unknown') {
      const transaction = client.tx.bind(client);
      t.mock.method(client, 'tx', async (...args: Parameters<typeof client.tx>) => {
        await transaction(...args);
        throw Object.assign(new Error('reply lost'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
      });
    }
    const unexpected = (): never => { throw new Error('Unexpected Host operation'); };
    const commands = createSessionHistoryCommands({
      profile: fs.realpathSync.native(root), ownerDatabase: () => f.raw, branches: native.branches,
      receipts: f.requests, forkExecution: unexpected, drain: unexpected, runtime: unexpected, publish: unexpected,
      pendingHandoff: { readGeneration: unexpected, set: unexpected },
      async enqueue(id, run) {
        assert.equal(id, 'source');
        const result = await run();
        if (mode === 'reply') setCurrentDbClient(client, 'another-owner');
        return result;
      },
    });
    const request = { lease: { profile: fs.realpathSync.native(root), assertCurrent: assertWriter },
      assertReply() {}, assertOwner() {}, assertHistoryWriter() {} };
    const opening = t.mock.method(fs, 'openSync');
    syncBuiltinESMExports();
    t.after(() => { opening.mock.restore(); syncBuiltinESMExports(); });
    const run = commands.forkStripEncrypted('source', request);
    if (mode === 'current' || mode === 'unknown') {
      const result = await run;
      assert.equal(result.parentSessionId, 'source');
    } else await assert.rejects(run, mode === 'reply' || mode === 'owner-commit' || mode === 'admission-change' ? /owner changed/ : /test lease retired/);
    const committed = mode === 'current' || mode === 'unknown' || mode === 'reply';
    assert.equal(native.sends(), mode === 'dispatch' ? 0 : 1);
    assert.equal(count(), committed ? 1 : 0);
    assert.equal(f.raw.prepare("SELECT count(*) FROM messages WHERE session_id <> 'source'").pluck().get(), committed ? 2 : 0);
    assert.equal(fs.readFileSync(native.source, 'utf8').includes('fixture-secret'), true);
    assert.deepEqual(fs.readdirSync(native.dir).filter(p => p.endsWith('.tmp')), []);
    if (mode === 'staging' || mode === 'current') {
      const opens = opening.mock.calls.filter(call => String(call.arguments[0]).endsWith('.tmp') && call.arguments[1] === 'wx');
      assert.equal(opens.length, mode === 'staging' ? 0 : 1);
    }
    if (mode === 'replacement') assert.equal(fs.readFileSync(native.child, 'utf8'), 'successor');
    else if (committed) {
      const text = fs.readFileSync(native.child, 'utf8');
      assert.match(text, /question/);
      assert.doesNotMatch(text, /fixture-secret/);
    } else assert.equal(fs.existsSync(native.child), false);
  });
}

test('strip fork maps source errors before sending native work', async t => {
  const { createSessionHistoryCommands } = await import('./session-history-create.js');
  const { stripForkNativeFixture } = await import('../test-support/session-history-create-fixture.js');
  const root = directory();
  const f = await openForkFixture(root);
  t.after(() => f.close());
  const native = await stripForkNativeFixture(root, phase => {
    if (phase === 'dispatch') throw new Error('Codex unavailable');
  });
  t.after(() => native.close());
  const unexpected = (): never => { throw new Error('Unexpected Host operation'); };
  const profile = fs.realpathSync.native(root);
  const commands = createSessionHistoryCommands({ profile, ownerDatabase: () => f.raw, branches: native.branches,
    receipts: f.requests, forkExecution: unexpected, drain: unexpected, runtime: unexpected, publish: unexpected,
    pendingHandoff: { readGeneration: unexpected, set: unexpected }, enqueue: (_, run) => run() });
  const request = { lease: { profile, assertCurrent() {} }, assertOwner() {}, assertReply() {}, assertHistoryWriter() {} };
  for (const [id, kind, remote, sdk, code] of [
    ['missing', 'codex', null, 'source-native', 'NOT_FOUND'],
    ['source', 'pi', null, 'source-native', 'INVALID_PARAMS'],
    ['source', 'codex', 'remote', 'source-native', 'INVALID_PARAMS'],
    ['source', 'codex', null, null, 'SOURCE_NEVER_RAN'],
  ] as const) {
    f.raw.prepare('UPDATE sessions SET agent_kind=?, remote_host_id=?, sdk_session_id=?').run(kind, remote, sdk);
    await assert.rejects(commands.forkStripEncrypted(id, request), { code });
  }
  f.raw.exec("UPDATE sessions SET sdk_session_id='source-native'; UPDATE messages SET role='agent_switch' WHERE id='q'");
  await assert.rejects(commands.forkStripEncrypted('source', request), { code: 'FORK_UNSUPPORTED_HISTORY' });
  f.raw.exec("UPDATE messages SET role='user' WHERE id='q'");
  await assert.rejects(commands.forkStripEncrypted('source', request), { code: 'CODEX_FORK_STATE_UNAVAILABLE' });
  assert.equal(native.sends(), 0);
});
