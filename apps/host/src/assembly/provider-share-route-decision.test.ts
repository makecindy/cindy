import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { ExecutorRouteScope } from '../agent/wave4/providerShareExecutorRouteCore.js';
import { createHostShareRouteDecision } from './provider-share-route-decision.js';

type Route = NonNullable<ReturnType<ExecutorRouteScope['pinned']>>;
const input = { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-1', executorDeviceId: 'worker-1' };
const route: Route = { v: 2, kind: 'provider-share', resourceId: input.shareId, networkId: 'account:1',
  rootPublicKey: 'root', hostDeviceId: 'host-1', region: 'global', server: 'https://relay.example' };
const relay: Route = { ...route, v: 3, networkId: 'private:1' };
const inactive = { active: false } as const;
const active = () => ({ active: true as const, generation: 'session', ownerDeviceId: 'host-1',
  expiresAt: Date.now() + 10000, proofId: 'proof-1' });
const owned = { shareId: input.shareId, providerId: 'p', providerLabel: 'Cloud', hostDeviceId: 'host-1',
  members: [], requests: [], createdAt: '2026-01-01T00:00:00.000Z' };
const missing = () => Object.assign(new Error('not found'), { status: 404 });
const refused = /AGENT_NET_EXECUTOR_ROUTE_UNAVAILABLE/;

function fixture(pin: Route | null = route) {
  const state = {
    pin, alive: true, revision: 1, enabled: true, legacy: true, allowed: true, hold: false,
    candidates: [route] as Route[], changes: 0, reads: 0, probes: 0, retry: 0,
    local: null as ReturnType<typeof active> | null,
    inspect: async (_route: Route): ReturnType<ExecutorRouteScope['verify']> => inactive,
    roster: async (): Promise<unknown> => ({ shares: [] }),
    before: () => {}, saved: () => {},
  };
  const scope: ExecutorRouteScope = {
    device: input.executorDeviceId,
    get revision() { return state.revision; },
    enabled: () => state.enabled,
    allowLegacy: () => state.legacy,
    capture: () => ({ current: () => state.allowed, admit() { if (state.hold) throw new Error('hold'); } }),
    pinned: () => state.pin,
    candidates: () => state.candidates,
    proof: () => state.local,
    async verify(target, value, check) {
      assert.equal(value.shareId, target.resourceId);
      check();
      state.probes++;
      return state.inspect(target);
    },
    async nativeRoster(target, check, signal) {
      assert.ok(target.networkId.startsWith('account:'));
      assert.equal(signal.aborted, false);
      check();
      state.reads++;
      return state.roster();
    },
    retryAt: () => state.retry,
    throttle: (_, retry) => { state.retry = retry; },
    commit(previous, next, check) {
      state.before();
      check();
      assert.deepEqual(previous, state.pin);
      state.pin = next;
      state.changes++;
      state.saved();
      return true;
    },
  };
  const port = createHostShareRouteDecision(() => state.alive ? scope : null);
  return { state, scope, port };
}

test('route decision stays dormant without production imports or registration', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-route-decision|providerShareExecutorRouteCore|createProviderShareExecutorRouteCore|createHostShareRouteDecision/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareExecutorRouteCore.ts', 'assembly/provider-share-route-decision.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|registerHost|hostIpcEntries|hostIpcDomains/);
  assert.doesNotThrow(() => createHostShareRouteDecision(() => { throw new Error('eager'); }));
});

test('only a complete empty native roster releases a remote account pin', async () => {
  const { port, state } = fixture();
  assert.equal(await port.check(input), null);
  assert.equal(state.pin, null);
  assert.equal(state.reads, 1);
  assert.equal(state.changes, 1);
});

for (const [name, body] of Object.entries({
  native: { shares: [owned] },
  incomplete: { shares: [], authorityIncomplete: true },
  ambiguous: { shares: [], authorityIncomplete: 'false' },
  partial: { shares: [], unavailableShareIds: ['s'] },
  retained: { shares: [], retainedShareIds: ['s'] },
  deferred: { shares: [], retryAfterMs: 5000 },
  expired: { shares: [], shareBudgets: [{ shareId: 's', remainingMs: 0 }] },
  malformed: { shares: [{}] },
  missing: {},
  conflict: { shares: [{ ...owned, hostDeviceId: 'other' }] },
  duplicate: { shares: [owned, owned] },
})) {
  test('preserves pin for roster ' + name, async () => {
    const { state, port } = fixture();
    state.roster = async () => body;
    assert.deepEqual(await port.check(input), inactive);
    assert.equal(state.changes, 0);
    assert.equal(state.reads, 1);
  });
}

for (const [name, error] of Object.entries({ timeout: new Error('timeout'), unauthorized: { status: 401 },
  offline: new Error('offline'), forbidden: { status: 403 }, missing: missing() })) {
  test('read failure blocks fallback ' + name, async () => {
    const { state, port } = fixture(null);
    state.roster = async () => { throw error; };
    assert.deepEqual(await port.check(input), inactive);
    assert.equal(state.changes, 0);
  });
}

test('throttled native reads do not release or fall back', async () => {
  const { state, port } = fixture();
  const retryAt = Date.now() + 80_000;
  state.roster = async () => { throw { statusCode: 429, retryAt }; };
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.retry, retryAt);
  state.roster = async () => ({ shares: [] });
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.reads, 1);
  assert.equal(state.changes, 0);
});

test('rate limited response without server time imposes one minute cooldown', async () => {
  const { state, port } = fixture();
  const start = Date.now();
  state.roster = async () => { throw { code: 'RATE_LIMITED' }; };
  assert.deepEqual(await port.check(input), inactive);
  assert.ok(state.retry >= start + 60_000);
});

test('concurrent reads do not bypass directory throttle', async () => {
  const { state, port } = fixture();
  state.roster = async () => {
    assert.deepEqual(await port.check(input), inactive);
    return { shares: [owned] };
  };
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.reads, 1);
});

for (const [name, change] of Object.entries({
  login: () => ({ alive: false }),
  revision: () => ({ revision: 2 }),
  membership: () => ({ allowed: false }),
  switch: () => ({ enabled: false }),
  policy: () => ({ legacy: false }),
  replaced: () => ({ pin: { ...route, hostDeviceId: 'other' } }),
  origin: () => ({ pin: { ...route, server: 'https://example.org' } }),
  retired: () => ({ pin: { ...route, retired: true } }),
  absent: () => ({ pin: null }),
})) {
  test('stale native receipt is rejected after ' + name, async () => {
    const { state, port } = fixture();
    state.roster = async () => { Object.assign(state, change()); return { shares: [] }; };
    await assert.rejects(port.check(input), refused);
    assert.equal(state.changes, 0);
  });
}

test('invalidation discards an outstanding native receipt', async () => {
  const { state, port } = fixture();
  state.roster = async () => { port.invalidate(input.shareId); return { shares: [] }; };
  await assert.rejects(port.check(input), refused);
  assert.equal(state.changes, 0);
});

test('commit rechecks hold at the publication point', async () => {
  const { state, port } = fixture();
  state.before = () => { state.hold = true; };
  await assert.rejects(port.check(input), /hold/);
  assert.equal(state.changes, 0);
});

test('hold after publication does not consume a completed receipt', async () => {
  const { state, port } = fixture();
  state.saved = () => { state.hold = true; };
  assert.equal(await port.check(input), null);
  assert.equal(state.changes, 1);
});

test('a rejected compare and swap never enables legacy', async () => {
  const { scope, port } = fixture();
  scope.commit = () => false;
  await assert.rejects(port.check(input), refused);
});

test('aborting during native check cannot publish or downgrade', async () => {
  const { state, port } = fixture();
  const control = new AbortController();
  state.roster = async () => { control.abort(); return { shares: [] }; };
  await assert.rejects(port.check(input, control.signal), { name: 'AbortError' });
  assert.equal(state.changes, 0);
});

for (const [name, pin] of Object.entries({ local: { ...route, hostDeviceId: input.executorDeviceId },
  private: relay, public: { ...route, networkId: 'public:test' } })) {
  test('never forgets a fixed route ' + name, async () => {
    const { state, port } = fixture(pin);
    assert.deepEqual(await port.check(input), inactive);
    assert.equal(state.reads, 0);
    assert.equal(state.changes, 0);
  });
}

test('disabled network leaves a pinned account intact', async () => {
  const { state, port } = fixture();
  state.enabled = false;
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.probes, 0);
  assert.equal(state.reads, 0);
  assert.equal(state.changes, 0);
});

test('legacy policy must explicitly allow a downgrade', async () => {
  const { state, port } = fixture();
  state.legacy = false;
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.reads, 0);
  state.pin = null;
  assert.deepEqual(await port.check(input), inactive);
});

test('404 cooldown increases on repeated misses and clears on invalidation', async t => {
  const { state, port } = fixture();
  state.legacy = false;
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  state.inspect = async () => { throw missing(); };
  await assert.rejects(port.check(input), { status: 404, retryAt: 160_000 });
  t.mock.timers.tick(59_000);
  await assert.rejects(port.check(input), { retryAt: 160_000 });
  assert.equal(state.probes, 1);
  t.mock.timers.tick(1_000);
  await assert.rejects(port.check(input), { retryAt: 280_000 });
  port.invalidate(input.shareId);
  state.inspect = async () => active();
  assert.equal((await port.check(input))?.active, true);
  assert.equal(state.probes, 3);
});

test('404 respects server deadline and retries native verification during cooldown', async () => {
  const { state, port } = fixture();
  const retryAt = Date.now() + 180_000;
  state.inspect = async () => { throw { status: 404, retryAt }; };
  state.roster = async () => { throw new Error('timeout'); };
  await assert.rejects(port.check(input), { retryAt });
  state.roster = async () => ({ shares: [] });
  assert.equal(await port.check(input), null);
  assert.equal(state.probes, 1);
  assert.equal(state.reads, 2);
});

test('404 state does not cross a login revision', async () => {
  const { state, port } = fixture();
  state.legacy = false;
  state.inspect = async () => { throw missing(); };
  await assert.rejects(port.check(input), { status: 404 });
  state.revision++;
  state.inspect = async () => active();
  assert.equal((await port.check(input))?.active, true);
});

test('unconfirmed candidate check does not permit legacy', async () => {
  const { state, port } = fixture(null);
  state.inspect = async () => { throw new Error('timeout'); };
  await assert.rejects(port.check(input), /timeout/);
  assert.equal(state.reads, 0);
});

test('private candidate is pinned once and duplicate origins are not probed twice', async () => {
  const { state, port } = fixture(null);
  state.candidates = [route, route, relay];
  state.inspect = async r => r.v === 3 ? active() : inactive;
  assert.equal((await port.check(input))?.active, true);
  assert.equal(state.pin?.networkId, relay.networkId);
  assert.equal(state.probes, 2);
});

test('a verified native account match can be pinned after checking generation', async () => {
  const { state, port } = fixture(null);
  state.roster = async () => ({ shares: [owned] });
  state.inspect = async () => active();
  assert.equal((await port.check(input, undefined, 'session'))?.active, true);
  assert.equal(state.pin?.networkId, route.networkId);
});

test('linked proof is usable without creating a native account pin', async () => {
  const { state, port } = fixture(null);
  state.local = active();
  assert.equal((await port.check(input, undefined, 'session'))?.active, true);
  assert.equal(state.pin, null);
  assert.equal(state.probes, 0);
});

test('background account checks never create a pin', async () => {
  const { state, port } = fixture(null);
  state.inspect = async () => active();
  assert.equal((await port.check(input))?.active, true);
  assert.equal(state.pin, null);
  assert.equal(state.reads, 0);
});

test('expired active response cannot pin', async () => {
  const { state, port } = fixture(null);
  state.inspect = async () => ({ ...active(), expiresAt: 0 });
  await assert.rejects(port.check(input), refused);
  assert.equal(state.changes, 0);
});

test('wrong owner never clears an existing pin', async () => {
  const { state, port } = fixture();
  state.inspect = async () => ({ ...active(), ownerDeviceId: 'other' });
  await assert.rejects(port.check(input), refused);
  assert.equal(state.changes, 0);
});

test('wrong generation cannot return a positive proof', async () => {
  const { state, port } = fixture();
  state.local = active();
  state.inspect = async () => active();
  state.roster = async () => ({ shares: [owned] });
  assert.equal(port.proof(input, 'old'), null);
  assert.deepEqual(await port.check(input, undefined, 'old'), inactive);
  assert.equal(state.changes, 0);
});

test('local proof requires the fixed owner and current account', () => {
  const { state, port } = fixture();
  state.local = active();
  assert.deepEqual(port.proof(input, 'session'), state.local);
  state.local.ownerDeviceId = 'other';
  assert.equal(port.proof(input, 'session'), null);
  state.local = active();
  state.enabled = false;
  assert.equal(port.proof(input, 'session'), null);
});

test('another executor cannot query the route', async () => {
  const { port } = fixture();
  await assert.rejects(port.check({ ...input, executorDeviceId: 'other' }), refused);
});

test('an unreadable account scope cannot authorize legacy', async () => {
  const { port, state } = fixture();
  state.alive = false;
  await assert.rejects(port.check(input), refused);
});

test('login revision changes during release suppress legacy handoff', async () => {
  const { state, port } = fixture();
  state.saved = () => { state.revision++; };
  await assert.rejects(port.check(input), refused);
  assert.equal(state.changes, 1);
});

test('membership loss during binding suppresses the active receipt', async () => {
  const { state, port } = fixture(null);
  state.roster = async () => ({ shares: [owned] });
  state.inspect = async () => active();
  state.saved = () => { state.allowed = false; };
  await assert.rejects(port.check(input, undefined, 'session'), refused);
  assert.equal(state.changes, 1);
});

test('replacement binding during release suppresses legacy handoff', async () => {
  const { state, port } = fixture();
  state.saved = () => { state.pin = relay; };
  await assert.rejects(port.check(input), refused);
});

test('unknown candidate source cannot allow legacy', async () => {
  const { state, port } = fixture(null);
  state.candidates = [];
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.reads, 0);
});

test('disabled network cannot downgrade an unpinned executor', async () => {
  const { state, port } = fixture(null);
  state.enabled = false;
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.probes, 0);
});

test('a private miss alone does not prove account absence', async () => {
  const { state, port } = fixture(null);
  state.candidates = [relay];
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.reads, 0);
});

test('successful response retry hint prevents an immediate second read', async t => {
  const { state, port } = fixture();
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  state.roster = async () => ({ shares: [], retryAfterMs: 5000 });
  assert.deepEqual(await port.check(input), inactive);
  state.roster = async () => ({ shares: [] });
  t.mock.timers.tick(4999);
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.reads, 1);
  assert.equal(state.retry, 105_000);
  t.mock.timers.tick(1);
  assert.equal(await port.check(input), null);
  assert.equal(state.reads, 2);
});

test('all account origins must confirm absence before fallback', async () => {
  const { state, port } = fixture(null);
  state.candidates = [route, { ...route, networkId: 'account:2' }];
  state.roster = async () => ({ shares: [] });
  assert.equal(await port.check(input), null);
  assert.equal(state.reads, 2);
  state.roster = async () => ({ shares: state.reads === 3 ? [owned] : [] });
  assert.deepEqual(await port.check(input), inactive);
});

test('caller cancellation interrupts a stalled native transport', async () => {
  const { state, port } = fixture();
  const controller = new AbortController();
  const error = new Error('cancelled');
  let resume!: (body: unknown) => void;
  state.roster = () => new Promise(resolve => {
    resume = resolve;
    controller.abort(error);
  });
  const result = port.check(input, controller.signal);
  const first = await Promise.race([result.catch(reason => reason), new Promise(resolve => setImmediate(() => resolve('stalled')))]);
  resume({ shares: [] });
  await assert.rejects(result, /cancelled/);
  assert.equal(first, error);
  assert.equal(state.changes, 0);
});

test('changed login during candidate verification cannot be accepted', async () => {
  const { state, port } = fixture(null);
  state.inspect = async () => { state.alive = false; return active(); };
  await assert.rejects(port.check(input), refused);
});

test('only a current owner can read a fixed proof', () => {
  const { state, scope, port } = fixture();
  scope.proof = () => { state.allowed = false; return active(); };
  assert.throws(() => port.proof(input, 'session'), refused);
});

test('cannot pin a candidate on a stale native receipt', async () => {
  const { state, port } = fixture(null);
  state.inspect = async () => active();
  state.roster = async () => { state.pin = relay; return { shares: [owned] }; };
  await assert.rejects(port.check(input, undefined, 'session'), refused);
  assert.equal(state.changes, 0);
});

test('guest route credentials never reach candidate verification', async () => {
  const { state, port } = fixture(null);
  state.candidates = [{ ...route, guest: true }];
  await assert.rejects(port.check(input), refused);
  assert.equal(state.probes, 0);
});

test('non member routes never reach the verifier', async () => {
  const { state, port } = fixture({ ...route, memberId: 'foreign' });
  await assert.rejects(port.check(input), refused);
  assert.equal(state.probes, 0);
});

test('a new binding must not inherit the previous 404 cooldown', async () => {
  const { state, port } = fixture();
  state.inspect = async () => { throw missing(); };
  assert.equal(await port.check(input), null);
  state.inspect = async () => active();
  assert.equal((await port.check(input))?.active, true);
});

test('failed native approval never binds a transient proof', async () => {
  const { state, port } = fixture(null);
  state.local = active();
  state.roster = async () => { throw new Error('no directory'); };
  assert.equal((await port.check(input, undefined, 'session'))?.active, true);
  assert.equal(state.changes, 0);
});

test('expired proof after the roster request cannot be delivered', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const { state, port } = fixture(null);
  state.local = active();
  state.roster = async () => { t.mock.timers.tick(10000); return { shares: [owned] }; };
  assert.deepEqual(await port.check(input, undefined, 'session'), inactive);
  assert.equal(state.changes, 0);
});

test('losing write admission before release keeps the original pin', async () => {
  const { state, port } = fixture();
  state.roster = async () => { state.hold = true; return { shares: [] }; };
  await assert.rejects(port.check(input), /hold/);
  assert.equal(state.changes, 0);
});

for (const order of ['first', 'last']) {
  for (const evidence of ['inactive', 'wrong generation']) {
    test('private ' + evidence + ' checked ' + order + ' blocks legacy after account absence', async () => {
      const { state, port } = fixture(null);
      state.candidates = order === 'first' ? [relay, route] : [route, relay];
      state.inspect = async r => r.v === 3 && evidence === 'wrong generation' ? active() : inactive;
      assert.deepEqual(await port.check(input, undefined, 'requested'), inactive);
      assert.equal(state.probes, 2);
      assert.equal(state.changes, 0);
    });
  }
}

test('a private 404 permits confirmed account fallback during cooldown', async () => {
  const { state, port } = fixture(null);
  state.candidates = [route, relay];
  state.inspect = async r => {
    if (r.v === 3) throw missing();
    return inactive;
  };
  assert.equal(await port.check(input), null);
  assert.equal(await port.check(input), null);
  assert.equal(state.probes, 3);
  assert.equal(state.reads, 2);
  assert.equal(state.changes, 0);
});

test('private denial still permits a later verified candidate for the requested generation', async () => {
  const { state, port } = fixture(null);
  const next = { ...relay, networkId: 'private:2' };
  state.candidates = [route, relay, next];
  state.inspect = async r => r.networkId === next.networkId ? active() : inactive;
  assert.equal((await port.check(input, undefined, 'session'))?.active, true);
  assert.equal(state.pin?.networkId, next.networkId);
  assert.equal(state.changes, 1);
});

test('a published binding clears the old 404 even when the caller cancels before receipt', async () => {
  const { state, port } = fixture(null);
  const control = new AbortController();
  state.roster = async () => ({ shares: [owned] });
  state.inspect = async () => { throw missing(); };
  assert.deepEqual(await port.check(input), inactive);
  state.local = active();
  state.saved = () => control.abort();
  await assert.rejects(port.check(input, control.signal, 'session'), { name: 'AbortError' });
  assert.equal(state.pin?.resourceId, input.shareId);
  assert.equal(state.probes, 1);
  state.local = null;
  const next = { ...active(), generation: 'replacement' };
  state.inspect = async () => next;
  assert.deepEqual(await port.check(input, undefined, next.generation), next);
  assert.equal(state.probes, 2);
  assert.equal(state.changes, 1);
});

test('a rejected binding preserves the previous 404 deadline', async () => {
  const { state, scope, port } = fixture(null);
  state.roster = async () => ({ shares: [owned] });
  state.inspect = async () => { throw missing(); };
  assert.deepEqual(await port.check(input), inactive);
  state.local = active();
  scope.commit = () => false;
  await assert.rejects(port.check(input, undefined, 'session'), refused);
  state.local = null;
  state.inspect = async () => active();
  assert.deepEqual(await port.check(input), inactive);
  assert.equal(state.pin, null);
  assert.equal(state.probes, 1);
});

test('a published release clears the old 404 even if membership changes before receipt', async () => {
  const { state, port } = fixture();
  state.inspect = async () => { throw missing(); };
  state.saved = () => { state.allowed = false; };
  await assert.rejects(port.check(input), refused);
  assert.equal(state.pin, null);
  state.allowed = true;
  state.inspect = async () => active();
  assert.equal((await port.check(input))?.active, true);
  assert.equal(state.probes, 2);
  assert.equal(state.changes, 1);
});
