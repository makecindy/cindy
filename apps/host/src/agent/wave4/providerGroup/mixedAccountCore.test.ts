import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { writeSubscriptionAccountCooling } from '../../../../../desktop/src/main/provider-group/coolingStore.js';
import { PROVIDER_GROUP_SUPERSEDED_ERROR } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import { apiKeyPoolMembers, saveApiKeyPoolMembers } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { detachRemovedProviders } from '../../../../../desktop/src/main/subscription-accounts/placement.js';
import { defaultPool, readAccountBinding, updatePool, writeAccountBindings } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionAccountConfig } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { createMixedAccountAllocator, type MixedAccountPorts, type MixedSubscriptionFacts } from './mixedAccountCore.js';
import { reserveMixedAccount, type MixedPoolRequest } from './mixedPoolCore.js';

const MODEL = 'gpt-5.2';
const FULL = /SUBSCRIPTION_ACCOUNTS_FULL/;
const NONE = /: No subscription account is available$/;
const accountId = () => `cindy-0123456789ab-${randomUUID()}`;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const limitedUsage = (usedPercent = 100) => {
  const now = Date.now();
  const window = (minutes: number, ms: number) => ({ usedPercent, windowMinutes: minutes, resetsAt: (now + ms) / 1000 });
  return { codexUsage: { appServerBuckets: { codex: { updatedAt: now, limitId: null, limitName: null,
    primary: window(300, 2 * 3_600_000), secondary: window(10_080, 3 * 86_400_000) } }, webSnapshot: null } } as MixedSubscriptionFacts['usage'];
};
const signedIn = (accountKey: string, extra: Partial<MixedSubscriptionFacts> = {}): MixedSubscriptionFacts =>
  ({ authenticated: true, accountKey, identity: `${accountKey}@example.invalid`, models: [MODEL], ...extra });

async function fixture(t: TestContext, accounts: Partial<SubscriptionAccountConfig>[], keys: { connectionId: string; limit?: number; paused?: boolean }[] = []) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-mixed-account-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const rows = accounts.map(account => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId(), ...account }));
  await updatePool('openai', () => ({ ...defaultPool(), strategy: 'order', accounts: rows }));
  if (keys.length) await saveApiKeyPoolMembers('openai', keys.map(key => ({ ...key, ...(key.limit ? { limitSet: true as const } : {}) })), () => {});
  const members = apiKeyPoolMembers('openai');
  const facts = new Map<string, MixedSubscriptionFacts | Promise<MixedSubscriptionFacts | null> | Error>();
  const api = { usable: new Set(keys.map(key => key.connectionId)), revision: new Map<string, number>(), remoteDenied: new Set<string>() };
  const state = { held: false, writer: true, reads: 0, changed: 0, notifyFails: false, read: new Set<string>() };
  const ports: MixedAccountPorts = {
    async subscription(id, check) {
      state.reads++;
      state.read.add(id);
      check();
      const value = facts.get(id);
      if (value instanceof Error) throw value;
      return (await value) ?? null;
    },
    apiKeys: {
      hasKey: id => api.usable.has(id) || api.revision.has(id),
      usable: (id, model) => api.usable.has(id) && model === MODEL,
      unavailable: id => !api.usable.has(id),
      revision: id => api.revision.get(id) ?? 0,
    },
    routeAllows: (id, _model, access) => !(access.remote && api.remoteDenied.has(id)),
    legacyCanRun: () => true,
    assertWritable() { if (!state.writer) throw new Error('writer handed off'); },
    changed: () => {
      state.changed++;
      if (state.notifyFails) throw new Error('listener failed');
    },
  };
  const allocator = createMixedAccountAllocator(ports);
  cleanup.after(() => allocator.close());
  const check = () => { if (state.held) throw new Error('profile held'); };
  const request = (sessionId: string, extra: Partial<MixedPoolRequest> = {}): MixedPoolRequest => ({
    sessionId, providerId: 'openai', model: MODEL, nativeId: null, agent: 'codex', remote: false, resuming: false,
    exclude: new Set(), ...extra,
  });
  const reserve = (sessionId: string, extra: Partial<MixedPoolRequest> = {}, guard = check) =>
    reserveMixedAccount(request(sessionId, extra), allocator.acquire, guard);
  const bound = (sessionId: string) => readAccountBinding(`task:${sessionId}`, 'openai')?.accountId;
  return { rows, keys: members, facts, api, state, ports, allocator, reserve, bound, check };
}

test('a mixed pool fills subscription and API key members in order, binds each task, and reopens a slot on release', async t => {
  const f = await fixture(t, [{ limit: 1, limitSet: true }], [{ connectionId: 'work-key', limit: 1 }]);
  const [sub] = f.rows, [key] = f.keys;
  f.facts.set(sub!.id, signedIn('alice'));
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, sub!.id);
  assert.equal(first?.apiConnectionId, undefined);
  const second = await f.reserve('t2');
  assert.equal(second?.accountId, key!.id);
  assert.equal(second?.apiConnectionId, 'work-key');
  assert.equal(f.bound('t1'), sub!.id);
  assert.equal(f.bound('t2'), key!.id);
  await assert.rejects(f.reserve('t3'), FULL);
  assert.equal(await f.reserve('t3', { allowExhaustion: true }), null);
  assert.equal(f.bound('t3'), undefined);
  first!.release();
  assert.equal(f.allocator.load(sub!.id), 0);
  const third = await f.reserve('t3');
  assert.equal(third?.accountId, sub!.id);
  assert.equal(f.allocator.load(sub!.id), 1);
  assert.equal(f.allocator.load(key!.id), 1);
  second!.release();
  third!.release();
  assert.equal(f.allocator.load(key!.id), 0);
});

test('subscription members are only chosen with proven signed-in facts for the requested model', async t => {
  const f = await fixture(t, [{}, {}, {}, { id: 'default' }]);
  const [unknown, failing, otherModel, builtin] = f.rows;
  f.facts.set(failing!.id, new Error('account read failed'));
  f.facts.set(otherModel!.id, signedIn('bob', { models: ['gpt-4.1'] }));
  f.facts.set(builtin!.id, signedIn('carol'));
  await assert.rejects(f.reserve('t1'), NONE);
  assert.equal(f.bound('t1'), undefined);
  f.facts.set(unknown!.id, signedIn('dave', { signingIn: true }));
  await assert.rejects(f.reserve('t1'), NONE);
  f.facts.set(unknown!.id, signedIn('dave', { unavailable: true }));
  await assert.rejects(f.reserve('t1'), NONE);
  f.facts.set(otherModel!.id, signedIn('bob', { models: [`chatgpt/${MODEL}`] }));
  assert.equal((await f.reserve('t1'))?.accountId, otherModel!.id);
  await writeAccountBindings(['task:t3'], 'openai', builtin!.id, 'openai');
  const rebound = await f.reserve('t3');
  assert.equal(rebound?.accountId, otherModel!.id);
  assert.equal(f.bound('t3'), otherModel!.id);
  assert.equal(f.state.read.has(builtin!.id), false);
  const bare = createMixedAccountAllocator({ ...f.ports, subscription: undefined });
  t.after(() => bare.close());
  await assert.rejects(reserveMixedAccount({ sessionId: 't2', providerId: 'openai', model: MODEL, nativeId: null, agent: 'codex',
    remote: false, resuming: false, exclude: new Set() }, bare.acquire, f.check), NONE);
});

test('API key members need a saved key, a model the key serves and a route the caller may use', async t => {
  const f = await fixture(t, [{ paused: true }], [{ connectionId: 'work-key' }]);
  const [key] = f.keys;
  await assert.rejects(f.reserve('t1', { model: 'gpt-4.1' }), NONE);
  f.api.remoteDenied.add('work-key');
  await assert.rejects(f.reserve('t1', { remote: true }), NONE);
  assert.equal((await f.reserve('t1'))?.accountId, key!.id);
  f.api.usable.delete('work-key');
  await assert.rejects(f.reserve('t2'), NONE);
});

test('a plan-limited subscription yields to other members and is used only when nothing else can run', async t => {
  const f = await fixture(t, [{}], [{ connectionId: 'work-key', limit: 1 }]);
  const [sub] = f.rows, [key] = f.keys;
  f.facts.set(sub!.id, signedIn('alice', { usage: limitedUsage() }));
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, key!.id);
  const second = await f.reserve('t2');
  assert.equal(second?.accountId, sub!.id);
  first!.release();
  second!.release();
  const reserved = await f.reserve('t3', { reservePercent: 10 });
  assert.equal(reserved?.accountId, key!.id);
  reserved!.release();
  f.api.usable.delete('work-key');
  await assert.rejects(f.reserve('t4', { reservePercent: 10 }), /MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
  assert.equal(f.bound('t4'), undefined);
});

test('members signed in as the same identity share one concurrency allowance', async t => {
  const f = await fixture(t, [{ limit: 1, limitSet: true }, { limit: 1, limitSet: true }], [{ connectionId: 'work-key', limit: 1 }]);
  const [a, b] = f.rows, [key] = f.keys;
  f.facts.set(a!.id, signedIn('same'));
  f.facts.set(b!.id, signedIn('same'));
  assert.equal((await f.reserve('t1'))?.accountId, a!.id);
  assert.equal((await f.reserve('t2'))?.accountId, key!.id);
  await assert.rejects(f.reserve('t3'), FULL);
  f.facts.set(b!.id, signedIn('other'));
  assert.equal((await f.reserve('t3'))?.accountId, b!.id);
});

test('a paused profile with a lease still running keeps counting against the allowance of the account it shares', async t => {
  const f = await fixture(t, [{ limit: 1, limitSet: true }, { limit: 1, limitSet: true }, { limit: 1, limitSet: true }]);
  const [a, b, c] = f.rows;
  f.facts.set(a!.id, signedIn('same'));
  f.facts.set(b!.id, signedIn('same'));
  f.facts.set(c!.id, signedIn('other'));
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, a!.id);
  await updatePool('openai', pool => ({ ...pool,
    accounts: pool.accounts.map(row => row.id === a!.id ? { ...row, paused: true } : row) }));
  const other = await f.reserve('t2');
  assert.equal(other?.accountId, c!.id);
  await assert.rejects(f.reserve('t3'), FULL);
  assert.equal(f.allocator.load(b!.id), 0);
  first!.release();
  assert.equal((await f.reserve('t4'))?.accountId, b!.id);
});

test('resuming keeps the bound account even when it is busy and refuses once that account changes', async t => {
  const f = await fixture(t, [{ limit: 1, limitSet: true }, {}]);
  const [a, b] = f.rows;
  f.facts.set(a!.id, signedIn('alice'));
  f.facts.set(b!.id, signedIn('bob'));
  const first = await f.reserve('t1', { nativeId: 'n1' });
  assert.equal(first?.accountId, a!.id);
  assert.equal(readAccountBinding('native:n1', 'openai')?.accountId, a!.id);
  first!.release();
  const busy = await f.reserve('t9');
  assert.equal(busy?.accountId, a!.id);
  const resumed = await f.reserve('t1', { nativeId: 'n1', resuming: true });
  assert.equal(resumed?.accountId, a!.id);
  assert.equal(f.allocator.load(a!.id), 2);
  resumed!.release();
  await writeAccountBindings(['native:n1'], 'openai', b!.id, 'openai');
  await assert.rejects(f.reserve('t1', { nativeId: 'n1', resuming: true }), /UNSUPPORTED_CAPABILITY|account changed/);
  await writeAccountBindings(['native:n1'], 'openai', a!.id, 'openai');
  f.facts.set(a!.id, signedIn('alice', { authenticated: false }));
  await assert.rejects(f.reserve('t1', { nativeId: 'n1', resuming: true }), /LOGIN_REQUIRED/);
  f.facts.set(a!.id, signedIn('alice'));
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.filter(row => row.id !== a!.id) }));
  await assert.rejects(f.reserve('t1', { nativeId: 'n1', resuming: true }), /UNAVAILABLE/);
  assert.equal(f.allocator.load(a!.id), 1);
});

test('a fresh turn moves off an excluded, paused or exhausted bound account and rewrites the binding', async t => {
  const f = await fixture(t, [{}, {}], [{ connectionId: 'work-key' }]);
  const [a, b] = f.rows, [key] = f.keys;
  f.facts.set(a!.id, signedIn('alice'));
  f.facts.set(b!.id, signedIn('bob'));
  (await f.reserve('t1'))!.release();
  assert.equal(f.bound('t1'), a!.id);
  const moved = await f.reserve('t1', { exclude: new Set([a!.id]) });
  assert.equal(moved?.accountId, b!.id);
  assert.equal(f.bound('t1'), b!.id);
  moved!.release();
  const pause = (paused: boolean) => updatePool('openai', pool => ({ ...pool,
    accounts: pool.accounts.map(row => row.id === b!.id ? { ...row, paused } : row) }));
  await pause(true);
  const unpaused = await f.reserve('t1');
  assert.equal(unpaused?.accountId, a!.id);
  unpaused!.release();
  await pause(false);
  f.facts.set(a!.id, signedIn('alice', { usage: limitedUsage() }));
  const spent = await f.reserve('t1');
  assert.equal(spent?.accountId, b!.id);
  assert.equal(f.bound('t1'), b!.id);
  spent!.release();
  f.facts.set(b!.id, signedIn('bob', { usage: limitedUsage() }));
  const stay = await f.reserve('t1');
  assert.equal(stay?.accountId, b!.id);
  assert.notEqual(f.bound('t1'), key!.id);
  stay!.release();
  await assert.rejects(f.reserve('t1', { exclude: new Set([b!.id]) }), NONE);
  assert.equal(f.bound('t1'), b!.id);
});

for (const usage of [limitedUsage(95), undefined]) {
  test(`a ChatGPT account that ${usage ? 'is down to the kept-back quota' : 'cannot show its quota'} gives way to another ChatGPT account, never to a paid API key`, async t => {
    const f = await fixture(t, [{}, {}], [{ connectionId: 'work-key' }]);
    const [a, b] = f.rows;
    const send = (extra: Partial<MixedPoolRequest> = {}) => f.reserve('t1', { reservePercent: 10, ...extra });
    const held = /MODEL_SELECTION_UNAVAILABLE.*(belowReserve|quotaUnreadable)/;
    f.facts.set(a!.id, signedIn('alice', { usage }));
    f.facts.set(b!.id, signedIn('bob', { usage: limitedUsage(95) }));
    await writeAccountBindings(['task:t1'], 'openai', a!.id);

    await assert.rejects(send(), held);
    await assert.rejects(send({ resuming: true }), held);
    assert.equal(f.bound('t1'), a!.id);
    f.facts.set(b!.id, signedIn('bob', { usage: limitedUsage(50) }));
    await assert.rejects(send({ resuming: true }), held);
    const moved = await send();
    assert.deepEqual([moved?.accountId, f.bound('t1')], [b!.id, b!.id]);
    moved!.release();
  });
}

for (const recorded of ['with its account', 'by an older version'] as const) {
  test(`a task whose API key was deleted is refused while the connection still has another key and a subscription, until another account is chosen (recorded ${recorded})`, async t => {
    const f = await fixture(t, [{ id: 'default' }], [{ connectionId: 'key-1' }, { connectionId: 'key-2' }]);
    const [main] = f.rows, [lost, kept] = f.keys;
    f.facts.set(main!.id, signedIn('alice'));
    if (recorded === 'with its account') await writeAccountBindings(['task:t1', 'native:n1'], 'openai', lost!.id);
    else await saveApiKeyPoolMembers('openai', [{ connectionId: 'key-1' }, { connectionId: 'key-2' }], () => {}, undefined,
      { t1: { source: 'openai', connectionId: 'key-1' } });
    await detachRemovedProviders(id => id === 'key-1', () => {});
    const before = f.bound('t1');
    const restarted = createMixedAccountAllocator(f.ports);
    t.after(() => restarted.close());
    const start = (allocator: typeof restarted, extra: Partial<MixedPoolRequest>) => reserveMixedAccount({ sessionId: 't1', providerId: 'openai',
      model: MODEL, nativeId: null, agent: 'codex', remote: false, resuming: false, exclude: new Set(), ...extra }, allocator.acquire, f.check);

    for (const allocator of [f.allocator, restarted]) for (const extra of [{}, { nativeId: 'n1' }, { nativeId: 'n1', resuming: true }])
      await assert.rejects(start(allocator, extra), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    assert.equal(await f.allocator.canSwitchAccount('openai', 't1', MODEL, f.check), false);
    assert.equal(f.bound('t1'), before);

    await writeAccountBindings(['task:t1', 'native:n1'], 'openai', kept!.id);
    const chosen = await start(f.allocator, { nativeId: 'n1', resuming: true });
    assert.equal(chosen?.accountId, kept!.id);
    chosen!.release();
  });
}

test('a paused API key still gives way to another account of the connection', async t => {
  const f = await fixture(t, [], [{ connectionId: 'key-1', paused: true }, { connectionId: 'key-2' }]);
  const [paused, open] = f.keys;
  await writeAccountBindings(['task:t1'], 'openai', paused!.id);
  const moved = await f.reserve('t1');
  assert.deepEqual([moved?.accountId, f.bound('t1')], [open!.id, open!.id]);
  moved!.release();
});

test('while the list of API keys cannot be read, tasks are asked to try again, and go on with their key once it can', async t => {
  const f = await fixture(t, [{ id: 'default' }], [{ connectionId: 'key-1' }, { connectionId: 'key-2' }]);
  const [main] = f.rows, [key] = f.keys;
  f.facts.set(main!.id, signedIn('alice'));
  await writeAccountBindings(['task:t1'], 'openai', key!.id);
  const file = ownerScopedUserDataPath('subscription-api-key-members.json');
  const saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, saved.slice(0, -2));

  for (const task of ['t1', 'unrecorded']) for (const resuming of [false, true])
    await assert.rejects(f.reserve(task, { resuming }), /MODEL_CATALOG_UNCONFIRMED.*Try again/);
  assert.deepEqual([f.bound('t1'), f.bound('unrecorded')], [key!.id, undefined]);

  fs.writeFileSync(file, saved);
  const again = await f.reserve('t1', { resuming: true });
  assert.equal(again?.accountId, key!.id);
  again!.release();
});

test('an account removed or re-keyed while selection or binding is pending, or a failing load listener, never leaves a binding or a held slot', async t => {
  const f = await fixture(t, [{}, {}], [{ connectionId: 'work-key' }]);
  const [a, b] = f.rows, [key] = f.keys;
  const gate = deferred<MixedSubscriptionFacts>();
  f.facts.set(a!.id, gate.promise);
  f.facts.set(b!.id, signedIn('bob'));
  const pending = f.reserve('t1');
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.filter(row => row.id !== a!.id) }));
  gate.resolve(signedIn('alice'));
  assert.equal((await pending)?.accountId, b!.id);
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(row => ({ ...row, paused: true })) }));
  const guard = () => {
    if (f.allocator.load(key!.id) === 1) f.api.revision.set('work-key', 1);
    f.check();
  };
  await assert.rejects(f.reserve('t2', {}, guard), /API key account is unavailable/);
  assert.equal(f.bound('t2'), undefined);
  assert.equal(f.allocator.load(key!.id), 0);
  f.api.revision.delete('work-key');
  f.state.notifyFails = true;
  await assert.rejects(f.reserve('t3'), /listener failed/);
  f.state.notifyFails = false;
  assert.equal(f.bound('t3'), undefined);
  assert.equal(f.allocator.load(key!.id), 0);
});

test('a linked sign-in is chosen only while it reports the linked identity and workspace, and is checked again before binding and dispatch', async t => {
  const linkedLogin = { directory: path.join(os.tmpdir(), 'linked-alice'), identity: 'Alice@Example.invalid', accountKey: 'a'.repeat(64) };
  const alice = signedIn('alice', { accountKey: linkedLogin.accountKey });
  const f = await fixture(t, [{ linkedLogin }, {}]);
  const [a, b] = f.rows;
  f.facts.set(a!.id, alice);
  f.facts.set(b!.id, signedIn('bob'));
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, a!.id);
  first!.dispatch();
  f.facts.set(a!.id, new Error('account read failed'));
  const unread = await f.reserve('t2');
  assert.equal(unread?.accountId, b!.id);
  unread!.release();
  assert.throws(() => first!.dispatch(), /LOGIN_REQUIRED/);
  f.facts.set(a!.id, { ...alice, accountKey: 'b'.repeat(64) });
  const elsewhere = await f.reserve('t3');
  assert.equal(elsewhere?.accountId, b!.id);
  elsewhere!.release();
  assert.throws(() => first!.dispatch(), /LOGIN_REQUIRED/);
  first!.release();
  f.facts.set(a!.id, alice);
  const relinked = await f.reserve('t5');
  assert.equal(relinked?.accountId, a!.id);
  relinked!.dispatch();
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(row => row.id === a!.id
    ? { ...row, linkedLogin: { ...linkedLogin, accountKey: 'c'.repeat(64) } } : row) }));
  assert.throws(() => relinked!.dispatch(), /LOGIN_REQUIRED/);
  relinked!.release();
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(row => row.id === a!.id ? { ...row, linkedLogin } : row) }));
  f.facts.set(a!.id, signedIn('mallory'));
  const moved = await f.reserve('t1');
  assert.equal(moved?.accountId, b!.id);
  assert.equal(f.bound('t1'), b!.id);
  moved!.release();
  f.facts.set(a!.id, alice);
  const reads = f.state.reads;
  const switchedAfterPick = () => {
    if (f.state.reads >= reads + 2) f.facts.set(a!.id, signedIn('mallory'));
    f.check();
  };
  await assert.rejects(f.reserve('t4', {}, switchedAfterPick), /LOGIN_REQUIRED/);
  assert.equal(f.bound('t4'), undefined);
  assert.equal(f.allocator.load(a!.id) + f.allocator.load(b!.id), 0);
});

test('a hold, writer handoff or cancellation during selection or binding refuses the turn without a binding or a held slot', async t => {
  const f = await fixture(t, [{}], [{ connectionId: 'work-key' }]);
  const [a] = f.rows, [key] = f.keys;
  const gate = deferred<MixedSubscriptionFacts>();
  f.facts.set(a!.id, gate.promise);
  const abort = new AbortController();
  const cancelled = f.reserve('t1', {}, () => { f.check(); abort.signal.throwIfAborted(); });
  abort.abort();
  gate.resolve(signedIn('alice'));
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(f.bound('t1'), undefined);
  assert.equal(f.allocator.load(a!.id), 0);
  const holdOnBind = () => {
    if (f.allocator.load(a!.id) + f.allocator.load(key!.id) === 1) f.state.held = true;
    f.check();
  };
  await assert.rejects(f.reserve('t2', {}, holdOnBind), /profile held/);
  assert.equal(f.bound('t2'), undefined);
  assert.equal(f.allocator.load(a!.id) + f.allocator.load(key!.id), 0);
  f.state.held = false;
  const handoff = () => {
    if (f.allocator.load(a!.id) + f.allocator.load(key!.id) === 1) f.state.writer = false;
    f.check();
  };
  await assert.rejects(f.reserve('t2', {}, handoff), /writer handed off/);
  assert.equal(f.bound('t2'), undefined);
  assert.equal(f.allocator.load(a!.id) + f.allocator.load(key!.id), 0);
  f.state.writer = true;
  const held = await f.reserve('t3');
  f.state.held = true;
  assert.throws(() => held!.dispatch(), /profile held/);
  held!.release();
  assert.equal(f.allocator.load(held!.accountId), 0);
  f.state.held = false;
  f.api.usable.clear();
  const signedOut = deferred<MixedSubscriptionFacts | null>();
  f.facts.set(a!.id, signedOut.promise);
  const reads = f.state.reads;
  const heldDuringRead = f.reserve('t4', { allowExhaustion: true });
  while (f.state.reads === reads) await new Promise(setImmediate);
  f.state.held = true;
  signedOut.resolve(null);
  await assert.rejects(heldDuringRead, /profile held/);
  assert.equal(f.bound('t4'), undefined);
});

test('failures cool a subscription, ask API keys to switch, and late replies after release change nothing', async t => {
  const f = await fixture(t, [{}, {}], [{ connectionId: 'work-key' }]);
  const [a, b] = f.rows, [key] = f.keys;
  f.facts.set(a!.id, signedIn('alice'));
  f.facts.set(b!.id, signedIn('bob'));
  const quota = Object.assign(new Error('quota'), { sdkError: 'rate_limit' });
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, a!.id);
  assert.equal(first!.failure(quota), true);
  first!.release();
  assert.equal((await f.reserve('t2'))?.accountId, b!.id);
  const lease = await f.allocator.acquire('openai', MODEL, ['task:t4'], false, {
    includeApiKeys: true, remote: false, ownComputer: false, agent: 'codex', resuming: false, exclude: new Set([a!.id, b!.id]),
  }, f.check);
  assert.equal(lease?.accountId, key!.id);
  assert.equal(lease!.observeFailure(quota, MODEL, 'start'), true);
  assert.equal(lease!.observeFailure(new Error(PROVIDER_GROUP_SUPERSEDED_ERROR), MODEL, 'start'), false);
  lease!.release();
  const changes = f.state.changed;
  lease!.running(true);
  assert.equal(f.allocator.load(key!.id), 0);
  assert.equal(lease!.observeFailure(quota, MODEL, 'start'), false);
  assert.throws(() => lease!.assertDispatchable(MODEL), /UNSUPPORTED_CAPABILITY/);
  assert.equal(f.state.changed, changes);
  const late = await f.reserve('t5');
  late!.release();
  late!.success();
  assert.throws(() => late!.failure(quota), /UNSUPPORTED_CAPABILITY/);
});

test('profiles signed in as the same account share its cooldowns while other models and other accounts stay available', async t => {
  const other = 'gpt-4.1';
  const f = await fixture(t, [{}, {}, {}]);
  const [a, twin, b] = f.rows;
  for (const [row, key] of [[a, 'alice'], [twin, 'alice'], [b, 'bob']] as const) f.facts.set(row!.id, signedIn(key, { models: [MODEL, other] }));
  await writeAccountBindings(['task:t0'], 'openai', twin!.id, 'openai');
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, a!.id);
  assert.equal(first!.failure(Object.assign(new Error('quota'), { sdkError: 'rate_limit' })), true);
  first!.release();
  const pick = async (sessionId: string, model = MODEL) => {
    const lease = await f.reserve(sessionId, { model });
    lease?.release();
    return lease?.accountId;
  };
  assert.equal(await pick('t2'), b!.id);
  assert.equal(await pick('t0'), b!.id);
  assert.equal(f.bound('t0'), b!.id);
  assert.equal(await pick('t3', other), a!.id);
  const preview = async (model: string) => (await f.allocator.readSubscriptionPoolScheduling('openai', model))?.accounts;
  assert.equal(await preview(MODEL), 1);
  assert.equal(await preview(other), 2);
  assert.deepEqual(Object.keys(f.allocator.memoryCooling('openai', a!.id) ?? {}), [`model:${MODEL}`]);
  assert.equal(f.allocator.memoryCooling('openai', twin!.id), undefined);
  assert.equal(f.allocator.memoryCooling('openai', b!.id), undefined);
  assert.equal(f.allocator.memoryCooling('anthropic', a!.id), undefined);
  await writeSubscriptionAccountCooling({ openai: { [twin!.id]: { [`model:${other}`]: Date.now() + 60_000 } } });
  assert.equal(await pick('t4', other), b!.id);
  assert.equal(await preview(other), 1);
});

test('a sign-in failure on one profile holds every profile of that account yet leaves plan credits to other accounts', async t => {
  const f = await fixture(t, [{}, {}, {}]);
  const [a, twin, spent] = f.rows;
  f.facts.set(a!.id, signedIn('alice'));
  f.facts.set(twin!.id, signedIn('alice'));
  f.facts.set(spent!.id, signedIn('bob', { usage: limitedUsage() }));
  const first = await f.reserve('t1');
  assert.equal(first?.accountId, a!.id);
  assert.equal(first!.failure(Object.assign(new Error('on hold'), { sdkError: 'account_on_hold' })), true);
  first!.release();
  const credits = await f.reserve('t2');
  assert.equal(credits?.accountId, spent!.id);
  credits!.release();
  assert.deepEqual(Object.keys(f.allocator.memoryCooling('openai', a!.id) ?? {}), ['']);
  const fresh = createMixedAccountAllocator(f.ports);
  t.after(() => fresh.close());
  await writeSubscriptionAccountCooling({ openai: { [twin!.id]: { '': Date.now() + 60_000 } } });
  await assert.rejects(reserveMixedAccount({ sessionId: 't3', providerId: 'openai', model: MODEL, nativeId: null, agent: 'codex',
    remote: false, resuming: false, exclude: new Set() }, fresh.acquire, f.check), NONE);
});

test('a cooldown saved as a single old-style deadline is converted once and ends two minutes later', async t => {
  const f = await fixture(t, [{}, {}]);
  const [a, b] = f.rows;
  f.facts.set(a!.id, signedIn('alice'));
  f.facts.set(b!.id, signedIn('bob'));
  let clock = Date.now();
  const timed = createMixedAccountAllocator({ ...f.ports, now: () => clock });
  t.after(() => timed.close());
  const pick = async (sessionId: string) => {
    const lease = await reserveMixedAccount({ sessionId, providerId: 'openai', model: MODEL, nativeId: null, agent: 'codex',
      remote: false, resuming: false, exclude: new Set() }, timed.acquire, f.check);
    lease?.release();
    return lease?.accountId;
  };
  const save = async (raw: number) => {
    const file = ownerScopedUserDataPath('subscription-account-cooling.json');
    await fs.promises.writeFile(`${file}.next`, JSON.stringify({ cooling: { openai: { [a!.id]: raw } } }));
    await fs.promises.rename(`${file}.next`, file);
  };
  await save(clock + 3_600_000);
  assert.equal(await pick('t1'), b!.id);
  clock += 60_000;
  assert.equal(await pick('t2'), b!.id);
  clock += 61_000;
  assert.equal(await pick('t3'), a!.id);
  await save(clock + 7_200_000);
  assert.equal(await pick('t4'), b!.id);
  clock += 121_000;
  assert.equal(await pick('t5'), a!.id);
});

test('the scheduling dry run reports the pick the allocator would make without taking a slot', async t => {
  const f = await fixture(t, [{ limit: 1, limitSet: true }, {}], [{ connectionId: 'work-key', limit: 1 }]);
  const [sub, spent] = f.rows;
  f.facts.set(sub!.id, signedIn('alice'));
  f.facts.set(spent!.id, signedIn('bob', { usage: limitedUsage() }));
  const preview = (options: Parameters<typeof f.allocator.readSubscriptionPoolScheduling>[2] = {}) =>
    f.allocator.readSubscriptionPoolScheduling('openai', MODEL, options);
  assert.deepEqual(await preview(), { version: 1, accounts: 2, running: 0, totalRunning: 0, full: false,
    urgency: null, fiveHourTight: false, headroom: null });
  assert.equal(f.allocator.load(sub!.id), 0);
  assert.equal(await preview({ capability: 'image.generate' }), null);
  assert.equal(await f.allocator.readSubscriptionPoolScheduling('anthropic', MODEL), null);
  const first = await f.reserve('t1');
  const second = await f.reserve('t2');
  assert.equal(second?.accountId, f.keys[0]!.id);
  assert.deepEqual(await preview(), { version: 1, accounts: 0, running: 0, totalRunning: 2, full: true,
    urgency: null, fiveHourTight: false, headroom: null });
  first!.release();
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(row => row.id === sub!.id ? { ...row, paused: true } : row) }));
  assert.equal((await preview())?.accounts, 1);
  assert.equal((await preview({ excludeCreditsFallback: true }))?.accounts, 0);
  second!.release();
  await updatePool('openai', pool => ({ ...pool, strategy: 'weighted' }));
  assert.equal(await preview(), null);
  const gate = deferred<MixedSubscriptionFacts>();
  f.facts.set(sub!.id, gate.promise);
  const pending = preview({ reservePercent: 5 });
  f.allocator.close();
  gate.resolve(signedIn('alice'));
  await assert.rejects(pending, /UNSUPPORTED_CAPABILITY/);
});

test('a closed allocator or a changed owner refuses before reading any account', async t => {
  const f = await fixture(t, [{}]);
  f.facts.set(f.rows[0]!.id, signedIn('alice'));
  f.allocator.close();
  await assert.rejects(f.reserve('t1'), /UNSUPPORTED_CAPABILITY/);
  const next = createMixedAccountAllocator(f.ports);
  t.after(() => next.close());
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mixed-owner-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: other, ownerId: `owner-${randomUUID()}` });
  const reads = f.state.reads;
  await assert.rejects(reserveMixedAccount({ sessionId: 't2', providerId: 'openai', model: MODEL, nativeId: null, agent: 'codex',
    remote: false, resuming: false, exclude: new Set() }, next.acquire, f.check), /UNSUPPORTED_CAPABILITY/);
  assert.equal(f.state.reads, reads);
});

test('an account taken for a task that is about to start keeps its place until that start takes it over or thirty seconds pass', async t => {
  const f = await fixture(t, [{ limit: 1, limitSet: true }, { limit: 1, limitSet: true }]);
  const [first, second] = f.rows;
  let at = Date.now();
  f.ports.now = () => at;
  f.facts.set(first!.id, signedIn('alice'));
  f.facts.set(second!.id, signedIn('bob'));
  const take = (task: string) => f.allocator.acquire('openai', MODEL, [`task:${task}`], false, {
    includeApiKeys: true, remote: false, ownComputer: false, agent: 'codex', resuming: false, exclude: new Set(),
  }, f.check);

  const chosen = await take('t1');
  assert.throws(() => chosen.reserveForTask('t1'), /Cannot transfer/);
  await writeAccountBindings(['task:t1'], 'openai', first!.id);
  chosen.reserveForTask('t1');
  chosen.release();
  assert.equal(f.allocator.load(first!.id), 1);
  assert.equal((await take('t2')).accountId, second!.id);

  const started = await take('t1');
  assert.deepEqual([started.accountId, f.allocator.load(first!.id)], [first!.id, 1]);
  started.release();
  assert.equal(f.allocator.load(first!.id), 0);

  const again = await take('t1');
  again.reserveForTask('t1');
  again.release();
  at += 29_999;
  assert.equal(f.allocator.load(first!.id), 1);
  at += 1;
  assert.equal(f.allocator.load(first!.id), 0);
});

test('an account is given up only for a reason of its own, and only while the connection has another account signed in as someone else', async t => {
  const f = await fixture(t, [{}, {}]);
  const [first, second] = f.rows;
  f.ports.knownSubscription = id => f.facts.get(id) as MixedSubscriptionFacts ?? null;
  const reason = () => f.allocator.readSwitchReason(first!.id, MODEL, 'codex');
  f.facts.set(second!.id, signedIn('bob'));

  for (const [facts, expected] of [
    [signedIn('alice'), null], [signedIn('alice', { usage: limitedUsage() }), 'plan-exhausted'], [{ authenticated: false }, 'unusable'],
    [{ authenticated: false, unavailable: true }, null], [signedIn('alice', { models: ['another-model'] }), 'unusable'],
  ] as const) {
    f.facts.set(first!.id, facts as MixedSubscriptionFacts);
    assert.equal(reason(), expected, JSON.stringify(facts));
  }

  f.facts.set(first!.id, signedIn('bob', { usage: limitedUsage() }));
  assert.equal(reason(), null, 'both rows are the same person');
  f.facts.set(first!.id, signedIn('alice', { usage: limitedUsage() }));
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(row => row.id === second!.id ? { ...row, paused: true } : row) }));
  assert.equal(reason(), null, 'the other account is paused');
});
