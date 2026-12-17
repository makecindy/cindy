import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import type { ReviewStartReceipt } from '../../../desktop/src/main/localDb/worker/opHandlers/reviewStartReceiptTx.js';
import { rows, source } from '../test-support/private-review-fixture.js';

describe('private review terminal settlement', { concurrency: 2 }, () => {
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
});
