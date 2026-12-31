import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { StandbyGuestsScope, StandbyLeases } from '../agent/wave4/providerShareStandbyGuestsCore.js';
import type { ShareLeaseScope } from '../agent/wave4/providerShareLeaseCore.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createHostStandbyGuests } from './provider-share-standby-guests.js';

type Response = Awaited<ReturnType<StandbyGuestsScope['prepare']>>;
type Row = ReturnType<StandbyLeases['leases']>[number];
type Member = ReturnType<StandbyGuestsScope['read']>['member'];
const owner = 'owner-pc';
const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
const other = providerShareGuestPeer('share', 'other', 'guest-pc');
const generation = randomUUID();
const assignment = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc', sessionId: 'main',
  executorDeviceId: 'worker', providerId: 'provider', model: 'model', generation, expiresAt: 500_000 };
const row: Row = { peer, sessionId: 'main', ownerDeviceId: owner, generation, nonce: 'original', standbyOnly: false, availability: true };
const job = { ...row, cleanupEpoch: 0 };

function fixture() {
  const controller = new AbortController();
  const caller = new AbortController();
  const state = {
    now: 100_000, mono: undefined as number | undefined, active: true, enabled: true, hold: false, route: true, revision: 'r1', version: 1,
    member: null as Member, size: 0, rows: [] as Row[], pending: [] as string[], events: [] as string[],
    response: { joinedAt: 3, ownerDeviceId: owner, assignments: [{ ...assignment }],
      groupProviderId: 'group', revision: 4, allowFast: false } as Response,
    error: null as unknown, expected: [] as (number | undefined)[], failure: false,
    probe: () => {}, receive: () => {}, cleanup: () => {}, save: () => {}, grant: () => {}, sent: () => {},
  };
  const guard = {
    signal: caller.signal, current() { if (!state.active) throw Error('retired'); },
    check() { if (state.hold) throw Error('hold'); },
  };
  const scope: StandbyGuestsScope = {
    owner: 'account', device: 'worker', endpoint: 'local', signal: controller.signal,
    enabled: () => state.enabled, guard: () => guard,
    route: () => state.route ? { ownerDeviceId: owner, revision: state.revision } : null,
    pending: () => state.pending,
    read: () => ({ version: String(state.version), member: state.member, size: state.size }),
    async replace(target, version, next, before) {
      state.save();
      before();
      assert.equal(String(state.version), version);
      state.events.push('save:' + target + ':' + JSON.stringify(next));
      state.member = next;
      return String(++state.version);
    },
    async cleanup(_, reapproved, pin) {
      state.cleanup();
      pin.check();
      state.events.push('cleanup:' + reapproved);
      if (state.failure) throw Error('busy');
    },
    async prepare(id, input, options) {
      assert.equal(id, 'share');
      assert.equal(input.guestDeviceId, 'guest-pc');
      state.probe();
      options.beforeSend();
      state.expected.push(options.expectedErrors?.[0]?.status);
      state.events.push('prepare:' + input.memberId);
      state.receive();
      if (state.error) throw state.error;
      return state.response;
    },
    async accept(id, input, options) {
      assert.equal(id, 'share');
      assert.equal(input.guestDeviceId, 'guest-pc');
      assert.equal(input.memberId, 'member');
      state.probe();
      options.beforeSend();
      state.events.push('accept:' + (input.executionId ?? input.sessionId));
      state.sent();
    },
    async complete(id, input, options) {
      assert.equal(id, 'share');
      state.probe();
      options.beforeSend();
      state.events.push('complete:' + JSON.stringify(input));
      state.sent();
    },
  };
  const port: StandbyLeases = {
    leases: () => state.rows.map(item => ({ ...item })),
    invalidate(target, session, nonce, bound) {
      bound.check();
      state.events.push('invalidate:' + target + ':' + session + ':' + nonce);
      state.rows = state.rows.filter(item => item.nonce !== nonce);
    },
    async applyAvailability(device, request, approval, bound) {
      state.grant();
      bound.check();
      assert.equal(device, owner);
      assert.deepEqual(approval, { active: true, generation, ownerDeviceId: owner, expiresAt: assignment.expiresAt });
      assert.deepEqual(request.fastPolicy, { group: 'group', revision: 4, allowFast: false });
      state.events.push('grant:' + request.sessionId);
      return false;
    },
  };
  const current = { scope: scope as StandbyGuestsScope | null, port };
  const api = createHostStandbyGuests(scope, () => current.scope, () => current.port, () => state.now, () => state.mono ?? state.now);
  const prepare = () => api.prepare(peer, 'main', guard);
  return { state, scope, guard, controller, caller, port, api, current, prepare, refresh: api.refreshStandbyGuests };
}

function integrated() {
  const { state, scope, current, api, prepare, refresh } = fixture();
  const access: ShareLeaseScope = {
    owner: scope.owner, device: scope.device, signal: scope.signal, availability: api,
    control: () => ({ enabled: true, epoch: 1, revoked: () => false }),
    provider: () => ({ allowed: true, epoch: 'p1' }), fence: () => state.member ? 'clean' : 'none',
    proof: () => null, check: async () => { throw Error('unexpected proof'); }, running: async () => new Map(),
    origin: (_, __, ___, check) => check(), receive: async (_, __, ___, ____, check) => check(), suppress: () => {},
  };
  const lease = createHostShareLease(access, () => access, { wall: () => state.now, mono: () => state.now });
  current.port = lease;
  return { state, access, lease, prepare, refresh };
}

test('failed renewal cannot retain an obsolete generation', async () => {
  const { state, access, lease, prepare } = integrated();
  await prepare();
  state.response.assignments[0].generation = randomUUID();
  state.response.assignments[0].providerId = 'denied';
  access.provider = id => ({ allowed: id === 'provider', epoch: 'p1' });
  await assert.rejects(prepare());
  assert.equal(lease.taskAccess(peer, 'main'), null);
  assert.equal(lease.leases().length, 0);
});

test('real lease receives a prepared assignment then loses it on withdrawal', async () => {
  const { state, lease, prepare, refresh } = integrated();
  await prepare();
  assert.equal(lease.leases()[0]?.availability, true);
  assert.equal(lease.taskAccess(peer, 'main')?.providerId, 'provider');
  state.response = { assignments: [], joinedAt: null };
  await refresh();
  assert.equal(lease.taskAccess(peer, 'main'), null);
  assert.equal(state.member, null);
});

const reshare = { shareId: 'upstream', memberId: 'pool-owner', joinedAt: 2 };

test('work for a guest the share was passed on to is refused while the pool owner is offline, and ordinary work beside it still runs', async () => {
  const { state, prepare } = fixture();
  state.rows = [{ ...row, sessionId: 'passed-on', nonce: 'passed-on' }];
  state.response.assignments.push({ ...assignment, sessionId: 'passed-on', reshare }, { ...assignment, sessionId: 'first-seen', reshare });
  await prepare();
  assert.deepEqual(state.events.filter(event => /^(grant|invalidate):/.test(event)), ['invalidate:' + peer + ':passed-on:passed-on', 'grant:main']);
});

test('a session already served here loses its access as soon as its work comes back as passed on', async () => {
  const { state, lease, prepare, refresh } = integrated();
  await prepare();
  assert.equal(lease.taskAccess(peer, 'main')?.providerId, 'provider');
  state.response.assignments[0].reshare = reshare;
  await refresh();
  assert.deepEqual([lease.taskAccess(peer, 'main'), lease.leases()], [null, []]);
  await prepare();
  assert.deepEqual([lease.taskAccess(peer, 'main'), lease.leases()], [null, []]);
});

test('temporary membership receipt is read back after each guarded update', async () => {
  const { state, scope, prepare } = fixture();
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'standby-history-'));
  try {
    const file = path.join(dir, 'member.json');
    const replace = scope.replace;
    scope.replace = async (target, version, member, before) => {
      before();
      fs.writeFileSync(file, JSON.stringify(member), { mode: 0o600 });
      const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(receipt, member);
      return replace(target, version, receipt, before);
    };
    await prepare();
    state.response.joinedAt = 5;
    await prepare();
    assert.deepEqual(state.member, { joinedAt: 5 });
    assert.equal(state.events.filter(event => event === 'cleanup:true').length, 1);
    assert.equal(state.events.at(-1), 'grant:main');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('deduplicates active first and pending after, ignores ordinary direct sessions', async () => {
  const { state, refresh } = fixture();
  state.rows = [{ ...row, peer: other, availability: false }, row, { ...row, sessionId: 'second' }];
  state.pending = [other, peer, other];
  state.error = Error('offline');
  await refresh();
  assert.deepEqual(state.events, ['prepare:member', 'prepare:other']);
});

test('unreadable pending list still refreshes active then reports the read failure', async () => {
  const { state, scope, refresh } = fixture();
  scope.pending = () => { throw Error('history'); };
  state.rows = [row];
  await assert.rejects(refresh(), /history/);
  assert.equal(state.events.at(-1), 'grant:main');
});

test('an ordinary peer failure does not interrupt later active guests', async () => {
  const { state, refresh } = fixture();
  state.rows = [{ ...row, peer: other }, row];
  await refresh();
  assert.deepEqual(state.events.slice(0, 2), ['prepare:other', 'prepare:member']);
  assert.equal(state.events.at(-1), 'grant:main');
});

test('one request per peer while concurrent open and refresh overlap', async () => {
  const { state, prepare, refresh } = fixture();
  state.rows = [row];
  await Promise.all([prepare(), refresh(), prepare()]);
  assert.equal(state.events.filter(value => value === 'prepare:member').length, 1);
  await prepare();
  assert.equal(state.events.filter(value => value === 'prepare:member').length, 2);
});

for (const status of [400, 404, 409]) {
  test('cleanup backoff applies to status ' + status, async () => {
    const { state, refresh } = fixture();
    state.pending = [peer];
    state.error = { status };
    await refresh();
    state.now += 59_999;
    await refresh();
    assert.deepEqual(state.expected, [undefined]);
    state.now++;
    await refresh();
    assert.deepEqual(state.expected, [undefined, status]);
    state.now += 60_000;
    await refresh();
    assert.equal(state.expected.length, 2);
    state.now += 60_000;
    state.error = null;
    await refresh();
    await refresh();
    assert.deepEqual(state.expected, [undefined, status, status, undefined]);
  });
}

test('open backoff cannot mask a newly active lease', async () => {
  const { state, prepare } = fixture();
  state.error = { status: 409 };
  await assert.rejects(prepare());
  await prepare();
  state.rows = [row];
  await assert.rejects(prepare());
  assert.equal(state.expected.length, 2);
});

test('clean direct session must recheck despite backoff', async () => {
  const { state, prepare } = fixture();
  state.error = { status: 400 };
  await assert.rejects(prepare());
  state.rows = [{ ...row, availability: false }];
  state.member = { joinedAt: 2 };
  await assert.rejects(prepare());
});

test('active refresh ignores cleanup backoff', async () => {
  const { state, refresh } = fixture();
  state.pending = [peer];
  state.error = { status: 409 };
  await refresh();
  state.rows = [row];
  await refresh();
  await refresh();
  assert.equal(state.expected.length, 3);
});

test('backoff does not cross route revisions', async () => {
  const { state, prepare } = fixture();
  state.error = { status: 409 };
  await assert.rejects(prepare());
  state.revision = 'r2';
  await assert.rejects(prepare());
  assert.deepEqual(state.expected, [undefined, undefined]);
});

test('only not found retires the original availability nonce', async () => {
  const { state, prepare } = fixture();
  state.rows = [row, { ...row, peer: other, nonce: 'other' }, { ...row, availability: false, nonce: 'direct' }];
  state.error = { status: 400 };
  await assert.rejects(prepare());
  assert.equal(state.rows.length, 3);
  state.error = { statusCode: 404 };
  state.receive = () => { state.rows[0] = { ...row, nonce: 'renewed' }; };
  await assert.rejects(prepare());
  assert.deepEqual(state.rows.map(r => r.nonce), ['renewed', 'other', 'direct']);
  assert.deepEqual(state.events.slice(2), ['invalidate:' + peer + ':main:original']);
});

test('absence removes stale assignments and retains present ones', async () => {
  const { state, prepare } = fixture();
  state.rows = [row, { ...row, sessionId: 'gone', nonce: 'missing' }];
  await prepare();
  assert.deepEqual(state.events.slice(-2), ['invalidate:' + peer + ':gone:missing', 'grant:main']);
});

for (const [name, patch] of Object.entries({
  share: { shareId: 'other' }, member: { memberId: 'other' }, guest: { guestDeviceId: 'other' },
  executor: { executorDeviceId: 'other' }, expired: { expiresAt: 100_000 }, unsafe: { expiresAt: Infinity },
  generation: { generation: '' }, model: { model: '' }, provider: { providerId: '' }, duplicate: { sessionId: 'main' },
})) {
  test('reject assignment ' + name + ' before changing any rows', async () => {
    const { state, prepare } = fixture();
    state.rows = [{ ...row, sessionId: 'prior' }];
    state.response.assignments.push({ ...assignment, sessionId: 'second', ...patch });
    await assert.rejects(prepare());
    assert.deepEqual(state.events, ['prepare:member']);
  });
}

for (const [name, patch] of Object.entries({
  owner: { ownerDeviceId: 'wrong' }, missing: { ownerDeviceId: undefined }, absent: { joinedAt: null },
  negative: { joinedAt: -1 }, joined: { joinedAt: 3.5 }, revision: { revision: 1.5 },
  group: { groupProviderId: '' }, flag: { allowFast: undefined }, limit: { assignments: Array(513).fill(assignment) },
})) {
  test('reject metadata ' + name, async () => {
    const { state, prepare } = fixture();
    Object.assign(state.response, patch);
    await assert.rejects(prepare());
    assert.deepEqual(state.events, ['prepare:member']);
  });
}

test('first join checks history capacity', async () => {
  const { state, prepare } = fixture();
  state.size = 20_000;
  await assert.rejects(prepare());
  assert.equal(state.member, null);
});

test('pending persists on cleanup failure and recovery precedes any grant', async () => {
  const { state, prepare } = fixture();
  state.member = { joinedAt: 1 };
  state.failure = true;
  await assert.rejects(prepare(), /busy/);
  assert.deepEqual(state.member, { joinedAt: 3, pendingCleanup: true });
  assert.ok(!state.events.includes('grant:main'));
  state.failure = false;
  await prepare();
  assert.deepEqual(state.member, { joinedAt: 3 });
  assert.equal(state.events.at(-1), 'grant:main');
});

test('deletion fences before revoke and clears only after successful retry', async () => {
  const { state, prepare } = fixture();
  state.member = { joinedAt: 1 };
  state.response = { joinedAt: null, assignments: [] };
  state.failure = true;
  await assert.rejects(prepare());
  assert.deepEqual(state.member, { joinedAt: 1, pendingCleanup: true });
  state.failure = false;
  await prepare();
  assert.ok(state.events.includes('cleanup:false'));
  assert.equal(state.member, null);
  await prepare();
  assert.equal(state.events.at(-1), 'prepare:member');
});

test('same clean membership skips both writes and revoke', async () => {
  const { state, prepare } = fixture();
  state.member = { joinedAt: 3 };
  await prepare();
  assert.deepEqual(state.events, ['prepare:member', 'grant:main']);
});

for (const phase of ['probe', 'receive', 'cleanup', 'save', 'grant'] as const) {
  for (const change of ['hold', 'retire', 'revision', 'membership'] as const) {
    test('fence ' + change + ' during ' + phase, async () => {
      const { state, prepare, current } = fixture();
      state.member = { joinedAt: 1 };
      state[phase] = () => {
        if (change === 'hold') state.hold = true;
        if (change === 'retire') current.scope = null;
        if (change === 'revision') state.revision = 'r2';
        if (change === 'membership') {
          state.version++;
          state.member = { joinedAt: 9 };
        }
      };
      await assert.rejects(prepare());
      assert.ok(!state.events.includes('grant:main'));
      if (change === 'membership') assert.deepEqual(state.member, { joinedAt: 9 });
      if (phase === 'probe') assert.deepEqual(state.events, []);
      if (phase === 'cleanup' && change !== 'membership') assert.equal(state.member?.pendingCleanup, true);
    });
  }
}

test('route change in live refresh aborts later peers', async () => {
  const { state, refresh } = fixture();
  state.rows = [row, { ...row, peer: other }];
  state.receive = () => { state.revision = 'changed'; };
  await assert.rejects(refresh());
  assert.deepEqual(state.events, ['prepare:member']);
});

test('cannot overwrite a renewed nonce while preparing', async () => {
  const { state, prepare } = fixture();
  state.rows = [row];
  state.receive = () => { state.rows[0] = { ...row, nonce: 'later' }; };
  await assert.rejects(prepare());
  assert.ok(!state.events.includes('grant:main'));
});

test('cannot revive removed lease from stale data', async () => {
  const { state, prepare } = fixture();
  state.rows = [row];
  state.receive = () => { state.rows = []; };
  await assert.rejects(prepare());
});

test('never replace direct lease', async () => {
  const { state, prepare } = fixture();
  state.rows = [{ ...row, availability: false }];
  await assert.rejects(prepare());
});

test('deadline rechecked after slow history write', async () => {
  const { state, prepare } = fixture();
  state.save = () => { state.now = assignment.expiresAt; };
  await assert.rejects(prepare());
  assert.ok(!state.events.includes('grant:main'));
});

test('missing route or disabled control sends no probe', async () => {
  const { state, prepare } = fixture();
  state.enabled = false;
  await prepare();
  state.enabled = true;
  state.route = false;
  await prepare();
  assert.deepEqual(state.events, []);
});

test('invalid identities never reach transport', async () => {
  const { state, api, guard } = fixture();
  for (const id of ['not-a-share', providerShareGuestPeer('share', 'member', 'worker')]) {
    await assert.rejects(api.prepare(id, 'main', guard));
  }
  await assert.rejects(api.accept({ ...job, ownerDeviceId: 'other' }, guard));
  await assert.rejects(api.complete(job, ''));
  assert.deepEqual(state.events, []);
});

test('late completion uses captured generation even after session replacement', async () => {
  const { state, api, guard } = fixture();
  await api.accept(job, guard);
  await api.accept(job, guard, 'turn');
  state.rows = [{ ...row, generation: 'other' }];
  await api.complete(job, 'turn');
  assert.deepEqual(state.events, ['accept:main', 'accept:turn',
    'complete:' + JSON.stringify({ sessionId: 'main', generation, executionId: 'turn' })]);
});

for (const action of ['accept', 'complete'] as const) {
  test(action + ' checks write admission before send', async () => {
    const { state, api, guard } = fixture();
    state.probe = () => { state.hold = true; };
    await assert.rejects(action === 'accept' ? api.accept(job, guard) : api.complete(job, 'turn'));
    assert.deepEqual(state.events, []);
  });

  test(action + ' delivers a committed reply through hold', async () => {
    const { state, api, guard } = fixture();
    state.sent = () => { state.hold = true; };
    await (action === 'accept' ? api.accept(job, guard) : api.complete(job, 'turn'));
  });

  test(action + ' suppresses stale reply', async () => {
    const { state, api, guard } = fixture();
    state.sent = () => { state.active = false; };
    await assert.rejects(action === 'accept' ? api.accept(job, guard) : api.complete(job, 'turn'));
  });
}

test('scope and caller cancellation both stop late writes', async () => {
  for (const kind of ['caller', 'controller'] as const) {
    const f = fixture();
    f.state.receive = () => f[kind].abort();
    await assert.rejects(f.prepare());
    assert.equal(f.state.member, null);
  }
});

test('dormant assembly is not registered by other Host modules', () => {
  const files = fs.readdirSync('src', { recursive: true }).map(String).filter(file => file.endsWith('.ts') &&
    !file.endsWith('.test.ts') && !file.startsWith('test-support') && /provider-share-standby-guests|providerShareStandbyGuestsCore|createHostStandbyGuests|createStandbyGuestsCore/.test(
      fs.readFileSync(path.join('src', file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareStandbyGuestsCore.ts', 'assembly/provider-share-standby-guests.ts',
    'assembly/provider-share-standby-members.ts', 'agent/wave4/providerShareExecutorSourcesCore.ts', 'assembly/provider-share-executor-guest.ts']
    .map(file => path.normalize(file)).sort());
});

test('successful renewal installs new generation and rejects the old nonce', async () => {
  const { state, lease, prepare } = integrated();
  await prepare();
  const original = lease.leases()[0];
  const replacement = randomUUID();
  state.response.assignments[0].generation = replacement;
  await prepare();
  assert.equal(lease.leases()[0].generation, replacement);
  assert.notEqual(lease.leases()[0].nonce, original.nonce);
});

test('retired availability port cannot apply data received while waiting', async () => {
  const { current, state, prepare } = fixture();
  state.receive = () => { current.port = { ...current.port }; };
  await assert.rejects(prepare());
  assert.equal(state.member, null);
});

test('invalid history fails closed', async () => {
  const { state, prepare } = fixture();
  state.member = { joinedAt: -1 };
  await assert.rejects(prepare());
  assert.deepEqual(state.events, []);
});

test('invalid save receipt cannot enable grants', async () => {
  const { state, prepare, scope } = fixture();
  scope.replace = async () => String(state.version);
  await assert.rejects(prepare());
  assert.ok(!state.events.includes('grant:main'));
});

test('scope retirement prevents late cleanup receipt from clearing new history', async () => {
  const { state, prepare, scope } = fixture();
  state.member = { joinedAt: 1 };
  scope.cleanup = async () => {
    state.member = { joinedAt: 8, pendingCleanup: true };
    state.version++;
  };
  await assert.rejects(prepare());
  assert.deepEqual(state.member, { joinedAt: 8, pendingCleanup: true });
});

test('invalid executor owner is refused even on empty assignments', async () => {
  const { scope, prepare, state } = fixture();
  scope.route = () => ({ ownerDeviceId: scope.device, revision: 'r3' });
  state.response = { joinedAt: null, assignments: [] };
  await assert.rejects(prepare());
  assert.deepEqual(state.events, []);
});

test('the grant carries the earlier of the two clocks when the wall clock is set back after receipt', async () => {
  const { state, port, prepare } = fixture();
  let granted: number | undefined;
  port.applyAvailability = async (_owner, _request, approval) => { granted = approval.expiresAt; return false; };
  state.save = () => { state.mono = 100_000 + 300_000; state.now = 50_000; };
  await prepare();
  assert.equal(granted, 50_000 + 100_000);
});

test('an assignment whose monotonic deadline passed during preparation is not granted even if the wall clock says it is valid', async () => {
  const { state, port, prepare } = fixture();
  let granted = 0;
  port.applyAvailability = async () => { granted += 1; return false; };
  state.save = () => { state.mono = 100_000 + 450_000; };
  await assert.rejects(prepare());
  assert.equal(granted, 0);
});

test('a wall clock that moved past the expiry during preparation is still refused', async () => {
  const { state, port, prepare } = fixture();
  let granted = 0;
  port.applyAvailability = async () => { granted += 1; return false; };
  state.save = () => { state.now = 500_001; };
  await assert.rejects(prepare());
  assert.equal(granted, 0);
});

test('the same clock for both is unchanged: the approval keeps the server expiry', async () => {
  const { state, port, prepare } = fixture();
  let granted: number | undefined;
  port.applyAvailability = async (_owner, _request, approval) => { granted = approval.expiresAt; return false; };
  await prepare();
  assert.equal(granted, assignment.expiresAt);
  assert.equal(state.mono, undefined);
});

test('a refresh reports whether every guest was reached, and a near-zero remainder is not granted', async () => {
  const { state, port, refresh } = fixture();
  state.rows = [row];
  assert.equal(await refresh(), true);
  state.error = Error('offline');
  assert.equal(await refresh(), false);
  state.error = null;
  state.error = null;
  let granted = 0;
  port.applyAvailability = async () => { granted += 1; return false; };
  const { state: second, port: port2, prepare } = fixture();
  port2.applyAvailability = async () => { granted += 1; return false; };
  second.save = () => { second.mono = 100_000 + 399_999.5; };
  await assert.rejects(prepare());
  assert.equal(granted, 0);
});
