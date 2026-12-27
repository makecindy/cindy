import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderGroupContinuityGate } from './continuityGrantCore.js';
import { createProviderGroupContinuityExecutorGate } from './continuityExecutorGateCore.js';

const ORIGIN = 'owner-computer';
const CONTROLLER = 'controller-1';
const GRANT = { id: 'g1', group: 'team', controller: CONTROLLER, providerId: 'anthropic', agentKind: 'claude-code', model: 'm', fastPolicyRequired: false, remainingMs: 600_000 };
const PREPARE = { action: 'continuity-prepare', grant: GRANT };
const INSPECT = { action: 'continuity-inspect', id: 'g1', ownerDeviceId: ORIGIN, sessionId: 'session-1' };
const ADMIT = { action: 'continuity-admit', id: 'g1', ownerDeviceId: ORIGIN, sessionId: 'session-1' };

function harness() {
  const state = { owner: 'owner-a', hold: 0, held: false, route: true, gate: true, current: true, wall: 1_000, mono: 1_000, fastRequired: false };
  const bound: Array<{ origin: string; sessionId: string }> = [];
  let onBind: (() => void) | undefined;
  let checksLeft = Infinity;
  const gateFor = (live: () => boolean): ProviderGroupContinuityGate => ({
    signal: new AbortController().signal,
    assertCurrent() { if (!state.current) throw Object.assign(new Error('[PRECONDITION_FAILED] link'), { code: 'PRECONDITION_FAILED' }); },
    assertBeforeSend() {
      if (!state.current || !live()) throw Object.assign(new Error('[PRECONDITION_FAILED] stale'), { code: 'PRECONDITION_FAILED' });
    },
  });
  const gate = gateFor(() => state.gate && checksLeft-- > 0);
  const executor = createProviderGroupContinuityExecutorGate({
    ownerKey: () => state.owner,
    holdGeneration: () => state.hold,
    isProfileHeld: () => state.held,
    captureRoute: () => () => state.route,
    inspect: async () => ({ running: 1, fastPolicyRequired: state.fastRequired }),
    async bindFast(origin, _grant, sessionId, current) {
      if (!current()) throw new Error('[ACCESS_REVOKED] stale');
      onBind?.();
      if (!current()) throw new Error('[ACCESS_REVOKED] stale');
      bound.push({ origin, sessionId });
    },
    wall: () => state.wall,
    mono: () => state.mono,
  });
  return {
    state, bound, executor, gate,
    send: (raw: unknown, from = ORIGIN, useGate = gate) => executor.handle(from, raw, useGate),
    onBind(step: (() => void) | undefined) { onBind = step; },
    allowChecks(count: number) { checksLeft = count; },
  };
}

test('normal path: the owner prepares, the controller inspects and admits, and the grant stays usable', async () => {
  const h = harness();
  assert.deepEqual(await h.send(PREPARE), { id: 'g1', remainingMs: 600_000 });
  assert.deepEqual(await h.send(INSPECT, CONTROLLER), { id: 'g1', remainingMs: 600_000, running: 1 });
  assert.deepEqual(await h.send(ADMIT, CONTROLLER), { id: 'g1', remainingMs: 600_000, running: 1 });
});

test('prepare and admit need the commit gate; revoke and inspect only need the link', async () => {
  const h = harness();
  h.state.gate = false;
  await assert.rejects(h.send(PREPARE), { code: 'PRECONDITION_FAILED' });
  h.state.gate = true;
  await h.send(PREPARE);
  h.state.gate = false;
  await assert.rejects(h.send(ADMIT, CONTROLLER), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await h.send(INSPECT, CONTROLLER), { id: 'g1', remainingMs: 600_000, running: 1 });
  assert.deepEqual(await h.send({ action: 'continuity-revoke', id: 'g1' }), { ok: true });
  await assert.rejects(h.send(INSPECT, CONTROLLER), /ACCESS_REVOKED/);
  h.state.current = false;
  await assert.rejects(h.send({ action: 'continuity-revoke', id: 'g1' }), { code: 'PRECONDITION_FAILED' });
});

test('a grant received just before the request went stale is withdrawn, not left behind', async () => {
  const h = harness();
  h.allowChecks(1);
  await assert.rejects(h.send(PREPARE), { code: 'PRECONDITION_FAILED' });
  h.allowChecks(Infinity);
  await assert.rejects(h.send(INSPECT, CONTROLLER), /ACCESS_REVOKED/);
  await assert.rejects(h.send(PREPARE), /ACCESS_REVOKED/);
});

for (const [label, mutate] of [
  ['a hold starts', (s: ReturnType<typeof harness>['state']) => { s.held = true; }],
  ['the hold generation moves', (s: ReturnType<typeof harness>['state']) => { s.hold += 1; s.held = false; }],
  ['the owner switches', (s: ReturnType<typeof harness>['state']) => { s.owner = 'owner-b'; }],
  ['the route is revoked', (s: ReturnType<typeof harness>['state']) => { s.route = false; }],
] as const) {
  test(`held grants stop working once ${label}`, async () => {
    const h = harness();
    await h.send(PREPARE);
    mutate(h.state);
    await assert.rejects(h.send(INSPECT, CONTROLLER), /ACCESS_REVOKED/);
    await assert.rejects(h.send(ADMIT, CONTROLLER));
  });
}

test('admission binds the fast policy only under the request gate and stops when it goes stale mid-bind', async () => {
  const h = harness();
  h.state.fastRequired = true;
  await h.send(PREPARE);
  assert.deepEqual(await h.send(ADMIT, CONTROLLER), { id: 'g1', remainingMs: 600_000, running: 1 });
  assert.deepEqual(h.bound, [{ origin: ORIGIN, sessionId: 'session-1' }]);
  h.onBind(() => { h.state.gate = false; });
  await assert.rejects(h.send({ ...ADMIT, sessionId: 'session-2' }, CONTROLLER));
  assert.equal(h.bound.length, 1);
});

test('device invalidation and close retire grants; malformed requests are invalid', async () => {
  const h = harness();
  await h.send(PREPARE);
  assert.equal(h.executor.invalidateDevice(CONTROLLER), 1);
  await assert.rejects(h.send(INSPECT, CONTROLLER), /ACCESS_REVOKED/);
  await h.send({ ...PREPARE, grant: { ...GRANT, id: 'g2' } });
  h.executor.close();
  await assert.rejects(h.send({ ...INSPECT, id: 'g2' }, CONTROLLER), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.send({ action: 'continuity-nope' }), /INVALID_PARAMS/);
});

test('retireStale drops only grants whose capture no longer holds and keeps them closed', async () => {
  const h = harness();
  await h.send(PREPARE);
  assert.equal(h.executor.retireStale(), 0);
  assert.deepEqual(await h.send(INSPECT, CONTROLLER), { id: 'g1', remainingMs: 600_000, running: 1 });
  h.state.route = false;
  assert.equal(h.executor.retireStale(), 1);
  h.state.route = true;
  await assert.rejects(h.send(INSPECT, CONTROLLER), /ACCESS_REVOKED/);
});
