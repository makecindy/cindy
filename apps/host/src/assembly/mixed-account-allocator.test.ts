import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
  onAppSessionCommitted, onAppSessionStable, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { coolingScope, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../../../desktop/src/main/provider-group/cooling.js';
import { clearSubscriptionAccountCooling, readSubscriptionAccountCooling,
  writeSubscriptionAccountCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS } from '../../../desktop/src/main/provider-group/router.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { defaultPool, readPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, SUBSCRIPTION_ACCOUNTS_CHANGED, type SubscriptionAccountConfig } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.js';
import type { Dispatch, ExecutionTurn } from '../agent/wave4/providerGroup/executionCore.js';
import { createProviderGroupHostInputs, type ProviderGroupOwnerServices } from '../agent/wave4/providerGroup/hostInputsCore.js';
import { createProviderGroupHostRuntime } from '../agent/wave4/providerGroup/hostRuntimeCore.js';
import type { MixedCoolingStore, MixedSubscriptionFacts } from '../agent/wave4/providerGroup/mixedAccountCore.js';
import { reserveMixedAccount } from '../agent/wave4/providerGroup/mixedPoolCore.js';
import { createHostSubscriptionAccountFacts, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, type SubscriptionAccountAuthRead,
  type SubscriptionAccountFactsOwner } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';
import { manualTimers } from '../test-support/providerGroupManualTimers.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.js';
import { createHostSubscriptionAccountCommands } from '../agent/subscriptionAccountCommandsCore.js';
import { createHostProviderGroupAccountPorts, type HostProviderGroupAccountPortsDeps } from './provider-group-account-ports.js';
import { createHostProviderGroupStore, hostProviderGroupOwnerExecution, hostProviderGroupOwnerPool } from './provider-group-owner.js';
import { hostProviderGroupScheduling } from './provider-group-scheduling.js';
import { quietFastPolicies } from '../test-support/quiet-fast-policies.js';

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
  const clock = manualTimers();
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
      legacyCanRun: () => true,
      assertWritable() { if (persist && state.held) throw new Error('profile held'); },
      now: () => state.now,
      changed: () => { state.changed++; },
      timers: clock.timers,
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
  return { rows: rows.map(row => row.id), owner, state, clock, auth, usage, disk, drain, make, pick, fail, open, reserve };
}

async function cooledOnDisk(t: TestContext) {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const { source, allocator } = f.make(true);
  assert.equal(await f.fail(allocator), s1);
  await f.drain();
  const saved = desk()[s1];
  assert.ok(saved);
  const file = ownerScopedUserDataPath('subscription-account-cooling.json');
  return { f, s1, s2, s3, source, allocator, saved, file, bytes: () => fs.readFileSync(file, 'utf8') };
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

test('closing the allocator finishes a clear still on its way to disk, so a restarted Host does not bring the old cooldown back', async t => {
  const { f, s1, s2, allocator } = await cooledOnDisk(t);
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  f.auth.set(s1, 'dave');
  f.state.now += 31_000;
  assert.equal(await f.fail(allocator), s1, 'the switched profile is chosen again and its new account runs out');
  let closed = false;
  const closing = allocator.close().then(() => { closed = true; });
  await assert.rejects(f.reserve(allocator), /UNSUPPORTED_CAPABILITY/);
  await tick();
  assert.equal(closed, false, 'closing waits for the clear');
  const desktop = { '': f.state.now + 300_000 };
  await writeSubscriptionAccountCooling({ openai: { [s2]: desktop } });
  gate.resolve();
  f.disk.gate = null;
  await closing;
  assert.deepEqual(desk(), { [s2]: desktop }, 'only the old cooldown goes: the desktop one stays, and nothing new is saved while closing');
  assert.equal(f.clock.pending(), 0);
  await allocator.close();
  assert.equal(await f.pick(f.make(true).allocator), s1);
});

test('closing the allocator tries a clear once more when saving it failed before or during closing, and gives up quietly when it fails again', async t => {
  for (const failure of ['before', 'during', 'always'] as const) {
    const { f, s1, source, allocator, saved } = await cooledOnDisk(t);
    const gate = deferred<void>();
    if (failure === 'during') f.disk.gate = gate.promise.then(() => { throw new Error('disk write failed'); });
    else f.disk.fail = true;
    source.invalidate('openai', s1, 'quota-reset');
    if (failure !== 'during') await f.drain();
    assert.deepEqual(desk()[s1], saved);
    f.disk.fail = failure === 'always';
    const closing = allocator.close();
    f.disk.gate = null;
    gate.resolve();
    await closing;
    assert.deepEqual(desk()[s1], failure === 'always' ? saved : undefined, failure);
    assert.equal(f.clock.pending(), 0);
  }
});

test('a new cooldown waiting in the same write as a clear is left out once closing starts', async t => {
  const { f, s2, s1, source, allocator } = await cooledOnDisk(t);
  f.disk.fail = true;
  assert.equal(await f.fail(allocator), s2);
  await f.drain();
  f.disk.fail = false;
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  source.invalidate('openai', s1, 'quota-reset');
  const closing = allocator.close();
  f.disk.gate = null;
  gate.resolve();
  await closing;
  assert.deepEqual(desk(), {});
});

test('a clear queued behind a write that already landed is dropped when a hold comes and goes before its turn', async t => {
  const { f, s1, s2, source, allocator } = await cooledOnDisk(t);
  assert.equal(await f.fail(allocator), s2);
  await f.drain();
  const saved = desk()[s2];
  assert.ok(saved);
  const landed = deferred<void>();
  f.disk.after = landed.promise;
  source.invalidate('openai', s1, 'quota-reset');
  await settle(() => !desk()[s1]);
  source.invalidate('openai', s2, 'quota-reset');
  const closing = allocator.close();
  f.state.hold++;
  f.disk.after = null;
  landed.resolve();
  await closing;
  assert.deepEqual(desk(), { [s2]: saved });
});

for (const when of ['before', 'after'] as const) {
  for (const lost of ['the desktop takes the profile', 'the desktop takes the profile and gives it back', 'the account changes'] as const) {
    test(`when ${lost} just ${when} the allocator starts closing, a queued clear writes nothing and closing does not wait for the disk to come back`, async t => {
      const { f, s1, source, allocator, saved, file, bytes } = await cooledOnDisk(t);
      const before = bytes();
      const gate = deferred<void>();
      f.disk.gate = gate.promise;
      source.invalidate('openai', s1, 'quota-reset');
      const lose = () => {
        if (lost === 'the account changes') commitVolatileAppSession('cloud', `owner-${randomUUID()}`, true);
        else if (lost === 'the desktop takes the profile') f.state.held = true;
        else f.state.hold++;
      };
      if (when === 'before') {
        lose();
        await allocator.close();
      }
      const closing = allocator.close();
      if (when === 'after') lose();
      gate.resolve();
      f.disk.gate = null;
      await closing;
      await f.drain();
      const current = ownerScopedUserDataPath('subscription-account-cooling.json');
      if (lost === 'the account changes') {
        assert.notEqual(current, file);
        assert.equal(fs.existsSync(current), false, 'the new account gets no cooling file');
      }
      assert.equal(bytes(), before);
      assert.equal(f.clock.pending(), 0);
      commitVolatileAppSession('cloud', f.owner, true);
      assert.deepEqual(desk()[s1], saved);
    });
  }
}

test('a clear left over from before a hold is not written while closing, so the desktop cooldown stands', async t => {
  const { f, s1, source, allocator, saved, bytes } = await cooledOnDisk(t);
  f.disk.fail = true;
  source.invalidate('openai', s1, 'quota-reset');
  await f.drain();
  f.disk.fail = false;
  f.state.hold++;
  const before = bytes();
  await allocator.close();
  await f.drain();
  assert.equal(bytes(), before);
  assert.deepEqual(desk()[s1], saved);
});

test('a stuck disk holds closing back for five seconds at most, and a write that comes back later changes nothing', async t => {
  const { f, s1, source, allocator, bytes } = await cooledOnDisk(t);
  const before = bytes();
  const gate = deferred<void>();
  f.disk.gate = gate.promise;
  source.invalidate('openai', s1, 'quota-reset');
  let closed = false;
  const closing = allocator.close().then(() => { closed = true; });
  for (let turn = 0; turn < 20; turn++) await tick();
  assert.equal(closed, false);
  assert.equal(f.clock.pending(), 1);
  f.clock.fire(5_000);
  await closing;
  gate.resolve();
  f.disk.gate = null;
  await f.drain();
  assert.equal(bytes(), before);
  assert.equal(f.clock.pending(), 0);
});

test('an old-style deadline the desktop rewrites just before its clear lands stays two minutes at most, because it looks exactly like the new account\'s own cooldown', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [s1, s2, s3] = f.rows as [string, string, string];
  f.auth.set(s1, 'alice');
  f.auth.set(s2, 'bob');
  f.auth.set(s3, 'carol');
  const file = ownerScopedUserDataPath('subscription-account-cooling.json');
  const left: unknown[] = [];
  for (const genuine of [false, true]) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(`${file}.next`, JSON.stringify({ cooling: { openai: { [s1]: f.state.now + 7 * 86_400_000 } } }));
    await fs.promises.rename(`${file}.next`, file);
    const { source, allocator } = f.make(true);
    assert.equal(await f.pick(allocator), s2);
    const gate = deferred<void>();
    f.disk.gate = gate.promise;
    source.invalidate('openai', s1, 'quota-reset');
    assert.equal(await f.pick(allocator), s1);
    const rewrittenAt = Date.now();
    await writeSubscriptionAccountCooling({ openai: genuine
      ? { [s1]: { '': rewrittenAt + PROVIDER_GROUP_FAILURE_COOLDOWN_MS } } : { [s3]: { [SCOPE]: rewrittenAt + 3_600_000 } } });
    const doneAt = Date.now();
    gate.resolve();
    f.disk.gate = null;
    await f.drain();
    const value = desk()[s1] as Record<string, number>;
    assert.deepEqual(Object.keys(value), ['']);
    assert.ok(value['']! >= rewrittenAt + PROVIDER_GROUP_FAILURE_COOLDOWN_MS && value['']! <= doneAt + PROVIDER_GROUP_FAILURE_COOLDOWN_MS);
    left.push(Object.keys(value));
    f.state.now = value['']! - 1;
    assert.equal(await f.pick(allocator), s2);
    f.state.now = value['']! + 1;
    assert.equal(await f.pick(allocator), s1);
    await allocator.close();
    f.state.now = Date.now();
  }
  assert.deepEqual(left[0], left[1]);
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

const SENT = { kind: 'completed' as const, result: 'sent' };
const LIMITED = { kind: 'not-started' as const, error: quota() };
const loginKeyOf = (name: string) => createHash('sha256').update(name).digest('hex');
const CODEX = { id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, remoteInvocationEnabled: true,
  agents: ['codex'], auth: { method: 'oauth', native: 'codex' }, routing: { codex: {} },
  models: { codex: [{ id: MODEL, name: MODEL, contextWindow: 100_000, efforts: [], defaultEffort: null }] } };

const roomy = (now: number) => {
  const window = (minutes: number, ms: number) => ({ usedPercent: 10, windowMinutes: minutes, resetsAt: (now + ms) / 1000 });
  return { codexUsage: { appServerBuckets: { codex: { updatedAt: now, limitId: null, limitName: null,
    primary: window(300, 2 * 3_600_000), secondary: window(10_080, 3 * 86_400_000) } }, webSnapshot: null } } as NonNullable<MixedSubscriptionFacts['usage']>;
};

async function settle(condition: () => boolean) {
  for (let turn = 0; turn < 20_000; turn++) {
    if (condition()) return;
    await tick();
  }
  assert.fail('the condition was never reached');
}

async function openOwnedProfile() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pg-account-allocation-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = path.join(dir, 'CindyHost', resolveHostRegion()), source = path.join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout(), vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => false);
  const ownerId = `owner-${randomUUID()}`;
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  return {
    dir, profile, db, lease: occupancy.admission!,
    signIn(owner: string) {
      configureAppDataDir(dir);
      configureHostOwner({ userDataDir: profile, ownerId: owner, mode: 'cloud' });
      setCurrentDbClient(createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle }), owner);
    },
    async close() {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      commitVolatileAppSession('signed-out', null, true);
      clearCurrentDbClient();
      await db.dispose();
      opened.db.close();
      occupancy.release();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let owned: Awaited<ReturnType<typeof openOwnedProfile>> | undefined;
after(async () => { await owned?.close(); });

async function ownerFixture(t: TestContext, setup: { pool?: boolean } = {}) {
  owned ??= await openOwnedProfile();
  const host = owned;
  const db = host.db.drizzle;
  const rows = [0, 1].map(() => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: `cindy-0123456789ab-${randomUUID()}`, limit: 1, limitSet: true as const }));
  const names = new Map(rows.map((row, index) => [row.id, ['alice', 'bob'][index]!]));
  const seed = async () => {
    await updatePool('openai', () => ({ ...defaultPool(), strategy: 'order', accounts: rows }));
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key' }], host.lease.assertCurrent);
  };
  const signIn = async (owner = `owner-${randomUUID()}`) => {
    host.signIn(owner);
    await seed();
    return owner;
  };
  await signIn();
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const state = {
    now: Date.now(), held: false, hold: 0, reads: 0, listening: 0, boundary: false, keys: false, bundle: false, tokens: new Map<string, number>(),
    invocation: true as boolean | null | 'throws', models: true as boolean | null,
  };
  const hub = {
    notices: [] as { type?: string; channel?: string; payload?: unknown; ownerStamp?: unknown }[],
    listeners: new Set<(event: unknown) => void>(),
    publish(event: { type?: string; channel?: string; payload?: unknown; ownerStamp?: unknown }) {
      hub.notices.push(event);
      for (const listener of [...hub.listeners]) listener(event);
    },
    subscribe(listener: (event: unknown) => void) {
      hub.listeners.add(listener);
      return () => hub.listeners.delete(listener);
    },
  };
  const counted = (source: ReturnType<typeof createHostSubscriptionAccountFacts>) => ({
    ...source,
    onAccountChange(listener: Parameters<typeof source.onAccountChange>[0]) {
      state.listening++;
      const off = source.onAccountChange(listener);
      let done = false;
      return () => { if (!done) { done = true; state.listening--; } off(); };
    },
  });
  const factory = (owner: SubscriptionAccountFactsOwner) => counted(createHostSubscriptionAccountFacts({
    pool: provider => readPool(provider),
    defaultBound: () => false,
    signingIn: () => false,
    async readAuth(_provider, accountId): Promise<SubscriptionAccountAuthRead> {
      state.reads++;
      const name = names.get(accountId);
      return name ? { authenticated: true, identity: `${name}@example.invalid`, accountKey: loginKeyOf(name), credential: `fp-${name}-${state.tokens.get(name) ?? 1}` }
        : { authenticated: false };
    },
    async readUsage() { return roomy(state.now); },
    async readModels() { return [MODEL]; },
    unreachable: () => false,
  }, { ...owner, now: () => state.now }));
  const ports = createHostProviderGroupAccountPorts({
    services: {
      profileDir: host.profile,
      taskWriteAdmission: {
        readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => state.boundary || isAppSessionBoundaryPending(),
        assertWritable() { if (state.held) throw new Error('profile held'); },
      },
      eventHub: hub as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
    },
    remoteProviderAccess: () => (state.invocation === null ? null : {
      isRemoteProviderInvocationAllowed() {
        if (state.invocation === 'throws') throw new Error('remote access unreadable');
        return state.invocation === true;
      },
    }),
    remoteModelAccess: () => (state.models === null ? null : { allows: () => state.models === true }),
    hasKey: connectionId => state.keys && connectionId === 'work-key',
    revision: () => 0,
    accounts: () => (state.bundle ? { isUsable: () => true, isUnavailable: () => false } : null),
    now: () => state.now,
    timers: manualTimers().timers,
  });
  const allocation = ports.accounts;
  t.after(() => allocation.close());
  const pool = hostProviderGroupOwnerPool({
    ...(setup.pool === false ? {} : {
      pool: { legacyCanRun: ports.pool.legacyCanRun, allocator: allocation.allocator, memoryCooling: allocation.memoryCooling, now: () => state.now },
      accountFacts: allocation.accountFacts(factory),
    }),
    isProfileHeld: () => state.held,
  }, { profileHoldGeneration: () => state.hold });
  t.after(() => pool?.close());
  const link = {
    captureRemoteAgentAccess: () => () => {}, getRemoteLinkCloseEpoch: () => 0, getSelfDeviceId: () => 'fixture-device',
    onRemoteLinkClosed: () => () => {}, onRemotePushChannel: () => () => {}, remoteAgentTurnRunningProviders: () => [],
    listAccountDevices: async () => ({ devices: [] }),
    invokeRemoteWorker: async () => assert.fail('no other computer takes part'),
    invokeRemoteAgent: async () => assert.fail('no other computer takes part'),
  };
  const store = createHostProviderGroupStore(manualTimers().timers);
  const open = hostProviderGroupOwnerExecution(store, {
    isMakerTurnRunning: () => false,
    deviceLink: () => link as never,
    executionGate: OPEN_EXECUTION_GATE,
    executionPrerequisites: { acquireAccount: allocation.acquireAccount },
  }, pool);
  const services: ProviderGroupOwnerServices = {
    usage: { readClaudeSubscription: async () => null, readAccount: async () => null, readCodexRateLimits: async () => null } as unknown as ProviderGroupOwnerServices['usage'],
    providerConfig: null, fastPolicies: quietFastPolicies, confirmations: null, agentGraph: null,
  };
  const { storage, writer } = store;
  const inputs = createProviderGroupHostInputs({
    owner: () => services,
    runtime: {
      listLocalProviders: async () => [CODEX] as never, pluginGroups: null, localDeviceName: () => 'fixture',
      localAppVersion: () => '9.9.9', deviceLinkEndpoint: () => 'https://link.invalid', readSubscriptionPoolUsage: async () => undefined,
    },
    readProviderGroupBinding: sessionId => storage.bindings.readProviderGroupBinding(sessionId),
    readSessionRow: sessionId => readProviderGroupSessionRow(db, sessionId, true),
    readPoolView: async () => ({ accounts: [] }),
    readLocalLoadRoutes: async () => [],
    eligibility: {
      isPaused: () => false, readSession: async () => ({ source: 'user', status: 'active' }) as never, isShared: () => false,
      goal: () => ({ ownsAutomaticRecovery: async () => false }), companionShadow: () => () => false,
      readCompanion: async () => ({ role: 'canonical', profileStatus: 'active', hiddenAt: null, shadowed: false }),
      ownsCompanionInput: () => false, ownsScheduledQuotaInput: () => false,
    },
    ownerKey: activeOwnerScopeKey,
    currentDeviceId: () => 'fixture-device',
    credentials: () => null,
    isQueuedTurnRunning: () => false,
    captureBroadcastScope: () => () => true,
    publish: () => {},
    tapBroadcast: () => {},
  });
  const warnings: string[] = [];
  const held = () => { if (state.held) throw new Error('profile held'); };
  const runtime = createProviderGroupHostRuntime({
    profileDir: host.profile,
    scope: {
      readOwnerStamp: getActiveDataOwnerPushStamp, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
      admission: () => host.lease, isHeldForDesktop: () => state.held, profileHoldGeneration: () => state.hold,
      assertWritable: held, deviceLink: () => link as never,
      onInvalidated(listener) {
        const offs = [onAppSessionCommitted(listener), onAppSessionStable(listener)];
        return () => { for (const off of offs) off(); };
      },
    },
    storage,
    writer,
    withAvailabilityPolicyMutation: createAvailabilityPolicy(async () => assert.fail('unexpected share')).withAvailabilityPolicyMutation,
    inputs,
    scheduling: hostProviderGroupScheduling({ subscribe: () => () => {} }, storage),
    get execution() {
      const composed = open();
      return composed && { ...composed, sleep: async () => {} };
    },
    createAccounts: () => ({}) as never,
    share: { receivedShares: () => null, shareDirectory: () => null, onReceivedChanged: () => () => {}, shareChanged: () => {} },
    cutover: () => ({ remote: {} }) as never,
    createRuntime: deps => createHostProviderGroupRuntime(deps),
    createCommand: () => ({ command: async () => null, close: async () => {} }),
    warn: code => { warnings.push(code); },
  });
  t.after(runtime.dispose);
  t.after(store.execution.attach({
    link: () => link as never, held: () => state.held, holdGeneration: () => state.hold, current: () => runtime.current()?.execution ?? null,
  }));
  const session = async () => {
    const id = `account-${randomUUID()}`;
    await db.insert(sessions).values({ id, title: id, workingDir: host.profile, status: 'active', createdAt: 1, updatedAt: 1,
      providerId: 'openai', agentKind: 'codex', model: MODEL });
    return id;
  };
  const core = () => runtime.current()?.execution ?? null;
  const run = async (id: string, dispatch: Dispatch<string>) => {
    const turn: ExecutionTurn = {
      sessionId: id, source: null, phase: 'first', signal: new AbortController().signal, row: (await readProviderGroupSessionRow(db, id))!,
      assertSessionCurrent() {}, assertCallerCurrent() {}, registerReplyCheck() {},
    };
    return (core() ?? assert.fail('the bundle has no execution core: ' + warnings.join(','))).execute(turn, dispatch);
  };
  const schedule = () => pool!.readSubscriptionPoolScheduling('openai', MODEL, { agent: 'codex' });
  const saved = () => readSubscriptionAccountCooling().openai ?? {};
  const fails = (account: string, tried: string[]) => async (route: Parameters<Dispatch<string>>[0], send: () => void) => {
    tried.push(route.accountId!);
    if (route.accountId === account) return LIMITED;
    send();
    return SENT;
  };
  const touched = new Set<string>();
  const disable = (content: object | string | null) => {
    const file = ownerScopedPath('model-disable-prefs.json');
    touched.add(file);
    fs.rmSync(file, { recursive: true, force: true });
    if (content === null) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  t.after(() => { for (const file of touched) fs.rmSync(file, { recursive: true, force: true }); });
  return { rows: rows.map(row => row.id), state, hub, ports, allocation, factory, pool, runtime, session, core, run, schedule, saved, fails, signIn, disable };
}

test('a mixed-pool turn takes its account from the allocator over the owner pool facts, the pool schedules from the same cooling and load, and the bundle reopened after a hold keeps that allocator', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const allocator = f.allocation.allocator();
  assert.ok(allocator, 'the owner pool handed its facts over when it was built');
  assert.ok(f.core(), 'so the first bundle already has an execution core');
  const tried: string[] = [];
  const load: (number | undefined)[] = [];
  assert.equal(await f.run(await f.session(), async (route, send) => {
    load.push((await f.schedule())?.totalRunning);
    return f.fails(s1, tried)(route, send);
  }), 'sent');
  assert.deepEqual(tried, [s1, s2], 'a usage limit on the first account moves the turn to the next one');
  assert.deepEqual(load, [1, 1], 'the pool counts the slot the turn holds while it sends');
  assert.equal(await f.pool!.readSubscriptionPoolModelAvailability('openai', MODEL), true, 'the pool still offers the model on the other account');
  assert.equal(f.state.reads, 2, 'each account was read once: the allocator and the pool share the owner pool facts');
  await settle(() => !!f.saved()[s1]);
  assert.deepEqual(f.saved()[s1], { [SCOPE]: f.state.now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS }, 'the cooldown lands in the desktop cooling file');
  assert.deepEqual([(await f.schedule())?.accounts, (await f.schedule())?.totalRunning], [1, 0]);

  f.state.held = true;
  f.state.hold++;
  assert.equal(f.core(), null, 'a hold closes the bundle');
  await f.runtime.drained();
  f.state.held = false;
  assert.ok(f.core(), 'after the hold a new bundle opens');
  assert.equal(f.allocation.acquireAccount(), allocator!.acquire, 'and its execution core takes accounts from the same allocator');
  const next: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', next)), 'sent');
  assert.deepEqual(next, [s2], 'the cooldown saved on disk before the hold still holds the first account back');
  assert.equal((await f.schedule())?.totalRunning, 0);

  await assert.rejects(f.run(await f.session(), async () => LIMITED), /No subscription account is available/);
  await settle(() => !!f.saved()[s2]);
  await clearSubscriptionAccountCooling('openai', s1);
  await clearSubscriptionAccountCooling('openai', s2);
  assert.deepEqual(f.saved(), {});
  assert.equal(await f.pool!.readSubscriptionPoolModelAvailability('openai', MODEL), false,
    'with the saved cooldowns cleared on disk the pool still sees both accounts cooled through the allocator memory');
});

test('an account switch, a quota reset or a verified login heard from the owner pool facts lets the next turn use a cooled account again and clears its saved cooldown', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  for (const clear of [
    () => f.pool!.accountFacts.invalidate('openai', s1, 'account-switch'),
    () => f.pool!.accountFacts.invalidate('openai', s1, 'quota-reset'),
    () => f.pool!.loginVerified('openai', s1),
  ]) {
    const tried: string[] = [];
    assert.equal(await f.run(await f.session(), f.fails(s1, tried)), 'sent');
    assert.deepEqual(tried, [s1, s2]);
    await settle(() => !!f.saved()[s1]);
    const cooled: string[] = [];
    assert.equal(await f.run(await f.session(), f.fails('none', cooled)), 'sent');
    assert.deepEqual(cooled, [s2]);
    clear();
    await settle(() => !f.saved()[s1]);
    const again: string[] = [];
    assert.equal(await f.run(await f.session(), f.fails('none', again)), 'sent');
    assert.deepEqual(again, [s1]);
  }
});

test('a login verified or a quota reset before any turn asked for an account still clears the saved cooldown, also right after the Cindy account changed', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const saved = () => writeSubscriptionAccountCooling({ openai: { [s1]: { '': f.state.now + 3_600_000 } } });
  await saved();
  f.pool!.loginVerified('openai', s1);
  await settle(() => !f.saved()[s1]);
  await f.signIn();
  await saved();
  f.pool!.accountFacts.invalidate('openai', null, 'quota-reset');
  await settle(() => !f.saved()[s1]);
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails(s1, tried)), 'sent');
  assert.deepEqual(tried, [s1, s2]);
});

test('closing the owner pool and then the allocation waits for a clear on its way to the cooling file, so the old cooldown is gone for the next Host', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails(s1, tried)), 'sent');
  assert.deepEqual(tried, [s1, s2]);
  await settle(() => !!f.saved()[s1]);
  f.pool!.accountFacts.invalidate('openai', s1, 'account-switch');
  f.pool!.close();
  assert.equal(f.allocation.acquireAccount(), null);
  await f.allocation.close();
  assert.equal(f.saved()[s1], undefined);
});

test('an owner change refuses the turn in flight and retires the old allocator, signing out leaves no allocator or bundle, and signing in again opens a bundle that executes on a fresh one', async t => {
  const f = await ownerFixture(t);
  const [s1] = f.rows as [string, string];
  const first = f.allocation.allocator()!;
  assert.equal(f.state.listening, 2, 'the owner pool and its allocator each listen to the account facts');
  const inside = deferred<void>(), gate = deferred<void>();
  const pending = f.run(await f.session(), async (route, send) => {
    assert.equal(route.accountId, s1);
    inside.resolve();
    await gate.promise;
    send();
    return SENT;
  });
  await inside.promise;
  const owner = await f.signIn();
  gate.resolve();
  await assert.rejects(pending, /Provider execution authority unavailable/);
  await f.runtime.drained();
  const second = f.allocation.allocator();
  assert.ok(second && second !== first, 'the new owner gets its own allocator');
  await assert.rejects(first.readSubscriptionPoolScheduling('openai', MODEL), /Mixed pool account cannot be proved/, 'the old owner allocator is closed');
  assert.equal(f.state.listening, 2, 'and stopped listening, so only the owner pool and the new allocator remain');
  assert.equal((await f.schedule())?.totalRunning, 0, 'nothing of the old owner occupies the new one');
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', tried)), 'sent');
  assert.deepEqual(tried, [s1]);

  commitVolatileAppSession('signed-out', null, true);
  assert.equal(f.allocation.acquireAccount(), null, 'signed out there is nothing to allocate from');
  assert.equal(f.runtime.current(), null, 'and no bundle');
  await f.runtime.drained();
  await f.signIn(owner);
  const third = f.allocation.allocator();
  assert.ok(third && third !== second, 'signing in again opens a new owner scope, so the account gets a fresh allocator');
  await assert.rejects(second.readSubscriptionPoolScheduling('openai', MODEL), /Mixed pool account cannot be proved/, 'and the one from before signing out is closed');
  assert.equal(f.state.listening, 2);
  const back: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', back)), 'sent');
  assert.deepEqual(back, [s1]);
});

test('a cooldown left unwritten when the desktop took the profile is dropped once the hold generation moves on, so after the hold the desktop file wins in memory and on disk', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
  const reserve = (exclude: ReadonlySet<string> = new Set()) => reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
    nativeId: null, agent: 'codex', remote: false, resuming: false, exclude }, acquire, ok);
  const first = await reserve();
  assert.equal(first?.accountId, s1);
  assert.equal(first!.failure(quota()), true);
  f.state.held = true;
  f.state.hold++;
  first!.release();
  for (let turn = 0; turn < 20; turn++) await tick();
  assert.equal(f.saved()[s1], undefined, 'the desktop took the profile before the cooldown landed, so nothing is written');
  f.state.held = false;
  const second = await reserve();
  assert.equal(second?.accountId, s1, 'once the hold generation moves on the desktop file wins, and it never had that cooldown');
  second!.release();
  const third = await reserve(new Set([s1]));
  assert.equal(third?.accountId, s2);
  assert.equal(third!.failure(quota()), true);
  third!.release();
  await settle(() => !!f.saved()[s2]);
  assert.equal(f.saved()[s1], undefined, 'the cooldown from the old hold generation is never written');

  const tried: string[] = [];
  await assert.rejects(f.run(await f.session(), async route => {
    tried.push(route.accountId!);
    f.state.held = true;
    f.state.hold++;
    return LIMITED;
  }), /Provider execution authority unavailable/);
  assert.deepEqual(tried, [s1]);
  await f.runtime.drained();
  f.state.held = false;
  for (let turn = 0; turn < 20; turn++) await tick();
  assert.equal(f.saved()[s1], undefined, 'a limit reported after the hold began never reaches the allocator, in memory or on disk');
  const after: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', after)), 'sent');
  assert.deepEqual(after, [s1]);
});

test('concurrent turns each hold one slot: the second takes the next account, a full pool refuses the third, and a turn ended by a hold mid-send frees its slot', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const tried: string[] = [];
  const hold = (inside: ReturnType<typeof deferred<void>>, gate: Promise<void>): Dispatch<string> => async (route, send) => {
    tried.push(route.accountId!);
    inside.resolve();
    await gate;
    send();
    return SENT;
  };
  const insideA = deferred<void>(), gateA = deferred<void>(), insideB = deferred<void>(), gateB = deferred<void>();
  const a = f.run(await f.session(), hold(insideA, gateA.promise));
  await insideA.promise;
  const b = f.run(await f.session(), hold(insideB, gateB.promise));
  await insideB.promise;
  assert.deepEqual(tried, [s1, s2]);
  assert.equal((await f.schedule())?.totalRunning, 2);
  await assert.rejects(f.run(await f.session(), async () => assert.fail('no slot is left')), /SUBSCRIPTION_ACCOUNTS_FULL/);
  gateA.resolve();
  assert.equal(await a, 'sent');
  assert.equal((await f.schedule())?.totalRunning, 1, 'a finished turn gives its slot back');
  f.state.held = true;
  f.state.hold++;
  gateB.resolve();
  await assert.rejects(b, /Provider execution authority unavailable/);
  f.state.held = false;
  assert.equal((await f.schedule())?.totalRunning, 0, 'a turn the hold refused gives its slot back too');
  const next: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', next)), 'sent');
  assert.deepEqual(next, [s1]);
});

test('without the owner pool there is no allocator and no execution core, and closing the pool retires the allocator so a lease handed out earlier cannot send', async t => {
  const bare = await ownerFixture(t, { pool: false });
  assert.equal(bare.pool, null);
  assert.equal(bare.allocation.acquireAccount(), null);
  assert.ok(bare.runtime.current(), 'the bundle opens');
  assert.equal(bare.core(), null, 'but without an allocator it has no execution core, so nothing runs');

  const shut = await ownerFixture(t);
  shut.allocation.close();
  assert.equal(shut.allocation.acquireAccount(), null);
  assert.equal(shut.core(), null, 'a closed adapter gives the next bundle no execution core either');
  const late = hostProviderGroupOwnerPool({ pool: { legacyCanRun: () => true }, accountFacts: shut.allocation.accountFacts(shut.factory),
    isProfileHeld: () => false }, { profileHoldGeneration: () => 0 });
  t.after(() => late?.close());
  assert.ok(late);
  assert.equal(shut.allocation.acquireAccount(), null, 'nor does an owner pool built after it closed');

  const f = await ownerFixture(t);
  const inside = deferred<void>(), gate = deferred<void>();
  const pending = f.run(await f.session(), async (_route, send) => {
    inside.resolve();
    await gate.promise;
    send();
    return SENT;
  });
  await inside.promise;
  f.pool!.close();
  assert.equal(f.allocation.acquireAccount(), null, 'a closed pool leaves nothing to allocate from');
  gate.resolve();
  await assert.rejects(pending, /Mixed pool account cannot be proved/, 'the bundle is still live, only the retired allocator stops the send');
});

test('the production ports let a remote turn use a group API key only while remote invocation and remote model access both allow it, refuse a disabled provider or model locally too, and never use a key without the bundle accounts', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
  const reserve = (remote: boolean) => reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
    nativeId: null, agent: 'codex', remote, resuming: false, exclude: new Set([s1, s2]) }, acquire, ok);
  const refusedWhen = async (setup: () => void, remote: boolean, message: string) => {
    setup();
    await assert.rejects(reserve(remote), /No subscription account is available/, message);
  };
  const admitted = async (remote: boolean, message: string) => {
    const lease = await reserve(remote);
    assert.ok(lease && lease.accountId !== s1 && lease.accountId !== s2, message);
    lease.release();
  };
  await refusedWhen(() => { f.state.keys = true; }, false, 'a saved key without the bundle accounts is never usable');
  f.state.bundle = true;
  await admitted(false, 'a local turn takes the key once the bundle reports it usable');
  await refusedWhen(() => { f.state.invocation = null; }, true, 'remote invocation access not ready refuses a remote turn');
  await refusedWhen(() => { f.state.invocation = 'throws'; }, true, 'an unreadable remote invocation access refuses it');
  await refusedWhen(() => { f.state.invocation = false; }, true, 'a refused remote invocation refuses it');
  await refusedWhen(() => { f.state.invocation = true; f.state.models = null; }, true, 'remote model access not ready refuses it');
  await refusedWhen(() => { f.state.models = false; }, true, 'a refused remote model refuses it');
  f.state.models = true;
  await admitted(true, 'with both granted the remote turn takes the key');
  await refusedWhen(() => { f.disable({ disabledProviders: { 'work-key': true } }); }, false, 'a disabled provider is refused locally');
  await refusedWhen(() => { f.disable({ disabledModels: { [`work-key:chatgpt/${MODEL}`]: true } }); }, false,
    'a model disabled under its chatgpt/ name is refused too');
  f.disable(null);
  await admitted(false, 'clearing the settings admits it again');

  const legacy = f.ports.pool.legacyCanRun;
  f.state.invocation = null;
  assert.equal(legacy('openai', MODEL, { remote: true, newRoute: false }), false, 'a legacy Codex account refuses a remote guest while admission is not ready');
  assert.equal(legacy('openai', MODEL, { remote: false, newRoute: false }), true, 'and still runs a local turn on its existing route');
  f.state.invocation = true;
  f.disable({ disabledProviders: { openai: true } });
  assert.equal(legacy('openai', MODEL, { remote: false, newRoute: false }), true, 'a disabled provider keeps an existing route, as on the desktop');
  assert.equal(legacy('openai', MODEL, { remote: false, newRoute: true }), false, 'but refuses a new route');
  f.disable({ disabledModels: { [`openai:${MODEL}`]: true } });
  assert.equal(legacy('openai', MODEL, { remote: false, newRoute: false, modelSwitch: true }), false, 'and a switch to a disabled model');
});

test('a legacy Codex account follows the desktop rule from selection to dispatch: an existing route keeps running with its provider disabled, only a switch to a disabled model or a revoked remote access refuses it', async t => {
  const f = await ownerFixture(t);
  const [s1] = f.rows as [string, string];
  const LEGACY = 'codex-work', OTHER = 'gpt-5.1';
  const pool = readPool('openai') ?? assert.fail('the seeded pool is there');
  await updatePool('openai', () => ({ ...pool, accounts: pool.accounts.map(row => ({ ...row, limit: 4 })), legacyCodexAccounts: { [LEGACY]: s1 } }));
  const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
  const take = async (remote: boolean, resuming: boolean) => await acquire('openai', MODEL, [`task:${randomUUID()}`], false,
    { includeApiKeys: true, agent: 'codex', remote, ownComputer: remote, resuming, exclude: new Set(), ...(resuming ? { accountId: s1 } : {}) }, ok)
    ?? assert.fail('an account is taken');
  const settings = {
    'defaults': null,
    'provider disabled': { disabledProviders: { [LEGACY]: true } },
    'current model disabled': { disabledModels: { [`${LEGACY}:${MODEL}`]: true } },
    'target model disabled': { disabledModels: { [`${LEGACY}:chatgpt/${OTHER}`]: true } },
    'unreadable': '{',
  };
  const switches = { 'defaults': true, 'provider disabled': true, 'current model disabled': true, 'target model disabled': false, 'unreadable': false };
  for (const remote of [false, true]) {
    for (const [name, allowed] of Object.entries(switches) as [keyof typeof settings, boolean][]) {
      const where = `${remote ? 'remote' : 'local'}, ${name}`;
      f.disable(settings[name]);
      const lease = await take(remote, true);
      assert.equal(lease.accountId, s1, `${where}: resuming keeps the account`);
      lease.assertDispatchable(MODEL);
      const canRun = (modelSwitch: boolean) => f.ports.pool.legacyCanRun(LEGACY, modelSwitch ? OTHER : MODEL,
        { remote, ownComputer: remote, newRoute: false, modelSwitch });
      assert.deepEqual([canRun(false), canRun(true)], [true, allowed], `${where}: the shared rule`);
      if (allowed) lease.assertDispatchable(OTHER);
      else assert.throws(() => lease.assertDispatchable(OTHER), remote ? /remote access was revoked/ : /does not allow this model/, where);
      if (remote) {
        f.state.invocation = false;
        assert.throws(() => lease.assertDispatchable(MODEL), /remote access was revoked/, `${where}: revoked`);
        f.state.invocation = true;
      }
      lease.release();
    }
  }
  f.disable(settings['provider disabled']);
  const fresh = await take(false, false);
  assert.notEqual(fresh.accountId, s1, 'a new route never starts on a disabled provider');
  fresh.release();
});

test('occupancy notices from the production ports carry the stamp of the owner the allocator was built for, and none is sent during an owner boundary or after the owner changed', async t => {
  const f = await ownerFixture(t);
  const [s1] = f.rows as [string, string];
  const loads = () => f.hub.notices.filter(notice => notice.channel === SUBSCRIPTION_ACCOUNTS_CHANGED);
  const first = getActiveDataOwnerPushStamp();
  f.hub.notices.length = 0;
  assert.equal(await f.run(await f.session(), f.fails('none', [])), 'sent');
  assert.ok(loads().length >= 2, 'taking and freeing the slot each notify');
  for (const notice of loads()) {
    assert.deepEqual(notice, { type: 'plugin_push', channel: SUBSCRIPTION_ACCOUNTS_CHANGED, payload: { providerId: 'openai', change: 'load' }, ownerStamp: first });
  }

  const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
  const reserve = () => reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
    nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set() }, acquire, ok);
  const bounded = await reserve();
  assert.equal(bounded?.accountId, s1);
  f.hub.notices.length = 0;
  f.state.boundary = true;
  bounded!.release();
  assert.deepEqual(loads(), [], 'a slot freed while the owner boundary is pending sends nothing');
  f.state.boundary = false;

  const late = await reserve();
  assert.equal(late?.accountId, s1);
  await f.signIn();
  const second = getActiveDataOwnerPushStamp();
  assert.notDeepEqual(second, first);
  f.hub.notices.length = 0;
  late!.release();
  assert.deepEqual(loads(), [], 'a slot of the old owner freed after the switch sends nothing');
  await f.runtime.drained();
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', tried)), 'sent');
  assert.deepEqual(tried, [s1]);
  assert.ok(loads().length >= 2);
  assert.ok(loads().every(notice => JSON.stringify(notice.ownerStamp) === JSON.stringify(second)), 'the new owner allocator notifies with its own stamp');
});

test('an account a group turn holds cannot be removed from the account settings, and one signed in again is read afresh by groups', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const commands = createHostSubscriptionAccountCommands({
    facts: { facts: async () => null, known: () => null, invalidate() {} }, occupied: () => false, clearCooling() {}, captureCheck: () => () => {},
    signIn: async () => ({}), setConnectionPaused() {}, changed: async () => {},
  });
  const remove = (accountId: string) => commands.run({ action: 'remove', providerId: 'openai', accountId });
  const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
  const lease = await reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
    nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set() }, acquire, ok);
  assert.equal(lease?.accountId, s1);

  await assert.rejects(remove(s1), { message: 'Account is in use' });
  assert.deepEqual(readPool('openai')?.accounts.map(account => account.id), [s1, s2]);
  lease!.release();
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id === s1
    ? { ...account, linkedLogin: { directory: path.join(path.sep, 'fixture-login'), identity: 'linked@example.invalid', accountKey: 'a'.repeat(64) } } : account) }));
  assert.equal(await f.run(await f.session(), f.fails('none', [])), 'sent');
  const reads = f.state.reads;
  await commands.run({ action: 'login', providerId: 'openai', accountId: s1, loginKey: 'one' });
  assert.equal(await f.run(await f.session(), f.fails('none', [])), 'sent');
  assert.ok(f.state.reads > reads, 'the saved sign-in is not reused after a new one');
  await remove(s1);
  assert.deepEqual(readPool('openai')?.accounts.map(account => account.id), [s2]);

  const last = await reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
    nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set() }, acquire, ok);
  assert.equal(last?.accountId, s2);
  await assert.rejects(remove(s2), { message: 'Account is in use' });
  await f.allocation.close();
  await remove(s2);
  assert.deepEqual(readPool('openai')?.accounts, [], 'closed groups no longer hold accounts back');
});

for (const [cause, sdkError, scope] of [['its login failed', 'authentication_failed', ''], ['it ran out of quota', 'rate_limit', SCOPE]] as const) test(`a group uses an account it set aside because ${cause} as soon as that account is signed in again, but not after a sign-in that failed`, async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => account.id === s1
    ? { ...account, linkedLogin: { directory: path.join(path.sep, 'fixture-login'), identity: 'alice@example.invalid', accountKey: loginKeyOf('alice') } } : account) }));
  const answer = { signIn: async (): Promise<{ identity?: string }> => ({}) };
  const commands = createHostSubscriptionAccountCommands({
    facts: { facts: async () => null, known: () => null, invalidate() {} }, occupied: () => false, clearCooling() {}, captureCheck: () => () => {},
    signIn: () => answer.signIn(), setConnectionPaused() {}, changed: async () => {},
  });
  const login = () => commands.run({ action: 'login', providerId: 'openai', accountId: s1, loginKey: 'one' });
  const used = async () => {
    const tried: string[] = [];
    assert.equal(await f.run(await f.session(), f.fails('none', tried)), 'sent');
    return tried;
  };
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), async (route, send) => {
    const result = await f.fails(s1, tried)(route, send);
    return result === LIMITED ? { kind: 'not-started' as const, error: Object.assign(new Error(sdkError), { sdkError }) } : result;
  }), 'sent');
  assert.deepEqual(tried, [s1, s2]);
  await settle(() => !!f.saved()[s1]);
  assert.deepEqual(Object.keys(f.saved()[s1] as object), [scope]);
  assert.deepEqual(await used(), [s2]);

  answer.signIn = async () => { throw new Error('login_failed'); };
  await assert.rejects(login(), { message: 'login_failed' });
  assert.deepEqual(await used(), [s2], 'a failed sign-in leaves the account set aside');

  answer.signIn = async () => { f.state.tokens.set('alice', 2); return {}; };
  await login();
  await settle(() => !f.saved()[s1]);
  assert.deepEqual(await used(), [s1]);
});

test('a quota reset for one account heard on the event hub clears only that account through the production ports, other notices change nothing, and closing the ports stops listening and waits for a reset still being written', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails(s1, tried)), 'sent');
  assert.deepEqual(tried, [s1, s2]);
  await settle(() => !!f.saved()[s1]);
  for (const payload of [{ providerId: 'openai', resetAccountId: s2 }, { providerId: 'anthropic', resetAccountId: s1 }, { providerId: 'openai' },
    { providerId: 'openai', resetAccountId: '' }]) {
    f.hub.publish({ type: 'plugin_push', channel: SUBSCRIPTION_ACCOUNTS_CHANGED, payload });
  }
  f.hub.publish({ type: 'session_changed', channel: SUBSCRIPTION_ACCOUNTS_CHANGED, payload: { providerId: 'openai', resetAccountId: s1 } });
  const cooled: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', cooled)), 'sent');
  assert.deepEqual(cooled, [s2], 'a reset of another account, another provider or a notice without an account leaves the cooldown');
  assert.ok(f.saved()[s1]);

  f.hub.publish({ type: 'plugin_push', channel: SUBSCRIPTION_ACCOUNTS_CHANGED, payload: { providerId: 'openai', resetAccountId: s1 } });
  await settle(() => !f.saved()[s1]);
  const again: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', again)), 'sent');
  assert.deepEqual(again, [s1], 'the reset account is used again');

  assert.equal(await f.run(await f.session(), f.fails(s1, [])), 'sent');
  await settle(() => !!f.saved()[s1]);
  const listening = f.hub.listeners.size;
  f.hub.publish({ type: 'plugin_push', channel: SUBSCRIPTION_ACCOUNTS_CHANGED, payload: { providerId: 'openai', resetAccountId: s1 } });
  const closing = f.allocation.close();
  assert.equal(f.hub.listeners.size, listening - 1, 'closing the ports stops listening for resets');
  assert.equal(f.allocation.close(), closing, 'closing again waits for the same close');
  assert.equal(f.hub.listeners.size, listening - 1);
  await closing;
  assert.equal(f.saved()[s1], undefined, 'a reset heard just before closing is on disk once the close settles');
});

test('a sign-in failure rejects only the credential that failed: that account stays out after its cooldown until its token changes, the other account keeps running, and one reported after the owner changed or during a hold rejects nothing', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  const NOT_SIGNED_IN = { kind: 'not-started' as const, error: onHold() };
  const tried: string[] = [];
  assert.equal(await f.run(await f.session(), async (route, send) => {
    tried.push(route.accountId!);
    if (route.accountId === s1) return NOT_SIGNED_IN;
    send();
    return SENT;
  }), 'sent');
  assert.deepEqual(tried, [s1, s2]);
  const past = async () => {
    f.state.now += PROVIDER_GROUP_FAILURE_COOLDOWN_MS + SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS + 1_000;
    await clearSubscriptionAccountCooling('openai', s1);
  };
  await past();
  const later: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', later)), 'sent');
  assert.deepEqual(later, [s2], 'past the cooldown and the facts cache the same credential stays rejected, and the other account runs');
  f.state.tokens.set('alice', 2);
  await past();
  const renewed: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', renewed)), 'sent');
  assert.deepEqual(renewed, [s1], 'a new token brings the account back');

  const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
  const reserve = () => reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
    nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set() }, acquire, ok);
  const dropped = await reserve();
  assert.equal(dropped?.accountId, s1);
  f.pool!.accountFacts.invalidate('openai', s1, 'quota-reset');
  assert.equal(dropped!.failure(onHold()), true);
  dropped!.release();
  await past();
  const kept: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', kept)), 'sent');
  assert.deepEqual(kept, [s2], 'the credential the lease used is rejected even when the facts cache was dropped in between');
  f.state.tokens.set('alice', 3);
  await past();
  const back: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', back)), 'sent');
  assert.deepEqual(back, [s1]);

  const replaced = await reserve();
  assert.equal(replaced?.accountId, s1);
  f.state.tokens.set('alice', 4);
  assert.equal(replaced!.failure(onHold()), true);
  replaced!.release();
  assert.equal((await f.pool!.accountFacts.facts('openai', s1, ok))?.authenticated, true,
    'a login replaced while the turn ran is read at once, not hidden by the late failure of the token it replaced');
  await past();

  const lease = await reserve();
  assert.equal(lease?.accountId, s1);
  await f.signIn();
  assert.throws(() => lease!.failure(onHold()), /Mixed pool account cannot be proved/, 'a failure reported after the owner changed is refused');
  lease!.release();
  await f.runtime.drained();
  const switched: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', switched)), 'sent');
  assert.deepEqual(switched, [s1], 'so the new owner still uses that account');

  const held: string[] = [];
  await assert.rejects(f.run(await f.session(), async route => {
    held.push(route.accountId!);
    f.state.held = true;
    f.state.hold++;
    return NOT_SIGNED_IN;
  }), /Provider execution authority unavailable/);
  assert.deepEqual(held, [s1]);
  await f.runtime.drained();
  f.state.held = false;
  await past();
  const after: string[] = [];
  assert.equal(await f.run(await f.session(), f.fails('none', after)), 'sent');
  assert.deepEqual(after, [s1], 'a failure reported after the hold began rejects nothing');
});

test('the production ports read the model access settings of the current owner: a missing file is the default, an unreadable one refuses group keys, new routes and switches while a legacy account keeps its route, and another owner reads its own file', async t => {
  const f = await ownerFixture(t);
  const [s1, s2] = f.rows as [string, string];
  f.state.keys = true;
  f.state.bundle = true;
  const legacy = f.ports.pool.legacyCanRun;
  const keyLease = async () => {
    const acquire = f.allocation.acquireAccount() ?? assert.fail('the owner pool allocator is ready');
    return reserveMixedAccount({ sessionId: randomUUID(), providerId: 'openai', model: MODEL,
      nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set([s1, s2]) }, acquire, ok);
  };
  const admitted = async (message: string) => {
    const lease = await keyLease();
    assert.ok(lease && lease.accountId !== s1 && lease.accountId !== s2, message);
    lease.release();
    assert.equal(legacy('openai', MODEL, { remote: false, newRoute: true }), true, message);
  };
  const refused = async (message: string) => {
    await assert.rejects(keyLease(), /No subscription account is available/, `${message}: the group key`);
    assert.equal(legacy('openai', MODEL, { remote: false, newRoute: true }), false, `${message}: a new legacy route`);
    assert.equal(legacy('openai', MODEL, { remote: false, newRoute: false, modelSwitch: true }), false, `${message}: a model switch`);
    assert.equal(legacy('openai', MODEL, { remote: false, newRoute: false }), true, `${message}: a legacy account keeps its existing route`);
  };
  f.disable(null);
  await admitted('with no settings file the defaults apply');
  f.disable({});
  await admitted('an empty settings file is the default too');
  for (const [content, why] of [['{"disabledProviders":', 'a torn write'], ['[]', 'a file that is not an object'],
    [{ disabledModels: { [`openai:${MODEL}`]: false } }, 'an entry that cannot be represented']] as const) {
    f.disable(content);
    await refused(why);
  }
  f.disable(null);
  fs.mkdirSync(ownerScopedPath('model-disable-prefs.json'), { recursive: true });
  await refused('a settings path that cannot be read as a file');
  f.disable({ disabledProviders: { openai: true, 'work-key': true }, disabledModels: { [`openai:${MODEL}`]: true } });
  await refused('a readable file still applies its rules');

  f.disable('{');
  await f.signIn();
  await f.runtime.drained();
  await admitted('another owner reads its own settings, not the unreadable file of the one before');
  f.disable('{');
  await refused('and its own unreadable file refuses in turn');
  f.disable(null);
  commitVolatileAppSession('signed-out', null, true);
  assert.equal(legacy('openai', MODEL, { remote: false, newRoute: true }), false, 'with no owner there are no settings to read, so a new route is refused');
  assert.equal(legacy('openai', MODEL, { remote: false, newRoute: false }), true, 'while a legacy account keeps its existing route');
  await f.runtime.drained();
});
