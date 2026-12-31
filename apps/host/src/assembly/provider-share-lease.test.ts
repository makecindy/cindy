import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { providerShareGuestPeer, type RemoteAgentRequest } from '@cindy/device-link';
import type { DirectSwitchPorts } from '../agent/wave4/providerShareDirectSwitchCore.js';
import type { ShareLeaseScope } from '../agent/wave4/providerShareLeaseCore.js';
import type { createHostShareDelegation } from './provider-share-delegation.js';
import { createHostShareLease } from './provider-share-lease.js';

type Request = Extract<RemoteAgentRequest, { op: 'delegate' }>;
type Standby = Extract<RemoteAgentRequest, { op: 'standby-admit' }>;
type Approval = Extract<Awaited<ReturnType<ShareLeaseScope['check']>>, { active: true }>;
type Guard = Parameters<DirectSwitchPorts['delegation']['delegate']>[2];
const owner = 'owner-pc';
const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
const grant: Request = { op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc',
  sessionId: 'main', providerId: 'provider', model: 'model', generation: randomUUID(), cleanupEpoch: 3 };
const standby = { agentKind: 'codex' as const, limit: 1 };
const admission: Standby = { op: 'standby-admit', sessionId: 'child', sourceSessionId: 'main', admissionId: randomUUID(),
  agentKind: 'codex', model: 'model' };
const fastPolicy = { group: 'group', revision: 1, allowFast: false };

function fixture() {
  const controller = new AbortController();
  const state = {
    wall: 100_000, mono: 10_000, alive: true, hold: false, enabled: true, revoked: false, allowed: true,
    control: 1, epoch: 'a', fence: 'none' as ReturnType<ShareLeaseScope['fence']>,
    approval: { active: true, generation: grant.generation!, expiresAt: 3_700_000, proofId: 'proof', ownerDeviceId: owner } as Approval,
    online: true, running: 0, origins: [] as string[], calls: [] as string[], captured: [] as (() => Promise<void>)[],
  };
  const guard: Guard = {
    signal: controller.signal,
    current() { if (!state.alive) throw Error('retired'); },
    check() { if (state.hold) throw Error('hold'); },
  };
  const routes: Pick<ReturnType<typeof createHostShareDelegation>, 'check' | 'proof'> = {
    async check(value, expected, options) {
      assert.equal(value.executorDeviceId, 'worker');
      assert.ok(expected);
      state.calls.push(options?.linkedShareAgentNet ? 'linked' : 'check');
      return { ...state.approval, proofId: state.approval.proofId || undefined };
    },
    proof() {
      return state.online ? { ...state.approval, proofId: state.approval.proofId ?? 'proof' } : null;
    },
  };
  const scope: ShareLeaseScope = {
    owner: 'account', device: 'worker', signal: controller.signal,
    control: () => ({ enabled: state.enabled, epoch: state.control, revoked: () => state.revoked }),
    provider: () => ({ allowed: state.allowed, epoch: state.epoch }),
    fence: () => state.fence,
    ...routes,
    async running() { return new Map([['provider', state.running]]); },
    origin(_, id, source, admit) {
      admit();
      assert.equal(source, owner);
      state.origins.push(id);
    },
    async receive(_, id, source, policy, admit) {
      admit();
      assert.equal(id, 'main');
      assert.equal(source, owner);
      assert.deepEqual(policy, fastPolicy);
      state.calls.push('policy');
    },
    suppress(_, id, source, group, admit) {
      admit();
      assert.equal(id, 'main');
      assert.equal(source, owner);
      assert.equal(group, fastPolicy.group);
      state.calls.push('suppress');
    },
    availability: {
      async prepare(_, id) { state.calls.push('prepare:' + id); },
      async accept(row, guard, execution) {
        guard.check();
        state.calls.push('accept:' + (execution ?? row.sessionId));
      },
      async complete(row, execution) { state.calls.push('done:' + execution + ':' + row.generation); },
    },
  };
  const api = createHostShareLease(scope, () => state.alive ? scope : null, { wall: () => state.wall, mono: () => state.mono });
  const direct: DirectSwitchPorts['delegation'] = api.delegation;
  const send = (changes: Partial<Request> = {}, source = owner) => direct.delegate(source, { ...grant, ...changes }, guard);
  const revoke = (changes: Partial<Request> = {}, source = owner) => send({ action: 'revoke', ...changes }, source);
  const admit = (changes: Partial<Standby> = {}) => direct.admitStandby(peer, { ...admission, ...changes }, guard);
  const forget = (epoch = 3, confirmed = false, source = owner) => direct.forget(source, peer, epoch, confirmed, guard);
  const begin = (id = 'child') => direct.beginDelegatedTurn(peer, id, 'run', (finish, local) => {
    state.captured.push(finish);
    if (local) state.calls.push('local');
  }, guard);
  const release = (generation = admission.admissionId) =>
    direct.releaseStandby(peer, { op: 'direct-release', sessionId: 'child', generation }, guard);
  const receipt = (id = 'main') => {
    const read = api.captureReceipt(peer, id);
    assert.ok(read);
    return read;
  };
  const allowed = (id = 'main') => direct.sessionAllowed(peer, id);
  const available = () => api.applyAvailability(owner, grant, { ...state.approval, proofId: undefined }, guard);
  return { controller, state, scope, guard, api, direct, send, revoke, admit, forget, begin, release, receipt, allowed, available };
}

test('lease assembly is loaded only by the shared execution, and has no global writer or polling', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-lease|providerShareLeaseCore|createShareLeaseCore|createHostShareLease/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareExecutorGuestCore.ts', 'agent/wave4/providerShareExecutorSourcesCore.ts',
    'agent/wave4/providerShareLeaseCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-executor-guest.ts',
    'assembly/provider-share-lease.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|registerHost|hostIpcEntries|hostIpcDomains/);
  const { scope } = fixture();
  assert.throws(() => createHostShareLease({ ...scope, device: '' }, () => scope));
});

test('exact guest model and owner are exposed only for the delegated session', async () => {
  const f = fixture();
  assert.equal(await f.send({ linkedShareAgentNet: true, fastPolicy }), false);
  assert.deepEqual(f.state.calls, ['linked', 'policy']);
  assert.deepEqual(f.state.origins, ['main']);
  assert.equal(f.api.ownerDevice(peer, 'main'), owner);
  assert.equal(f.direct.sessionDelegated(peer, 'main'), true);
  assert.equal(f.api.modelAllowed(peer, 'model', 'main'), true);
  assert.equal(f.api.modelAllowed(peer, 'other', 'main'), false);
  assert.equal(f.api.modelAllowed(peer, 'model', 'wrong'), false);
  assert.equal(f.api.denial(peer), null);
  assert.equal(f.api.guestAccess(peer)?.providerId, 'provider');
  assert.ok(Object.isFrozen(f.api.taskAccess(peer, 'main')));
  assert.equal(f.direct.sessionDelegated(peer, 'other'), false);
  assert.equal(f.api.captureReceipt(peer, 'unknown'), null);
});

for (const [name, source] of Object.entries({ self: 'worker', guest: 'guest-pc', empty: '', peer })) {
  test('reject invalid owner ' + name, async () => {
    const f = fixture();
    await assert.rejects(f.send({}, source));
    assert.deepEqual(f.state.calls, []);
  });
}

for (const [name, change] of Object.entries({ generation: { generation: undefined }, session: { sessionId: '/' },
  executor: { guestDeviceId: 'worker' }, epoch: { cleanupEpoch: -1 }, capacity: { standby: { ...standby, limit: 17 } } })) {
  test('invalid delegate field ' + name, async () => {
    const f = fixture();
    await assert.rejects(f.send(change));
    assert.deepEqual(f.state.calls, []);
  });
}

for (const [name, change] of Object.entries({ owner: { ownerDeviceId: 'another' }, generation: { generation: randomUUID() },
  elapsed: { expiresAt: 100_000 }, invalid: { expiresAt: Infinity } })) {
  test('proof rejects ' + name, async () => {
    const f = fixture();
    Object.assign(f.state.approval, change);
    await assert.rejects(f.send());
    assert.deepEqual(f.state.origins, []);
    assert.deepEqual(f.api.leases(), []);
  });
}

test('negative proof never reaches the policy store', async () => {
  const f = fixture();
  f.scope.check = async () => ({ active: false });
  await assert.rejects(f.send({ fastPolicy }));
  assert.deepEqual(f.state.calls, []);
});

for (const [name, change] of Object.entries({ login: { alive: false }, permission: { allowed: false },
  control: { enabled: false }, owner: { revoked: true }, hold: { hold: true }, fence: { fence: 'pending_cleanup' },
  unreadable: { fence: 'unreadable' }, providerEpoch: { epoch: 'b' }, controlEpoch: { control: 2 } })) {
  test('grant rechecks after wait ' + name, async () => {
    const f = fixture();
    const pending = f.send();
    Object.assign(f.state, change);
    await assert.rejects(pending);
    assert.deepEqual(f.state.origins, []);
  });
}

test('failed policy update suppresses fast use for this binding', async () => {
  const f = fixture();
  f.scope.receive = async () => { throw Error('conflict'); };
  await f.send({ fastPolicy });
  assert.deepEqual(f.state.calls, ['check', 'suppress']);
  assert.ok(f.allowed());
});

test('revocation in policy callback cannot publish the old lease', async () => {
  const f = fixture();
  f.scope.receive = async () => { await f.revoke(); };
  await assert.rejects(f.send({ fastPolicy }));
  assert.deepEqual(f.state.origins, []);
});

test('expiry in policy callback prevents writing the origin', async () => {
  const f = fixture();
  f.scope.receive = async () => { f.state.wall = f.state.approval.expiresAt; };
  await assert.rejects(f.send({ fastPolicy }));
  assert.deepEqual(f.state.origins, []);
});

test('policy fallback cannot write after hold', async () => {
  const f = fixture();
  f.scope.receive = async () => { f.state.hold = true; throw Error('unavailable'); };
  await assert.rejects(f.send({ fastPolicy }), /hold/);
  assert.deepEqual(f.state.calls, ['check']);
});

test('pending grant can only be revoked by its issuer', async () => {
  const f = fixture();
  const pending = f.send();
  assert.equal(f.api.denial(peer), 'delegation-pending');
  const foreign = f.revoke({}, 'foreign');
  await pending;
  assert.equal(await foreign, false);
  assert.ok(f.allowed());
});

test('superseded grant cannot overwrite a new generation', async () => {
  const f = fixture();
  const pending = f.send();
  f.state.approval.generation = randomUUID();
  const next = f.send({ generation: f.state.approval.generation, cleanupEpoch: 4 });
  await assert.rejects(pending);
  await next;
  assert.equal(f.receipt()()?.generation, f.state.approval.generation);
});

test('a lower epoch cannot supersede an in-flight grant', async () => {
  const f = fixture();
  const waiting = f.send();
  await assert.rejects(f.send({ cleanupEpoch: 2 }));
  await waiting;
  assert.ok(f.allowed());
});

test('one issuer per guest even across sessions', async () => {
  const f = fixture();
  await f.send();
  f.state.approval.ownerDeviceId = 'foreign';
  let captured = 0;
  const control = f.scope.control;
  f.scope.control = () => { captured++; return control(); };
  await assert.rejects(f.send({ sessionId: 'other' }, 'foreign'));
  assert.equal(captured, 0);
  assert.equal(f.api.leases().length, 1);
});

test('mutation of request after capture cannot redirect approval', async () => {
  const f = fixture();
  const request = { ...grant };
  const result = f.direct.delegate(owner, request, f.guard);
  request.sessionId = 'other';
  request.model = 'changed';
  await result;
  assert.ok(f.allowed());
  assert.equal(f.allowed('other'), false);
  assert.equal(f.api.modelAllowed(peer, 'model', 'main'), true);
});

for (const [name, change] of Object.entries({ permission: { allowed: false }, control: { enabled: false },
  revoked: { revoked: true }, providerEpoch: { epoch: 'changed' }, controlEpoch: { control: 2 },
  unreadable: { fence: 'unreadable' }, login: { alive: false } })) {
  test('live session stops after ' + name, async () => {
    const f = fixture();
    await f.send();
    Object.assign(f.state, change);
    assert.equal(f.allowed(), false);
    assert.equal(f.api.guestAccess(peer), null);
    assert.equal(f.api.captureReceipt(peer, 'main'), null);
  });
}

for (const axis of ['mono', 'wall'] as const) {
  test('lease capped at thirty minutes on ' + axis, async () => {
    const f = fixture();
    await f.send();
    const receipt = f.receipt();
    f.state[axis] += 1_800_000;
    assert.equal(f.allowed(), false);
    assert.equal(f.api.denial(peer), 'delegation-expired');
    assert.equal(receipt()?.generation, grant.generation);
    f.state[axis] += 300_000;
    assert.equal(receipt(), null);
  });
}

test('revocation keeps only a short receipt window', async () => {
  const f = fixture();
  await f.send();
  const receipt = f.receipt();
  assert.equal(await f.revoke({ generation: randomUUID() }), false);
  assert.equal(await f.revoke({}, 'foreign'), false);
  assert.ok(f.allowed());
  assert.equal(await f.revoke(), true);
  assert.equal(f.api.denial(peer), 'delegation-revoked');
  assert.equal(f.allowed(), false);
  assert.equal(receipt()?.generation, grant.generation);
  f.state.wall += 300_000;
  assert.equal(receipt(), null);
});

test('late receipt remains bound to the original task and nonce', async () => {
  const f = fixture();
  await f.send();
  const original = f.receipt();
  const [old] = f.api.leases();
  f.state.approval.generation = randomUUID();
  await f.send({ generation: f.state.approval.generation });
  f.api.invalidate(peer, 'main', old.nonce, f.guard);
  assert.equal(original()?.generation, grant.generation);
  assert.equal(f.receipt()()?.generation, f.state.approval.generation);
  assert.ok(f.allowed());
  f.controller.abort();
  assert.equal(original(), null);
  assert.equal(f.allowed(), false);
});

test('forget does not cancel newer pending work', async () => {
  const f = fixture();
  const future = f.send();
  assert.equal(f.forget(2), false);
  await future;
  assert.ok(f.allowed());
});

test('forget removes pending grants, active leases and receipt-only tasks', async () => {
  const f = fixture();
  await f.send();
  const receipt = f.receipt();
  await f.revoke();
  await f.send({ sessionId: 'other' });
  const pending = f.send();
  assert.equal(f.forget(), true);
  await assert.rejects(pending);
  assert.equal(receipt(), null);
  assert.equal(f.api.denial(peer), 'delegation-blocked');
  assert.deepEqual(f.api.leases(), []);
  await assert.rejects(f.send());
  await f.send({ cleanupEpoch: 4 });
  await assert.rejects(f.send({ sessionId: 'stale' }));
  assert.ok(f.allowed());
});

test('confirmed cleanup of a missing task fences replay', async () => {
  const f = fixture();
  f.forget(3);
  assert.notEqual(f.api.denial(peer), 'delegation-blocked');
  f.forget(3, true);
  assert.equal(f.api.denial(peer), 'delegation-blocked');
  await assert.rejects(f.send());
});

test('foreign cleanup cannot block an existing guest', async () => {
  const f = fixture();
  await f.send();
  assert.equal(f.forget(3, true, 'other'), false);
  assert.ok(f.allowed());
});

test('standby-only anchor cannot itself start work', async () => {
  const f = fixture();
  await f.send({ standby: { ...standby, only: true } });
  assert.equal(f.allowed(), false);
  assert.ok(f.api.guestAccess(peer));
  assert.equal(f.api.captureReceipt(peer, 'main'), null);
  assert.deepEqual(await f.admit(), { generation: admission.admissionId, leaseDurationMs: 1_800_000 });
  assert.equal(f.direct.sessionAllowed(peer, 'child', 'codex'), true);
  assert.equal(f.direct.sessionAllowed(peer, 'child', 'claude-code'), false);
  assert.deepEqual(f.receipt('child')(), { ownerDeviceId: owner, receiptSessionId: 'main', generation: grant.generation });
});

test('standby-only grant requires signed proof identity', async () => {
  const f = fixture();
  f.state.approval.proofId = '';
  await assert.rejects(f.send({ standby: { ...standby, only: true } }));
  assert.deepEqual(f.state.origins, []);
});

for (const [name, changes] of Object.entries({ kind: { agentKind: 'claude-code' as const }, model: { model: 'other' },
  anchor: { sourceSessionId: 'missing' }, self: { sessionId: 'main' } })) {
  test('standby rejects wrong ' + name, async () => {
    const f = fixture();
    await f.send({ standby });
    await assert.rejects(f.admit(changes));
    assert.deepEqual(f.state.origins, ['main']);
  });
}

for (const [name, changes] of Object.entries({ owner: { ownerDeviceId: 'other' }, generation: { generation: '' },
  proofId: { proofId: 'different' }, expiry: { expiresAt: 99_999 } })) {
  test('standby proof rechecked at commit ' + name, async () => {
    const f = fixture();
    await f.send({ standby });
    const admission = f.admit();
    Object.assign(f.state.approval, changes);
    await assert.rejects(admission);
    assert.equal(f.allowed('child'), false);
  });
}

test('standby turn denied after local proof disappears', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  f.state.online = false;
  await assert.rejects(f.begin());
  assert.equal(f.allowed('child'), false);
});

test('standby disarm removes children without removing regular session', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  const child = f.receipt('child');
  assert.equal(await f.send({ action: 'disarm-standby' }), true);
  assert.equal(f.allowed('child'), false);
  assert.ok(f.allowed());
  assert.equal(child()?.generation, grant.generation);
  await assert.rejects(f.admit());
});

test('standby-only disarm closes the source and releases its children', async () => {
  const f = fixture();
  await f.send({ standby: { ...standby, only: true } });
  await f.admit();
  await f.send({ action: 'disarm-standby' });
  assert.deepEqual(f.api.leases(), []);
});

test('same exact grant preserves children, replacement invalidates them', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  await f.send({ standby });
  assert.ok(f.allowed('child'));
  f.state.approval.generation = randomUUID();
  f.state.approval.proofId = 'replacement';
  await f.send({ standby, generation: f.state.approval.generation });
  assert.equal(f.allowed('child'), false);
  assert.equal(f.api.leases().length, 1);
});

test('standby release only matches an unused child of the same generation', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  assert.equal(f.release(randomUUID()), false);
  assert.ok(f.allowed('child'));
  assert.ok(f.release());
  assert.equal(f.release(), false);
  assert.ok(f.allowed());
});

test('standby reservations deduplicate repeated admits and count pending starts', async () => {
  const f = fixture();
  await f.send({ standby });
  const first = await f.admit();
  assert.deepEqual(await f.admit(), first);
  await assert.rejects(f.admit({ admissionId: randomUUID() }), /BUSY/);
  await assert.rejects(f.admit({ sessionId: 'next' }), /BUSY/);
  f.state.mono += 30_000;
  await f.admit({ sessionId: 'next' });
  await assert.rejects(f.begin(), /BUSY/);
});

test('concurrent standby requests honor one capacity slot', async () => {
  const f = fixture();
  await f.send({ standby });
  const both = await Promise.allSettled([f.admit(), f.admit({ sessionId: 'second' })]);
  assert.deepEqual(both.map(result => result.status), ['fulfilled', 'rejected']);
});

test('standby occupancy snapshot may not exceed limit', async () => {
  const f = fixture();
  await f.send({ standby });
  f.state.running = 1;
  await assert.rejects(f.admit(), /BUSY/);
  f.state.running = -1;
  await assert.rejects(f.admit());
  f.scope.running = async () => null;
  await assert.rejects(f.admit());
});

test('standby origin failure releases capacity', async () => {
  const f = fixture();
  await f.send({ standby });
  const origin = f.scope.origin;
  f.scope.origin = () => { throw Error('writer'); };
  await assert.rejects(f.admit(), /writer/);
  f.scope.origin = origin;
  await f.admit({ sessionId: 'another' });
  assert.ok(f.allowed('another'));
});

test('standby old completion cannot release the next execution', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  await f.begin();
  assert.equal(f.release(), false);
  await f.state.captured[0]();
  await f.begin();
  await f.state.captured[0]();
  assert.equal(f.release(), false);
  await f.state.captured[1]();
  assert.equal(f.release(), true);
  assert.deepEqual(f.state.calls, ['check', 'local', 'local']);
});

test('losing the lease during load inspection denies execution', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  const call = f.begin();
  await f.revoke();
  await assert.rejects(call);
  assert.deepEqual(f.state.captured, []);
});

test('active and pending tasks share the 512 limit', async () => {
  const f = fixture();
  const waiting = Array.from({ length: 512 }, (_, i) => f.send({ sessionId: 'id' + i }));
  await assert.rejects(f.send(), /BUSY/);
  await Promise.all(waiting);
  await assert.rejects(f.send(), /BUSY/);
  assert.equal(f.api.leases().length, 512);
});

test('standby only slots capped separately at 128', async () => {
  const f = fixture();
  for (let i = 0; i < 128; i++) await f.send({ sessionId: 'slot' + i, standby: { ...standby, only: true } });
  await assert.rejects(f.send({ standby: { ...standby, only: true } }), /BUSY/);
  await f.send();
  assert.ok(f.allowed());
});

test('prepare uses live local proof only without a fence', async () => {
  const f = fixture();
  await f.send();
  await f.direct.prepareDelegatedOpen(peer, 'main', f.guard);
  assert.deepEqual(f.state.calls, ['check']);
  f.state.fence = 'clean';
  await f.direct.prepareDelegatedOpen(peer, 'main', f.guard);
  assert.deepEqual(f.state.calls, ['check', 'prepare:main']);
});

test('trusted availability path retains completion identity and never authorizes standby', async () => {
  const f = fixture();
  await f.available();
  await f.direct.acceptDelegated(peer, 'main', f.guard);
  await f.begin('main');
  const original = f.receipt();
  f.state.approval.generation = randomUUID();
  await f.send({ generation: f.state.approval.generation });
  await f.state.captured[0]();
  assert.deepEqual(f.state.calls, ['accept:main', 'accept:run', 'check', 'done:run:' + grant.generation]);
  assert.deepEqual(original(), { availability: true, generation: grant.generation, ownerDeviceId: owner });
  assert.equal(f.receipt()()?.availability, undefined);
  await assert.rejects(f.admit());
});

test('availability cannot replace an existing direct session', async () => {
  const f = fixture();
  await f.send();
  await assert.rejects(f.available());
  assert.equal(f.receipt()()?.availability, undefined);
});

test('retired login cannot complete availability work', async () => {
  const f = fixture();
  await f.available();
  await f.begin('main');
  f.state.alive = false;
  await assert.rejects(f.state.captured[0]());
});

test('availability acceptance needs the same lease on return', async () => {
  const f = fixture();
  await f.available();
  const pending = f.direct.acceptDelegated(peer, 'main', f.guard);
  await f.revoke();
  await assert.rejects(pending);
});

test('leases exposes read-only access, model, deadlines, and standby flags without leaking token or proofId', async () => {
  const f = fixture();
  f.state.approval.proofId = 'secret-proof-id-xyz';
  await f.send({ sessionId: 'main', standby: { ...standby, limit: 2 } });
  await f.send({ sessionId: 'anchor-only', standby: { agentKind: 'claude-code', limit: null, only: true } });
  await f.admit();

  const rows = f.api.leases();
  assert.equal(rows.length, 3);
  const mainRow = rows.find(r => r.sessionId === 'main') as Record<string, unknown> | undefined;
  const onlyRow = rows.find(r => r.sessionId === 'anchor-only') as Record<string, unknown> | undefined;
  const childRow = rows.find(r => r.sessionId === 'child') as Record<string, unknown> | undefined;
  assert.ok(mainRow && onlyRow && childRow);

  assert.equal(Object.isFrozen(mainRow), true);
  assert.deepEqual(mainRow.access, { shareId: 'share', memberId: 'member', providerId: 'provider' });
  assert.equal(Object.isFrozen(mainRow.access), true);
  assert.equal(mainRow.model, 'model');
  assert.equal(mainRow.wallUntil, f.state.wall + 1_800_000);
  assert.equal(mainRow.monoUntil, f.state.mono + 1_800_000);
  assert.equal(mainRow.standbyOnly, false);
  assert.deepEqual(mainRow.standby, { only: false, limit: 2, agentKind: 'codex' });
  assert.equal(Object.isFrozen(mainRow.standby), true);

  assert.equal(onlyRow.standbyOnly, true);
  assert.deepEqual(onlyRow.standby, { only: true, limit: null, agentKind: 'claude-code' });
  assert.equal(childRow.standbyOnly, false);
  assert.equal('standby' in childRow, false);

  for (const row of [mainRow, onlyRow, childRow]) {
    assert.equal('token' in row, false);
    assert.equal('proofId' in row, false);
    assert.equal('providerEpoch' in row, false);
    assert.equal('controlEpoch' in row, false);
    assert.equal('source' in row, false);
    if (row.standby && typeof row.standby === 'object') {
      assert.equal('token' in row.standby, false);
      assert.equal('proofId' in row.standby, false);
    }
  }
  assert.equal(JSON.stringify(rows).includes('secret-proof-id-xyz'), false);
});

test('locallyProven evaluates per-lease proof, fence, standby proofId, and caches proofs per call', async () => {
  const f = fixture();
  let proofCalls = 0;
  const origProof = f.scope.proof;
  f.scope.proof = (...args) => {
    proofCalls++;
    return origProof(...args);
  };
  const locallyProven = (target: string) => (f.api as unknown as { locallyProven(peer: string): boolean }).locallyProven(target);

  assert.equal(locallyProven(peer), false);

  await f.send({ sessionId: 'main' });
  await f.send({ sessionId: 'second' });
  proofCalls = 0;
  assert.equal(locallyProven(peer), true);
  assert.equal(proofCalls, 1);

  f.state.fence = 'clean';
  assert.equal(locallyProven(peer), false);
  f.state.fence = 'pending_cleanup';
  assert.equal(locallyProven(peer), false);
  f.state.fence = 'unreadable';
  assert.equal(locallyProven(peer), false);
  f.state.fence = 'none';
  assert.equal(locallyProven(peer), true);

  f.state.online = false;
  assert.equal(locallyProven(peer), false);
  f.state.online = true;

  f.state.approval.expiresAt = f.state.wall;
  assert.equal(locallyProven(peer), false);
  f.state.approval.expiresAt = 3_700_000;

  f.state.approval.ownerDeviceId = 'other-owner';
  assert.equal(locallyProven(peer), false);
  f.state.approval.ownerDeviceId = owner;
  assert.equal(locallyProven(peer), true);

  f.state.approval.proofId = '';
  assert.equal(locallyProven(peer), false);
  f.state.approval.proofId = 'proof';
  assert.equal(locallyProven(peer), true);

  const mixed = fixture();
  const mixedLocallyProven = (target: string) =>
    (mixed.api as unknown as { locallyProven(peer: string): boolean }).locallyProven(target);
  await mixed.api.applyAvailability(owner, { ...grant, sessionId: 'avail-only' }, { ...mixed.state.approval, proofId: undefined }, mixed.guard);
  assert.equal(mixed.api.guestAccess(peer)?.providerId, 'provider');
  assert.equal(mixedLocallyProven(peer), false);

  await mixed.send({ sessionId: 'standby-slot', standby: { ...standby, only: true } });
  assert.equal(mixedLocallyProven(peer), true);

  mixed.state.approval.proofId = 'rotated-proof';
  assert.equal(mixed.api.guestAccess(peer)?.providerId, 'provider');
  assert.equal(mixedLocallyProven(peer), false);

  mixed.state.approval.proofId = 'proof';
  assert.equal(mixedLocallyProven(peer), true);
  mixed.state.epoch = 'b';
  assert.equal(mixedLocallyProven(peer), false);

  mixed.state.epoch = 'a';
  mixed.state.alive = false;
  assert.equal(mixedLocallyProven(peer), false);
});

test('availability cannot send after losing the captured session', async () => {
  const f = fixture();
  await f.available();
  let sent = false;
  f.scope.availability.accept = async (_, guard) => {
    await f.revoke();
    guard.check();
    sent = true;
  };
  await assert.rejects(f.begin('main'));
  assert.equal(sent, false);
});

test('release while inspecting standby load cancels that admission', async () => {
  const f = fixture();
  await f.send({ standby });
  const grant = f.admit();
  const cancelled = f.release();
  await assert.rejects(grant);
  assert.ok(cancelled);
  assert.equal(f.allowed('child'), false);
});

test('standby child promotion hands off new turns without redirecting old usage', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  await f.begin();
  const old = f.receipt('child');
  f.state.approval.generation = randomUUID();
  await f.send({ sessionId: 'child', generation: f.state.approval.generation, cleanupEpoch: 4 });
  assert.deepEqual(f.receipt('child')(), { ownerDeviceId: owner, generation: f.state.approval.generation });
  await f.state.captured[0]();
  assert.equal(f.release(), false);
  await f.revoke();
  assert.ok(f.allowed('child'));
  assert.deepEqual(old(), { ownerDeviceId: owner, receiptSessionId: 'main', generation: grant.generation });
});

test('another session on the same device refreshes proof without changing child receipts', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  f.state.approval.generation = randomUUID();
  await f.send({ sessionId: 'other', generation: f.state.approval.generation, cleanupEpoch: 4 });
  assert.ok(f.allowed('child'));
  await f.begin();
  assert.equal(f.receipt('child')()?.generation, grant.generation);
  await f.state.captured[0]();
});

test('signed renewal keeps the original standby permit and its receipt generation', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  f.state.approval.generation = randomUUID();
  await f.send({ standby, generation: f.state.approval.generation, cleanupEpoch: 4 });
  assert.ok(f.allowed('child'));
  assert.equal(f.receipt('child')()?.generation, grant.generation);
  assert.equal(f.receipt()()?.generation, f.state.approval.generation);
  assert.equal(await f.revoke(), false);
  assert.equal(await f.revoke({ generation: f.state.approval.generation }), true);
  assert.equal(f.allowed('child'), false);
});

for (const axis of ['wall', 'mono'] as const) {
  test('repeated standby admission keeps the child deadline on ' + axis, async () => {
    const f = fixture();
    await f.send({ standby });
    await f.admit();
    f.state[axis] += 60_000;
    f.state.approval.generation = randomUUID();
    await f.send({ standby, generation: f.state.approval.generation, cleanupEpoch: 4 });
    assert.deepEqual(await f.admit(), { generation: admission.admissionId, leaseDurationMs: 1_740_000 });
    f.state[axis] += 1_739_999;
    assert.ok(f.allowed('child'));
    f.state[axis]++;
    assert.ok(f.allowed('main'));
    await assert.rejects(f.begin(), /REMOTE_AGENT_UNAVAILABLE/);
  });
}

test('standby promotion denies switching the provider or model on a live session', async () => {
  const f = fixture();
  await f.send({ standby });
  await f.admit();
  await assert.rejects(f.send({ sessionId: 'child', providerId: 'other' }));
  await assert.rejects(f.send({ sessionId: 'child', model: 'other' }));
  assert.ok(f.allowed('child'));
});

test('linked proof takes precedence over private proof for linked standby', async () => {
  const f = fixture();
  await f.send({ standby, linkedShareAgentNet: true });
  const proof = f.scope.proof;
  f.scope.proof = (input, generation, linked) => {
    assert.equal(linked, true);
    assert.equal(generation, undefined);
    return proof(input, generation, linked);
  };
  await f.admit();
  assert.ok(f.allowed('child'));
});

test('a wall clock set back while the policy is received cannot stretch the lease past the approved time left', async () => {
  const f = fixture();
  f.state.approval = { ...f.state.approval, expiresAt: f.state.wall + 600_000 };
  f.scope.receive = async (_, _id, _source, _policy, admit) => { admit(); f.state.wall -= 500_000; f.state.mono += 1_000; };
  await f.send({ fastPolicy });
  f.state.mono += 598_999;
  assert.equal(f.allowed(), true);
  f.state.mono += 1;
  assert.equal(f.allowed(), false);
});

for (const [name, wallStep] of [['a normal clock', 1_000], ['a wall clock that jumps forward', 100_000]] as const) {
  test(`the lease left after receiving the policy is unchanged with ${name}`, async () => {
    const f = fixture();
    f.state.approval = { ...f.state.approval, expiresAt: f.state.wall + 600_000 };
    f.scope.receive = async (_, _id, _source, _policy, admit) => { admit(); f.state.wall += wallStep; f.state.mono += 1_000; };
    await f.send({ fastPolicy });
    const left = 600_000 - wallStep;
    f.state.mono += left - 1;
    assert.equal(f.allowed(), true);
    f.state.mono += 1;
    assert.equal(f.allowed(), false);
  });
}
