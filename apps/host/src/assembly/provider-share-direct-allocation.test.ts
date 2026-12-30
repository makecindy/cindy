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
const status = (generation: string) => ({ op: 'direct-status', sessionId, generation, running: true } as const);
const choices = ['first', 'second', 'third', 'fourth'].map(id => ({
  memberKey: 'device:' + id, executorDeviceId: id, executorProviderId: 'local-openai',
}));
const preferred = { ...request, preferredExecutorDeviceId: 'first' };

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
  const start = () => createHostShareDirectAllocation(createHostShareDirectJournal(scope).journal, ports, limits);
  const assembly = start();
  const allocate = async () => {
    const reply = await assembly.direct.allocate(peer, request);
    assert.ok(reply?.generation);
    return reply.generation;
  };
  return { scope, state, calls, open, ports, abort, active, start, allocate, assembly, direct: assembly.direct, runtime: assembly.state };
}

test('allocation has no production importers or global writers', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-direct-allocation|createHostShareDirectAllocation|createShareDirectAllocationCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['agent/wave4/providerShareDirectAllocationCore.ts',
    'assembly/provider-share-direct-allocation.ts', 'assembly/provider-share-direct-guest.ts'].map(file => path.normalize(file)));
});

test('reports direct allocation eligibility only after member policy checks pass', async t => {
  const f = await fixture(t);
  const decisions: boolean[] = [];
  const observe = (delegable: boolean) => { decisions.push(delegable); };
  f.state.model = false;
  assert.equal(await f.direct.allocate(peer, request, observe), null);
  assert.deepEqual(decisions, []);
  f.state.model = true;
  f.state.delegated = false;
  assert.equal(await f.direct.allocate(peer, request, observe), null);
  assert.deepEqual(decisions, [false]);
  f.state.delegated = true;
  assert.ok(await f.direct.allocate(peer, request, observe));
  assert.deepEqual(decisions, [false, true]);
});

test('records before delivery and commits only after policy and grant', async t => {
  const f = await fixture(t);
  f.scope.transport.grant = async (route, epoch) => {
    f.calls.push('grant-' + epoch);
    assert.equal(f.active()[0]?.generation, route.generation);
    assert.equal(f.active()[0]?.committedAt, undefined);
  };
  const reply = await f.direct.allocate(peer, { ...request, linkedShareExecutor: true, prepareStandby: true });
  assert.deepEqual(reply, { deviceId: 'first', generation: f.active()[0]?.generation,
    leaseDurationMs: 1_800_000, standby: true, canPrepareStandby: true });
  assert.ok(f.active()[0]?.committedAt);
  assert.deepEqual(f.calls, ['reserve-device:first', 'caps-first', 'authorize-false', 'verify', 'bind-false',
    'grant-1', 'running-false']);
  assert.deepEqual(await f.start().direct.locate(peer, locate), { deviceId: 'first' });
});

test('release matches the generation, preserves history and refuses a relay of native history', async t => {
  const f = await fixture(t);
  const first = await f.allocate();
  await f.direct.release(peer, release('old'));
  assert.equal(f.active().length, 1);
  await f.direct.release(peer, release(first));
  assert.equal(f.active().length, 0);
  assert.deepEqual(f.calls.slice(-3), ['release-device:first', 'revoke-' + first, 'pair']);
  const cold = f.start().direct;
  assert.deepEqual(await cold.locate(peer, locate), { deviceId: 'first' });
  await assert.rejects(cold.acceptRelay(peer, sessionId, true), /history/);
  await assert.rejects(cold.allocate(peer, { ...request, preferredExecutorDeviceId: 'second' }), /history/);
  await cold.acceptRelay(peer, sessionId, false);
  assert.equal(await cold.locate(peer, locate), null);
});

for (const boundary of ['caps', 'authorize'] as const) {
  test('keeps a historical assignment across eviction during ' + boundary, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await fixture(t);
    const first = await f.allocate();
    await f.direct.release(peer, release(first));
    t.mock.timers.tick(120 * 86_400_000 - 1);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pause = async () => {
      entered.resolve();
      await resume.promise;
    };
    if (boundary === 'caps') {
      const caps = f.ports.caps;
      f.ports.caps = async (...args) => { await pause(); return caps(...args); };
    } else {
      f.ports.authorize = async () => { await pause(); throw new Error('authorization failed'); };
    }
    const cold = f.start().direct;
    const pending = cold.allocate(peer, request);
    await Promise.race([entered.promise, pending]);
    t.mock.timers.tick(1);
    await f.open().flush();
    const during = await f.start().direct.locate(peer, locate);
    resume.resolve();
    const result = await pending;
    assert.deepEqual(during, { deviceId: 'first' });
    if (boundary === 'caps') {
      assert.equal(result?.deviceId, 'first');
      assert.notEqual(result?.generation, first);
    } else {
      assert.equal(result, null);
      assert.equal(await f.start().direct.locate(peer, locate), null);
    }
  });
}

test('only the current generation updates running load after restart', async t => {
  const f = await fixture(t);
  const first = await f.allocate();
  const cold = f.start().direct;
  f.calls.length = 0;
  cold.status(peer, status('old'));
  assert.equal(f.calls.length, 0);
  cold.status(peer, status(first));
  assert.deepEqual(f.calls, ['reserve-device:first', 'running-false', 'running-true']);
  f.abort.abort();
  assert.equal(f.calls.filter(v => v.startsWith('release-')).length, 2);
});

for (const key of ['writer', 'owner', 'guest', 'policy'] as const) {
  test('fails closed after a change of ' + key + ' while granting', async t => {
    const f = await fixture(t);
    f.scope.transport.grant = async () => { f.state[key]++; };
    assert.equal(await f.direct.allocate(peer, request), null);
    assert.ok(!f.active().some(r => r.committedAt));
    assert.equal(f.calls.at(-1), 'release-device:first');
  });
}
for (const key of ['model', 'delegated', 'enabled', 'target', 'executor'] as const) {
  test('revoked ' + key + ' blocks a pending grant', async t => {
    const f = await fixture(t);
    f.ports.verify = async () => { f.state[key] = false; };
    assert.equal(await f.direct.allocate(peer, request), null);
    assert.ok(!f.calls.includes('grant-1'));
    assert.equal(f.active().length, 0);
  });
}

test('rejects a new member epoch on a stale ledger', async t => {
  const f = await fixture(t);
  f.state.joinedAt = 'rejoined';
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.calls.length, 0);
});

test('standby cannot take the excluded device or consume the running slot', async t => {
  const f = await fixture(t);
  const result = await f.direct.allocate(peer, { ...standby, excludeExecutorDeviceId: 'first' });
  assert.equal(result?.deviceId, 'second');
  assert.equal(f.active()[0]?.standbyOnly, true);
  assert.equal(await f.direct.locate(peer, locate), null);
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.ok(!f.calls.some(c => c.startsWith('reserve-')));
  f.direct.status(peer, status(result!.generation!));
  assert.ok(!f.calls.includes('running-true'));
});

test('standby capacity includes committed routes restored after restart', async t => {
  const f = await fixture(t, { standby: 1 });
  await f.direct.allocate(peer, standby);
  assert.equal(await f.start().direct.allocate(peer, { ...standby, sessionId: 'other' }), null);
  assert.equal(f.active().length, 1);
});

test('standby retry requires a temporary service failure and no history', async t => {
  const f = await fixture(t);
  f.ports.verify = async () => { throw new TypeError(); };
  assert.deepEqual(await f.direct.allocate(peer, { ...request, prepareStandby: true }), { standbyRetry: true });
  assert.equal(f.calls.at(-1), 'release-device:first');
  assert.ok(f.calls.includes('pair'));
  assert.equal(await f.direct.allocate(peer, request), null);
});

test('unreachable executor falls back with a new reservation only when auto switch allows', async t => {
  const f = await fixture(t);
  const caps = f.ports.caps;
  f.ports.caps = async (device, guard) => {
    if (device === 'first') throw new Error('[DEVICE_OFFLINE]');
    return caps(device, guard);
  };
  f.state.autoSwitch = false;
  assert.equal(await f.direct.allocate(peer, request), null);
  f.state.autoSwitch = true;
  assert.equal((await f.direct.allocate(peer, request))?.deviceId, 'second');
  assert.equal(f.calls.filter(c => c === 'release-device:first').length, 2);
});

test('refuses unsupported executors without leaking their reservation', async t => {
  const f = await fixture(t);
  f.ports.caps = async () => ({ guestRelay: true });
  await assert.rejects(f.direct.allocate(peer, preferred), /unsupported/);
  assert.deepEqual(f.calls, ['reserve-device:first', 'release-device:first']);
});

test('a lost grant reply is revoked before freeing a slot', async t => {
  const f = await fixture(t);
  f.scope.transport.grant = async () => { throw new Error('lost'); };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.active().length, 0);
  assert.deepEqual(f.calls.slice(-2), ['pair', 'release-device:first']);
});

test('durable allocation leaves cleanup with the ledger if the owner changes before the reply', async t => {
  const f = await fixture(t);
  const settled: boolean[] = [];
  const delegationSource = 'private:' + 'a'.repeat(64);
  f.ports.authorize = async () => ({
    generation: randomUUID(), expiresAt: Date.now() + 60_000, delegationSource,
    settleRegistration(saved) { settled.push(saved); },
  });
  f.scope.openUsage = check => {
    const store = f.open(check);
    const register = store.registerDirectReceiptRoute;
    store.registerDirectReceiptRoute = async route => {
      const epoch = await register(route);
      f.state.owner++;
      return epoch;
    };
    return store;
  };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.deepEqual(f.active().map(row => [row.delegationSource, row.committedAt]), [[delegationSource, undefined]]);
  assert.deepEqual(settled, [true]);
  assert.ok(!f.calls.includes('grant-1'));
});

test('journal recovery replaces the issuing source before delivery and keeps it on restart', async t => {
  const f = await fixture(t);
  const previous = 'private:' + 'b'.repeat(64);
  const renewed = 'legacy:' + 'c'.repeat(64);
  const settled: boolean[] = [];
  const issue = (delegationSource: string) => ({
    generation: randomUUID(), expiresAt: Date.now() + 60_000, delegationSource,
    settleRegistration(saved: boolean) { settled.push(saved); },
  });
  f.ports.authorize = async () => issue(previous);
  await f.allocate();
  f.scope.transport.grant = async () => { throw new Error('lost'); };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.deepEqual(f.active().map(row => row.delegationSource), [previous, previous]);
  const next = issue(renewed);
  f.scope.transport.renew = async () => next;
  f.scope.transport.grant = async route => {
    assert.deepEqual(settled, [true, true, true]);
    assert.equal(route.delegationSource, renewed);
    assert.equal(f.active().find(row => row.generation === next.generation)?.delegationSource, renewed);
  };
  await f.start().state.journal.reconcile();
  const route = await f.start().state.journal.restore(f.active()[0]!);
  assert.equal(route?.generation, next.generation);
  assert.equal(route?.delegationSource, renewed);
});

test('an interrupted replacement leaves the journal to repair its previous generation', async t => {
  const f = await fixture(t);
  const first = await f.allocate();
  f.scope.transport.grant = async () => { throw new Error('lost'); };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.active().length, 2);
  assert.equal(f.active()[0]?.generation, first);
  assert.equal(f.active()[1]?.committedAt, undefined);
  assert.equal(await f.direct.allocate(peer, request), null);
  f.scope.transport.grant = async () => {};
  await f.start().state.journal.reconcile();
  assert.deepEqual(f.calls.filter(call => call.startsWith('registered-')), ['registered-true']);
  assert.equal(f.active().length, 1);
  assert.notEqual(f.active()[0]?.generation, first);
});

for (const field of ['routes', 'preparations', 'perExecutor'] as const) {
  test('counts pending reservations against ' + field, async t => {
    const f = await fixture(t, { [field]: 1 });
    f.state.active = [choices[0]!];
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const caps = f.ports.caps;
    f.ports.caps = async (...args) => {
      entered.resolve();
      await resume.promise;
      return caps(...args);
    };
    const first = f.direct.allocate(peer, standby);
    await entered.promise;
    const second = f.direct.allocate(peer, { ...standby, sessionId: 'other' });
    let planned = false;
    f.ports.plan = async () => { planned = true; return null; };
    try {
      assert.equal(await second, null);
      assert.equal(planned, false);
    } finally {
      resume.resolve();
    }
    assert.ok((await first)?.generation);
  });
}

test('a relay waits for allocation to settle on the same queue', async t => {
  const f = await fixture(t);
  const generation = randomUUID();
  f.ports.authorize = async () => ({ generation, expiresAt: Date.now() + 10_000 });
  const allocated = f.direct.allocate(peer, request);
  const relayed = f.direct.acceptRelay(peer, sessionId, false);
  assert.equal((await allocated)?.generation, generation);
  await relayed;
  assert.equal(await f.direct.locate(peer, locate), null);
  assert.equal(f.active().length, 0);
  assert.ok(f.calls.includes('revoke-' + generation));
});

test('ordinary relay retains its location while revocation crosses the pruning deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  await f.allocate();
  let revoked = false;
  f.scope.transport.revoke = async () => {
    t.mock.timers.tick(120 * 86_400_000);
    await f.open().flush();
    revoked = true;
  };
  await f.direct.acceptRelay(peer, sessionId, false);
  assert.equal(revoked, true);
  assert.equal(await f.direct.locate(peer, locate), null);
});

test('a queued allocation cannot follow the same member into a new epoch', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.ports.verify = async () => { entered.resolve(); await resume.promise; };
  const first = f.direct.allocate(peer, request);
  await entered.promise;
  const queued = f.direct.allocate(peer, request);
  f.state.guest++;
  resume.resolve();
  assert.deepEqual(await Promise.all([first, queued]), [null, null]);
  assert.equal(f.calls.filter(c => c.startsWith('caps-')).length, 1);
});

test('a new request cannot change its session after enqueue', async t => {
  const f = await fixture(t);
  const input = { ...request, sessionId };
  const pending = f.direct.allocate(peer, input);
  input.sessionId = 'other';
  await pending;
  assert.equal(f.active()[0]?.sessionId, sessionId);
});

test('stale membership cleanup blocks the server grant before any network authorization', async t => {
  const f = await fixture(t);
  await f.allocate();
  await f.open().enqueueDirectCleanup(ownerScope, () => true);
  f.calls.length = 0;
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.ok(!f.calls.includes('authorize-false'));
});

test('policy binding must happen before the executor sees a grant', async t => {
  const f = await fixture(t);
  f.ports.bindPolicy = async () => { f.state.policy++; };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.ok(!f.calls.includes('grant-1'));
  assert.ok(!f.active()[0]?.committedAt);
});

test('replacement cannot reuse the current generation', async t => {
  const f = await fixture(t);
  const generation = await f.allocate();
  f.ports.authorize = async () => ({ generation, expiresAt: Date.now() + 60_000 });
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.active().length, 1);
  assert.ok(!f.calls.includes('grant-2'));
});

test('a stale capability response cannot arm standby after a limit change', async t => {
  const f = await fixture(t);
  f.ports.verify = async () => { f.scope.standbyLimit = () => 1; };
  assert.equal(await f.direct.allocate(peer, standby), null);
  assert.ok(!f.calls.includes('grant-1'));
});

test('denied or rate limited executors are never retried', async t => {
  const f = await fixture(t);
  f.ports.caps = async device => { f.calls.push(device); throw new Error('[RATE_LIMITED]'); };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.deepEqual(f.calls, ['reserve-device:first', 'first', 'release-device:first']);
});

test('offline executors are tried at most three times', async t => {
  const f = await fixture(t);
  f.ports.caps = async () => { throw new Error('[DEVICE_OFFLINE]'); };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.calls.filter(c => c.startsWith('release-')).length, 3);
});

test('untrusted group candidates cannot receive direct delegation', async t => {
  const f = await fixture(t);
  f.ports.plan = async () => ({ ...choices[0]!, sameAccount: false });
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.calls.length, 0);
});

test('missing fast policy port cannot grant or leave a published route', async t => {
  const f = await fixture(t);
  Reflect.deleteProperty(f.ports, 'bindPolicy');
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.active().length, 0);
  assert.ok(!f.calls.includes('grant-1'));
});

test('offline release retires the local generation and its load', async t => {
  const f = await fixture(t);
  const generation = await f.allocate();
  f.scope.transport.revoke = async () => { throw new Error('[DEVICE_OFFLINE]'); };
  await f.direct.release(peer, release(generation)).catch(() => {});
  assert.equal(f.active().length, 0);
  assert.ok(f.calls.includes('pair'));
  assert.ok(f.calls.includes('release-device:first'));
});

test('load from a previous membership is not restored after reconciliation', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.state.target = false;
  await f.runtime.journal.reconcile();
  f.runtime.prune();
  assert.equal(f.runtime.live.size, 0);
  assert.ok(f.calls.includes('release-device:first'));
});

test('release targets the newest pair generation before reconciliation', async t => {
  const f = await fixture(t);
  const released: string[] = [];
  f.scope.transport.revokePair = async route => { released.push(route.generation); };
  const previous = await f.allocate();
  const latest = await f.allocate();
  await f.direct.release(peer, release(latest));
  assert.deepEqual(released, [latest]);
  assert.ok(f.calls.includes('revoke-' + previous));
  assert.equal(f.active().length, 0);
});

test('failed server verification leaves a replacement recoverable after restart', async t => {
  const f = await fixture(t);
  const first = await f.allocate();
  f.ports.verify = async () => { throw new Error('verification failed'); };
  assert.equal(await f.direct.allocate(peer, request), null);
  const cold = f.start().state.journal;
  await cold.reconcile();
  assert.deepEqual(f.calls.filter(call => call.startsWith('registered-')), ['registered-true']);
  assert.notEqual(f.active()[0]?.generation, first);
  assert.equal(f.active().length, 1);
  assert.ok(f.active()[0]?.committedAt);
  assert.ok(f.calls.includes('grant-3'));
});

test('relay may open after an offline executor failed to acknowledge revoke', async t => {
  const f = await fixture(t);
  await f.allocate();
  f.scope.transport.revoke = async () => { throw new Error('[DEVICE_OFFLINE]'); };
  await f.direct.acceptRelay(peer, sessionId, false);
  assert.equal(await f.direct.locate(peer, locate), null);
  assert.equal(f.active().length, 0);
  assert.ok(f.calls.includes('pair'));
});

for (const valid of [true, false]) {
  test('failed replacement registration with ' + (valid ? 'valid' : 'denied') + ' previous route', async t => {
    const f = await fixture(t);
    const previous = await f.allocate();
    const failed = randomUUID();
    const settled: boolean[] = [];
    f.ports.authorize = async () => ({
      generation: failed, expiresAt: Date.now() + 60_000,
      settleRegistration(saved) { settled.push(saved); },
    });
    f.scope.openUsage = check => {
      const store = f.open(check);
      store.registerDirectReceiptRoute = async () => {
        f.state.target = valid;
        throw new Error('registration failed');
      };
      return store;
    };
    f.calls.length = 0;
    assert.equal(await f.direct.allocate(peer, request), null);
    assert.deepEqual(f.calls.filter(call => call.startsWith('revoke-') || call === 'pair'),
      valid ? ['revoke-' + failed] : ['revoke-' + failed, 'pair']);
    assert.deepEqual(f.active().map(route => route.generation), [previous]);
    assert.deepEqual(settled, [false]);
    const restored = await f.start().state.journal.restore(f.active()[0]!);
    assert.equal(restored?.generation, valid ? previous : undefined);
  });
}

test('failed retirement retries only the old generation after a new allocation', async t => {
  const f = await fixture(t);
  const old = await f.allocate();
  const revoke = f.scope.transport.revoke;
  f.scope.transport.revoke = async () => { throw new Error('offline'); };
  await f.direct.release(peer, release(old));
  const current = await f.allocate();
  f.scope.transport.revoke = revoke;
  f.calls.length = 0;
  await f.assembly.retryRetired();
  await f.assembly.retryRetired();
  assert.deepEqual(f.calls, ['revoke-' + old]);
  assert.equal(f.active()[0]?.generation, current);
  await f.direct.release(peer, release(current));
  assert.deepEqual(f.calls.filter(call => call.startsWith('revoke-') || call === 'pair'),
    ['revoke-' + old, 'revoke-' + current, 'pair']);
});

test('a precommit grant cannot be delivered while the executor is replaced', async t => {
  const f = await fixture(t);
  f.ports.verify = async () => { f.state.active = choices.slice(1); };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.ok(!f.calls.includes('grant-1'));
  assert.equal(f.active().length, 0);
});

test('a recovered generation survives a late error after commit', async t => {
  const f = await fixture(t);
  f.scope.openUsage = check => {
    const store = f.open(check);
    const commit = store.commitDirectReceiptRoute;
    store.commitDirectReceiptRoute = async route => { await commit(route); throw new Error('late'); };
    return store;
  };
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.ok(f.active()[0]?.committedAt);
  assert.ok(!f.calls.includes('pair'));
  assert.deepEqual(await f.start().direct.locate(peer, locate), { deviceId: 'first' });
});

test('only a hold after commit still delivers the receipt', async t => {
  const f = await fixture(t);
  f.scope.openUsage = check => {
    const store = f.open(check);
    const commit = store.commitDirectReceiptRoute;
    store.commitDirectReceiptRoute = async route => { await commit(route); f.state.writer++; };
    return store;
  };
  assert.equal(await f.allocate(), f.active()[0]?.generation);
});

test('a pinned executor may not be replaced by the planner', async t => {
  const f = await fixture(t);
  f.ports.plan = async () => ({ ...choices[1]!, sameAccount: true });
  await assert.rejects(f.direct.allocate(peer, preferred), /history/);
  assert.equal(f.calls.length, 0);
});

test('incomplete membership never authorizes a device', async t => {
  const f = await fixture(t);
  f.scope.lifecycle.complete = () => null;
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.equal(f.calls.length, 0);
});

test('unauthorized linked leases do not reach an executor', async t => {
  const f = await fixture(t);
  f.ports.authorize = async () => ({ generation: randomUUID(), expiresAt: Date.now() + 60000, linkedShareAgentNet: true });
  assert.equal(await f.direct.allocate(peer, request), null);
  assert.ok(!f.calls.includes('grant-1'));
});

test('standby requires an active sharing route', async t => {
  const f = await fixture(t);
  f.ports.sharing = () => false;
  assert.equal(await f.direct.allocate(peer, standby), null);
  assert.equal(f.calls.length, 0);
});

test('missing standby capability never grants a standby route', async t => {
  const f = await fixture(t);
  f.ports.caps = async () => ({ directGuestExecution: true, guestRelay: true });
  assert.equal(await f.direct.allocate(peer, standby), null);
  assert.ok(!f.calls.includes('authorize-false'));
});

test('guest peer must match both roster and device', async t => {
  const f = await fixture(t);
  for (const value of ['bad', providerShareGuestPeer(shareId, memberId, ownerDeviceId),
    providerShareGuestPeer('other', memberId, 'guest-pc'), providerShareGuestPeer(shareId, 'another', 'guest-pc')]) {
    assert.equal(await f.direct.allocate(value, request), null);
  }
  assert.equal(f.calls.length, 0);
});
