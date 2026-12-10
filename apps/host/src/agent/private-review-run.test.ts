import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getCleanBackupPath, tryRestoreWithFallback } from '../../../desktop/src/main/localDb/backup.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import type { ReviewRunStep } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewRunTransition.js';
import type { ReviewStartReceipt } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';

const worker = fileURLToPath(new URL('../test-support/private-review-process.ts', import.meta.url));
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-review-'));
  const stopChildren: Array<() => Promise<void>> = [];
  const databases: Database.Database[] = [];
  t.after(async () => {
    for (const stop of stopChildren.reverse()) await stop();
    for (const db of databases.reverse()) {
      if (db.open) db.close();
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function actor(kind: string, run = kind, pause = '') {
    const child = fork(worker, [dir, kind, 'source', run, pause], { execArgv: process.execArgv.filter(s => !s.startsWith('--test')) });
    const exit = once(child, 'exit');
    stopChildren.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
    });
    const messages = on(child, 'message', { close: ['disconnect'] });
    return { child, exit, async next() {
      const data = await messages.next();
      assert.ok(!data.done, 'participant exited before the next receipt');
      return data.value[0];
    } };
  }

  function openDb(file: string) {
    const db = new Database(file);
    databases.push(db);
    return db;
  }
  return { dir, actor, openDb };
}

async function source(t: TestContext) {
  const resources = fixture(t);
  const seed = resources.actor('seed');
  const { file } = await seed.next();
  await seed.exit;
  async function recover(run: string) {
    const participant = resources.actor('recover', run);
    const observed = await participant.next();
    await participant.exit;
    return observed;
  }
  return { dir: resources.dir, actor: resources.actor, openDb: () => resources.openDb(file), file: file as string, recover };
}
const rows = (db: Database.Database, sql: string) => db.prepare(sql).pluck().all();
const invocations = (dir: string) => fs.existsSync(path.join(dir, 'received')) ? fs.readFileSync(path.join(dir,'received'),'utf8').trim().split('\n') : [];

for (const winner of ['host','desktop']) test('the ' + winner + ' process wins the shared source once', async t => {
  const { dir, actor, openDb } = await source(t);
  const db = openDb();
  const win = actor(winner, winner, 'card-created');
  assert.deepEqual(await win.next(), { paused: 'card-created' });
  const lease = rows(db, "SELECT content FROM messages WHERE client_id='review:source-lease:v1'");
  assert.equal(lease.length, 1);
  const lost = actor(winner === 'host' ? 'desktop' : 'host');
  assert.match((await lost.next()).error, /review in progress/i);
  await lost.exit;
  assert.deepEqual(rows(db, "SELECT content FROM messages WHERE client_id='review:source-lease:v1'"), lease);
  win.child.send('continue');
  assert.deepEqual(await win.next(), { done: winner });
  await win.exit;
  assert.deepEqual(rows(db, "SELECT id FROM sessions WHERE source='review'"), ['child-' + winner]);
  assert.deepEqual(rows(db, "SELECT client_id FROM messages WHERE client_id LIKE 'review-prompt:%'"), ['review-prompt:' + winner]);
  assert.deepEqual(rows(db, "SELECT content FROM messages WHERE session_id='source'"), ['Finding in the fixture']);
  assert.deepEqual(invocations(dir), [winner + ' prompt']);
  assert.deepEqual(db.prepare("SELECT title, fast_mode FROM sessions WHERE source='review'").get(), { title: 'Named review', fast_mode: 1 });
  if (winner === 'host') {
    const meta = db.prepare("SELECT agent_meta FROM messages WHERE client_id='review-prompt:host'").pluck().get() as string;
    assert.equal(JSON.parse(meta).origin.senderMessageClientId, 'host-review-card:host');
    assert.equal(db.prepare("SELECT COUNT(*) FROM messages WHERE client_id >= 'review:' AND client_id < 'review;'").pluck().get(), 0);
  }
});

test('ordinary review results survive database restore without enqueuing any follow-up', async t => {
  const { dir, file, actor, openDb } = await source(t);
  for (const prior of [false,true]) {
    let db = openDb();
    const run = prior ? 'queued' : 'idle';
    if (prior) db.prepare("INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES ('source',?,1)")
      .run(JSON.stringify([{ clientId: 'old', text: 'old' }]));
    const initial = rows(db, 'SELECT payload FROM agent_input_queue_snapshots');
    db.close();
    const live = actor('host', run);
    assert.deepEqual(await live.next(), { done: run });
    await live.exit;
    db = openDb();
    assert.deepEqual(rows(db, 'SELECT payload FROM agent_input_queue_snapshots'), initial);
    await db.backup(getCleanBackupPath(file));
    db.close();
    assert.equal(tryRestoreWithFallback(file)?.source, 'clean');
    const before = invocations(dir);
    for (let i=0;i<2;i++) {
      const recover = actor('recover', run);
      assert.deepEqual(await recover.next(), { phase: 'completed', token: null });
      await recover.exit;
    }
    db = openDb();
    assert.deepEqual(rows(db, 'SELECT payload FROM agent_input_queue_snapshots'), initial);
    assert.deepEqual(db.prepare('SELECT content FROM messages WHERE client_id=?').pluck().get('host-review-card:' + run), 'Finding in the fixture');
    assert.deepEqual(invocations(dir), before);
    const observe = actor('observe', run);
    assert.deepEqual(await observe.next(), { phase: 'completed' });
    await observe.exit;
    assert.deepEqual(invocations(dir), before);
    db.close();
  }
});

test('only the original Desktop process and owner lifetime can consume a confirmed transfer', async t => {
  const { actor } = fixture(t);
  const grant = actor('grant');
  const { ready } = await grant.next();
  const invoke = async (op: string, args = {}) => { grant.child.send({ op, ...args }); return (await grant.next()).granted; };
  assert.equal(await invoke('use', { child: 'other' }), false);
  assert.equal(await invoke('use', { original: { ...ready, database: 'other' } }), false);
  grant.child.send({ op: 'use' }); grant.child.send({ op: 'use' });
  assert.deepEqual([(await grant.next()).granted,(await grant.next()).granted], [true,false]);
  grant.child.kill('SIGKILL'); await grant.exit;
  for (const op of ['switch','roundtrip','forget','retire']) {
    const next = actor('grant');
    await next.next();
    next.child.send({ op: 'use', original: ready }); assert.equal((await next.next()).granted, false);
    next.child.send({ op }); await next.next();
    next.child.send({ op: 'use' }); assert.equal((await next.next()).granted, false);
    next.child.kill('SIGKILL'); await next.exit;
  }
});

for (const disposition of ['rewound', 'deleted'] as const) test(disposition + ' cards reject forward transitions and settle only the original lease', async t => {
  const { actor, openDb, recover } = await source(t);
  const db = openDb();
  const lease = () => rows(db, "SELECT content FROM messages WHERE client_id='review:source-lease:v1'");
  db.loadExtension(hostRuntimeLayout().sqliteVecPath);
  for (const ending of ['finish', 'interrupt', 'recover', 'failed-empty'] as const) {
    const live = actor('host', ending, 'inserted');
    assert.deepEqual(await live.next(), { paused: 'inserted' });
    const key = { sourceSessionId: 'source', operationId: ending, ownerScope: 'review-test' };
    const read = () => tx(db, { name: 'reviewStart.receipt', args: { ...key, action: 'read' } }) as ReviewStartReceipt;
    const step = (command: ReviewRunStep) => {
      const { revision, originalToken } = read();
      return tx(db, { name: 'reviewStart.receipt', args: { ...key, action: 'transition', revision, token: originalToken, command } });
    };
    const { cardId, originalToken } = read();
    const cardRow = () => db.prepare('SELECT * FROM messages WHERE session_id=? AND client_id=?').get(key.sourceSessionId, cardId) as
      { role: string; rewind_at: number | null; content: string; agent_meta: string | null };
    const hideCard = () => {
      if (disposition === 'rewound') {
        db.prepare('UPDATE messages SET rewind_at=? WHERE session_id=? AND client_id=?').run(123, key.sourceSessionId, cardId);
      } else {
        tx(db, { name: 'message.delete', args: {
          sessionId: key.sourceSessionId, clientIds: [cardId], updatedAt: 123,
          contextMarker: { id: 'marker-' + ending, clientId: 'marker-' + ending, content: '{}', createdAt: 123 },
        } });
        assert.equal(cardRow().role, 'message_tombstone');
      }
    };
    assert.deepEqual(lease(), [originalToken]);
    if (disposition === 'deleted' && ending === 'interrupt') {
      const before = read();
      db.exec('SAVEPOINT mismatched_card');
      db.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.reviewRun.runId','other') WHERE client_id=?").run(cardId);
      for (const rejected of ['interrupt', 'recover'] as const) {
        assert.equal(step({ step: rejected, completedAt: Date.now() }), null);
        assert.deepEqual(read(), before);
        assert.deepEqual(lease(), [originalToken]);
      }
      db.exec('ROLLBACK TO mismatched_card; RELEASE mismatched_card');
    }
    for (const command of [{ step: 'link' }, { step: 'accept', prompt: 'fixture', basis: { version: 1 } }, { step: 'dispatch' }] as const) {
      const before = read();
      db.exec('SAVEPOINT hidden_card');
      hideCard();
      assert.equal(step(command), null);
      assert.deepEqual(read(), before);
      db.exec('ROLLBACK TO hidden_card; RELEASE hidden_card');
      assert.ok(step(command));
    }
    hideCard();
    const hidden = cardRow();
    if (ending === 'recover') {
      live.child.kill('SIGKILL');
      await live.exit;
      assert.deepEqual(await recover(ending), { phase: 'interrupted', token: null });
    } else {
      const completedAt = Date.now();
      if (ending === 'interrupt') assert.ok(step({ step: 'interrupt', completedAt }));
      else if (ending === 'finish') assert.ok(step({ step: 'finish', status: 'completed', result: 'hidden finding', completedAt }));
      else {
        assert.ok(step({ step: 'finish', status: 'failed', result: '', completedAt }));
        assert.deepEqual(lease(), [originalToken]);
        assert.ok(step({ step: 'release' }));
      }
      assert.equal(read().phase, 'failed');
      live.child.kill('SIGKILL');
      await live.exit;
    }
    assert.equal(read().holderToken, null);
    assert.deepEqual(lease(), []);
    if (disposition === 'deleted') assert.deepEqual(cardRow(), hidden);
    else {
      const settled = cardRow();
      assert.equal(settled.rewind_at, 123);
      assert.equal(settled.content, '');
      assert.equal(JSON.parse(settled.agent_meta!).reviewRun.status, 'failed');
    }
    const following = actor('host', 'following-' + ending);
    assert.deepEqual(await following.next(), { done: 'following-' + ending });
    await following.exit;
  }
});

test('crashed private runs settle only their original card at each durable boundary', async t => {
  const { dir, actor, openDb, recover } = await source(t);
  const db = openDb();
  for (const point of ['createCard','inserted','accept','dispatch','received','finish']) {
    const live = actor('host', point, point);
    assert.deepEqual(await live.next(), { paused: point });
    if (point === 'createCard' || point === 'inserted') {
      const snapshot = () => db.prepare('SELECT phase,holder_token,revision FROM review_start_receipts WHERE operation_id=?').get(point);
      const before = snapshot();
      const protectedRow = await recover(point);
      assert.ok(protectedRow.token);
      assert.deepEqual(snapshot(), before);
    }
    live.child.kill('SIGKILL');
    await live.exit;
    const expected = point === 'finish' ? 'completed' : 'interrupted';
    assert.deepEqual(await recover(point), { phase: expected, token: null });
    const card = db.prepare('SELECT agent_meta FROM messages WHERE client_id=?').pluck().get('host-review-card:' + point) as string;
    assert.equal(JSON.parse(card).reviewRun.status, point === 'finish' ? 'completed' : 'failed');
    assert.equal(invocations(dir).filter(line => line === point + ' prompt').length,
      point === 'finish' || point === 'received' ? 1 : 0);
  }
});

for (const first of ['desktop','recover']) test('after reservation crash ' + first + ' can reconcile first', async t => {
  const { dir, actor, openDb, recover } = await source(t);
  const db = openDb();
  const h = actor('host', 'old', 'reserveNew');
  assert.deepEqual(await h.next(), { paused: 'reserveNew' });
  h.child.kill('SIGKILL');
  await h.exit;
  const settle = async () => assert.deepEqual(await recover('old'), { phase: 'interrupted', token: null });
  if (first === 'recover') await settle();
  const d = actor('desktop', 'new', 'card-created');
  assert.deepEqual(await d.next(), { paused: 'card-created' });
  const lease = () => rows(db, "SELECT content FROM messages WHERE client_id='review:source-lease:v1'");
  const held = lease();
  assert.equal(held.length, 1);
  await settle();
  assert.deepEqual(lease(), held);
  d.child.send('continue');
  assert.deepEqual(await d.next(), { done: 'new' });
  await d.exit;
  assert.deepEqual(rows(db, "SELECT id FROM sessions WHERE source='review'"), ['child-new']);
  assert.deepEqual(rows(db, "SELECT content FROM messages WHERE session_id='source'"), ['Finding in the fixture']);
  assert.deepEqual(invocations(dir), ['new prompt']);
});

test('denied starts leave the source, lease, unrelated child and external receiver unchanged', async t => {
  const { dir, actor, openDb } = await source(t);
  const db = openDb();
  db.prepare("INSERT INTO sessions (id,title,created_at,updated_at) VALUES ('child-collision','original',1,1)").run();
  const snapshot = () => ['sessions','messages','review_start_receipts','agent_input_queue_snapshots']
    .map(table => db.prepare('SELECT * FROM ' + table).all());
  const before = snapshot();
  for (const [cause, reason] of [
    ['unauthorized', /source denied/], ['owner', /account changed/],
    ['hold', /ownership changed/], ['collision', /review in progress/],
  ] as const) {
    const denied = actor('host', cause, cause);
    assert.match((await denied.next()).error, reason);
    await denied.exit;
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(invocations(dir), []);
  }
});

test('document cancellation ends at prompt acceptance and a replaced reviewer or stale material cannot publish a success', async t => {
  const { dir, actor, openDb } = await source(t);
  const db = openDb();
  for (const [point, expected, sent] of [
    ['busy-replace-alive','failed',1], ['busy-replace-closed','failed',1], ['hold-terminal-archived','failed',1], ['hold-terminal-missing','failed',1], ['hold-terminal-deleted','failed',1],
    ['hold-terminal-closing','failed',1],
    ['busy-terminal','failed',1], ['cancel-before','failed',0], ['hold-terminal','failed',1], ['cancel-after','completed',1],
    ['replaced','failed',0], ['stale','failed',1], ['replaced-at-publish','failed',1], ['replaced-at-commit','failed',1],
  ] as const) {
    const live = actor('host', point, point);
    if (point === 'hold-terminal-closing') {
      assert.deepEqual(await live.next(), { settled: true });
      const next = actor('host', 'following', 'card-created');
      assert.deepEqual(await next.next(), { paused: 'card-created' });
      const snapshot = () => ['sessions','messages','review_start_receipts','agent_input_queue_snapshots'].map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
      const held = snapshot();
      live.child.send('release-close');
      assert.deepEqual(await live.next(), { done: point }); await live.exit;
      assert.deepEqual(snapshot(), held);
      next.child.send('continue');
      assert.deepEqual(await next.next(), { done: 'following' }); await next.exit;
    } else {
      const reply = await live.next();
      if (point === 'cancel-before' || point === 'replaced') assert.ok(reply.error);
      else assert.equal(reply.done, point);
    }
    await live.exit;
    const card = db.prepare('SELECT content,agent_meta FROM messages WHERE client_id=?').get('host-review-card:' + point) as
      { content: string; agent_meta: string };
    assert.equal(JSON.parse(card.agent_meta).reviewRun.status, expected);
    if (expected === 'completed') assert.equal(card.content, 'Finding in the fixture');
    if (point.startsWith('replaced-at-') || point.startsWith('busy-') || point.startsWith('hold-terminal')) assert.equal(card.content, '');
    if (point === 'stale') {
      assert.equal(card.content, 'Finding in the fixture');
      assert.equal(JSON.parse(card.agent_meta).reviewRun.failureCode, 'artifact-changed');
    }
    assert.equal(invocations(dir).filter(line => line === point + ' prompt').length, sent);
    assert.deepEqual(rows(db, 'SELECT payload FROM agent_input_queue_snapshots'), []);
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE client_id='review:source-lease:v1'").pluck().get(), 0);
  }
});

for (const scenario of ['active-hold', 'released-hold', 'race-finish', 'race-release', 'reserved-hold', 'switch-owner', 'replace-database']) {
  test('terminal settlement handles ' + scenario, async t => {
    const { actor, openDb } = await source(t);
    const db = openDb();
    const live = actor('settlement', scenario, scenario);
    const read = () => tx(db, { name: 'reviewStart.receipt', args: {
      action: 'read', sourceSessionId: 'source', operationId: scenario, ownerScope: 'review-test',
    } }) as ReviewStartReceipt;
    const card = () => db.prepare("SELECT content, json_extract(agent_meta,'$.reviewRun.status') AS status, json_extract(agent_meta,'$.reviewRun.failureCode') AS code FROM messages WHERE client_id=?")
      .get('host-review-card:' + scenario);
    const lease = () => rows(db, "SELECT content FROM messages WHERE client_id='review:source-lease:v1'");
    const advance = async (command: string) => { live.child.send(command); return live.next(); };
    const first = await live.next();
    assert.ok(first.retries > 0, JSON.stringify(first));
    const original = read();
    if (scenario === 'switch-owner' || scenario === 'replace-database') {
      assert.equal(first.foreignTransactions, 0);
      assert.deepEqual(await advance('tick'), first);
      assert.deepEqual(read(), original);
      assert.deepEqual(lease(), [original.originalToken]);
      assert.deepEqual(card(), { content: '', status: 'running', code: null });
    } else {
      if (scenario === 'active-hold' || scenario === 'reserved-hold') {
        assert.ok((await advance('tick')).retries > first.retries);
        assert.deepEqual(read(), original);
        assert.deepEqual(lease(), [original.originalToken]);
        assert.deepEqual(card(), scenario === 'reserved-hold' ? undefined : { content: '', status: 'running', code: null });
        await advance('unhold');
      }
      if (scenario === 'reserved-hold' || scenario === 'race-release') {
        assert.deepEqual(lease(), [original.originalToken]);
        await advance('tick');
      }
      assert.deepEqual(lease(), []);
      assert.equal(read().holderToken, null);
      if (scenario === 'reserved-hold') {
        assert.equal(read().phase, 'interrupted');
        assert.equal(card(), undefined);
      } else if (scenario === 'race-release') {
        assert.equal(read().phase, 'completed');
        assert.deepEqual(card(), { content: 'Finding in the fixture', status: 'completed', code: null });
      } else {
        assert.equal(read().phase, 'failed');
        assert.deepEqual(card(), { content: '', status: 'failed', code: 'interrupted' });
      }
      const following = actor('host', 'following');
      assert.deepEqual(await following.next(), { done: 'following' });
      await following.exit;
    }
    live.child.send('done');
    await live.exit;
  });
}
