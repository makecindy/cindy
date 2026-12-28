import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createStandbyReconnectCore, STANDBY_RECONNECT_RETRY } from './providerShareStandbyReconnectCore.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function clock() {
  const pending: { id: number; work: () => void; ms: number }[] = [];
  const delays: number[] = [];
  let next = 0;
  const timers = {
    set(work: () => void, ms: number) { const id = ++next; pending.push({ id, work, ms }); delays.push(ms); return id; },
    clear(handle: unknown) { const at = pending.findIndex(item => item.id === handle); if (at >= 0) pending.splice(at, 1); },
  };
  return { pending, delays, timers, fire: () => pending.shift()?.work() };
}

function fixture() {
  const events: string[] = [];
  const time = clock();
  const gates: ReturnType<typeof deferred>[] = [];
  const state = {
    membersError: null as unknown, usageError: null as unknown, hold: false, holdUsage: false, warnings: [] as string[], details: [] as Record<string, unknown>[],
    membersResult: undefined as unknown, usageResult: undefined as unknown, halted: false,
  };
  const core = createStandbyReconnectCore({
    async members() {
      events.push('members');
      if (state.hold) { const gate = deferred(); gates.push(gate); await gate.promise; }
      if (state.membersError) throw state.membersError;
      return state.membersResult;
    },
    async usage() {
      events.push('usage');
      if (state.holdUsage) { const gate = deferred(); gates.push(gate); await gate.promise; }
      if (state.usageError) throw state.usageError;
      return state.usageResult;
    },
    availability: () => { events.push('availability'); },
    halted: () => state.halted,
    timers: time.timers,
    warn: (message, details) => { state.warnings.push(message); state.details.push(details); },
  });
  return { core, events, gates, state, time };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('connecting refreshes once on its own: members, then local usage, then the availability kick', async () => {
  const { core, events } = fixture();
  assert.equal(core.ready(), false);
  assert.equal(await core.connected(), true);
  assert.deepEqual(events, ['members', 'usage', 'availability']);
  assert.equal(core.ready(), true);
  const { proof, since } = core.state();
  assert.ok(proof && proof.started > since && proof.finished > proof.started);
});

test('a refresh that began before the reconnect is neither merged nor counted; a fresh one starts at once and does not wait for it', async () => {
  const { core, events, gates, state } = fixture();
  await core.connected();
  events.length = 0;
  state.hold = true;
  const early = core.refresh();
  await tick();
  assert.equal(gates.length, 1);
  const again = core.connected();
  await tick();
  assert.equal(gates.length, 2);
  assert.equal(core.ready(), false);
  state.hold = false;
  gates[1].resolve();
  assert.equal(await again, true);
  assert.equal(core.ready(), true);
  gates[0].resolve();
  assert.equal(await early, false);
  assert.equal(core.ready(), true);
  assert.deepEqual(events, ['members', 'members', 'usage', 'availability']);
  const { proof, since } = core.state();
  assert.ok(proof!.started > since);
});

test('a hung refresh from the old link cannot hold up the new one forever', async () => {
  const { core, gates, state } = fixture();
  state.hold = true;
  const hung = core.connected();
  await tick();
  core.disconnected();
  state.hold = false;
  assert.equal(await core.connected(), true);
  assert.equal(core.ready(), true);
  assert.equal(gates.length, 1);
  void hung;
});

test('a round only counts when members and usage both report complete, not merely when nothing threw', async () => {
  for (const [members, usage] of [[false, true], [true, false], [true, { complete: false }]] as const) {
    const core = createStandbyReconnectCore({ members: async () => members, usage: async () => usage, warn() {} });
    assert.equal(await core.connected(), false);
    assert.equal(core.ready(), false);
    assert.match(core.state().failure!, /incomplete/);
  }
  const core = createStandbyReconnectCore({ members: async () => true, usage: async () => ({ complete: true }), warn() {} });
  assert.equal(await core.connected(), true);
});

test('a failing warn hook cannot turn a refresh into a rejection', async () => {
  const core = createStandbyReconnectCore({ members: async () => { throw Error('down'); }, usage: async () => {}, warn() { throw Error('log'); } });
  assert.equal(await core.connected(), false);
});

test('a refresh stuck in the usage step when the link is re-established is not counted either', async () => {
  const { core, events, gates, state } = fixture();
  await core.connected();
  events.length = 0;
  state.holdUsage = true;
  const early = core.refresh();
  await tick();
  assert.equal(gates.length, 1);
  state.holdUsage = false;
  const again = core.connected();
  assert.equal(await again, true);
  gates[0].resolve();
  assert.equal(await early, false);
  assert.equal(core.ready(), true);
  assert.deepEqual(events, ['members', 'usage', 'members', 'usage', 'availability']);
  assert.ok(core.state().proof!.started > core.state().since);
});

test('a refresh already running after the reconnect is shared; a burst of reconnects only lets the last one count', async () => {
  const { core, events, gates, state } = fixture();
  state.hold = true;
  const first = core.connected();
  await tick();
  const second = core.refresh();
  assert.equal(events.filter(item => item === 'members').length, 1);
  gates[0].resolve();
  state.hold = false;
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  state.hold = true;
  events.length = 0;
  gates.length = 0;
  const burst = [core.connected(), core.connected(), core.connected()];
  await tick();
  state.hold = false;
  for (const gate of gates) gate.resolve();
  assert.deepEqual(await Promise.all(burst), [false, false, true]);
  assert.equal(core.ready(), true);
  assert.equal(events.filter(item => item === 'availability').length, 1);
});

test('the proof is order based and never reads the wall clock', async () => {
  const wall = mock.method(Date, 'now', () => { throw Error('wall clock read'); });
  try {
    const { core } = fixture();
    await core.connected();
    core.disconnected();
    assert.equal(core.ready(), false);
    await core.connected();
    assert.equal(core.ready(), true);
    const state = core.state();
    assert.ok(state.proof!.started > state.since);
  } finally { wall.mock.restore(); }
});

test('a failed or incomplete refresh keeps it not ready, and any later qualifying refresh recovers', async () => {
  const { core, events, state } = fixture();
  state.usageError = Error('offline');
  assert.equal(await core.connected(), false);
  assert.equal(core.ready(), false);
  assert.equal(core.state().failure, 'usage_failed');
  assert.deepEqual(state.warnings, ['standby reconnect refresh incomplete']);
  assert.ok(!events.includes('availability'));
  state.usageError = null;
  state.membersError = Error('server');
  assert.equal(await core.refresh(), false);
  assert.equal(core.ready(), false);
  state.membersError = null;
  assert.equal(await core.refresh(), true);
  assert.equal(core.ready(), true);
  assert.equal(core.state().failure, null);
});

test('a later failure after success withdraws readiness until the next full success', async () => {
  const { core, state } = fixture();
  await core.connected();
  state.usageError = Error('lost');
  await core.refresh();
  assert.equal(core.ready(), false);
  state.usageError = null;
  await core.refresh();
  assert.equal(core.ready(), true);
});

test('losing the link mid-refresh discards its result; the next reconnect has to prove itself again', async () => {
  const { core, gates, state } = fixture();
  state.hold = true;
  const run = core.connected();
  await tick();
  core.disconnected();
  gates[0].resolve();
  assert.equal(await run, false);
  assert.equal(core.ready(), false);
  assert.equal(core.state().online, false);
  assert.equal(await core.refresh(), false);
  state.hold = false;
  assert.equal(await core.connected(), true);
  assert.equal(core.state().connection, 3);
});

test('a closed core never refreshes or reports ready', async () => {
  const { core, events } = fixture();
  await core.connected();
  core.close();
  assert.equal(core.ready(), false);
  assert.equal(await core.connected(), false);
  assert.equal(await core.refresh(), false);
  assert.deepEqual(events, ['members', 'usage', 'availability']);
});

test('a throwing availability kick does not undo a complete refresh', async () => {
  const warnings: string[] = [];
  const core = createStandbyReconnectCore({
    members: async () => {}, usage: async () => {}, availability() { throw Error('queue'); },
    warn: message => { warnings.push(message); },
  });
  assert.equal(await core.connected(), true);
  assert.equal(core.ready(), true);
  assert.deepEqual(warnings, ['standby availability kick failed']);
});

test('an incomplete round schedules one whole refresh in the same link generation, and success clears the retry', async () => {
  const { core, events, state, time } = fixture();
  state.membersResult = false;
  assert.equal(await core.connected(), false);
  assert.deepEqual({ delay: time.delays[0], retry: core.state().retry }, { delay: 1000, retry: { pending: true, failures: 1, rounds: 1, exhausted: false, held: false, slow: false } });
  state.membersResult = undefined;
  events.length = 0;
  time.fire();
  await tick();
  assert.deepEqual(events, ['members', 'usage', 'availability']);
  assert.equal(core.ready(), true);
  assert.deepEqual({ pending: time.pending.length, retry: core.state().retry }, { pending: 0, retry: { pending: false, failures: 0, rounds: 0, exhausted: false, held: false, slow: false } });
});

test('retries back off by doubling up to the cap and honour the usage hint', async () => {
  const hinted = fixture();
  hinted.state.usageResult = { complete: false, sent: 0, retryAfterMs: 30_000 };
  await hinted.core.connected();
  for (let i = 0; i < 8; i++) { hinted.time.fire(); await tick(); }
  assert.deepEqual(hinted.time.delays.slice(0, 8), [30_000, 30_000, 30_000, 30_000, 30_000, 32_000, 60_000, 60_000]);
  const plain = fixture();
  plain.state.usageResult = false;
  await plain.core.connected();
  for (let i = 0; i < 8; i++) { plain.time.fire(); await tick(); }
  assert.deepEqual(plain.time.delays.slice(0, 8), [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
});

test('after the fast retries are used up the ninth refresh comes 300 seconds later and the slow cadence continues, warning once', async () => {
  const { core, state, time } = fixture();
  state.usageResult = false;
  await core.connected();
  for (let i = 0; i < 8; i++) { time.fire(); await tick(); }
  assert.equal(time.delays.length, 9);
  assert.equal(time.delays[8], STANDBY_RECONNECT_RETRY.slowMs);
  assert.deepEqual({ pending: time.pending.length, retry: core.state().retry }, { pending: 1, retry: { pending: true, failures: 9, rounds: 9, exhausted: false, held: false, slow: true } });
  for (let i = 0; i < 5; i++) { time.fire(); await tick(); }
  assert.deepEqual(time.delays.slice(8), Array(6).fill(STANDBY_RECONNECT_RETRY.slowMs));
  assert.equal(state.warnings.filter(message => message === 'standby reconnect retries slowed').length, 1);
});

test('the service recovering during the slow cadence makes the next refresh ready and clears the retry', async () => {
  const { core, events, state, time } = fixture();
  state.usageResult = false;
  await core.connected();
  for (let i = 0; i < 10; i++) { time.fire(); await tick(); }
  assert.equal(core.state().retry.slow, true);
  state.usageResult = undefined;
  events.length = 0;
  time.fire();
  await tick();
  assert.deepEqual(events, ['members', 'usage', 'availability']);
  assert.deepEqual({ ready: core.ready(), pending: time.pending.length, retry: core.state().retry }, { ready: true, pending: 0, retry: { pending: false, failures: 0, rounds: 0, exhausted: false, held: false, slow: false } });
});

test('a disconnect, a close, a new link or a hold stops the slow cadence at once, and a stale slow timer does nothing', async () => {
  for (const change of ['disconnected', 'close', 'halt', 'connected'] as const) {
    const { core, events, state, time } = fixture();
    state.usageResult = false;
    await core.connected();
    for (let i = 0; i < 8; i++) { time.fire(); await tick(); }
    const stale = time.pending[0];
    assert.equal(core.state().retry.slow, true);
    if (change === 'connected') { await core.connected(); assert.equal(core.state().retry.slow, false); } else core[change]();
    assert.equal(time.pending.includes(stale), false);
    state.halted = change === 'halt';
    events.length = 0;
    stale.work();
    await tick();
    assert.deepEqual(events, []);
    assert.equal(core.state().retry.slow, false);
  }
  const held = fixture();
  held.state.usageResult = false;
  await held.core.connected();
  for (let i = 0; i < 8; i++) { held.time.fire(); await tick(); }
  held.state.halted = true;
  held.events.length = 0;
  held.time.fire();
  await tick();
  assert.deepEqual([held.events, held.time.pending.length, held.core.state().retry.held], [[], 0, true]);
});

test('a slow round that still sent rows goes back to the fast cadence and the failure count starts over', async () => {
  const { core, state, time } = fixture();
  state.usageResult = false;
  await core.connected();
  for (let i = 0; i < 9; i++) { time.fire(); await tick(); }
  assert.equal(core.state().retry.slow, true);
  state.usageResult = { complete: false, sent: 3 };
  time.fire();
  await tick();
  assert.deepEqual([time.delays.at(-1), core.state().retry.slow, core.state().retry.failures], [STANDBY_RECONNECT_RETRY.stepMs, false, 0]);
  state.usageResult = false;
  time.fire();
  await tick();
  assert.equal(time.delays.at(-1), STANDBY_RECONNECT_RETRY.baseMs);
});

test('the round cap still stops the slow cadence for good, warning once, until a new link or an outside success', async () => {
  const { core, state, time } = fixture();
  state.usageResult = false;
  await core.connected();
  for (let i = 0; i < STANDBY_RECONNECT_RETRY.rounds + 20; i++) { time.fire(); await tick(); }
  assert.deepEqual({ timers: time.delays.length, pending: time.pending.length, retry: core.state().retry }, {
    timers: STANDBY_RECONNECT_RETRY.rounds, pending: 0,
    retry: { pending: false, failures: STANDBY_RECONNECT_RETRY.rounds + 1, rounds: STANDBY_RECONNECT_RETRY.rounds + 1, exhausted: true, held: false, slow: false },
  });
  assert.equal(await core.refresh(), false);
  assert.equal(time.pending.length, 0);
  assert.equal(state.warnings.filter(message => message === 'standby reconnect retries exhausted').length, 1);
  state.usageResult = undefined;
  assert.equal(await core.refresh(), true);
  assert.equal(core.state().retry.exhausted, false);
});

test('a round that still sent rows retries after a short step without spending the failure budget, up to the round cap', async () => {
  const { core, state, time } = fixture();
  state.usageResult = { complete: false, sent: 100, deferred: 5 };
  await core.connected();
  for (let i = 0; i < 40; i++) { time.fire(); await tick(); }
  assert.ok(time.delays.every(ms => ms === STANDBY_RECONNECT_RETRY.stepMs));
  assert.equal(core.state().retry.failures, 0);
  assert.equal(time.pending.length, 1);
  state.usageResult = { complete: true, sent: 30 };
  time.fire();
  await tick();
  assert.equal(core.ready(), true);
  assert.equal(time.pending.length, 0);
  const capped = fixture();
  capped.state.usageResult = { complete: false, sent: 1 };
  await capped.core.connected();
  for (let i = 0; i < STANDBY_RECONNECT_RETRY.rounds + 20; i++) { capped.time.fire(); await tick(); }
  assert.deepEqual({ pending: capped.time.pending.length, rounds: capped.time.delays.length, exhausted: capped.core.state().retry.exhausted }, { pending: 0, rounds: STANDBY_RECONNECT_RETRY.rounds, exhausted: true });
});

test('a new link generation, a disconnect or a close removes the retry at once, and a stale timer callback does nothing', async () => {
  for (const change of ['connected', 'disconnected', 'close'] as const) {
    const { core, events, state, time } = fixture();
    state.membersResult = false;
    await core.connected();
    const stale = time.pending[0];
    assert.equal(time.pending.length, 1);
    state.membersResult = undefined;
    if (change === 'connected') {
      state.membersResult = false;
      await core.connected();
      assert.equal(time.pending.length, 1);
      assert.notEqual(time.pending[0], stale);
      events.length = 0;
      stale.work();
      await tick();
      assert.deepEqual(events, []);
      assert.equal(core.ready(), false);
    }
    else { core[change](); events.length = 0; assert.equal(time.pending.length, 0); stale.work(); await tick(); assert.deepEqual(events, []); assert.equal(core.ready(), false); }
  }
});

test('a held scope schedules nothing, and a hold that arrives before the timer fires skips the refresh', async () => {
  const held = fixture();
  held.state.halted = true;
  held.state.membersResult = false;
  await held.core.connected();
  assert.equal(held.time.pending.length, 0);
  const later = fixture();
  later.state.membersResult = false;
  await later.core.connected();
  later.state.halted = true;
  later.events.length = 0;
  later.time.fire();
  await tick();
  assert.deepEqual([later.events, later.time.pending.length], [[], 0]);
  later.state.halted = false;
  later.state.membersResult = undefined;
  assert.equal(await later.core.refresh(), true);
});

test('a retry that fires while a refresh is running joins it; there is never more than one timer or one flight', async () => {
  const { core, events, gates, state, time } = fixture();
  state.membersResult = false;
  await core.connected();
  state.membersResult = undefined;
  state.hold = true;
  events.length = 0;
  time.fire();
  await tick();
  const outside = core.refresh();
  await tick();
  assert.equal(events.filter(item => item === 'members').length, 1);
  assert.equal(gates.length, 1);
  assert.equal(time.pending.length, 0);
  state.hold = false;
  gates[0].resolve();
  assert.equal(await outside, true);
  assert.equal(time.pending.length, 0);
});

test('a timer that fires after the proof is already ready does not refresh again, and complete rounds never schedule', async () => {
  const { core, events, state, time } = fixture();
  assert.equal(await core.connected(), true);
  assert.equal(time.delays.length, 0);
  state.membersResult = false;
  await core.refresh();
  assert.equal(core.ready(), false);
  const stale = time.pending[0];
  state.membersResult = undefined;
  assert.equal(await core.refresh(), true);
  events.length = 0;
  stale.work();
  await tick();
  assert.deepEqual(events, []);
});

test('a throwing halted hook counts as halted and a throwing warn hook cannot break the retry bookkeeping', async () => {
  const time = clock();
  const core = createStandbyReconnectCore({
    async members() { return false; }, async usage() {}, halted() { throw Error('probe'); }, timers: time.timers,
    warn() { throw Error('log'); },
  });
  assert.equal(await core.connected(), false);
  assert.equal(time.pending.length, 0);
});

test('an outside refresh that also fails while a retry is waiting does not add a second timer', async () => {
  const { core, state, time } = fixture();
  state.membersResult = false;
  await core.connected();
  assert.equal(time.pending.length, 1);
  await core.refresh();
  await core.refresh();
  assert.equal(time.pending.length, 1);
  assert.equal(time.delays.length, 1);
});

test('halt removes the retry at once and says why; nothing restarts it until the next refresh, which succeeds normally', async () => {
  const { core, events, state, time } = fixture();
  state.membersResult = false;
  await core.connected();
  assert.equal(time.pending.length, 1);
  core.halt();
  assert.deepEqual({ pending: time.pending.length, retry: core.state().retry }, { pending: 0, retry: { pending: false, failures: 0, rounds: 0, exhausted: false, held: true, slow: false } });
  state.halted = true;
  await core.refresh();
  assert.equal(time.pending.length, 0);
  assert.equal(core.state().retry.held, true);
  state.halted = false;
  state.membersResult = undefined;
  events.length = 0;
  assert.equal(await core.refresh(), true);
  assert.deepEqual({ held: core.state().retry.held, pending: time.pending.length }, { held: false, pending: 0 });
});

test('a timer port that throws neither rejects the refresh nor leaves a half-stopped state', async () => {
  const warnings: string[] = [];
  let boom = true;
  const core = createStandbyReconnectCore({
    async members() { return false; }, async usage() {}, halted: () => false,
    timers: { set() { if (boom) throw Error('timer'); return 1; }, clear() { throw Error('clear'); } },
    warn: message => { warnings.push(message); },
  });
  assert.equal(await core.connected(), false);
  assert.deepEqual({ pending: core.state().retry.pending, warned: warnings.includes('standby reconnect timer failed') }, { pending: false, warned: true });
  boom = false;
  assert.equal(await core.refresh(), false);
  assert.equal(core.state().retry.pending, true);
  assert.doesNotThrow(() => core.disconnected());
  assert.doesNotThrow(() => core.close());
  assert.equal(core.state().online, false);
});

const SECRET_ERROR = 'GET https://owner.test/v1/usage?token=SECRET-TOKEN-123\nInternal stack line';

function assertNoRawError(value: unknown) {
  const text = JSON.stringify(value);
  for (const leaked of ['SECRET-TOKEN-123', 'https://', 'token=', 'Internal stack', '\\n']) assert.equal(text.includes(leaked), false, `${leaked} in ${text}`);
}

test('warnings and the failure state name the failing step with a fixed code and never carry the raw error text', async () => {
  const members = fixture();
  members.state.membersError = Object.assign(Error(SECRET_ERROR), { code: 'HTTP_404' });
  await members.core.connected();
  assert.deepEqual([members.core.state().failure, members.core.state().failureKind], ['members_failed', 'not_found']);
  assert.deepEqual(members.state.details, [{ code: 'members_failed', kind: 'not_found' }]);
  assertNoRawError([members.state.details, members.core.state()]);

  const usage = fixture();
  usage.state.usageError = Error(SECRET_ERROR);
  await usage.core.connected();
  assert.deepEqual([usage.core.state().failure, usage.core.state().failureKind], ['usage_failed', null]);
  assert.deepEqual(usage.state.details, [{ code: 'usage_failed' }]);
  assertNoRawError([usage.state.details, usage.core.state()]);
  usage.state.usageError = null;
  await usage.core.refresh();
  assert.deepEqual([usage.core.state().failure, usage.core.state().failureKind], [null, null]);

  const details: Record<string, unknown>[] = [];
  const messages: string[] = [];
  const broken = createStandbyReconnectCore({
    members: async () => false, usage: async () => {},
    availability() { throw Error(SECRET_ERROR); },
    timers: { set() { throw Error(SECRET_ERROR); }, clear() { throw Error(SECRET_ERROR); } },
    warn: (message, detail) => { messages.push(message); details.push(detail); },
  });
  await broken.connected();
  assert.deepEqual([...details], [{ code: 'members_incomplete' }, { code: 'timer_set_failed' }]);
  const cleared = createStandbyReconnectCore({
    members: async () => false, usage: async () => {},
    availability() { throw Error(SECRET_ERROR); },
    timers: { set: () => 1, clear() { throw Error(SECRET_ERROR); } },
    warn: (message, detail) => { messages.push(message); details.push(detail); },
  });
  await cleared.connected();
  cleared.disconnected();
  const kicked = createStandbyReconnectCore({
    members: async () => {}, usage: async () => {}, availability() { throw Error(SECRET_ERROR); },
    warn: (message, detail) => { messages.push(message); details.push(detail); },
  });
  await kicked.connected();
  assert.deepEqual(details.slice(2), [{ code: 'members_incomplete' }, { code: 'timer_clear_failed' }, { code: 'availability_failed' }]);
  assertNoRawError([details, broken.state(), cleared.state(), kicked.state()]);
});

test('a round whose usage is complete but whose members are not backs off normally even when usage reports rows sent', async () => {
  const { core, state, time } = fixture();
  state.membersResult = false;
  state.usageResult = { complete: true, sent: 5 };
  await core.connected();
  for (let i = 0; i < 9; i++) { time.fire(); await tick(); }
  assert.deepEqual(time.delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, STANDBY_RECONNECT_RETRY.slowMs, STANDBY_RECONNECT_RETRY.slowMs]);
  assert.deepEqual([core.state().retry.failures, core.state().retry.slow], [10, true]);
  state.usageResult = { complete: false, sent: 5 };
  time.fire();
  await tick();
  assert.deepEqual([time.delays.at(-1), core.state().retry.failures], [STANDBY_RECONNECT_RETRY.stepMs, 0]);
});
