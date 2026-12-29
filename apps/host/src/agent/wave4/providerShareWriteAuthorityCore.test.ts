import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { createShareWriteAuthority, type ShareWriteLease } from './providerShareWriteAuthorityCore.js';

function coded(code: string): never {
  throw Object.assign(new Error(code), { code });
}

function lease(profile = 'p1') {
  const state = { revoked: false, delivery: true };
  const value: ShareWriteLease & { state: typeof state } = {
    profile, state,
    assertCurrent() { if (state.revoked) coded('WRITE_LEASE_LOST'); },
    assertDeliveryCurrent() { if (!state.delivery) coded('DELIVERY_LOST'); },
  };
  return value;
}

function harness() {
  const state = {
    lease: lease() as ReturnType<typeof lease> | null, profile: 'p1', stamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
    scope: 'scope-1' as string | null, hold: 0, policy: 0, authenticated: true, boundary: false, held: false,
  };
  const authority = createShareWriteAuthority({
    lease: () => state.lease, leaseProfile: () => state.profile, ownerStamp: () => state.stamp,
    shareScope: () => state.scope, holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary, isProfileHeld: () => state.held,
  });
  return { state, authority };
}

const changed = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /Provider share scope changed/.test(error.message ?? '');
const unavailable = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /no longer available/.test(error.message ?? '');
const code = (expected: string) => (error: { code?: string }) => error.code === expected;

test('a grant stays valid until one of the caller, lease, owner, scope, hold or policy dimensions moves', () => {
  const moves: Array<[string, (s: ReturnType<typeof harness>['state']) => void, (error: { code?: string; message?: string }) => boolean]> = [
    ['lease revoked', s => { s.lease!.state.revoked = true; }, code('WRITE_LEASE_LOST')],
    ['lease replaced', s => { s.lease = lease(); }, changed],
    ['lease gone', s => { s.lease = null; }, changed],
    ['lease profile', s => { s.profile = 'p2'; }, changed],
    ['delivery lost', s => { s.lease!.state.delivery = false; }, code('DELIVERY_LOST')],
    ['owner stamp', s => { s.stamp = { dataOwnerId: 'u1', ownerGeneration: 2 }; }, changed],
    ['account', s => { s.stamp = { dataOwnerId: 'u2', ownerGeneration: 1 }; }, changed],
    ['share scope', s => { s.scope = 'scope-2'; }, changed],
    ['share scope gone', s => { s.scope = null; }, changed],
    ['hold generation', s => { s.hold = 1; }, changed],
    ['policy generation', s => { s.policy = 1; }, changed],
    ['signed out', s => { s.authenticated = false; }, changed],
    ['boundary', s => { s.boundary = true; }, changed],
    ['profile held', s => { s.held = true; }, unavailable],
  ];
  for (const [label, move, expected] of moves) {
    const { state, authority } = harness();
    const grant = authority.capture();
    grant.check();
    move(state);
    assert.throws(() => grant.check(), expected, label);
    assert.throws(() => grant.beforeDispatch()(), expected, label);
  }
});

test('a profile hold blocks writes but still lets the grant read', () => {
  const { state, authority } = harness();
  const grant = authority.capture();
  state.held = true;
  grant.deliver();
  assert.throws(() => grant.check(), unavailable);
  assert.throws(() => authority.capture(), unavailable);
  assert.equal(authority.current(), false);
  assert.equal(authority.readable(), true);
});

test('checks report the caller first, then the lease, then the hold, then the generation', () => {
  const { state, authority } = harness();
  let callerGone = false;
  const grant = authority.capture(() => { if (callerGone) coded('CALLER_GONE'); });
  state.policy = 1;
  assert.throws(() => grant.check(), changed);
  state.held = true;
  assert.throws(() => grant.check(), unavailable);
  state.scope = null;
  assert.throws(() => grant.deliver(), unavailable);
  assert.throws(() => authority.capture(), unavailable);
  state.lease!.state.revoked = true;
  assert.throws(() => grant.check(), code('WRITE_LEASE_LOST'));
  callerGone = true;
  assert.throws(() => grant.check(), code('CALLER_GONE'));
});

test('capture refuses without a session lease, a share scope, a signed-in account or outside a boundary', () => {
  const refusals: Array<[string, (s: ReturnType<typeof harness>['state']) => void]> = [
    ['no lease', s => { s.lease = null; }],
    ['other profile lease', s => { s.profile = 'p2'; }],
    ['no scope', s => { s.scope = null; }],
    ['signed out', s => { s.authenticated = false; }],
    ['boundary', s => { s.boundary = true; }],
  ];
  for (const [label, move] of refusals) {
    const { state, authority } = harness();
    move(state);
    assert.throws(() => authority.capture(), changed, label);
    assert.throws(() => authority.assertCurrent(), changed, label);
    assert.equal(authority.current(), false, label);
  }
  const revoked = harness();
  revoked.state.lease!.state.revoked = true;
  assert.throws(() => revoked.authority.capture(), code('WRITE_LEASE_LOST'));
  const caller = harness();
  assert.throws(() => caller.authority.capture(() => coded('CALLER_GONE')), code('CALLER_GONE'));
});

test('invalidate retires every earlier grant and close retires the authority for good', () => {
  const { authority } = harness();
  const first = authority.capture();
  authority.invalidate();
  assert.throws(() => first.check(), changed);
  assert.throws(() => first.deliver(), changed);
  const second = authority.capture();
  second.check();
  authority.close();
  assert.throws(() => second.check(), changed);
  assert.throws(() => authority.capture(), changed);
  assert.equal(authority.readable(), false);
});

test('beforeDispatch runs the grant check before the extra dispatch check', () => {
  const { state, authority } = harness();
  const order: string[] = [];
  const grant = authority.capture();
  const dispatch = grant.beforeDispatch(() => { order.push('extra'); });
  dispatch();
  assert.deepEqual(order, ['extra']);
  state.policy = 1;
  assert.throws(() => dispatch(), changed);
  assert.deepEqual(order, ['extra']);
});

test('precise turns a folded scope change back into the check that actually failed', async () => {
  const run = (lose: () => void) => async () => { lose(); throw new ProviderShareScopeChangedError(); };
  {
    const { state, authority } = harness();
    const grant = authority.capture();
    await assert.rejects(grant.precise(run(() => { state.lease!.state.revoked = true; })), code('WRITE_LEASE_LOST'));
  }
  {
    let gone = false;
    const { authority } = harness();
    const grant = authority.capture(() => { if (gone) coded('CALLER_GONE'); });
    await assert.rejects(grant.precise(run(() => { gone = true; })), code('CALLER_GONE'));
  }
  {
    const { state, authority } = harness();
    const grant = authority.capture();
    await assert.rejects(grant.precise(run(() => { state.held = true; })), unavailable);
  }
  {
    const { authority } = harness();
    const grant = authority.capture();
    await assert.rejects(grant.precise(run(() => undefined)), ProviderShareScopeChangedError);
  }
  {
    const { state, authority } = harness();
    const grant = authority.capture();
    await assert.rejects(grant.precise(async () => { state.lease!.state.revoked = true; throw new Error('server said no'); }), /server said no/);
    assert.equal(await grant.precise(async () => 'ok').catch(() => 'refused'), 'ok');
  }
});

function receiptHarness(withDeliveryScope: boolean) {
  const state = {
    lease: lease() as ReturnType<typeof lease> | null, profile: 'p1', stamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
    scope: 'scope-1' as string | null, hold: 0, policy: 0, authenticated: true, boundary: false, held: false, endpoint: 'e1',
  };
  const authority = createShareWriteAuthority({
    lease: () => state.lease, leaseProfile: () => state.profile, ownerStamp: () => state.stamp,
    shareScope: () => state.scope, holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary, isProfileHeld: () => state.held,
    ...(withDeliveryScope ? { deliveryScope: () => (state.authenticated && !state.boundary ? `${state.stamp.dataOwnerId}:${state.endpoint}` : null) } : {}),
  });
  const holdOnly = {
    hold() { state.held = true; state.scope = null; state.hold++; },
    release() { state.held = false; state.scope = `scope-after-${state.hold}`; },
  };
  return { state, authority, holdOnly };
}

test('a write committed before a hold keeps its receipt through the hold and after release, while deliver alone cannot', () => {
  const plain = receiptHarness(false);
  const before = plain.authority.capture();
  plain.holdOnly.hold();
  assert.throws(() => before.deliver(), unavailable);
  assert.throws(() => before.receipt(), unavailable);
  plain.holdOnly.release();
  assert.throws(() => before.receipt(), changed);

  const { authority, holdOnly } = receiptHarness(true);
  const grant = authority.capture();
  holdOnly.hold();
  grant.receipt();
  assert.throws(() => grant.check(), unavailable);
  holdOnly.release();
  grant.receipt();
  assert.throws(() => grant.deliver(), changed);
  assert.throws(() => grant.check(), changed);
});

test('a receipt is refused once the real owner or the actual authorization moves, even with no hold involved', () => {
  const moves: Array<[string, (s: ReturnType<typeof receiptHarness>['state'], a: ReturnType<typeof receiptHarness>['authority']) => void, (error: { code?: string; message?: string }) => boolean]> = [
    ['account', s => { s.stamp = { dataOwnerId: 'u2', ownerGeneration: 1 }; }, changed],
    ['owner generation', s => { s.stamp = { dataOwnerId: 'u1', ownerGeneration: 2 }; }, changed],
    ['endpoint', s => { s.endpoint = 'e2'; }, changed],
    ['policy generation', s => { s.policy = 1; }, changed],
    ['signed out', s => { s.authenticated = false; }, changed],
    ['boundary', s => { s.boundary = true; }, changed],
    ['lease replaced', s => { s.lease = lease(); }, changed],
    ['lease profile', s => { s.profile = 'p2'; }, changed],
    ['delivery lost', s => { s.lease!.state.delivery = false; }, code('DELIVERY_LOST')],
    ['invalidated', (_s, a) => a.invalidate(), changed],
    ['closed', (_s, a) => a.close(), changed],
  ];
  for (const [label, move, expected] of moves) {
    const { state, authority } = receiptHarness(true);
    const grant = authority.capture();
    grant.receipt();
    move(state, authority);
    assert.throws(() => grant.receipt(), expected, label);
  }
});
