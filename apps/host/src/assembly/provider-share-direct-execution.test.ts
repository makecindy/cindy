import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { DirectAllocationPorts } from '../agent/wave4/providerShareDirectAllocationCore.js';
import type { ShareDirectJournalScope } from '../agent/wave4/providerShareDirectJournalCore.js';
import { createHostShareDirectJournal } from './provider-share-direct-journal.js';
import { createHostShareDirectAllocation } from './provider-share-direct-allocation.js';
import type { DirectSwitchPorts } from '../agent/wave4/providerShareDirectSwitchCore.js';
import { createHostShareDirectExecution } from './provider-share-direct-execution.js';

const shareId = 'share-1';
const providerId = 'openai';
const memberId = 'member-1';
const ownerDeviceId = 'owner-pc';
const ownerScope = 'global:owner-1';
const peer = providerShareGuestPeer(shareId, memberId, 'guest-pc');
const sessionId = 'session-1';
const request = { op: 'allocate', sessionId, model: 'gpt', agentKind: 'codex' } as const;
const standby = { ...request, op: 'standby-prepare' } as const;
const locate = { op: 'direct-locate', sessionId } as const;
const release = (generation: string) => ({ op: 'direct-release', sessionId, generation } as const);
const change = (generation?: string) => ({ op: 'direct-switch', sessionId, generation } as const);
const choices = ['first', 'second', 'third', 'fourth'].map(id => ({
  memberKey: 'device:' + id, executorDeviceId: id, executorProviderId: 'openai',
}));

async function fixture(t: TestContext, limits?: Parameters<typeof createHostShareDirectAllocation>[2]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = (transactionCheck?: () => void) =>
    createProviderShareUsageStore(path.join(dir, 'usage.json'), { transactionCheck });
  const state = { writer: 1, owner: 1, policy: 1, guest: 1, executor: true, target: true, enabled: true,
    delegated: true, model: true, joinedAt: 'first', autoSwitch: true, active: [...choices] };
  const access = { shareId, memberId, providerId };
  const calls: string[] = [];
  const abort = new AbortController();
  const capture = (key: 'owner' | 'writer' | 'guest') => {
    const current = state[key];
    return () => assert.equal(current, state[key], key);
  };
  const track = (_: string, key: string) => {
    calls.push('reserve-' + key);
    return {
      setRunning(value: boolean) { calls.push('running-' + value); },
      release() { calls.push('release-' + key); },
    };
  };
  const lease = () => ({ generation: randomUUID(), expiresAt: Date.now() + 3_600_000 });
  const scope: ShareDirectJournalScope = {
    ownerScope, ownerDeviceId, signal: abort.signal, openUsage: open, captureOwner: () => capture('owner'),
    captureWritable: () => capture('writer'), policyRevision: () => state.policy,
    withWriter: work => work(capture('writer')), executorAllowed: () => state.executor,
    targetAllowed: () => state.target, standbyLimit: () => 2,
    access: { guestAccess: () => state.enabled ? access : null, modelAllowed: () => state.model },
    lifecycle: {
      captureExecutionGuest: () => ({ access, assertCurrent: capture('guest') }),
      complete: () => [{ shareId, providerId, providerLabel: '', hostDeviceId: ownerDeviceId,
        createdAt: 'first', requests: [], members: [{ memberId, status: 'active', joinedAt: state.joinedAt,
          displayName: '', avatarUrl: null, region: 'global' }] }],
    },
    transport: {
      async renew() {
        return { ...lease(), settleRegistration(saved: boolean) { calls.push('registered-' + saved); } };
      },
      async grant(_, epoch) { calls.push('grant-' + epoch); },
      async revoke(r) { calls.push('revoke-' + r.generation); },
      async revokePair() { calls.push('pair'); },
      async disarm() { calls.push('disarm'); },
      async forget() { return true; },
    },
  };
  const ports: DirectAllocationPorts = {
    delegated: () => state.delegated, group: () => state, sharing: () => true, track,
    async plan(id, _, exclude, reserve) {
      const row = state.active.find(r => !exclude.has(r.memberKey));
      if (!row) return null;
      return { ...row, sameAccount: true, load: reserve ? track(id, row.memberKey) : undefined };
    },
    async authorize(_, linked) { calls.push('authorize-' + linked); return lease(); },
    async verify() { calls.push('verify'); },
    async bindPolicy(_, cached) { calls.push('bind-' + cached); },
    async caps(device) {
      calls.push('caps-' + device);
      return { directGuestExecution: true, guestRelay: true, directGuestStandby: true };
    },
    temporary: error => error instanceof TypeError,
  };
  await open().reconcileMemberGenerations(ownerScope, ownerDeviceId, [{ shareId, members: [{ memberId, joinedAt: 'first' }] }]);
  const active = () => open().listActiveDirectReceiptRoutes(ownerScope);
  const receipts = createHostShareDirectJournal(scope);
  const start = () => createHostShareDirectAllocation(receipts.journal, ports, limits);
  const options: DirectSwitchPorts = {
    delegation: {
      sessionAllowed: () => false, sessionDelegated: () => false,
      async prepareDelegatedOpen() { calls.push('prepare'); },
      async acceptDelegated() { calls.push('accept'); },
      async beginDelegatedTurn() { calls.push('begin'); },
      async admitStandby() { return { generation: 'admit', leaseDurationMs: 500 }; },
      releaseStandby() { return true; },
      async delegate() { return true; },
      forget() { return true; },
    },
    async account() { calls.push('probe'); return null; },
    async plan(_, __, exclude) {
      calls.push('plan-' + [...exclude].join(','));
      const next = state.active.find(m => !exclude.has(m.memberKey));
      return next ? { kind: 'member', deviceId: next.executorDeviceId,
        providerId: next.executorProviderId, memberKey: next.memberKey } : null;
    },
    available: () => true,
    issue(_, __, exclude, retry) {
      calls.push('issue-' + [...exclude].join(',') + '-' + retry);
      return randomUUID();
    },
  };
  const assembly = start();
  const allocate = async () => {
    const reply = await assembly.direct.allocate(peer, request);
    assert.ok(reply?.generation);
    return reply.generation;
  };
  const build = (a = assembly) => createHostShareDirectExecution(a, receipts, options);
  const direct = build();
  const issue = async (generation?: string) => {
    const reply = await direct.switch(peer, change(generation));
    assert.ok(reply.token);
    return reply.token;
  };
  return { scope, state, calls, open, ports, abort, active, start, allocate, assembly, receipts, options, build, direct, issue };
}

test('execution is dormant with no production importers', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-direct-execution|createHostShareDirectExecution|createShareDirectSwitchCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['agent/wave4/providerShareDirectSwitchCore.ts',
    'assembly/provider-share-direct-execution.ts', 'assembly/provider-share-direct-guest.ts'].map(file => path.normalize(file)));
});

test('uses exactly one journal and retains direct usage and task state', async t => {
  const f = await fixture(t);
  assert.equal(f.direct.ownerScope(), ownerScope);
  assert.equal(f.direct.usage, f.receipts.direct.usage);
  assert.equal(f.direct.allocate, f.assembly.direct.allocate);
  assert.throws(() => createHostShareDirectExecution(f.assembly, createHostShareDirectJournal(f.scope), f.options));
  for (const key of ['plan', 'account', 'available', 'issue', 'delegation']) {
    assert.throws(() => createHostShareDirectExecution(f.assembly, f.receipts, { ...f.options, [key]: undefined }));
  }
});

test('concurrent switches share one offer and confirming twice retires only once', async t => {
  const f = await fixture(t);
  const generation = await f.allocate();
  const [first, second, stale] = await Promise.all([
    f.direct.switch(peer, change(generation)), f.direct.switch(peer, change()), f.direct.switch(peer, change('old')),
  ]);
  assert.ok(first.token);
  assert.equal(first.generation, generation);
  assert.deepEqual(second, first);
  assert.deepEqual(stale, {});
  assert.equal(await f.issue(), first.token);
  assert.equal(f.calls.filter(v => v.startsWith('issue-')).length, 1);
  assert.equal(await f.direct.switched!(peer, sessionId, 'bad'), false);
  assert.equal(f.active().length, 1);
  assert.deepEqual(await Promise.all([1, 2].map(() => f.direct.switched!(peer, sessionId, first.token!))), [true, true]);
  assert.equal(f.active().length, 0);
  assert.equal(f.calls.filter(v => v === 'revoke-' + generation).length, 1);
  assert.equal(await f.direct.locate!(peer, locate), null);
  assert.deepEqual(await f.direct.switch(peer, change()), {});
});

test('a released task can offer a switch from durable history after restart', async t => {
  const f = await fixture(t);
  const first = await f.allocate();
  await f.direct.release(peer, release(first));
  const cold = f.build(f.start());
  const { token } = await cold.switch(peer, change(first));
  assert.ok(token);
  assert.ok(!f.calls.includes('probe'));
  assert.equal(await cold.switched!(peer, sessionId, token), true);
  assert.equal(await cold.locate!(peer, locate), null);
});

for (const outcome of ['offer', 'error'] as const) {
  test('reserves released history across switch planning until ' + outcome, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await fixture(t);
    const generation = await f.allocate();
    const route = f.active()[0]!;
    await f.direct.release(peer, release(generation));
    t.mock.timers.tick(120 * 86_400_000 - 1);
    const cold = f.build(f.start());
    let during: string | undefined;
    f.options.plan = async () => {
      t.mock.timers.tick(1);
      await f.open().flush();
      during = f.open().findDirectTaskLocation(route)?.generation;
      if (outcome === 'error') throw new Error('planning failed');
      return { kind: 'local' };
    };
    const result = await cold.switch(peer, change(generation));
    assert.equal(during, generation);
    if (outcome === 'offer') {
      assert.ok(result.token);
      assert.equal(result.generation, generation);
    } else {
      assert.deepEqual(result, {});
    }
    t.mock.timers.tick(180_001);
    await f.open().flush();
    assert.equal(await cold.locate!(peer, locate), null);
  });
}

test('an outstanding historical switch survives location expiry until confirmation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  const generation = await f.allocate();
  await f.direct.release(peer, release(generation));
  t.mock.timers.tick(120 * 86_400_000 - 60_000);
  const cold = f.build(f.start());
  const { token } = await cold.switch(peer, change(generation));
  assert.ok(token);
  t.mock.timers.tick(90_000);
  await f.open().flush();
  assert.equal(await cold.switched!(peer, sessionId, token), true);
  assert.equal(await cold.locate!(peer, locate), null);
});

for (const transition of ['released', 'confirmed', 'reissued', 'expired']) {
  test('ordinary open cannot relay a replacement after the old ticket is ' + transition, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await fixture(t);
    const first = await f.allocate();
    const token = await f.issue(first);
    if (transition === 'confirmed') assert.equal(await f.direct.switched!(peer, sessionId, token), true);
    else await f.direct.release(peer, release(first));
    const second = await f.allocate();
    assert.notEqual(second, first);
    if (transition === 'reissued') {
      t.mock.timers.tick(10_000);
      assert.notEqual(await f.issue(second), token);
    }
    if (transition === 'expired') t.mock.timers.tick(120_000);
    const open = async () => {
      await f.direct.switched!(peer, sessionId, token);
      await f.direct.acceptRelay!(peer, sessionId, false);
    };
    await assert.rejects(open(), /Direct switch/);
    assert.equal(f.active().at(-1)?.generation, second);
    assert.ok(!f.calls.includes('revoke-' + second));
    assert.ok(await f.direct.locate!(peer, locate));
  });
}

test('a failed retirement stops an ordinary open before relay admission', async t => {
  const f = await fixture(t);
  const generation = await f.allocate();
  const direct = f.build({ ...f.assembly, state: { ...f.assembly.state, retire: async () => false } });
  const { token } = await direct.switch(peer, change(generation));
  assert.ok(token);
  await assert.rejects(direct.switched!(peer, sessionId, token), /Direct switch/);
  assert.equal(f.active().at(-1)?.generation, generation);
});

test('a missing task, an unrelated account and a mismatched generation cannot request a switch', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  await f.allocate();
  assert.deepEqual(await f.direct.switch('not-a-guest', change()), {});
  assert.deepEqual(await f.direct.switch(peer, change('stale')), {});
  assert.ok(!f.calls.includes('probe'));
  await f.issue();
});

test('standby reservations are not task history', async t => {
  const f = await fixture(t);
  assert.ok((await f.direct.allocate(peer, standby))?.generation);
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  assert.ok(!f.calls.includes('probe'));
});

for (const key of ['owner', 'policy', 'writer', 'guest'] as const) {
  test('stale ' + key + ' during account probe prevents planning', async t => {
    const f = await fixture(t);
    await f.allocate();
    f.options.account = async () => { f.state[key]++; return null; };
    assert.deepEqual(await f.direct.switch(peer, change()), {});
    assert.ok(!f.calls.some(v => v.startsWith('plan-')));
  });

  test('stale ' + key + ' after planning prevents token issuance', async t => {
    const f = await fixture(t);
    await f.allocate();
    f.options.plan = async () => { f.state[key]++; return { kind: 'local' }; };
    assert.deepEqual(await f.direct.switch(peer, change()), {});
    assert.ok(!f.calls.some(v => v.startsWith('issue-')));
  });
}

for (const key of ['model', 'delegated', 'enabled', 'autoSwitch'] as const) {
  test(key + ' is rechecked across planning', async t => {
    const f = await fixture(t);
    await f.allocate();
    f.options.plan = async () => { f.state[key] = false; return { kind: 'local' }; };
    assert.deepEqual(await f.direct.switch(peer, change()), {});
    assert.ok(!f.calls.some(v => v.startsWith('issue-')));
  });
}

test('disabled auto-switch also invalidates cached offers', async t => {
  const f = await fixture(t);
  await f.allocate();
  const token = await f.issue();
  f.state.autoSwitch = false;
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  await assert.rejects(f.direct.switched!(peer, sessionId, token));
  assert.equal(f.active().length, 1);
});

test('an account change requires a live route and a replacement in the same pool', async t => {
  const f = await fixture(t);
  const first = await f.allocate();
  f.options.account = async () => ({
    state: 'unavailable', providerId, routeProviderId: providerId, replacementProviderId: providerId,
  });
  await f.issue(first);
  assert.ok(f.calls.includes('issue-device:first-true'));
});

test('a rejected account change replans away from every key for the old device', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.state.active.push({ ...choices[0]!, memberKey: 'alias' });
  f.options.account = async () => ({ state: 'bound', providerId, routeProviderId: providerId,
    account: { paused: true, switchAvailable: true, status: 'limited', isDefault: true, number: 1 } });
  f.options.issue = (_, __, ___, retry) => retry ? null : 'replacement';
  assert.equal(await f.issue(), 'replacement');
  assert.deepEqual(f.calls.filter(v => v.startsWith('plan-')), ['plan-', 'plan-device:first,alias']);
});

test('a malformed probe cannot lead to a same-device retry', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.account = async () => ({ state: 'bound', providerId, account: { paused: true, switchAvailable: true } });
  f.options.plan = async () => ({ kind: 'member', deviceId: 'first', memberKey: 'alias', providerId });
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  assert.ok(!f.calls.some(v => v.startsWith('issue-')));
});

test('plans without local availability are throttled and never offered', async t => {
  const f = await fixture(t);
  await f.allocate();
  let plans = 0;
  f.options.available = () => false;
  f.options.plan = async () => { plans++; return { kind: 'local' }; };
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  assert.equal(plans, 1);
});

test('a delegated session needs independent proof even for a known guest', async t => {
  const f = await fixture(t);
  assert.ok(f.direct.sessionAllowed(peer, sessionId));
  assert.ok(!f.direct.sessionDelegated(peer, sessionId));
  f.state.enabled = false;
  assert.ok(!f.direct.sessionAllowed(peer, sessionId));
  f.options.delegation.sessionAllowed = (_, id, kind) => id === sessionId && kind === 'codex';
  f.options.delegation.sessionDelegated = (_, id) => id === sessionId;
  assert.ok(f.direct.sessionAllowed(peer, sessionId, 'codex'));
  assert.ok(f.direct.sessionDelegated(peer, sessionId));
  f.state.owner++;
  assert.ok(!f.direct.sessionAllowed(peer, sessionId, 'codex'));
  assert.ok(!f.direct.sessionDelegated(peer, sessionId));
  assert.throws(() => f.direct.ownerScope());
  assert.throws(() => f.direct.forget('device', peer, 1));
});

test('executor operations forward through the scoped delegation and reject stale completion', async t => {
  const f = await fixture(t);
  await f.direct.prepareDelegatedOpen!(peer, sessionId);
  await f.direct.acceptDelegated!(peer, sessionId);
  await f.direct.beginDelegatedTurn!(peer, sessionId, 'run', () => {});
  assert.deepEqual(f.calls, ['prepare', 'accept', 'begin']);
  f.options.delegation.acceptDelegated = async () => { f.state.policy++; };
  await assert.rejects(f.direct.acceptDelegated!(peer, sessionId));
  f.abort.abort();
  await assert.rejects(f.direct.prepareDelegatedOpen!(peer, sessionId));
  assert.throws(() => f.direct.forget('device', peer, 1));
});

test('an offer expires after two minutes even when a session is still live', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  await f.allocate();
  const token = await f.issue();
  t.mock.timers.tick(119_999);
  assert.equal(await f.issue(), token);
  t.mock.timers.tick(1);
  await assert.rejects(f.direct.switched!(peer, sessionId, token), /Direct switch/);
  assert.notEqual(await f.issue(), token);
});

test('a confirmed token is idempotent only within the confirmation window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  await f.allocate();
  const token = await f.issue();
  assert.equal(await f.direct.switched!(peer, sessionId, token), true);
  t.mock.timers.tick(599_999);
  assert.equal(await f.direct.switched!(peer, sessionId, token), true);
  t.mock.timers.tick(1);
  assert.equal(await f.direct.switched!(peer, sessionId, token), false);
});

test('policy replacement before confirmation cannot retire a task', async t => {
  const f = await fixture(t);
  await f.allocate();
  const token = await f.issue();
  f.state.policy++;
  await assert.rejects(f.direct.switched!(peer, sessionId, token));
  assert.equal(f.active().length, 1);
});

test('the same guest joining again cannot use an old offer', async t => {
  const f = await fixture(t);
  await f.allocate();
  const token = await f.issue();
  f.state.guest++;
  await assert.rejects(f.direct.switched!(peer, sessionId, token));
  assert.equal(f.active().length, 1);
});

test('a cached account retry cannot survive loss of the active route', async t => {
  const f = await fixture(t);
  const generation = await f.allocate();
  f.options.account = async () => ({
    state: 'unavailable', providerId, routeProviderId: providerId, replacementProviderId: providerId,
  });
  const token = await f.issue(generation);
  await f.direct.release(peer, release(generation));
  assert.deepEqual(await f.direct.switch(peer, change(generation)), {});
  await assert.rejects(f.direct.switched!(peer, sessionId, token), /Direct switch/);
  assert.equal((await f.direct.locate!(peer, locate))?.deviceId, 'first');
});

test('switch and release share the allocation queue', async t => {
  const f = await fixture(t);
  const generation = await f.allocate();
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  f.options.plan = async () => {
    entered.resolve();
    await pending.promise;
    return { kind: 'local' };
  };
  const offer = f.issue(generation);
  await entered.promise;
  const released = f.direct.release(peer, release(generation));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.active().length, 1);
  pending.resolve();
  assert.ok(await offer);
  await released;
  assert.equal(f.active().length, 0);
});

test('an executor that stops being allowed during planning invalidates the result', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.plan = async () => { f.state.executor = false; return { kind: 'local' }; };
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  assert.ok(!f.calls.some(v => v.startsWith('issue-')));
});

test('planning against a changed exclusion set must not issue a token', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.plan = async () => {
    f.state.active.push({ ...choices[0]!, memberKey: 'new-alias' });
    return { kind: 'local' };
  };
  assert.deepEqual(await f.direct.switch(peer, change()), {});
});

test('a planner cannot return an unrelated remote provider', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.plan = async () => ({ kind: 'member', deviceId: 'second', memberKey: 'device:second', providerId: 'else' });
  assert.deepEqual(await f.direct.switch(peer, change()), {});
});

test('delegation rechecks its write permit just before committing', async t => {
  const f = await fixture(t);
  f.options.delegation.delegate = async (_, __, guard) => {
    f.state.writer++;
    guard.check();
    return true;
  };
  await assert.rejects(f.direct.delegate('device', {
    op: 'delegate', action: 'revoke', shareId, memberId, guestDeviceId: 'guest-pc', sessionId, providerId, model: 'gpt',
  }), /writer/);
});

test('a hold after commit does not suppress an executor acknowledgement', async t => {
  const f = await fixture(t);
  f.options.delegation.forget = (_device, _peer, _epoch, _confirmed, guard) => {
    guard.check();
    f.state.writer++;
    return true;
  };
  assert.equal(f.direct.forget('device', peer, 1), true);
});

test('a cached offer is never reused across policy revisions', async t => {
  const f = await fixture(t);
  await f.allocate();
  await f.issue();
  f.state.policy++;
  assert.deepEqual(await f.direct.switch(peer, change()), {});
});

test('a different account pool cannot authorize a retry on the current device', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.account = async () => ({
    state: 'unavailable', providerId, routeProviderId: providerId, replacementProviderId: 'anthropic',
  });
  await f.issue();
  assert.ok(f.calls.includes('issue-device:first-false'));
});

test('another provider on the same executor requires a fresh plan', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.account = async () => ({
    state: 'unavailable', providerId, routeProviderId: providerId, replacementProviderId: providerId,
  });
  f.options.plan = async (_, __, exclude) => exclude.size ? { kind: 'local' } :
    { kind: 'member', deviceId: 'first', memberKey: 'device:first', providerId: 'anthropic' };
  await f.issue();
  assert.ok(f.calls.includes('issue-device:first-false'));
});

test('revocation during planning suppresses local availability inspection', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.plan = async () => { f.state.guest++; return { kind: 'local' }; };
  f.options.available = () => { f.calls.push('available'); return true; };
  assert.deepEqual(await f.direct.switch(peer, change()), {});
  assert.ok(!f.calls.includes('available'));
});

test('switch enters the original task queue before selecting an executor', async t => {
  const f = await fixture(t);
  await f.allocate();
  const queue = f.receipts.journal.queue;
  const probe = t.mock.method(queue, 'task');
  await f.issue();
  assert.equal(probe.mock.callCount(), 1);
});

test('a cached acknowledgement expires while waiting for the writer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  await f.allocate();
  const token = await f.issue();
  assert.equal(await f.direct.switched!(peer, sessionId, token), true);
  t.mock.timers.tick(599_999);
  const write = f.scope.withWriter;
  f.scope.withWriter = work => {
    t.mock.timers.tick(1);
    return write(work);
  };
  assert.equal(await f.direct.switched!(peer, sessionId, token), false);
});

test('switch capacity is shared across tasks and released after rejection', async t => {
  const f = await fixture(t);
  const queue = f.receipts.journal.queue;
  const probe = t.mock.method(queue, 'task');
  const burst = Array.from({ length: 33 }, (_, i) =>
    f.direct.switch(peer, { op: 'direct-switch', sessionId: 'task-' + i }));
  assert.equal(probe.mock.callCount(), 32);
  assert.ok((await Promise.all(burst)).every(result => !result.token));
  await f.direct.switch(peer, change());
  assert.equal(probe.mock.callCount(), 33);
});

test('a paused account with no route cannot be retried on the old device', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.options.account = async () => ({ state: 'bound', providerId,
    account: { paused: true, switchAvailable: true, status: 'limited', isDefault: true, number: 1 } });
  await f.issue();
  assert.ok(f.calls.includes('issue-device:first-false'));
});
