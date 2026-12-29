import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getCleanBackupPath, tryRestoreWithFallback } from '../../../desktop/src/main/localDb/backup.js';
import { reviewRunOwnerStatus } from '../../../desktop/src/main/reviewer/reviewRunRecovery.js';
import { readReviewRunOwner } from '../../../desktop/src/shared/reviewRun.js';
import { fixture, invocations, rows, source } from '../test-support/private-review-fixture.js';

describe('private review runs', { concurrency: 2 }, () => {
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
    const raw = db.prepare("SELECT json_extract(outcome, '$.owner') FROM review_start_receipts WHERE operation_id='old'").pluck().get();
    const owner = readReviewRunOwner(JSON.parse(String(raw)));
    assert.ok(owner);
    const statusWithOccupiedPid = () => reviewRunOwnerStatus(owner, { instanceId: 'observer', processId: process.pid }, () => true);
    assert.equal(await statusWithOccupiedPid(), 'alive');
    h.child.kill('SIGKILL');
    await h.exit;
    assert.equal(await statusWithOccupiedPid(), 'ended');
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
});
