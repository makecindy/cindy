import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { coolingScope, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../../../desktop/src/main/provider-group/cooling.js';
import { clearSubscriptionAccountCooling, readSubscriptionAccountCooling,
  writeSubscriptionAccountCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS } from '../../../desktop/src/main/provider-group/router.js';
import { defaultPool, readPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionAccountConfig } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { MixedCoolingStore, MixedSubscriptionFacts } from '../agent/wave4/providerGroup/mixedAccountCore.js';
import { reserveMixedAccount } from '../agent/wave4/providerGroup/mixedPoolCore.js';
import { createHostSubscriptionAccountFacts, type SubscriptionAccountAuthRead } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.js';

const MODEL = 'gpt-5.2';
const NONE = /: No subscription account is available$/;
const ok = () => {};
const SCOPE = coolingScope(MODEL);
const quota = () => Object.assign(new Error('quota'), { sdkError: 'rate_limit' });
const onHold = () => Object.assign(new Error('on hold'), { sdkError: 'account_on_hold' });
const desk = () => readSubscriptionAccountCooling().openai ?? {};
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

async function fixture(t: TestContext, accounts: Partial<SubscriptionAccountConfig>[]) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-mixed-facts-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  const owner = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const rows = accounts.map(account => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: `cindy-0123456789ab-${randomUUID()}`, ...account }));
  await updatePool('openai', () => ({ ...defaultPool(), strategy: 'order', accounts: rows }));
  const state = { now: Date.now(), held: false, hold: 0, changed: 0, reads: new Map<string, number>(), asked: new Map<string, number>() };
  const auth = new Map<string, string | null | Promise<string | null>>();
  const usage = new Map<string, MixedSubscriptionFacts['usage']>();
  const disk = { gate: null as Promise<void> | null, after: null as Promise<void> | null, fail: false, stuck: false, pending: 0 };
  const coolingStore = (): MixedCoolingStore => {
    const real = createHostSubscriptionCoolingStore(() => state.hold);
    return {
      read: () => real.read(),
      epoch: real.epoch,
      async update(edit, assertWritable) {
        disk.pending++;
        try {
          if (disk.stuck) await new Promise<void>(() => {});
          if (disk.gate) await disk.gate;
          if (disk.fail) throw new Error('disk write failed');
          await real.update(edit, assertWritable);
          if (disk.after) await disk.after;
        } finally {
          disk.pending--;
        }
      },
    };
  };
  const drain = async () => {
    await tick();
    while (disk.pending > 0) await tick();
    await tick();
  };
  const make = (persist = false) => {
    const source = createHostSubscriptionAccountFacts({
      pool: provider => readPool(provider),
      defaultBound: () => false,
      signingIn: () => false,
      async readAuth(_provider, accountId): Promise<SubscriptionAccountAuthRead> {
        state.reads.set(accountId, (state.reads.get(accountId) ?? 0) + 1);
        const who = await auth.get(accountId);
        return who ? { authenticated: true, identity: `${who}@example.invalid`, accountKey: `key-${who}` } : { authenticated: false };
      },
      async readUsage(_provider, accountId) { return usage.get(accountId); },
      async readModels() { return [MODEL]; },
      unreachable: () => false,
    }, { owner: activeOwnerScopeKey, held: () => state.held, holdGeneration: () => state.hold, now: () => state.now });
    let unsubscribed = 0;
    const allocator = createHostMixedAccountAllocator({
      facts: {
        facts(provider, accountId, check) {
          state.asked.set(accountId, (state.asked.get(accountId) ?? 0) + 1);
          return source.facts(provider, accountId, check);
        },
        known: source.known,
        onAccountChange(listener) {
          const stop = source.onAccountChange(listener);
          return () => { unsubscribed++; stop(); };
        },
      },
      ...(persist ? { coolingStore: coolingStore() } : {}),
      apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
      routeAllows: () => true,
      assertWritable() { if (persist && state.held) throw new Error('profile held'); },
      now: () => state.now,
      changed: () => { state.changed++; },
    });
    cleanup.after(() => { allocator.close(); source.close(); });
    return { source, allocator, unsubscribed: () => unsubscribed };
  };
  const check = () => { if (state.held) throw new Error('profile held'); };
  const reserve = (allocator: ReturnType<typeof make>['allocator']) => reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai',
    model: MODEL, nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set() }, allocator.acquire, check);
  const pick = async (allocator: ReturnType<typeof make>['allocator']) => {
    const lease = await reserve(allocator);
    lease?.release();
    return lease?.accountId;
  };
  const fail = async (allocator: ReturnType<typeof make>['allocator']) => {
    const lease = await reserve(allocator);
    assert.equal(lease!.failure(quota()), true);
    lease!.release();
    return lease!.accountId;
  };
  const open = async (allocator: ReturnType<typeof make>['allocator']) => (await allocator.readSubscriptionPoolScheduling('openai', MODEL))?.accounts;
  return { rows: rows.map(row => row.id), owner, state, auth, usage, disk, drain, make, pick, fail, open, reserve };
}

test('a profile that switched to another account drops its old cooldown at once, while the same account signing in again keeps it', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { source, allocator, unsubscribed } = f.make();
  assert.equal(await f.fail(allocator), s1);
  let before = f.state.changed;
  assert.equal(await f.pick(allocator), s2);
  const quiet = f.state.changed - before;
  before = f.state.changed;
  source.rejectCredential('openai', s1, { owner: activeOwnerScopeKey() });
  source.invalidate('openai', s1, 'logout');
  source.invalidate('openai', null, 'login');
  assert.equal(f.state.changed, before);
  f.auth.set(s1, null);
  f.state.now += 31_000;
  assert.equal(await f.pick(allocator), s2);
  f.auth.set(s1, 'alice');
  f.state.now += 31_000;
  assert.equal(await f.pick(allocator), s2);
  assert.ok(allocator.memoryCooling('openai', s1));
  f.auth.set(s1, 'bob');
  f.state.now += 31_000;
  before = f.state.changed;
  assert.equal(await f.pick(allocator), s1);
  assert.equal(f.state.changed - before, quiet + 1);
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  assert.equal(await f.open(allocator), 2);
  allocator.close();
  assert.equal(unsubscribed(), 1);
});

test('a switch seen while a selection is reading or after a hold clears only that profile, and a quota reset clears one or every profile', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { source, allocator } = f.make();
  assert.equal(await f.fail(allocator), s1);
  assert.equal(await f.fail(allocator), s2);
  const reading = deferred<string | null>();
  f.auth.set(s1, reading.promise);
  f.state.now += 31_000;
  const reads = f.state.reads.get(s1) ?? 0;
  const picking = f.pick(allocator);
  while ((f.state.reads.get(s1) ?? 0) === reads) await tick();
  reading.resolve('dave');
  assert.equal(await picking, s1);
  assert.ok(allocator.memoryCooling('openai', s2));
  f.auth.set(s1, 'dave');
  f.state.held = true;
  f.state.hold++;
  await assert.rejects(f.pick(allocator), /profile held/);
  f.auth.set(s2, 'erin');
  f.state.held = false;
  f.state.hold++;
  f.state.now += 1_000;
  assert.equal(await f.pick(allocator), s1);
  assert.equal(allocator.memoryCooling('openai', s2), undefined);
  assert.equal(await f.fail(allocator), s1);
  assert.equal(await f.fail(allocator), s2);
  let before = f.state.changed;
  source.invalidate('openai', s1, 'quota-reset');
  assert.equal(f.state.changed, before + 1);
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  assert.ok(allocator.memoryCooling('openai', s2));
  source.invalidate('openai', s3, 'quota-reset');
  assert.equal(f.state.changed, before + 1);
  assert.equal(await f.fail(allocator), s1);
  before = f.state.changed;
  source.invalidate('anthropic', null, 'quota-reset');
  assert.equal(f.state.changed, before);
  assert.ok(allocator.memoryCooling('openai', s1));
  source.invalidate('openai', null, 'quota-reset');
  assert.equal(f.state.changed, before + 1);
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  assert.equal(allocator.memoryCooling('openai', s2), undefined);
  assert.equal(await f.open(allocator), 3);
  const save = async (raw: number) => {
    const file = ownerScopedUserDataPath('subscription-account-cooling.json');
    await fs.promises.writeFile(`${file}.next`, JSON.stringify({ cooling: { openai: { [s1]: raw } } }));
    await fs.promises.rename(`${file}.next`, file);
  };
  await save(f.state.now + 3_600_000);
  assert.equal(await f.open(allocator), 2);
  before = f.state.changed;
  source.invalidate('openai', null, 'quota-reset');
  assert.equal(f.state.changed, before + 1);
  assert.equal(await f.open(allocator), 3);
  f.state.now += 1_000;
  assert.equal(await f.open(allocator), 3);
  await save(f.state.now + 7_200_000);
  assert.equal(await f.open(allocator), 2);
  source.invalidate('openai', s1, 'quota-reset');
  assert.equal(await f.open(allocator), 3);
});

test('a paused profile lends its account to cooldown grouping from the facts cache or one read, never holds up a selection and is never chosen', async t => {
  const f = await fixture(t, [{ paused: true }, {}, {}]);
  const [paused, twin, other] = f.rows as [string, string, string];
  const stuck = deferred<string | null>();
  f.auth.set(paused, stuck.promise);
  f.auth.set(twin, 'alice');
  f.auth.set(other, 'bob');
  const quiet = f.make();
  assert.equal(await f.pick(quiet.allocator), twin);
  assert.equal(f.state.asked.get(paused), undefined);
  await writeSubscriptionAccountCooling({ openai: { [paused]: { '': f.state.now + 600_000 } } });
  const first = f.make();
  assert.equal(await f.pick(first.allocator), twin);
  assert.equal(f.state.asked.get(paused), 1);
  assert.equal(await f.pick(first.allocator), twin);
  assert.equal(f.state.asked.get(paused), 1);
  stuck.resolve('alice');
  while (!first.source.known('openai', paused)?.authenticated) await tick();
  assert.equal(await f.pick(first.allocator), other);
  assert.equal(await f.open(first.allocator), 1);
  assert.equal(f.state.asked.get(paused), 1);
  assert.equal(await f.fail(first.allocator), other);
  await assert.rejects(f.pick(first.allocator), NONE);
  f.auth.set(paused, 'alice');
  const cached = f.make();
  assert.equal((await cached.source.facts('openai', paused, ok))?.accountKey, 'key-alice');
  assert.equal(await f.pick(cached.allocator), other);
  assert.equal(f.state.asked.get(paused), 1);
  assert.equal(f.state.reads.get(paused), 2);
});

test('a switched profile also drops its sign-in hold, so a plan cooldown left on the new account still protects plan quota', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, spent] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(spent, 'carol');
  const at = Date.now();
  const window = (minutes: number, ms: number) => ({ usedPercent: 100, windowMinutes: minutes, resetsAt: (at + ms) / 1000 });
  f.usage.set(spent, { codexUsage: { appServerBuckets: { codex: { updatedAt: at, limitId: null, limitName: null,
    primary: window(300, 2 * 3_600_000), secondary: window(10_080, 3 * 86_400_000) } }, webSnapshot: null } } as MixedSubscriptionFacts['usage']);
  const { allocator } = f.make();
  const lease = await f.reserve(allocator);
  assert.equal(lease?.accountId, s1);
  assert.equal(lease!.failure(Object.assign(new Error('on hold'), { sdkError: 'account_on_hold' })), true);
  lease!.release();
  assert.equal(await f.pick(allocator), s2);
  f.auth.set(s1, 'bob');
  f.state.now += 31_000;
  await writeSubscriptionAccountCooling({ openai: { [s2]: { '': f.state.now + 600_000 } } });
  await assert.rejects(f.pick(allocator), NONE);
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
});

test('without a cooling store a cleared profile still honours the desktop cooldown on disk, and a late failure still cools it in memory', async t => {
  const f = await fixture(t, [{}, {}]);
  const [s1, s2] = f.rows as [string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  await writeSubscriptionAccountCooling({ openai: { [s1]: { [SCOPE]: f.state.now + 3_600_000 } } });
  const { source, allocator } = f.make();
  assert.equal(await f.pick(allocator), s2);
  const before = f.state.changed;
  source.invalidate('openai', s1, 'quota-reset');
  assert.equal(f.state.changed, before);
  assert.equal(await f.pick(allocator), s2);
  const lease = await f.reserve(allocator);
  assert.equal(lease?.accountId, s2);
  source.invalidate('openai', s2, 'quota-reset');
  assert.equal(lease!.failure(quota()), true);
  lease!.release();
  assert.ok(allocator.memoryCooling('openai', s2));
});

test('a clear that could not reach the disk before a hold is dropped after it, so the desktop cooldown stands', async t => {
  const f = await fixture(t, [{}, {}]);
  const [s1, s2] = f.rows as [string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  const until = f.state.now + 3_600_000;
  await writeSubscriptionAccountCooling({ openai: { [s1]: { [SCOPE]: until } } });
  const { source, allocator } = f.make(true);
  assert.equal(await f.pick(allocator), s2);
  f.disk.fail = true;
  source.invalidate('openai', s1, 'quota-reset');
  assert.equal(await f.pick(allocator), s1);
  await f.drain();
  assert.deepEqual(desk()[s1], { [SCOPE]: until });
  f.state.held = true;
  f.state.hold++;
  f.state.held = false;
  f.disk.fail = false;
  assert.equal(await f.pick(allocator), s2);
  await f.drain();
  assert.deepEqual(desk()[s1], { [SCOPE]: until });
});

test('the first thing seen after a hold can be a clear, and it still removes the old cooldown from disk', async t => {
  const f = await fixture(t, [{}, {}]);
  const [s1, s2] = f.rows as [string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  await writeSubscriptionAccountCooling({ openai: { [s1]: { [SCOPE]: f.state.now + 3_600_000 } } });
  const { source, allocator } = f.make(true);
  assert.equal(await f.pick(allocator), s2);
  f.state.held = true;
  f.state.hold++;
  f.state.held = false;
  source.invalidate('openai', s1, 'quota-reset');
  await f.drain();
  assert.equal(desk()[s1], undefined);
  assert.equal(await f.pick(allocator), s1);
});

test('a reset of every profile also covers a cooldown queued while the desktop held the profile', async t => {
  const f = await fixture(t, [{}, {}]);
  const [s1, s2] = f.rows as [string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  const { source, allocator } = f.make(true);
  const lease = await allocator.acquire('openai', MODEL, [`task:${randomUUID()}`], false, { includeApiKeys: true, remote: false,
    ownComputer: false, agent: 'codex', resuming: false, exclude: new Set() }, ok);
  assert.equal(lease?.accountId, s1);
  f.state.held = true;
  f.state.hold++;
  assert.equal(lease!.observeFailure(quota(), MODEL, 'start'), true);
  lease!.release();
  await f.drain();
  assert.equal(desk()[s1], undefined);
  f.state.held = false;
  source.invalidate('openai', null, 'quota-reset');
  await f.drain();
  assert.equal(desk()[s1], undefined);
  assert.equal(await f.pick(allocator), s1);
});

test('a request sent before every profile had its quota reset cannot cool its account when it fails late', async t => {
  const f = await fixture(t, [{}, {}]);
  const [s1, s2] = f.rows as [string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  const { source, allocator } = f.make(true);
  const before = await f.reserve(allocator);
  assert.equal(before?.accountId, s1);
  source.invalidate('openai', null, 'quota-reset');
  assert.equal(before!.failure(quota()), true);
  before!.release();
  await f.drain();
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  assert.equal(desk()[s1], undefined);
  assert.equal(await f.pick(allocator), s1);
});

test('a cooldown the Host records lands in the desktop cooling file with the same scopes, survives a Host restart, and a desktop cooldown holds the Host back too', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  await writeSubscriptionAccountCooling({ anthropic: { [s3]: { '': f.state.now + 600_000 } } });
  const first = f.make(true);
  assert.equal(await f.fail(first.allocator), s1);
  const lease = await f.reserve(first.allocator);
  assert.equal(lease?.accountId, s2);
  assert.equal(lease!.failure(onHold()), true);
  lease!.release();
  await f.drain();
  assert.deepEqual(desk(), {
    [s1]: { [SCOPE]: f.state.now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS },
    [s2]: { '': f.state.now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS },
  });
  assert.deepEqual(readSubscriptionAccountCooling().anthropic, { [s3]: { '': f.state.now + 600_000 } });
  first.allocator.close();
  const second = f.make(true);
  assert.equal(await f.pick(second.allocator), s3);
  await writeSubscriptionAccountCooling({ openai: { [s3]: { '': f.state.now + 600_000 } } });
  await assert.rejects(f.pick(second.allocator), NONE);
});

test('switching a profile to another account clears its saved cooldown on disk and in memory, a write in flight cannot merge it back, and a later desktop cooldown still counts', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { allocator } = f.make(true);
  const committed = deferred<void>();
  f.disk.after = committed.promise;
  assert.equal(await f.fail(allocator), s1);
  while (!desk()[s1]) await tick();
  const larger = f.state.now + 3_600_000;
  await writeSubscriptionAccountCooling({ openai: { [s1]: { [SCOPE]: larger } } });
  f.auth.set(s1, 'dave');
  f.state.now += 31_000;
  let before = f.state.changed;
  assert.equal(await f.pick(allocator), s1);
  assert.ok(f.state.changed > before);
  committed.resolve();
  f.disk.after = null;
  await f.drain();
  assert.equal(desk()[s1], undefined);
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  assert.equal(await f.fail(allocator), s1);
  f.auth.set(s1, 'erin');
  f.state.now += 31_000;
  assert.equal(await f.pick(allocator), s1);
  gate.resolve();
  f.disk.gate = null;
  await f.drain();
  assert.equal(desk()[s1], undefined);
  await writeSubscriptionAccountCooling({ openai: { [s1]: { [SCOPE]: larger } } });
  assert.equal(await f.pick(allocator), s1);
  await writeSubscriptionAccountCooling({ openai: { [s1]: { '': f.state.now + 300_000 } } });
  assert.equal(await f.pick(allocator), s2);
  before = f.state.changed;
  assert.equal(await f.open(allocator), 2);
  assert.equal(f.state.changed, before);
});

test('a lease handed out before its profile switched accounts or had its quota reset cannot cool the account when it fails late, in memory or on disk', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { source, allocator } = f.make(true);
  const old = await f.reserve(allocator);
  assert.equal(old?.accountId, s1);
  f.auth.set(s1, 'dave');
  f.state.now += 31_000;
  await f.open(allocator);
  assert.equal(old!.failure(quota()), true);
  old!.release();
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  const reset = await f.reserve(allocator);
  assert.equal(reset?.accountId, s1);
  source.invalidate('openai', s1, 'quota-reset');
  assert.equal(reset!.failure(quota()), true);
  reset!.release();
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  await f.drain();
  assert.equal(desk()[s1], undefined);
  assert.equal(await f.fail(allocator), s1);
  await f.drain();
  assert.deepEqual(desk()[s1], { [SCOPE]: f.state.now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS });
  assert.equal(await f.pick(allocator), s2);
});

test('while the desktop holds the profile the Host keeps its cooldowns in memory but writes nothing, and after the hold the desktop writes and clears win', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { allocator } = f.make(true);
  assert.equal(await f.fail(allocator), s1);
  await f.drain();
  assert.ok(desk()[s1]);
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  assert.equal(await f.fail(allocator), s2);
  const late = await f.reserve(allocator);
  assert.equal(late?.accountId, s3);
  f.state.held = true;
  f.state.hold++;
  assert.throws(() => late!.failure(quota()), /profile held/);
  late!.release();
  assert.ok(allocator.memoryCooling('openai', s2));
  await clearSubscriptionAccountCooling('openai', s1);
  const desktopUntil = f.state.now + 600_000;
  await writeSubscriptionAccountCooling({ openai: { [s3]: { '': desktopUntil } } });
  gate.resolve();
  f.disk.gate = null;
  await f.drain();
  assert.deepEqual(desk(), { [s3]: { '': desktopUntil } });
  assert.ok(allocator.memoryCooling('openai', s2));
  f.state.held = false;
  assert.equal(await f.pick(allocator), s1);
  assert.equal(allocator.memoryCooling('openai', s1), undefined);
  assert.equal(allocator.memoryCooling('openai', s2), undefined);
  assert.equal(allocator.memoryCooling('openai', s3), undefined);
  assert.equal(await f.open(allocator), 2);
  await f.drain();
  assert.deepEqual(desk(), { [s3]: { '': desktopUntil } });
});

test('a cooldown saved before a hold that came and went is never written after it, while one written before the hold stays', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { allocator } = f.make(true);
  const committed = deferred<void>();
  f.disk.after = committed.promise;
  assert.equal(await f.fail(allocator), s1);
  while (!desk()[s1]) await tick();
  assert.equal(await f.fail(allocator), s2);
  f.state.held = true;
  f.state.hold++;
  f.state.held = false;
  committed.resolve();
  f.disk.after = null;
  await f.drain();
  assert.deepEqual(Object.keys(desk()), [s1]);
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  assert.equal(await f.fail(allocator), s2);
  f.state.held = true;
  f.state.hold++;
  f.state.held = false;
  gate.resolve();
  f.disk.gate = null;
  await f.drain();
  assert.deepEqual(Object.keys(desk()), [s1]);
  assert.equal(await f.pick(allocator), s2);
  await f.drain();
  assert.deepEqual(Object.keys(desk()), [s1]);
});

test('an owner change or closing the allocator stops a pending cooldown write, so nothing lands in either owner file', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const file = ownerScopedUserDataPath('subscription-account-cooling.json');
  const first = f.make(true);
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  assert.equal(await f.fail(first.allocator), s1);
  commitVolatileAppSession('cloud', `owner-${randomUUID()}`, true);
  const other = ownerScopedUserDataPath('subscription-account-cooling.json');
  assert.notEqual(other, file);
  gate.resolve();
  f.disk.gate = null;
  await f.drain();
  assert.equal(fs.existsSync(other), false);
  commitVolatileAppSession('cloud', f.owner, true);
  assert.equal(fs.existsSync(file), false);
  const second = f.make(true);
  const closing = deferred<void>();
  f.disk.gate = closing.promise;
  assert.equal(await f.fail(second.allocator), s1);
  second.allocator.close();
  closing.resolve();
  f.disk.gate = null;
  await f.drain();
  assert.equal(fs.existsSync(file), false);
});

test('a failing or stuck cooldown write never slows a selection or fails the turn, memory cooldowns keep working and a failed write is retried', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { allocator } = f.make(true);
  f.disk.fail = true;
  assert.equal(await f.fail(allocator), s1);
  assert.equal(await f.pick(allocator), s2);
  await f.drain();
  assert.equal(desk()[s1], undefined);
  f.disk.fail = false;
  assert.equal(await f.pick(allocator), s2);
  await f.drain();
  assert.deepEqual(desk()[s1], { [SCOPE]: f.state.now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS });
  f.disk.stuck = true;
  assert.equal(await f.fail(allocator), s2);
  assert.equal(await f.pick(allocator), s3);
  f.auth.set(s1, 'dave');
  f.state.now += 31_000;
  assert.equal(await f.pick(allocator), s1);
  assert.ok(desk()[s1]);
});
