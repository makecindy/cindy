import assert from 'node:assert/strict';
import test from 'node:test';
import { createMaintenanceDrain, hostMaintenanceSources } from './maintenance-drain.ts';
import { idleMaintenanceSources } from './test-support/maintenance-activity.ts';

import { OrcaWorkerPermissionConfirmBridge } from '../../desktop/src/main/maker-ipc/orcaWorkerPermissionConfirmBridge.ts';
import { GhostGrantConfirmBridge } from '../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.ts';
import { GhostSetupInteractionBridge } from '../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.ts';
import { MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.ts';

function manualClock() {
  let now = 0;
  let due = 0;
  let tick: (() => void) | undefined;
  return {
    now: () => now,
    schedule(fn: () => void, ms: number) {
      assert.equal(tick, undefined);
      due = now + ms;
      tick = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clear() { tick = undefined; },
    advance(time: number) {
      now = time;
      if (tick && due <= now) {
        const fn = tick;
        tick = undefined;
        fn();
      }
    },
  };
}

test('maintenance treats both unavailable Host plugin activity sources as unknown and releases the fence', async () => {
  const sources = hostMaintenanceSources(idleMaintenanceSources());
  const gate = createMaintenanceDrain(sources, () => {});
  const attempt = gate.prepare(new AbortController().signal);
  assert.equal(await attempt.result, 'deferred');
  assert.deepEqual(attempt.blockers, [
    { category: 'terminal', count: null }, { category: 'ghost', count: null }, { category: 'slot', count: null },
  ]);
  assert.equal(hostMaintenanceSources({ ...idleMaintenanceSources(), terminal: () => 2 }).terminal(), 2);
  assert.equal(gate.closed, false);
  assert.equal(attempt.commitIfDrained(() => assert.fail('must not stop')), false);
});

test('maintenance deadline belongs to the click and expiry cannot authorize a later stop', async () => {
  const clock = manualClock();
  let wakes = 0;
  let turns = 2;
  let terminals = 1;
  const gate = createMaintenanceDrain({ ...idleMaintenanceSources(), turn: () => turns, terminal: () => terminals },
    () => { wakes++; }, clock);
  const oldAdmission = gate.captureAdmission();
  const attempt = gate.prepare(new AbortController().signal);
  assert.deepEqual(attempt.blockers, [{ category: 'turn', count: 2 }, { category: 'terminal', count: 1 }]);
  assert.throws(() => gate.prepare(new AbortController().signal), /MAINTENANCE_RETRY/);
  turns = 0;
  clock.advance(14_999);
  assert.deepEqual(attempt.blockers, [{ category: 'terminal', count: 1 }]);
  assert.equal(gate.closed, true);
  clock.advance(15_000);
  assert.equal(gate.closed, false);
  assert.equal(await attempt.result, 'deferred');
  assert.equal(wakes, 1);
  assert.throws(oldAdmission, /MAINTENANCE_RETRY/);
  terminals = 0;
  const next = gate.prepare(new AbortController().signal);
  attempt.cancel();
  assert.equal(gate.closed, true);
  assert.equal(await next.result, 'drained');
  assert.equal(attempt.commitIfDrained(() => assert.fail()), false);
  assert.equal(next.commitIfDrained(() => true), true);
  assert.equal(next.commitIfDrained(() => assert.fail()), false);
  clock.advance(60_000);
  assert.equal(gate.closed, true);
});

test('maintenance releases on a pending answer, a failed probe, a disconnected caller or a refused commit', async () => {
  let pending = 1;
  let bad = false;
  let writes = 0;
  const sources = { ...idleMaintenanceSources(), interaction: () => pending, terminal: () => {
    if (bad) throw Error('no activity snapshot');
    return 0;
  }, 'queue-write': () => writes };
  const gate = createMaintenanceDrain(sources, () => {});
  const owner = new AbortController();
  const human = gate.prepare(owner.signal);
  assert.equal(gate.closed, false);
  assert.equal(await human.result, 'deferred');
  pending = 0;
  bad = true;
  const unknown = gate.prepare(owner.signal);
  assert.equal(await unknown.result, 'deferred');
  assert.deepEqual(unknown.blockers, [{ category: 'terminal', count: null }]);
  bad = false;
  const ready = gate.prepare(owner.signal);
  assert.equal(await ready.result, 'drained');
  writes = 1;
  assert.equal(ready.commitIfDrained(() => assert.fail('write began after first snapshot')), false);
  assert.equal(gate.closed, false);
  const waiting = gate.prepare(owner.signal);
  owner.abort();
  assert.equal(await waiting.result, 'deferred');
  writes = 0;
  const refused = gate.prepare(new AbortController().signal);
  assert.equal(await refused.result, 'drained');
  assert.equal(refused.commitIfDrained(() => false), false);
  assert.equal(gate.closed, false);
});

test('maintenance observes Orca, file and plugin confirmations before and after the first drained result', async () => {
  const broadcast = (channel: string) => {
    if (channel === MAKER_PUSH.INTERACTION_REQUEST) gate.onHostEvent?.({ type: 'interaction_request' });
  };
  const orca = new OrcaWorkerPermissionConfirmBridge({ broadcast });
  const files = new GhostGrantConfirmBridge({ broadcast });
  const plugins = new GhostSetupInteractionBridge({ broadcast });
  const { interaction } = hostMaintenanceSources(idleMaintenanceSources(), {
    orca: () => orca.pendingSnapshots().length, files: () => files.pendingSnapshots().length,
    plugins: () => plugins.pendingSnapshots().length,
  });
  const gate = createMaintenanceDrain({ ...idleMaintenanceSources(), interaction }, () => {});
  for (const request of [
    () => { void orca.request('s', { title: 'test', description: 'test' }); },
    () => { void files.request('s', { ghostId: 'test', ghostName: 'test', lane: 'attachments', items: [] }); },
    () => plugins.open('s', { kind: 'plugin_setup', revision: 1, requestId: 'setup', ghost: { id: 'g', name: 'g' }, steps: [] }, () => {}),
  ]) {
    const ready = gate.prepare(new AbortController().signal);
    assert.equal(await ready.result, 'drained');
    try {
      request();
      assert.equal(interaction(), 1);
      assert.equal(gate.closed, false);
      const now = gate.prepare(new AbortController().signal);
      assert.equal(await now.result, 'deferred');
      assert.deepEqual(now.blockers, [{ category: 'interaction', count: 1 }]);
    } finally {
      orca.cleanupForSession('s', 'session_closed');
      files.cleanupForSession('s', 'session_closed');
      plugins.close('setup', 'closed');
    }
    assert.equal(ready.commitIfDrained(() => assert.fail()), false);
  }
});

test('maintenance revokes drained attempts while an activity probe is temporarily unknown', async () => {
  const clock = manualClock();
  let count: number | null = 0;
  const gate = createMaintenanceDrain({ ...idleMaintenanceSources(), terminal: () => count }, () => {}, clock);
  const attempt = gate.prepare(new AbortController().signal);
  await attempt.result;
  count = null;
  clock.advance(100);
  count = 0;
  assert.equal(gate.closed, false);
  assert.equal(attempt.commitIfDrained(() => assert.fail()), false);
});
