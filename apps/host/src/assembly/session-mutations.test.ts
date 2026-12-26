import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { body, compact, fixture, type Live } from '../test-support/session-mutations-fixture.js';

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

const foreignRows = {
  'another device': { agentDeviceId: 'other-device' },
  'an SSH host': { remoteHostId: 'ssh-other' },
  'a scheduled device': { source: 'scheduler', agentDeviceId: 'other-device' },
} as const;
for (const kind of ['pi', 'acp'] as const) for (const loaded of [false, true]) {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> = Object.entries(foreignRows)
    .map(([owner, row]) => [owner, row, row]);
  for (const [owner, source] of [['another device', undefined], ['a scheduled device', 'scheduler']] as const) {
    let reads = 0;
    cases.push([owner + ' after the first read', { source, get agentDeviceId() { return ++reads > 1 ? 'other-device' : null; } }, undefined]);
  }
  for (const [owner, row, stored] of cases) {
    test(`a ${loaded ? 'loaded' : 'stopped'} ${kind} task on ${owner} is not compacted or restored on this Host`, async t => {
      const f = await fixture(t);
      const a = await f.window();
      await f.seed('task', kind);
      if (stored) await f.client.drizzle.update(sessions).set(stored as never).where(eq(sessions.id, 'task')).run();
      const events: string[] = [];
      const local = loaded ? await f.live('task') : undefined;
      if (local) local.compactSession = async () => { events.push('compact'); return { noop: true }; };
      const create = f.maker.createSession.bind(f.maker);
      f.maker.createSession = (async (opts: { id: string }) => { events.push('create'); return create(opts as never); }) as never;
      f.rows.set('task', Object.defineProperties({ agentKind: kind }, Object.getOwnPropertyDescriptors(row)));
      const refused = await body(await a.call(['task']));
      assert.notEqual(refused.status, 200, JSON.stringify(refused));
      assert.ok(['UNSUPPORTED_CAPABILITY', 'PRECONDITION_FAILED'].includes(refused.error?.code ?? ''), JSON.stringify(refused));
      assert.deepEqual(events, []);
      assert.equal(f.maker.getSession('task'), local ?? null);
    });
  }
}


const scheduled = { source: 'scheduler', agentDeviceId: 'other-device' };
const placements: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['a scheduled device with a live local instance', scheduled, {}],
  ['a scheduled device with a matching live instance', scheduled, scheduled],
  ['this Host with a live instance on another device', {}, { agentDeviceId: 'other-device' }],
  ['this Host with a live instance on an SSH host', {}, { remoteHostId: 'ssh-other' }],
];
for (const kind of ['pi', 'acp'] as const) for (const [owner, stored, live] of placements) {
  test(`a loaded ${kind} task stored on ${owner} is not compacted on this Host`, async t => {
    const f = await fixture(t);
    const a = await f.window();
    await f.seed('task', kind);
    if (Object.keys(stored).length) await f.client.drizzle.update(sessions).set(stored as never).where(eq(sessions.id, 'task')).run();
    f.rows.set('task', { agentKind: kind, ...stored });
    const session = Object.assign(await f.live('task'), live);
    const events: string[] = [];
    session.compactSession = async (_instructions, beforeDelivery) => { await beforeDelivery?.(); events.push('compact'); return { noop: true }; };
    const before = { ...session };
    const create = f.maker.createSession.bind(f.maker);
    f.maker.createSession = (async (opts: { id: string }) => { events.push('create'); return create(opts as never); }) as never;
    const refused = await body(await a.call(['task']));
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    assert.ok(['UNSUPPORTED_CAPABILITY', 'PRECONDITION_FAILED'].includes(refused.error?.code ?? ''), JSON.stringify(refused));
    assert.deepEqual(events, []);
    assert.equal(f.maker.getSession('task'), session);
    assert.deepEqual({ ...session }, before);
  });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const revoke = {
  hold: (f: Fixture) => { f.queue.holdForDesktop('held'); },
  lease: (f: Fixture) => { f.state.leaseCurrent = false; },
  window: async (_f: Fixture, a: Awaited<ReturnType<Fixture['window']>>) => { assert.equal((await a.retire()).status, 200); },
};
for (const action of ['pass', 'hold', 'lease', 'window'] as const) {
  test('Pi dispatch rechecks authority after the ownership read it waited for: ' + action, async t => {
    const f = await fixture(t);
    const a = await f.window(), session = await f.live('task');
    const events: string[] = [];
    let armed = false;
    f.reads.pause = () => {
      if (!armed) return undefined;
      armed = false;
      return (async () => { events.push('read'); if (action !== 'pass') await revoke[action](f, a); })();
    };
    session.compactSession = async (_instructions, beforeDelivery) => {
      armed = true;
      await beforeDelivery!();
      events.push('dispatch');
      return { noop: true };
    };
    const r = await body(await a.call(['task']));
    assert.deepEqual(events, action === 'pass' ? ['read', 'dispatch'] : ['read']);
    assert.equal(r.status === 200, action === 'pass', JSON.stringify(r));
  });
}

for (const action of ['pass', 'hold', 'lease'] as const) {
  test('the production session reader cannot carry a revoked authority to Pi dispatch: ' + action, async t => {
    const f = await fixture(t, { productionReader: true });
    const a = await f.window();
    await f.seed('task');
    const session = await f.live('task');
    const events: string[] = [];
    let armed = false;
    f.reads.started = () => {
      if (!armed) return;
      armed = false;
      events.push('read-started');
      if (action !== 'pass') revoke[action](f);
    };
    session.compactSession = async (_instructions, beforeDelivery) => {
      armed = true;
      await beforeDelivery!();
      events.push('dispatch');
      return { noop: true };
    };
    const r = await body(await a.call(['task']));
    assert.deepEqual(events, action === 'pass' ? ['read-started', 'dispatch'] : ['read-started']);
    assert.equal(r.status === 200, action === 'pass', JSON.stringify(r));
  });
}

for (const loaded of [false, true]) for (const action of ['hold', 'lease'] as const) {
  test(`a ${action} during any ownership read leaves no later ${loaded ? 'compaction' : 'restore or compaction'}`, async t => {
    let revoked = true;
    for (let k = 1; revoked && k <= 24; k++) await t.test('read ' + k, async t => {
      const f = await fixture(t);
      const a = await f.window();
      await f.seed('task');
      const events: string[] = [];
      const session = loaded ? await f.live('task') : undefined;
      const create = f.maker.createSession.bind(f.maker);
      f.maker.createSession = (async (opts: { id: string }) => {
        events.push('create');
        const created = await create(opts as never) as unknown as Live;
        created.capabilities.manualCompact = { supported: true };
        created.compactSession = async (_instructions, beforeDelivery) => { await beforeDelivery?.(); events.push('compact'); return { noop: true }; };
        return created;
      }) as never;
      if (session) session.compactSession = async (_instructions, beforeDelivery) => { await beforeDelivery?.(); events.push('compact'); return { noop: true }; };
      let reads = 0, entered = false;
      f.reads.started = () => {
        if (!entered || ++reads !== k) return;
        events.push('revoked');
        revoke[action](f);
      };
      entered = true;
      const r = await body(await a.call(['task']));
      revoked = events.includes('revoked');
      const after = events.slice(events.indexOf('revoked') + 1);
      if (revoked) {
        assert.notEqual(r.status, 200, JSON.stringify({ events, r }));
        assert.deepEqual(after.filter(e => e === 'create' || e === 'compact'), [], JSON.stringify(events));
      } else {
        assert.equal(r.status, 200, JSON.stringify({ events, r }));
        assert.ok(k > 1);
      }
    });
  });
}

for (const outcome of ['local', 'moved'] as const) {
  test('the caller delivery guard is consumed once and only after ownership holds: ' + outcome, async t => {
    const f = await fixture(t);
    const session = await f.live('task');
    let armed = false, deliveries = 0;
    const events: string[] = [];
    f.rows.set('task', { get agentDeviceId() { return armed && outcome === 'moved' ? 'other-device' : null; } });
    session.compactSession = async (_instructions, beforeDelivery) => {
      armed = true;
      await beforeDelivery!();
      events.push('dispatch');
      return { noop: true };
    };
    const run = f.queue.compactControl('task', undefined, async () => {}, async () => { deliveries++; });
    if (outcome === 'local') {
      assert.deepEqual(await run, { noop: true });
      assert.deepEqual([deliveries, events], [1, ['dispatch']]);
    } else {
      await assert.rejects(run, { code: 'PRECONDITION_FAILED' });
      assert.deepEqual([deliveries, events], [0, []]);
    }
  });
}
