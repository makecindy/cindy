import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manualTimers } from '../../../test-support/providerGroupManualTimers.ts';
import {
  createProviderGroupRelocateSource, PROVIDER_GROUP_RELOCATE_BOUND_MS, PROVIDER_GROUP_RELOCATE_SETTLE_MS, PROVIDER_GROUP_RELOCATE_SOURCE_NOTES,
  providerGroupSessionSwitch, type ProviderGroupSessionSwitchControl,
} from './relocateSourceCore.ts';
import type { ProviderGroupRelocation } from './rebalanceMoveCore.ts';

const ROUTE: ProviderGroupRelocation = { agentKind: 'claude-code', model: 'claude-fable-5-2', providerId: 'anthropic-mini', agentDeviceId: 'mini' };
const tick = () => new Promise(resolve => setImmediate(resolve));

function stuck() {
  const calls: ProviderGroupSessionSwitchControl[] = [];
  const gate = Promise.withResolvers<void>();
  return { calls, gate, switchSession: async (_id: string, _route: ProviderGroupRelocation, control: ProviderGroupSessionSwitchControl) => {
    calls.push(control);
    await gate.promise;
  } };
}

test('the session switch is the same before-send group move the desktop makes, and a switch that did not apply is an error', async () => {
  const seen: unknown[] = [];
  let current = 0;
  const control = { signal: new AbortController().signal, assertCurrent: () => { current++; } };
  const run = providerGroupSessionSwitch(async params => {
    seen.push(params);
    await (params.beforeMutation as () => Promise<void>)();
    (params.assertSelectionCurrent as () => void)();
    return { switched: true };
  });
  await run('s1', ROUTE, control);
  const [params] = seen as Array<Record<string, unknown>>;
  assert.deepEqual({ ...params, beforeMutation: undefined, assertSelectionCurrent: undefined, switchOfferAdmission: undefined }, {
    sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5-2', providerId: 'anthropic-mini', agentDeviceId: 'mini',
    applyNow: true, providerGroupRelocation: true, skipBootstrap: true, signal: control.signal,
    routeChangeAttribution: { by: 'provider-group', reason: 'unavailable' }, beforeMutation: undefined, assertSelectionCurrent: undefined,
    switchOfferAdmission: undefined,
  });
  assert.equal(params.assertSelectionCurrent, control.assertCurrent);
  const admission = params.switchOfferAdmission as { assertCurrent: () => void; assertDeliveryCurrent: () => void };
  assert.equal(admission.assertCurrent, control.assertCurrent, 'the commit runs the same check right before it writes');
  const committed: Array<Record<string, unknown>> = [];
  await providerGroupSessionSwitch(async next => { committed.push(next); return { switched: true }; })('s1', ROUTE,
    { signal: control.signal, assertCurrent: () => { if (committed.length) throw new Error('[PRECONDITION_FAILED] given up'); } }).catch(() => {});
  const late = committed[0].switchOfferAdmission as typeof admission;
  assert.throws(() => late.assertCurrent(), /given up/, 'a write that has not run yet is refused once the switch is stale');
  assert.doesNotThrow(() => late.assertDeliveryCurrent(), 'a commit that already landed is still delivered, so it is not reported as failed after it wrote');
  assert.equal(current, 4, 'checked before, at the mutation, at selection and after');
  await assert.rejects(providerGroupSessionSwitch(async () => ({ switched: false }))('s1', ROUTE, control),
    new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.notApplied));
  let refused = 0;
  await assert.rejects(providerGroupSessionSwitch(async () => { refused++; return { switched: true }; })('s1', ROUTE,
    { signal: control.signal, assertCurrent: () => { throw new Error('[PRECONDITION_FAILED] lost'); } }), /lost/);
  assert.equal(refused, 0, 'a stale caller never reaches the switch');
});

test('a switch that does not answer in time is given up and aborted, and the task stays settling until the switch really returns', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const work = stuck();
  const relocate = source.bind(work.switchSession);
  const pending = relocate('s1', ROUTE, () => {});
  await tick();
  assert.equal(work.calls.length, 1);
  clock.fire(PROVIDER_GROUP_RELOCATE_BOUND_MS);
  await assert.rejects(pending, /PROVIDER_ROUTE_UNAVAILABLE.*Task relocation did not answer in time/);
  assert.equal(work.calls[0].signal.aborted, true, 'giving up aborts the switch');
  assert.throws(() => work.calls[0].assertCurrent(), 'the switch sees the abort at its next step');
  assert.equal(source.settling('s1'), true);
  assert.equal(source.busy(), true);
  assert.throws(() => source.assertSettled('s1'), new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy));
  await assert.rejects(relocate('s1', ROUTE, () => {}), new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy));
  assert.equal(work.calls.length, 1, 'a second move of a settling task never reaches the switch');
  source.assertSettled('s2');
  let drained = false;
  const draining = source.drained().then(() => { drained = true; });
  await tick();
  assert.equal(drained, false, 'drain waits for the switch that was given up on');
  work.gate.resolve();
  await draining;
  assert.equal(source.settling('s1'), false);
  assert.equal(clock.pending(), 0);
  const next = stuck();
  next.gate.resolve();
  await source.bind(next.switchSession)('s1', ROUTE, () => {});
  assert.equal(next.calls.length, 1, 'once settled the task can move again');
});

test('a switch that never returns after it was given up fails every drain waiting on it at the settle bound, stays settling, and does not hold up later drains', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const work = stuck();
  const relocate = source.bind(work.switchSession);
  const pending = relocate('s1', ROUTE, () => {});
  await tick();
  clock.fire(PROVIDER_GROUP_RELOCATE_BOUND_MS);
  await assert.rejects(pending, /did not answer in time/);
  const outcomes: unknown[] = [];
  const first = source.drained().then(() => outcomes.push('drained'), error => outcomes.push(error));
  const second = source.drained().then(() => outcomes.push('drained'), error => outcomes.push(error));
  await tick();
  assert.deepEqual(outcomes, [], 'both drains wait while the switch may still return');
  clock.fire(PROVIDER_GROUP_RELOCATE_SETTLE_MS);
  await Promise.all([first, second]);
  const unsettled = new RegExp(`PRECONDITION_FAILED.*${PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.unsettled}`);
  assert.equal(outcomes.length, 2);
  for (const outcome of outcomes) assert.match(String(outcome), unsettled, 'a switch still out is never reported as drained');
  assert.equal(source.settling('s1'), true);
  assert.throws(() => source.assertSettled('s1'), new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy));
  await assert.rejects(relocate('s1', ROUTE, () => {}), new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy));
  assert.equal(work.calls.length, 1);
  await source.drained();
  assert.equal(clock.pending(), 0, 'a later drain does not wait for the switch already reported');
  work.gate.resolve();
  await tick();
  await tick();
  assert.equal(source.settling('s1'), false, 'the late return still clears the task');
  const next = stuck();
  next.gate.resolve();
  await source.bind(next.switchSession)('s1', ROUTE, () => {});
  assert.equal(next.calls.length, 1);
});

test('a drain that reaches its bound while the caller still waits on the switch aborts the switch and ends that wait', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const work = stuck();
  const pending = source.bind(work.switchSession)('s1', ROUTE, () => {});
  await tick();
  const draining = source.drained();
  await tick();
  assert.equal(work.calls[0].signal.aborted, false);
  clock.fire(PROVIDER_GROUP_RELOCATE_SETTLE_MS);
  const unsettled = new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.unsettled);
  await assert.rejects(draining, unsettled);
  await assert.rejects(pending, unsettled);
  assert.equal(work.calls[0].signal.aborted, true);
  assert.throws(() => work.calls[0].assertCurrent(), unsettled, 'the switch refuses its next step and its commit');
  assert.equal(source.settling('s1'), true);
  assert.equal(clock.pending(), 0, 'the relocate bound and recheck are cleared with the wait');
  work.gate.resolve();
  await tick();
  await tick();
  assert.equal(source.settling('s1'), false);
});

test('a check that fails at a recheck gives up at once and aborts the switch', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const work = stuck();
  let owner = true;
  const pending = source.bind(work.switchSession)('s1', ROUTE, () => { if (!owner) throw new Error('[PRECONDITION_FAILED] owner changed'); });
  await tick();
  owner = false;
  assert.equal(work.calls[0].signal.aborted, false);
  assert.throws(() => work.calls[0].assertCurrent(), /owner changed/, 'the switch sees a failed check before the next recheck');
  clock.fire(1_000);
  await assert.rejects(pending, /owner changed/);
  assert.equal(work.calls[0].signal.aborted, true);
  assert.throws(() => work.calls[0].assertCurrent(), /owner changed|aborted/);
  assert.equal(source.settling('s1'), true);
  work.gate.resolve();
  await source.drained();
  assert.equal(source.settling('s1'), false);
});

test('withdrawing the hub lifetime ends the wait at once and aborts the switch', async () => {
  const clock = manualTimers();
  const lifetime = new AbortController();
  const source = createProviderGroupRelocateSource({ lifetime: () => lifetime.signal, timers: clock.timers });
  const work = stuck();
  const pending = source.bind(work.switchSession)('s1', ROUTE, () => {});
  await tick();
  lifetime.abort(new Error('[PRECONDITION_FAILED] Provider group execution was withdrawn'));
  await assert.rejects(pending, /withdrawn/);
  assert.equal(work.calls[0].signal.aborted, true);
  assert.equal(clock.pending(), 0);
  work.gate.resolve();
  await source.drained();
});

test('a switch that finishes or fails on its own leaves nothing settling and is not aborted', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const signals: AbortSignal[] = [];
  await source.bind(async (_id, _route, control) => { signals.push(control.signal); })('s1', ROUTE, () => {});
  assert.equal(source.settling('s1'), false);
  await assert.rejects(source.bind(async (_id, _route, control) => {
    signals.push(control.signal);
    throw new Error('target refused the history');
  })('s1', ROUTE, () => {}), /target refused/);
  assert.equal(source.settling('s1'), false, 'a failed switch has returned, so the task is not held');
  assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);
  assert.equal(clock.pending(), 0);
});

test('a check that already fails never starts the switch', async () => {
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: manualTimers().timers });
  let started = 0;
  await assert.rejects(source.bind(async () => { started++; })('s1', ROUTE, () => { throw new Error('[PRECONDITION_FAILED] lost'); }), /lost/);
  assert.equal(started, 0);
  assert.equal(source.settling('s1'), false);
});

test('after a relocation is given up the same turn can neither write its route nor send until the switch returns', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const work = stuck();
  const steps: string[] = [];
  const target = source.guardTarget('s1', {
    assertCurrent: () => { steps.push('current'); },
    persistRoute: async check => { steps.push('route-start'); check(); steps.push('route'); },
    release: () => { steps.push('release'); },
  });
  const sends: string[] = [];
  let beforeSend: (() => void) | null = null;
  const pausedSend = Promise.withResolvers<void>();
  const dispatch = source.guardDispatch('s1', async (_route, check) => {
    sends.push('dispatch');
    beforeSend = check;
    await pausedSend.promise;
    check();
    sends.push('sent');
    return { kind: 'completed', result: 'ok' };
  });
  const inFlight = dispatch({ providerId: 'p', agentDeviceId: null }, () => {});
  await tick();
  const moving = source.bind(work.switchSession)('s1', ROUTE, () => {});
  await tick();
  clock.fire(PROVIDER_GROUP_RELOCATE_BOUND_MS);
  await assert.rejects(moving, /did not answer in time/);
  const busy = new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy);
  assert.throws(() => target.assertCurrent(), busy);
  await assert.rejects(target.persistRoute(() => {}), busy);
  pausedSend.resolve();
  await assert.rejects(inFlight, busy);
  assert.deepEqual(sends, ['dispatch'], 'a send that reaches its last check while settling never goes out');
  const refused = await dispatch({ providerId: 'p', agentDeviceId: null }, () => {});
  assert.equal(refused.kind, 'not-started');
  assert.match(String((refused as { error: unknown }).error), busy);
  assert.deepEqual(sends, ['dispatch'], 'a new dispatch is not started');
  target.release();
  assert.deepEqual(steps, ['release'], 'nothing reached the route write, and release still goes through');
  assert.ok(beforeSend);
  work.gate.resolve();
  await source.drained();
  target.assertCurrent();
  await target.persistRoute(() => {});
  assert.deepEqual(steps, ['release', 'current', 'route-start', 'route']);
  const settled = await source.guardDispatch('s1', async (_route, check) => { check(); return { kind: 'completed', result: 'ok' } as const; })(
    { providerId: 'p', agentDeviceId: null }, () => {});
  assert.equal(settled.kind, 'completed');
});

test('a relocation that settles while the route is being written still stops that write from counting', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const work = stuck();
  const writing = Promise.withResolvers<void>();
  const wrote = Promise.withResolvers<void>();
  const target = source.guardTarget('s1', {
    assertCurrent: () => {},
    persistRoute: async () => { writing.resolve(); await wrote.promise; },
    release: () => {},
  });
  const persisting = target.persistRoute(() => {});
  await writing.promise;
  const moving = source.bind(work.switchSession)('s1', ROUTE, () => {});
  await tick();
  clock.fire(PROVIDER_GROUP_RELOCATE_BOUND_MS);
  await assert.rejects(moving, /did not answer in time/);
  wrote.resolve();
  await assert.rejects(persisting, new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy));
  work.gate.resolve();
  await source.drained();
});

test('drained reaching its bound still aborts and fails when a second relocation arrives during the wait and the first settles on the same tick', async () => {
  const clock = manualTimers();
  const source = createProviderGroupRelocateSource({ lifetime: () => null, timers: clock.timers });
  const first = stuck();
  const second = stuck();
  const moving1 = source.bind(first.switchSession)('s1', ROUTE, () => {});
  await tick();
  const draining = source.drained();
  const moving2 = source.bind(second.switchSession)('s2', ROUTE, () => {});
  await tick();
  clock.fire(PROVIDER_GROUP_RELOCATE_SETTLE_MS);
  first.gate.resolve();
  await assert.rejects(draining, new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.unsettled));
  await assert.rejects(moving2, new RegExp(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.unsettled));
  assert.equal(second.calls[0].signal.aborted, true);
  assert.equal(source.settling('s2'), true);
  await moving1.catch(() => {});
  second.gate.resolve();
  await tick();
  assert.equal(source.settling('s2'), false);
});
