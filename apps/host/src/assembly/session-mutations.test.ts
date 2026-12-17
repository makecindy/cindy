import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { body, compact, fixture } from '../test-support/session-mutations-fixture.js';

test('a native window compacts its live task once through the Host route and admission', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const session = await f.live('task');
  const calls: unknown[] = [];
  session.compactSession = async (instructions, beforeDelivery) => {
    calls.push(instructions);
    await beforeDelivery!();
    calls.push('delivered');
    return { noop: false, tokensBefore: 120, estimatedTokensAfter: 40 };
  };
  assert.equal((await a.post(compact, { args: ['task'] })).status, 403);
  assert.equal((await b.post(compact, { args: ['task'], documentTicket: a.ticket })).status, 403);
  assert.equal((await a.device()).status, 403);
  assert.equal((await a.call(['task', 7])).status, 400);
  assert.deepEqual(calls, []);
  const done = await body(await a.call(['task', 'Keep the decision']));
  assert.equal(done.status, 200);
  assert.deepEqual(done.result, { noop: false, tokensBefore: 120, estimatedTokensAfter: 40 });
  assert.deepEqual(calls, ['Keep the decision', 'delivered']);
  assert.equal((await body(await a.call(['task']))).status, 200);
  assert.deepEqual(calls.slice(2), [undefined, 'delivered']);
  session.capabilities.manualCompact = { supported: false };
  assert.equal((await body(await a.call(['task']))).error?.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(calls.length, 4);
  assert.equal((await body(await a.call(['missing']))).status === 200, false);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});

for (const reason of ['held', 'hold', 'window', 'lease', 'account'] as const) {
  test('compaction is refused before delivery when the ' + reason + ' authority changes', async t => {
    const f = await fixture(t);
    const a = await f.window();
    const session = await f.live('task');
    const delivered: string[] = [];
    let interrupted = 0;
    session.compactSession = async (_instructions, beforeDelivery) => {
      interrupted++;
      if (reason === 'hold') f.queue.holdForDesktop('held');
      if (reason === 'window') assert.equal((await a.retire()).status, 200);
      if (reason === 'lease') f.state.leaseCurrent = false;
      if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
      await beforeDelivery!();
      delivered.push('sent');
      return { noop: true };
    };
    if (reason === 'held') f.queue.holdForDesktop('held');
    const refused = await body(await a.call(['task']));
    assert.notEqual(refused.status, 200);
    assert.ok(refused.error?.code, JSON.stringify(refused));
    assert.equal(interrupted, reason === 'held' ? 0 : 1);
    assert.deepEqual(delivered, []);
    if (reason === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    if (reason === 'lease') {
      f.state.leaseCurrent = true;
      assert.notEqual((await a.call(['task'])).status, 200);
      const b = await f.window();
      assert.notEqual((await b.call(['task'])).status, 200);
      assert.deepEqual(delivered, []);
      return;
    }
    assert.notEqual((await a.call(['task'])).status, 200);
    assert.deepEqual(delivered, []);
  });
}
