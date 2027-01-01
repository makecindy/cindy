import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostSubscriptionAccountCommands, shareSubscriptionAccountUse, type HostAccountSignIn } from './subscriptionAccountCommandsCore.js';
import type { HostSubscriptionAccountFacts } from './wave4/providerGroup/subscriptionAccountFactsCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { accountProviderId, createSubscriptionProvider, deleteCreatedSubscriptionProvider, discardUnusedSubscriptionAccountPlacement,
  readCreatedSubscriptionProviders, readCreatedSubscriptionProvidersIfReadable, readProviderStrategy, readSubscriptionAccountName, writeSubscriptionAccountName } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { defaultPool, readPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, MAX_SUBSCRIPTION_ACCOUNTS, type SubscriptionAccountConfig, type SubscriptionPoolConfig,
  type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';

type Commands = ReturnType<typeof createHostSubscriptionAccountCommands>;
type Command = Parameters<Commands['run']>[0];
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const signedIn = (identity: string, accountKey?: string) =>
  ({ authenticated: true, signingIn: false, identity, ...(accountKey ? { accountKey } : {}) }) as HostSubscriptionAccountFacts;

async function fixture(context: TestContext, { kind = 'anthropic' as SubscriptionProvider, accounts = [] as Partial<SubscriptionAccountConfig>[],
  pool = {} as Partial<SubscriptionPoolConfig>, list = true } = {}) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-account-commands-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => { for (const [key, value] of Object.entries(home)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.HOME = process.env.USERPROFILE = path.join(tmp, 'home');
  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(profile);
  configureAppDataDir(tmp);
  const ownerId = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const prefix = createHash('sha256').update(ownerId).digest('hex').slice(0, 12);
  const rows = accounts.map(account => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: `cindy-${prefix}-${randomUUID()}`, ...account }));
  if (list) await updatePool(kind, () => ({ ...defaultPool(), accounts: rows, ...pool }));
  const state = { held: false, holds: 0, keep: false, checking: undefined as (() => void) | undefined, running: new Map<string, number>(), log: [] as string[] };
  const known = new Map<string, HostSubscriptionAccountFacts>();
  const requests: HostAccountSignIn[] = [];
  const box = { signIn: async (_request: HostAccountSignIn): Promise<{ identity?: string }> => ({ identity: 'new@example.invalid' }) };
  const commands = createHostSubscriptionAccountCommands({
    facts: {
      async facts(_kind, id, check) { check(); state.log.push(`read:${id}`); return known.get(id) ?? null; },
      known: (_kind, id) => known.get(id) ?? null,
      invalidate(_kind, id, reason) { state.log.push(`${reason}:${id}`); if (id && !state.keep) known.delete(id); },
    },
    occupied: (_kind, id) => (state.running.get(id) ?? 0) > 0,
    clearCooling: (_kind, id) => { state.log.push(`cooling:${id}`); },
    captureCheck() {
      const generation = state.holds;
      return () => { state.checking?.(); if (state.held || state.holds !== generation) throw new Error('Subscription account owner changed'); };
    },
    signIn: request => { requests.push(request); return box.signIn(request); },
    setConnectionPaused: (id, paused) => { state.log.push(`${paused ? 'pause' : 'resume'}:${id}`); },
    changed: async changedKind => { state.log.push(`changed:${changedKind}`); },
  });
  t.after(() => commands.cancelLogins());
  const saved = () => fs.readdirSync(profile, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.json')).sort()
    .map(name => `${name}:${fs.readFileSync(path.join(profile, name), 'utf8')}`);
  const everything = () => fs.readdirSync(tmp, { recursive: true, encoding: 'utf8' }).sort();
  const accountsNow = () => readPool(kind)?.accounts ?? [];
  return { commands, requests, box, state, known, saved, everything, accountsNow, ids: rows.map(row => row.id), kind,
    run: (command: object) => commands.run({ providerId: kind, ...command } as Command),
    hold(value: boolean) { state.held = value; if (value) state.holds++; } };
}

test('adding a separate account signs it in first, then saves it on its own named connection and keeps the main account', async t => {
  const f = await fixture(t, { list: false });
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  let savedWhileSigningIn: unknown;
  f.box.signIn = async () => { savedWhileSigningIn = readPool('anthropic'); return { identity: 'work@example.invalid' }; };

  const shown = await f.run({ action: 'create', loginKey: 'one' });

  assert.equal(savedWhileSigningIn, null, 'nothing is saved before the sign-in succeeds');
  assert.deepEqual(readCreatedSubscriptionProviders()[shown]?.name, 'Claude · work@example.invalid');
  const [main, added] = f.accountsNow();
  assert.equal(main!.id, 'default');
  assert.equal(accountProviderId('anthropic', added!.id), shown);
  assert.equal(added!.lastConfirmedIdentity, 'work@example.invalid', 'a later expiry can still name who should sign in');
  assert.deepEqual([f.requests[0]!.login, f.requests[0]!.accountId, f.requests[0]!.renew], ['own', added!.id, false]);
  assert.equal(f.state.log.at(-1), 'changed:anthropic');
});

test('the first extra ChatGPT account keeps the main login Cindy already holds', async t => {
  const f = await fixture(t, { kind: 'openai', list: false });
  bindNativeProviderAuth('openai', { instanceIsolated: true });

  await f.run({ action: 'add', loginKey: 'one' });

  assert.equal(readPool('openai')?.legacyCodexDefault, true);
  assert.equal(f.accountsNow().length, 2);
  await f.run({ action: 'login', accountId: 'default', loginKey: 'two' });
  assert.equal(f.requests.at(-1)!.login, 'main');
});

test('with no main account connected, the first added account is the only one listed', async t => {
  const f = await fixture(t, { list: false });

  await f.run({ action: 'connect', target: 'new', loginKey: 'one' });

  assert.deepEqual(f.accountsNow().map(account => account.id), [f.requests[0]!.accountId]);
});

for (const [name, stop, reason] of [
  ['the person cancels', (f: Awaited<ReturnType<typeof fixture>>) => f.run({ action: 'cancel', loginKey: 'one' }), 'login_cancelled'],
  ['the desktop app takes over', async (f: Awaited<ReturnType<typeof fixture>>) => { f.hold(true); f.hold(false); }, 'Subscription account owner changed'],
] as const) {
  test(`when ${name} during a sign-in, no account and no connection is left behind`, async t => {
    const f = await fixture(t, { accounts: [{}] });
    const before = f.saved();
    const reached = deferred<void>();
    const answer = deferred<{ identity: string }>();
    f.box.signIn = () => { reached.resolve(); return answer.promise; };
    const adding = assert.rejects(f.run({ action: 'create', loginKey: 'one' }), { message: reason });
    await reached.promise;

    await stop(f);
    answer.resolve({ identity: 'late@example.invalid' });
    await adding;

    assert.deepEqual(f.saved(), before);
    assert.equal(f.commands.signingIn('anthropic'), false);
  });
}

for (const action of ['create', 'add'] as const) {
  const what = action === 'create' ? 'its new connection' : 'its place on the connection';
  test(`cancelling once ${what} is saved, before the account is listed, takes both back`, async t => {
    const f = await fixture(t, { accounts: [{}] });
    const connection = await createSubscriptionProvider('anthropic', f.ids[0]!, 'Work', () => 'aaaaaaaa');
    const before = f.saved();
    const placed = () => action === 'create' ? Object.keys(readCreatedSubscriptionProviders()).length > 1
      : f.requests.length > 0 && accountProviderId('anthropic', f.requests[0]!.accountId) === connection;
    let cancelled = 0;
    f.state.checking = () => { if (placed() && !cancelled++) void f.run({ action: 'cancel', loginKey: 'one' }); };

    await assert.rejects(f.run({ action, loginKey: 'one', ...(action === 'add' ? { providerId: connection } : {}) }), { message: 'login_cancelled' });

    assert.ok(cancelled > 0);
    assert.deepEqual(f.saved(), before);
  });
}

test('at whatever moment the person cancels, the answer matches what was saved, and a login that already replaced the old one counts', async t => {
  const f = await fixture(t, { accounts: [{ lastConfirmedIdentity: 'work@example.invalid' }] });
  const [id] = f.ids;
  let signedInAgain = false;
  f.box.signIn = async () => { signedInAgain = true; return { identity: 'work@example.invalid' }; };
  const attempt = async (command: object, cancelAt: number, later: boolean) => {
    let checks = 0;
    signedInAgain = false;
    const cancel = () => { void f.run({ action: 'cancel', loginKey: 'one' }); };
    f.state.checking = () => { if (!signedInAgain || ++checks !== cancelAt) return; if (later) queueMicrotask(cancel); else cancel(); };
    const shown = await f.run({ ...command, loginKey: 'one' }).catch((error: Error) => { assert.equal(error.message, 'login_cancelled'); });
    f.state.checking = undefined;
    return { shown, checks };
  };
  const outcomes = new Set<boolean>();
  const saved = () => [f.accountsNow().length, Object.keys(readCreatedSubscriptionProviders()).length];
  for (const later of [false, true]) for (let at = 1, checks = at; at <= checks; at++) {
    const { shown, checks: seen } = await attempt({ action: 'create' }, at, later);
    assert.deepEqual(saved(), shown ? [2, 1] : [1, 0], `cancelled at check ${at}${later ? ', a moment later' : ''}`);
    outcomes.add(Boolean(shown));
    if (shown) { checks = seen; await f.run({ action: 'remove-provider', providerId: shown }); } else checks = at + 1;
  }
  assert.equal(outcomes.size, 2, 'both a cancelled and a finished sign-in were seen');
  for (const later of [false, true]) for (let at = 1, checks = at; at <= checks; at++) {
    const { shown, checks: seen } = await attempt({ action: 'login', accountId: id }, at, later);
    assert.equal(shown, 'anthropic', `cancelled at check ${at}${later ? ', a moment later' : ''}`);
    assert.equal(f.accountsNow()[0]!.reloginIdentity, undefined);
    checks = seen;
  }
  f.state.log.length = 0;
  f.box.signIn = async () => { void f.run({ action: 'cancel', loginKey: 'one' }); return { identity: 'work@example.invalid' }; };
  assert.equal(await f.run({ action: 'login', accountId: id, loginKey: 'one' }), 'anthropic', 'cancelled before the new login is reported back');
  assert.equal(f.accountsNow()[0]!.reloginIdentity, undefined);
  assert.ok(f.state.log.includes(`cooling:${id}`), 'the account is no longer set aside');
  await assert.rejects(f.run({ action: 'create', loginKey: 'one' }), { message: 'login_cancelled' });
  assert.deepEqual(saved(), [1, 0], 'a new account is still not listed');
});

test('a sign-in still waiting for the person is stopped within a second of the desktop app taking over', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, { accounts: [{}] });
  const reached = deferred<AbortSignal>();
  f.box.signIn = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    reached.resolve(signal);
  });
  const adding = assert.rejects(f.run({ action: 'add', loginKey: 'one' }), { message: 'login_cancelled' });
  const signal = await reached.promise;

  t.mock.timers.tick(1_000);
  assert.equal(signal.aborted, false);
  f.hold(true);
  t.mock.timers.tick(1_000);

  assert.equal(signal.aborted, true);
  await adding;
});

test('signing a Claude account in again asks for the same person and stays unconfirmed when someone else signs in', async t => {
  const f = await fixture(t, { accounts: [{ lastConfirmedIdentity: 'work@example.invalid' }] });
  const [id] = f.ids;
  const waiting = () => f.accountsNow()[0]!.reloginIdentity;
  f.box.signIn = async ({ expectedEmail }) => {
    assert.equal(expectedEmail, 'work@example.invalid');
    assert.equal(waiting(), 'work@example.invalid', 'saved before the sign-in starts');
    throw new Error('account_mismatch');
  };
  await assert.rejects(f.run({ action: 'login', accountId: id, loginKey: 'one' }), { message: 'account_mismatch' });
  assert.equal(waiting(), 'work@example.invalid');
  assert.deepEqual(f.state.log.slice(0, 2), [`login:${id}`, `read:${id}`], 'who is signed in now is read again at once');

  f.box.signIn = async () => ({ identity: 'work@example.invalid' });
  await f.run({ action: 'login', accountId: id, loginKey: 'two' });
  assert.equal(waiting(), undefined);
  assert.ok(f.state.log.includes(`cooling:${id}`));
});

test('signing a linked ChatGPT account in as someone else is reported as the wrong person', async t => {
  const f = await fixture(t, { kind: 'openai', accounts: [{ linkedLogin: { directory: path.join(path.sep, 'fixture-login'), identity: 'work@example.invalid', accountKey: 'a'.repeat(64) } }] });
  const [id] = f.ids;
  const login = () => f.run({ action: 'login', accountId: id, loginKey: 'one' });
  f.known.set(id!, signedIn('work@example.invalid', 'a'.repeat(64)));
  f.box.signIn = async () => { f.known.set(id!, { authenticated: false, identity: 'work@example.invalid' } as HostSubscriptionAccountFacts); return { identity: 'other@example.invalid' }; };
  f.state.keep = true;
  await assert.rejects(login(), { message: 'account_mismatch' });

  f.box.signIn = async () => { f.known.set(id!, signedIn('work@example.invalid', 'a'.repeat(64))); return { identity: 'work@example.invalid' }; };
  assert.equal(await login(), 'openai');
  assert.equal(f.requests.at(-1)!.login, 'outside');
});

test('a Claude account nobody can name is not signed in again', async t => {
  const f = await fixture(t, { accounts: [{}] });
  await assert.rejects(f.run({ action: 'login', accountId: f.ids[0], loginKey: 'one' }), { message: 'account_identity_unknown' });
  assert.equal(f.requests.length, 0);
});

test('one service has one sign-in at a time and the account is marked as signing in', async t => {
  const f = await fixture(t, { kind: 'openai', accounts: [{}, {}] });
  const [first, second] = f.ids;
  const reached = deferred<void>();
  const answer = deferred<{ identity: string }>();
  f.box.signIn = () => { reached.resolve(); return answer.promise; };
  const running = f.run({ action: 'login', accountId: first, loginKey: 'one' });
  await reached.promise;

  assert.deepEqual([f.commands.signingIn('openai', first), f.commands.signingIn('openai', second)], [true, false]);
  await assert.rejects(f.run({ action: 'login', accountId: second, loginKey: 'two' }), { message: 'login_in_progress' });
  await assert.rejects(f.run({ action: 'remove', accountId: first }), { message: 'login_in_progress' });
  answer.resolve({ identity: 'first@example.invalid' });
  await running;
  assert.equal(f.commands.signingIn('openai', first), false);
});

for (const user of ['an ordinary task', 'an account group']) {
  test(`an account ${user} is using is neither removed nor signed in again`, async t => {
    const f = await fixture(t, { kind: 'openai', accounts: [{}] });
    const [id] = f.ids;
    const cleared: string[] = [];
    const notices = () => f.state.log.splice(0).filter(entry => /^(login|logout|cooling):/.test(entry));
    const stop = user === 'an ordinary task' ? (f.state.running.set(id!, 1), () => { f.state.running.clear(); })
      : shareSubscriptionAccountUse({ running: () => 1, clearCooling: (_kind, account) => { cleared.push(account); } });
    t.after(stop);

    await assert.rejects(f.run({ action: 'remove', accountId: id }), { message: 'Account is in use' });
    await assert.rejects(f.run({ action: 'login', accountId: id, loginKey: 'one' }), { message: 'Account is in use' });
    assert.equal(f.accountsNow().length, 1);
    assert.equal(f.requests.length, 0);

    stop();
    const release = shareSubscriptionAccountUse({ running: () => 0, clearCooling: (_kind, account) => { cleared.push(account); } });
    t.after(release);
    f.box.signIn = async () => { throw new Error('login_failed'); };
    await assert.rejects(f.run({ action: 'login', accountId: id, loginKey: 'two' }), { message: 'login_failed' });
    assert.deepEqual(cleared, [], 'a failed sign-in keeps the account set aside');
    assert.deepEqual(notices(), [`login:${id}`], 'but the saved login is read again');
    f.box.signIn = async () => ({ identity: 'me@example.invalid' });
    await f.run({ action: 'login', accountId: id, loginKey: 'three' });
    await f.run({ action: 'remove', accountId: id });
    assert.deepEqual(cleared, [id, id], 'groups stop setting the account aside after a sign-in and after a removal');
    assert.deepEqual(notices(), [`cooling:${id}`, `login:${id}`, `logout:${id}`, `cooling:${id}`]);
    assert.equal(f.accountsNow().length, 0);
  });
}

test('pausing, limits, weight and name apply to every record of the same login on that connection only', async t => {
  const f = await fixture(t, { kind: 'openai', accounts: [{}, {}, {}] });
  const [one, same, other] = f.ids;
  f.known.set(one!, signedIn('a@example.invalid', 'key-a'));
  f.known.set(same!, signedIn('a@example.invalid', 'key-a'));
  f.known.set(other!, signedIn('b@example.invalid', 'key-b'));

  await f.run({ action: 'configure', accountId: one, paused: true, limit: 2, weight: 3, label: 'Work' });

  assert.deepEqual(f.accountsNow().map(({ paused, limit, weight }) => [paused, limit, weight]), [[true, 2, 3], [true, 2, 3], [false, 4, 1]]);
  assert.deepEqual([one, same, other].map(id => readSubscriptionAccountName('openai', id!)), ['Work', 'Work', undefined]);
});

test('the order used to pick accounts is saved for the connection it was set on', async t => {
  const f = await fixture(t, { accounts: [{}, {}] });
  const connection = await createSubscriptionProvider('anthropic', f.ids[1]!, 'Work', () => 'aaaaaaaa');

  await f.run({ action: 'configure', providerId: connection, strategy: 'weighted' });
  assert.equal(readProviderStrategy(connection), 'weighted');
  assert.notEqual(readPool('anthropic')?.strategy, 'weighted');
  await f.run({ action: 'configure', strategy: 'weighted' });
  assert.equal(readPool('anthropic')?.strategy, 'weighted');
});

test('pausing an original separate ChatGPT connection also switches that connection off', async t => {
  const f = await fixture(t, { kind: 'openai', accounts: [{}] });
  await updatePool('openai', pool => ({ ...pool, legacyCodexAccounts: { 'fixture-legacy': f.ids[0]! } }));
  const providerId = accountProviderId('openai', f.ids[0]!);

  await f.run({ action: 'configure', providerId, accountId: f.ids[0], paused: true });
  await f.run({ action: 'configure', providerId, accountId: f.ids[0], paused: false });

  assert.deepEqual(f.state.log.filter(entry => /^(pause|resume):/.test(entry)), ['pause:fixture-legacy', 'resume:fixture-legacy']);
});

test('removing an account clears its name, login and cooling', async t => {
  const f = await fixture(t, { kind: 'openai', accounts: [{}, {}] });
  const [id, kept] = f.ids;
  await f.run({ action: 'configure', accountId: id, label: 'Old' });
  f.state.log.length = 0;

  await f.run({ action: 'remove', accountId: id });

  assert.deepEqual(f.accountsNow().map(account => account.id), [kept]);
  assert.deepEqual(f.state.log.filter(entry => !entry.startsWith('read:')), [`logout:${id}`, `cooling:${id}`, 'changed:openai']);
  assert.equal(readSubscriptionAccountName('openai', id!), undefined);
});

test('deleting an added connection removes its accounts and leaves the others', async t => {
  const f = await fixture(t, { accounts: [{}, {}] });
  const connection = await createSubscriptionProvider('anthropic', f.ids[1]!, 'Work', () => 'aaaaaaaa');

  assert.equal(await f.run({ action: 'remove-provider', providerId: connection }), 'anthropic');

  assert.deepEqual(f.accountsNow().map(account => account.id), [f.ids[0]]);
  assert.deepEqual(readCreatedSubscriptionProviders(), {});
  await assert.rejects(f.run({ action: 'remove-provider' }), /Only providers created/);
});

test('a connection an account is being added to cannot be deleted until that sign-in ends', async t => {
  const f = await fixture(t, { accounts: [{}, {}] });
  const connection = await createSubscriptionProvider('anthropic', f.ids[1]!, 'Work', () => 'aaaaaaaa');
  const reached = deferred<void>();
  const answer = deferred<{ identity: string }>();
  f.box.signIn = () => { reached.resolve(); return answer.promise; };
  const adding = f.run({ action: 'add', providerId: connection, loginKey: 'one' });
  await reached.promise;
  const before = f.saved();

  await assert.rejects(f.run({ action: 'remove-provider', providerId: connection }), { message: 'login_in_progress' });

  assert.deepEqual(f.saved(), before);
  answer.resolve({ identity: 'new@example.invalid' });
  assert.equal(await adding, connection);
  assert.equal(accountProviderId('anthropic', f.requests[0]!.accountId), connection);
  assert.equal(await f.run({ action: 'remove-provider', providerId: connection }), 'anthropic');
  assert.deepEqual(f.accountsNow().map(account => account.id), [f.ids[0]]);
});

for (const moment of ['while the person signs in', 'after the account got its place'] as const) {
  test(`an account whose connection disappears ${moment} is not saved`, async t => {
    const f = await fixture(t, { accounts: [{}] });
    const connection = await createSubscriptionProvider('anthropic', f.ids[0]!, 'Work', () => 'aaaaaaaa');
    const other = await createSubscriptionProvider('anthropic', f.ids[0]!, 'Other', () => 'bbbbbbbb');
    let gone = false;
    const disappear = () => {
      if (gone) return;
      gone = true;
      const file = ownerScopedUserDataPath('subscription-account-placement.json');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete saved.providers[connection];
      saved.accounts = Object.fromEntries(Object.entries(saved.accounts).filter(([, id]) => id !== connection));
      fs.writeFileSync(file, JSON.stringify(saved));
      readCreatedSubscriptionProvidersIfReadable();
    };
    if (moment === 'while the person signs in') f.box.signIn = async () => { disappear(); return { identity: 'new@example.invalid' }; };
    else f.state.checking = () => { if (f.requests.length && accountProviderId('anthropic', f.requests[0]!.accountId) === connection) disappear(); };

    await assert.rejects(f.run({ action: 'add', providerId: connection, loginKey: 'one' }), { message: 'Unknown subscription provider' });

    assert.equal(gone, true);
    f.state.checking = undefined;
    assert.deepEqual(f.accountsNow().map(account => account.id), f.ids);
    assert.deepEqual(Object.keys(readCreatedSubscriptionProviders()), [other]);
    assert.equal(accountProviderId('anthropic', f.requests[0]!.accountId), 'anthropic', 'nothing points at the deleted connection');
    assert.equal(f.commands.signingIn('anthropic'), false);
  });
}

test('a change approved before the desktop app took over writes nothing after it hands back', async t => {
  const f = await fixture(t, { kind: 'openai', accounts: [{}, {}] });
  const connection = await createSubscriptionProvider('openai', f.ids[1]!, 'Work', () => 'aaaaaaaa');
  const before = f.saved();
  for (const command of [
    { action: 'configure', accountId: f.ids[0], paused: true },
    { action: 'configure', accountId: f.ids[0], label: 'Late' },
    { action: 'configure', providerId: connection, strategy: 'weighted' },
    { action: 'remove', accountId: f.ids[0] },
    { action: 'remove-provider', providerId: connection },
  ]) {
    const late = f.run(command);
    f.hold(true);
    f.hold(false);
    await assert.rejects(late, { message: 'Subscription account owner changed' }, JSON.stringify(command));
    assert.deepEqual(f.saved(), before, JSON.stringify(command));
  }
  f.hold(true);
  const files = f.everything();
  await assert.rejects(f.run({ action: 'add', loginKey: 'one' }), { message: 'Subscription account owner changed' });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.everything(), files, 'not even an empty sign-in folder is made');
});

test('a name, a placement or a connection waiting to be written is dropped when the desktop app takes over first', async t => {
  const f = await fixture(t, { accounts: [{}, {}] });
  const connection = await createSubscriptionProvider('anthropic', f.ids[1]!, 'Work', () => 'aaaaaaaa');
  const before = f.saved();
  const stopped = () => { throw new Error('stopped'); };

  await assert.rejects(writeSubscriptionAccountName('anthropic', [f.ids[0]!], 'Late', stopped), { message: 'stopped' });
  await assert.rejects(discardUnusedSubscriptionAccountPlacement('anthropic', f.ids[1]!, stopped), { message: 'stopped' });
  await assert.rejects(deleteCreatedSubscriptionProvider(connection, stopped), { message: 'stopped' });

  assert.deepEqual(f.saved(), before);
});

test('a full account list refuses another sign-in before opening it', async t => {
  const f = await fixture(t, { accounts: Array.from({ length: MAX_SUBSCRIPTION_ACCOUNTS }, () => ({})) });
  await assert.rejects(f.run({ action: 'add', loginKey: 'one' }), { message: 'Too many subscription accounts' });
  assert.equal(f.requests.length, 0);
});

test('an account is only changed through the connection it belongs to', async t => {
  const f = await fixture(t, { accounts: [{ lastConfirmedIdentity: 'a@example.invalid' }, {}] });
  const connection = await createSubscriptionProvider('anthropic', f.ids[1]!, 'Work', () => 'aaaaaaaa');
  for (const command of [{ action: 'remove' }, { action: 'login', loginKey: 'one' }, { action: 'configure', paused: true }]) {
    await assert.rejects(f.run({ ...command, providerId: connection, accountId: f.ids[0] }), { message: 'Account not found' });
  }
  assert.equal(f.accountsNow().length, 2);
});
