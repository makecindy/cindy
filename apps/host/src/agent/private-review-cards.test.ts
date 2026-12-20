import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import type { ReviewRunStep } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewRunTransition.js';
import type { ReviewStartReceipt } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';
import { invocations, rows, source } from '../test-support/private-review-fixture.js';

describe('private review cards', { concurrency: 2 }, () => {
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

  test('a late delivery failure cannot overwrite confirmed receipt or findings', async t => {
    const { dir, actor, openDb } = await source(t);
    const db = openDb();
    const live = actor('host', 'original', 'transfer');
    assert.deepEqual(await live.next(), { done: 'original' });
    await live.exit;
    const key = { sourceSessionId: 'source', operationId: 'original', ownerScope: 'review-test' };
    const receipt = tx(db, { name: 'reviewStart.receipt', args: { action: 'read', ...key } }) as ReviewStartReceipt;
    const card = () => db.prepare("SELECT content, json_extract(agent_meta,'$.reviewRun.delivery') AS delivery FROM messages WHERE session_id=? AND client_id=?")
      .get(key.sourceSessionId, receipt.cardId);
    assert.equal(receipt.phase, 'completed');
    assert.deepEqual(card(), { content: 'Finding in the fixture', delivery: 'delivered' });
    for (const revision of [receipt.revision - 1, receipt.revision]) {
      assert.equal(tx(db, { name: 'reviewStart.receipt', args: { ...key, action: 'transition', revision,
        token: receipt.originalToken, command: { step: 'delivery', result: 'not-sent' } } }), null);
      assert.deepEqual(card(), { content: 'Finding in the fixture', delivery: 'delivered' });
    }
    assert.deepEqual(invocations(dir), ['original prompt', 'original delivery']);
  });

  test('a Claude Code reviewer is stored under the database engine name and completes', async t => {
    const { dir, actor, openDb } = await source(t);
    const db = openDb();
    const live = actor('host', 'claude-code');
    assert.deepEqual(await live.next(), { done: 'claude-code' });
    await live.exit;
    assert.deepEqual(db.prepare("SELECT id, agent_kind FROM sessions WHERE source='review'").all(), [{ id: 'child-claude-code', agent_kind: 'cc' }]);
    assert.deepEqual(rows(db, "SELECT content FROM messages WHERE session_id='source'"), ['Finding in the fixture']);
    assert.deepEqual(invocations(dir), ['claude-code prompt']);
    assert.deepEqual(rows(db, "SELECT content FROM messages WHERE client_id='review:source-lease:v1'"), []);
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
    let deletedReviewer = false;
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
      if (point === 'hold-terminal-missing') deletedReviewer = true;
      assert.deepEqual(rows(db, 'SELECT payload FROM agent_input_queue_snapshots WHERE session_id IS NOT NULL'), []);
      assert.deepEqual(db.prepare('SELECT source, message_id, authority, phase, payload FROM agent_input_queue_snapshots WHERE session_id IS NULL').all(), deletedReviewer ? [{
        source: 'task-inbox:deleted', message_id: 'child-hold-terminal-missing', authority: 'child-hold-terminal-missing', phase: 'settled', payload: '[]',
      }] : []);
      assert.equal(db.prepare("SELECT count(*) FROM messages WHERE client_id='review:source-lease:v1'").pluck().get(), 0);
    }
  });
});
