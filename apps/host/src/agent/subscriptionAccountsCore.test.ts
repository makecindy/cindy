import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { providerShareGuestPeer } from '@cindy/device-link';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type AgentEvent, type AgentSessionHandle, type BaseAgent, type StartSessionOptions } from '@cindy/maker-core';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { createHostAutoReview } from './auto-review.js';
import { configureHostOwner } from './claude-auth.mjs';
import type { HostChatgptAccounts } from './chatgptAccountsCore.js';
import { createHostBuiltinRemoteHosting } from './remote-agent-builtin-hosting.js';
import { activeHostSubscriptionAccounts, createHostSubscriptionAccountsCore, subscriptionAccountStatus } from './subscriptionAccountsCore.js';
import { createMixedAccountAllocator } from './wave4/providerGroup/mixedAccountCore.js';
import type { HostSubscriptionAccountFacts } from './wave4/providerGroup/subscriptionAccountFactsCore.js';
import { createHostSubscriptionAccounts } from '../assembly/subscription-accounts.js';
import { readHostBoundSubscriptionBelowReserve, readHostBoundSubscriptionReserveHold } from '../device-link-usage-plugins.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { RemoteAgentPoller, RemoteAgentRunClient } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { createSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { accountDirectory, defaultPool, readAccountBinding, readPool, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { writeStoredAccountUsage, writeStoredLegacyAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionAccountConfig, type SubscriptionPoolConfig, type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';

const MODEL = 'claude-sonnet-4-6';
const LIMITED = /SUBSCRIPTION_ACCOUNT_LIMITED/;
const usage = (utilization: number): HostSubscriptionAccountFacts['usage'] =>
  ({ claudeUsage: { updatedAt: Date.now(), fiveHour: { utilization, resetsAt: Date.now() / 1000 + 3_600 } } });
const signedIn = (identity: string, used = 10): HostSubscriptionAccountFacts =>
  ({ authenticated: true, signingIn: false, identity: `${identity}@example.invalid`, usage: usage(used) }) as HostSubscriptionAccountFacts;
const signedOut = { authenticated: false, signingIn: false } as HostSubscriptionAccountFacts;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

async function fixture(context: TestContext, accounts: (Partial<SubscriptionAccountConfig> & { facts?: HostSubscriptionAccountFacts })[],
  { disconnected = false, listed = true, kind = 'anthropic' as SubscriptionProvider } = {}) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-subscription-accounts-core-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(profile);
  configureAppDataDir(tmp);
  const ownerId = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const prefix = createHash('sha256').update(ownerId).digest('hex').slice(0, 12);
  const known = new Map<string, HostSubscriptionAccountFacts>();
  const next = new Map<string, Promise<HostSubscriptionAccountFacts | null>>();
  const rows = accounts.map(({ facts, ...account }) => {
    const row = { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: `cindy-${prefix}-${randomUUID()}`, ...account };
    if (facts) known.set(row.id, facts);
    return row;
  });
  const list = () => updatePool(kind, () => ({ ...defaultPool(), strategy: 'order', accounts: rows, ...(disconnected ? { disconnected: true } : {}) }));
  if (listed) await list();
  const state = { held: false, generation: 0, changed: 0, reads: 0, rejected: [] as string[] };
  const facts = {
    async facts(_kind: string, id: string, check: () => void) {
      state.reads++;
      check();
      const value = next.has(id) ? await next.get(id)! : known.get(id) ?? null;
      check();
      if (value) known.set(id, value);
      return value;
    },
    known: (_kind: string, id: string) => state.held ? null : known.get(id) ?? null,
    invalidate: (_kind: string, id: string | null) => { if (id) known.delete(id); },
    rejectCredential: (_kind: string, id: string) => { state.rejected.push(id); },
    onAccountChange: () => () => {},
  };
  const allocator = createMixedAccountAllocator({
    kind, subscription: (id, check) => facts.facts(kind, id, check), knownSubscription: id => facts.known(kind, id),
    apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
    routeAllows: () => false, legacyCanRun: () => kind === 'openai', assertWritable: () => {}, rejectCredential: id => facts.rejectCredential('anthropic', id),
  });
  t.after(() => allocator.close());
  const core = createHostSubscriptionAccountsCore({ facts, allocators: { anthropic: allocator, openai: allocator }, chatgpt: { profile: async () => ({ configDir: tmp }) } as unknown as HostChatgptAccounts, readLegacySubscriptionBelowReserve: async () => undefined, routeAllowsModel: () => true, readStandaloneReserveHold: async () => null, held: () => state.held, holdGeneration: () => state.generation,
    changed: () => { state.changed++; }, firstReadMs: 0 });
  const start = (taskId: string, options = {}) => core.acquire('anthropic', MODEL, [`task:${taskId}`], false, options);
  const bound = (taskId: string) => readAccountBinding(`task:${taskId}`, 'anthropic')?.accountId;
  const openClaude = async (options: Partial<StartSessionOptions> = {}, engine: Partial<AgentSessionHandle> = {}) => {
    const sent: string[] = [];
    const queue: AgentEvent[] = [];
    let wake = deferred<void>();
    let crashed = false;
    const agent = core.wrap({ kind: kind === 'openai' ? 'codex' : 'claude-code', startSession: async () => ({
      id: 'native', async send(message: string) { if (message === 'broken') throw new Error('could not send'); sent.push(message); },
      async setModel() {}, async close() {}, ...engine,
      async *events() { for (;;) { while (queue.length) yield queue.shift()!; if (crashed) return; await wake.promise; wake = deferred<void>(); } },
    }) } as unknown as BaseAgent, { getState: async () => ({ authenticated: true, authSource: 'oauth' }) });
    const task = await agent.startSession({ sessionId: 'task', providerId: 'anthropic', model: MODEL, workingDir: '/', ...options } as StartSessionOptions);
    const events = task.events()[Symbol.asyncIterator]();
    return { sent, close: () => task.close(), send: (text: string) => task.send(text as never),
      switchTo: (providerId: string) => (task.setModel as NonNullable<AgentSessionHandle['setModel']>)(MODEL, { providerId }),
      async crash() { crashed = true; wake.resolve(); assert.equal((await events.next()).done, true); },
      async emit(type: string, data: object) { queue.push({ type, data } as AgentEvent); wake.resolve(); await events.next(); } };
  };
  return { ids: rows.map(row => row.id), known, next, state, core, start, bound, list, openClaude };
}

test('running out of quota stops the open task on its own account and says when it resets, and only a start without a conversation moves on', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }, { facts: signedIn('b') }]);
  const [first, second] = f.ids;
  const lease = await f.start('t1');
  await lease!.bind(['task:t1']);
  assert.equal(lease!.accountId, first);
  lease!.assertDispatchable();

  f.known.set(first!, signedIn('a', 100));

  assert.throws(() => lease!.assertDispatchable(), (error: Error) => LIMITED.test(error.message) && /resetAtMs=\d+/.test(error.message));
  lease!.observeFailure(new Error('You have hit your usage limit'), MODEL, 'run');
  lease!.release();
  await assert.rejects(async () => f.start('t1', { resuming: true }), LIMITED);
  assert.equal(f.bound('t1'), first);
  const next = await f.start('t1', { resuming: false });
  assert.equal(next!.accountId, second);
  next!.release();
});

test('an open task waits for its account to be read again while another sign-in is expected or running', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }]);
  const [id] = f.ids;
  const lease = await f.start('t1');
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, reloginIdentity: 'a@example.invalid' })) }));
  lease!.assertDispatchable();

  f.known.delete(id!);
  assert.throws(() => lease!.assertDispatchable(), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
  f.known.set(id!, { ...signedOut, signingIn: true });
  assert.throws(() => lease!.assertDispatchable(), /SUBSCRIPTION_ACCOUNT_SIGNING_IN/);
  f.known.set(id!, signedIn('a'));
  lease!.assertDispatchable();
});

test('a new task takes the first account that can run and is refused when none can', async t => {
  const f = await fixture(t, [{ facts: signedOut }, { facts: signedIn('b'), paused: true }, { facts: signedIn('c', 100) }, { facts: signedIn('d') }]);
  const [, , , usable] = f.ids;
  const lease = await f.start('t1');
  assert.equal(lease?.accountId, usable);
  lease!.release();

  f.known.set(usable!, signedOut);
  await assert.rejects(async () => f.start('t2'));
  assert.equal(f.bound('t2'), undefined);
});

test('checking whether a task can move to a connection takes no place there and does not change whose turn is next', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }, { facts: signedIn('b') }, { facts: signedIn('c') }]);
  await updatePool('anthropic', pool => ({ ...pool, strategy: 'rotate' }));
  const separate = await createSubscriptionProvider('anthropic', f.ids[2]!, 'Work', () => 'aaaaaaaa');
  const accountOfNext = async (taskId: string) => { const lease = await f.start(taskId); lease!.release(); return lease!.accountId; };
  await writeAccountBindings(['task:moving'], 'anthropic', f.ids[2]!, separate);
  const [first, second] = [await accountOfNext('t1'), await accountOfNext('t2')];
  assert.notEqual(first, second);

  assert.equal(await f.core.needsNewSession('moving', { agentKind: 'claude-code', providerId: 'anthropic', model: MODEL, sdkSessionId: 'native' }), true);

  assert.deepEqual([await accountOfNext('t3'), await accountOfNext('t4')], [first, second]);
});

test('a fork reads the task\'s own account even when it is paused and out of quota', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }, { facts: signedIn('b', 100), paused: true }]);
  const [, own] = f.ids;
  await writeAccountBindings(['native:source'], 'anthropic', own!);

  const lease = await f.core.acquire('anthropic', MODEL, ['native:source'], true, { resuming: true });

  assert.equal(lease?.accountId, own);
  assert.match(lease!.account!.configDir, new RegExp(`${own}$`));
  lease!.release();
});

test('an account chosen just before the desktop app takes over cannot be started, and works again once handed back', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }]);
  const lease = await f.start('t1');
  f.state.held = true;
  assert.throws(() => lease!.account!.assertCurrent());
  assert.throws(() => lease!.assertDispatchable());
  await assert.rejects(async () => lease!.account!.readState());
  assert.equal(await f.core.read('anthropic', f.ids[0]!), null);
  await assert.rejects(async () => f.start('t2'));

  f.state.held = false;
  f.state.generation++;
  lease!.account!.assertCurrent();
  assert.equal((await lease!.account!.readState()).authenticated, true);
});

test('a known account answers at once; a later sign-in change is announced once and an unchanged one is not', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }]);
  const [id] = f.ids;
  const gate = deferred<HostSubscriptionAccountFacts | null>();
  f.next.set(id!, gate.promise);

  assert.equal((await f.core.read('anthropic', id!))?.authenticated, true);
  assert.equal((await f.core.read('anthropic', id!))?.authenticated, true);
  assert.equal(f.state.reads, 1, 'reads of one account share the refresh in flight');
  assert.equal(f.state.changed, 0);
  gate.resolve(signedOut);
  await gate.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.changed, 1);
  assert.equal(f.core.connected('anthropic'), false);

  await f.core.read('anthropic', id!);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.changed, 1);
});

test('an account that runs out of quota, or gets it back, is announced to open windows', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }]);
  const [id] = f.ids;
  for (const [used, status, changed] of [[60, 'ready', 0], [100, 'limited', 1], [20, 'ready', 2]] as const) {
    f.next.set(id!, Promise.resolve(signedIn('a', used)));
    await f.core.read('anthropic', id!);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(subscriptionAccountStatus('anthropic', f.known.get(id!)!), status);
    assert.equal(f.state.changed, changed);
  }
});

test('a slow first read shows the account as unknown, then announces the result', async t => {
  const f = await fixture(t, [{}]);
  const [id] = f.ids;
  const gate = deferred<HostSubscriptionAccountFacts | null>();
  f.next.set(id!, gate.promise);

  assert.equal(await f.core.read('anthropic', id!), null);
  assert.equal(f.core.connected('anthropic'), undefined);
  gate.resolve(signedIn('a'));
  await gate.promise;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(f.state.changed, 1);
  assert.equal(f.core.connected('anthropic'), true);
});

test('a disconnected main account does not count as connected, and an unreadable one is reported', async t => {
  const f = await fixture(t, [{ id: 'default', facts: signedIn('main') }], { disconnected: true });
  assert.equal(f.core.connected('anthropic'), false);

  const g = await fixture(t, [{ facts: { ...signedOut, unavailable: true } }]);
  assert.equal(g.core.connected('anthropic'), false);
  assert.equal(g.core.unreadable('anthropic'), true);
});

for (const kind of ['anthropic', 'openai'] as const) {
  test(`a smart route cannot pick the main ${kind} account while Cindy is not signed in to it, whatever was read before`, async t => {
    const f = await fixture(t, [{ id: 'default' }]);
    await updatePool('openai', () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT }] }));
    const pick = () => f.core.routedChange('task', kind, 'default').validate();

    assert.throws(pick, /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    f.known.set('default', signedIn('earlier'));
    assert.throws(pick, /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    assert.equal(f.core.connected(kind), false);

    bindNativeProviderAuth(kind, { sharedSystem: true });
    assert.doesNotThrow(pick);
    assert.equal(f.core.connected(kind), true);
  });
}

test('a connection that is just an API key starts the way it always did', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }]);
  await updatePool('openai', () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT }] }));
  await saveApiKeyPoolMembers('work-key', [{ connectionId: 'work-key' }], () => {});
  const started: StartSessionOptions[] = [];
  const agent = f.core.wrap({ kind: 'codex', async startSession(options: StartSessionOptions) { started.push(options); return { id: 'thread' }; } } as unknown as BaseAgent,
    { getState: async () => ({ authenticated: false }) });

  await agent.startSession({ sessionId: 'task', providerId: 'work-key', model: 'gpt-5.4', workingDir: '/' } as StartSessionOptions);
  await assert.rejects(agent.startSession({ sessionId: 'mixed', providerId: 'openai', model: 'gpt-5.4', workingDir: '/' } as StartSessionOptions));

  assert.deepEqual(started.map(options => [options.sessionId, options.providerId, options[NATIVE_SUBSCRIPTION_ACCOUNT]]), [['task', 'work-key', undefined]]);
});

test('whether an account is below the reserve kept from others comes from its own current quota, and an unreadable Claude quota is reported as unreadable', async t => {
  const f = await fixture(t, [{ facts: signedIn('a', 95) }, { facts: signedIn('b', 50) }, { facts: { ...signedIn('c'), usage: undefined } },
    { facts: { ...signedIn('d', 95), authenticated: false } }]);
  const hold = (id: string) => f.core.boundReserveHold('anthropic', id, MODEL, 10);
  assert.deepEqual(await Promise.all(f.ids.map(hold)), ['belowReserve', false, 'quotaUnreadable', undefined]);

  f.known.set(f.ids[1]!, signedIn('b', 91));
  assert.equal(await hold(f.ids[1]!), 'belowReserve');
  f.state.held = true;
  await assert.rejects(hold(f.ids[0]!), /owner changed/);
});

test('a main-account task opened before any account was listed holds the account only while it replies', async t => {
  const f = await fixture(t, [{ id: 'default', facts: signedIn('main') }, { facts: signedIn('b') }], { listed: false });
  const task = await f.openClaude();
  await f.list();
  const load = () => f.core.running('anthropic', 'default');
  assert.equal(load(), 0);

  await task.send('hello');
  assert.equal(load(), 1);
  assert.equal(f.core.running('anthropic', f.ids[1]!), 0);
  await task.emit('done', {});
  assert.equal(load(), 0);
  await task.emit('status', { isRunning: true });
  assert.equal(load(), 1);
  await task.emit('done', {});
  await assert.rejects(task.send('broken'), /could not send/);
  assert.equal(load(), 0);
  await task.send('again');
  await task.close();
  assert.equal(load(), 0);
  assert.equal(f.state.changed, 8, 'open windows hear about every change');
});

test('a main-account task opened before any account was listed stops while its account signs in or belongs to someone else', async t => {
  const f = await fixture(t, [{ id: 'default', facts: signedIn('main') }], { listed: false });
  const task = await f.openClaude();
  await f.list();
  await task.send('listed');

  f.known.set('default', { ...signedOut, signingIn: true });
  await assert.rejects(task.send('during'), /SUBSCRIPTION_ACCOUNT_SIGNING_IN/);
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, reloginIdentity: 'main@example.invalid' })) }));
  f.known.set('default', signedOut);
  await assert.rejects(task.send('someone else'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
  f.known.delete('default');
  await assert.rejects(task.send('unread'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);
  f.known.set('default', signedIn('main'));
  await task.send('back');

  assert.deepEqual(task.sent, ['listed', 'back']);
});

const STOPPED: Record<string, (pool: SubscriptionPoolConfig) => SubscriptionPoolConfig> = {
  paused: pool => ({ ...pool, accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: true } : account) }),
  removed: pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== 'default') }),
  disconnected: pool => ({ ...pool, disconnected: true }),
};
for (const kind of ['anthropic', 'openai'] as const) for (const [how, stop] of Object.entries(STOPPED)) {
  test(`a main-account task opened before any ${kind} account was listed cannot send once that account is ${how}, and can again once it is back`, async t => {
    const f = await fixture(t, [{ id: 'default', facts: { ...signedIn('main'), models: ['gpt-5.4'] } }, { facts: { ...signedIn('b'), models: ['gpt-5.4'] } }], { listed: false, kind });
    const choice = { providerId: kind, model: kind === 'openai' ? 'gpt-5.4' : MODEL };
    const task = await f.openClaude(choice);
    await task.send('before the list');
    await f.list();
    await task.send('listed');
    const listed = readPool(kind)!;

    await updatePool(kind, stop);
    await assert.rejects(task.send('stopped'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    await updatePool(kind, () => listed);
    await task.send('back');
    await updatePool(kind, stop);
    await assert.rejects(task.send('stopped again'), /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    assert.deepEqual(task.sent, ['before the list', 'listed', 'back']);
    await task.close();

    await assert.rejects(f.openClaude({ ...choice, resumeSessionId: 'native' }), /SUBSCRIPTION_ACCOUNT_|disconnected/);
    assert.notEqual(readAccountBinding('task:task', kind)?.accountId, f.ids[1]);
    if (how === 'disconnected') return assert.rejects(f.openClaude({ ...choice, sessionId: 'unsent' }), /disconnected/);
    const unsent = await f.openClaude({ ...choice, sessionId: 'unsent' });
    await unsent.send('retried');
    assert.deepEqual(unsent.sent, ['retried']);
    assert.equal(readAccountBinding('task:unsent', kind)?.accountId, f.ids[1]);
  });
}

for (const listed of [true, false]) test(`${listed ? 'an extra account' : 'a main account without an account list'} stays in use while a finished reply still waits for work that wakes the task`, async t => {
  const f = await fixture(t, [{ ...(listed ? {} : { id: 'default' }), facts: signedIn('me') }], { listed });
  const [id] = f.ids as [string];
  let waiting: 'helper' | 'woken' | 'command' | 'server' | undefined;
  const task = await f.openClaude({}, {
    isTurnRunning: () => waiting === 'helper', countPendingWakeContinuations: () => waiting === 'woken' ? 1 : 0,
    listBackgroundTasks: () => waiting === 'command' || waiting === 'server'
      ? [{ taskId: waiting, backgroundCommandKind: waiting === 'server' ? 'service' : 'work' }] : [],
  });
  await task.send('hello');
  await task.emit('done', {});

  const occupied = () => f.core.occupied('anthropic', id);
  assert.equal(occupied(), false);
  for (const [state, expected] of [['helper', true], ['woken', true], ['command', true], ['server', false]] as const) {
    waiting = state;
    assert.equal(occupied(), expected, state);
    assert.equal(f.core.running('anthropic', id), 0);
  }
  waiting = 'helper';
  assert.equal(f.core.occupied('openai', id), false);
  await task.close();
  assert.equal(occupied(), false);

  const broken = await f.openClaude({}, { listBackgroundTasks: () => [{ taskId: 'helper', taskType: 'local_agent' }] });
  await broken.send('hello');
  assert.equal(f.core.running('anthropic', id), 1);
  await broken.crash();
  assert.equal(occupied(), false, 'an engine that died no longer holds the account');
});

test('Codex dying on a separate ChatGPT connection no longer holds that account', async t => {
  const f = await fixture(t, [{ facts: { ...signedIn('work'), models: ['gpt-5.4'] } }], { kind: 'openai' });
  const [id] = f.ids as [string];
  const providerId = await createSubscriptionProvider('openai', id, 'Work', () => 'aaaaaaaa');
  const task = await f.openClaude({ providerId, model: 'gpt-5.4' });
  await task.send('hello');
  assert.equal(f.core.running('openai', id), 1);

  await task.crash();

  assert.equal(f.core.occupied('openai', id), false);
});

test('a task that switches source is held to the main account only while it uses it', async t => {
  const f = await fixture(t, [{ id: 'default', facts: signedOut, reloginIdentity: 'main@example.invalid' }], { listed: false });
  const task = await f.openClaude({ providerId: 'my-endpoint' });
  await task.send('elsewhere');
  assert.equal(f.core.running('anthropic', 'default'), 0);
  await task.emit('done', {});

  await task.switchTo('anthropic');
  await f.list();
  await assert.rejects(task.send('on main'), /SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED/);

  assert.deepEqual(task.sent, ['elsewhere']);
});

test('account status names the reason an account cannot run', () => {
  assert.equal(subscriptionAccountStatus('anthropic', signedIn('a')), 'ready');
  assert.equal(subscriptionAccountStatus('anthropic', signedIn('a', 100)), 'limited');
  assert.equal(subscriptionAccountStatus('anthropic', signedOut), 'signed-out');
  assert.equal(subscriptionAccountStatus('anthropic', { ...signedOut, unavailable: true }), 'unavailable');
});

const RESERVE = 20;
const BELOW_RESERVE = /MODEL_SELECTION_UNAVAILABLE.*belowReserve/;
const QUOTA_UNREADABLE = /MODEL_SELECTION_UNAVAILABLE.*quotaUnreadable/;
const MINUTE = 60_000;
const kinds: [string, SubscriptionProvider, string][] = [['Claude', 'anthropic', MODEL], ['ChatGPT', 'openai', 'gpt-5.4']];

async function limitedFixture(context: TestContext, kind: SubscriptionProvider, model: string, { pooled }: { pooled: boolean }) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-subscription-accounts-usage-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'profile');
  const codexHome = path.join(profile, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  configureAppDataDir(tmp);
  const ownerId = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const opened = new Database(':memory:');
  opened.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const client = createDbClientForHandle({ db: opened, drizzle: drizzle(opened, { schema }) });
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); opened.close(); });
  let id = 'default';
  if (pooled) {
    id = `cindy-${createHash('sha256').update(ownerId).digest('hex').slice(0, 12)}-${randomUUID()}`;
    await updatePool(kind, () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id }] }));
    await writeAccountBindings(['task:guest'], kind, id);
  } else bindNativeProviderAuth(kind);
  let elapsed = 0;
  let usageReads = 0;
  let failures = 0;
  let unlimited = false;
  let held = false;
  let loginReadable = true;
  const clock = Date.now;
  context.mock.method(Date, 'now', () => clock() + elapsed);
  const inAnHour = () => Math.floor(Date.now() / 1000) + 3_600;
  const login = { email: '', limits: { main: 0 } as { main: number; model?: number } | null };
  const codexWindow = (usedPercent: number) => ({ primary: { usedPercent, windowDurationMins: 300, resetsAt: inAnHour() }, secondary: null });
  const accounts = createHostSubscriptionAccounts({
    claude: {
      refreshClaudeCliLoginStatus: async () => {
        if (!loginReadable) throw new Error('login status timed out');
        return { loggedIn: true, email: login.email };
      },
      async readClaudeCliPlanUsage() {
        usageReads++;
        if (!login.limits) throw new Error('usage cannot be read');
        const window = (utilization: number) => ({ utilization, resets_at: new Date(Date.now() + 60 * MINUTE).toISOString() });
        return { rateLimits: { five_hour: window(login.limits.main), ...(login.limits.model === undefined ? {} : { seven_day: window(login.limits.model) }) } };
      },
    } as never,
    codexHome: () => codexHome, legacyCodexProvider: () => ({ authenticated: false }), held: () => held, holdGeneration: () => 0, changed() {}, loadChanged() {}, assertWritable() {}, remoteInvocationAllowed: () => false,
    outboundFetch: async () => { throw new Error('this fixture sends no request'); }, republish: async () => {}, codexAccounts: {} as never, codexBinary: () => null, profileDir: tmp,
  });
  t.after(() => accounts.close());
  accounts.attachCodex({ async readAccountRateLimits() {
    usageReads++;
    if (failures > 0) { failures--; throw new Error('usage cannot be read'); }
    if (unlimited) return { rateLimits: { limitId: 'codex', planType: 'plus', primary: null, secondary: null }, rateLimitsByLimitId: {} };
    if (!login.limits) throw new Error('usage cannot be read');
    const main = { limitId: 'codex', planType: 'plus', ...codexWindow(login.limits.main) };
    return { rateLimits: main, rateLimitsByLimitId: { codex: main,
      ...(login.limits.model === undefined ? {} : { [model]: { limitId: model, limitName: model, planType: 'plus', ...codexWindow(login.limits.model) } }) } };
  } } as never, {} as never);
  const signIn = (email: string, limits: { main: number; model?: number }) => {
    Object.assign(login, { email, limits });
    if (kind === 'anthropic') return;
    const directory = pooled ? accountDirectory(kind, id) : codexHome;
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({ account: { email }, tokens: { access_token: `synthetic-${email}`, account_id: 'workspace' } }));
  };
  return {
    accounts, signIn, codexWindow, id, profile, usageReads: () => usageReads,
    accountsHeld: (value: boolean) => { held = value; },
    loginUnreadable: () => { loginReadable = false; },
    usageUnreadable: () => { login.limits = null; },
    usageFails: (times: number) => { failures = times; },
    withoutLimits: () => { unlimited = true; },
    later: (ms: number) => { elapsed += ms; },
    beforeSend: () => readHostBoundSubscriptionBelowReserve(kind, 'guest', model, RESERVE),
    start: async () => { (await accounts.acquire(kind, model, ['task:guest'], false, { resuming: true, reservePercent: RESERVE }))!.release(); },
    save: (email: string | null, used: number, { by = 'desktop', extra = {} } = {}) => (by === 'desktop' ? writeStoredAccountUsage : writeStoredLegacyAccountUsage)(kind, id, {
      ...(kind === 'anthropic' ? { fiveHour: { utilization: used, resetsAt: inAnHour() }, sevenDay: null, scoped: [], rateLimitStatus: null, representativeClaim: null }
        : { limitId: 'codex', ...codexWindow(used) }),
      ...(email ? { accountFingerprint: subscriptionUsageFingerprint(kind, { identity: email, accountKey: codexAccountDisplayKey(email, 'workspace') ?? undefined }) } : {}),
      updatedAt: Date.now(), ...extra,
    }),
  };
}

for (const [name, kind, model] of kinds) {
  test(`right after the only ${name} login changes, the reserve is judged by the new login`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: false });
    f.signIn('first@example.invalid', { main: 10 });
    assert.equal(await f.beforeSend(), false);

    f.signIn('second@example.invalid', { main: 85 });
    f.accounts.loginChanged(kind);

    assert.equal(await f.beforeSend(), true);
  });

  test(`once ${name} usage can no longer be read, a newer saved reading below the reserve stops the start and the next message`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: true });
    f.signIn('owner@example.invalid', { main: 50 });
    assert.equal(await f.beforeSend(), false);
    await f.start();
    f.usageUnreadable();
    f.later(4 * MINUTE);
    assert.equal(await f.beforeSend(), false);

    await f.save('owner@example.invalid', 85);

    assert.equal(await f.beforeSend(), true);
    await assert.rejects(f.start, BELOW_RESERVE);
    f.later(7 * MINUTE);
    assert.equal(await f.beforeSend(), true);
    await assert.rejects(f.start, BELOW_RESERVE);
  });

  test(`a ${name} task is not started on usage that was never read when the last saved reading is below the reserve`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: true });
    f.signIn('owner@example.invalid', { main: 50 });
    f.usageUnreadable();
    await f.save('owner@example.invalid', 85);

    await assert.rejects(f.start, BELOW_RESERVE);
    assert.equal(await f.beforeSend(), true);
  });

  test(`a saved ${name} reading that is older, undated or from another login does not replace the live one`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: true });
    f.signIn('owner@example.invalid', { main: 50 });
    await f.save('owner@example.invalid', 85);
    f.later(MINUTE);
    assert.equal(await f.beforeSend(), false);
    f.usageUnreadable();
    f.later(4 * MINUTE);
    assert.equal(await f.beforeSend(), false);

    await f.save('someone-else@example.invalid', 85);
    assert.equal(await f.beforeSend(), false);
    await f.save('owner@example.invalid', 85, { extra: { updatedAt: undefined } });

    assert.equal(await f.beforeSend(), false);
    await f.start();
  });

  test(`a saved ${name} reading that names no login counts only after this login's own usage was read`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: true });
    f.signIn('owner@example.invalid', { main: 50 });
    f.usageUnreadable();
    await f.save(null, 85);
    await assert.rejects(f.start, QUOTA_UNREADABLE);

    f.signIn('owner@example.invalid', { main: 50 });
    f.later(4 * MINUTE);
    await f.start();
    f.usageUnreadable();
    f.later(4 * MINUTE);
    await f.start();
    await f.save(null, 85);

    await assert.rejects(f.start, BELOW_RESERVE);
    assert.equal(await f.beforeSend(), true);
  });

  test(`for the main ${name} login, the newer of what Host and the desktop app saved counts`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: false });
    f.signIn('owner@example.invalid', { main: 50 });
    await f.save('owner@example.invalid', 50);
    f.later(MINUTE);
    assert.equal(await f.beforeSend(), false);
    f.usageUnreadable();
    f.later(4 * MINUTE);

    await f.save(kind === 'anthropic' ? null : 'owner@example.invalid', 85, { by: 'host' });
    assert.equal(await f.beforeSend(), true);
    f.later(MINUTE);
    await f.save('owner@example.invalid', 50);

    assert.equal(await f.beforeSend(), false);
  });

  test(`a newer saved ${name} reading that covers one limit leaves the other limits as last read`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: true });
    f.signIn('owner@example.invalid', { main: 10, model: 85 });
    assert.equal(await f.beforeSend(), true);
    f.usageUnreadable();
    f.later(4 * MINUTE);

    await f.save('owner@example.invalid', 12, { extra: kind === 'anthropic' ? { source: 'unified-headers' } : { appServerBuckets: {
      codex: { limitId: 'codex', ...f.codexWindow(12), updatedAt: Date.now() }, [model]: { limitId: model, limitName: model, ...f.codexWindow(5), updatedAt: Date.now() - 10 * MINUTE },
    } } });

    assert.equal(await f.beforeSend(), true);
    await assert.rejects(f.start, BELOW_RESERVE);
  });
}

for (const pooled of [true, false]) {
  const login = pooled ? 'a ChatGPT account in a pool' : 'the only ChatGPT login';
  test(`one failed usage read of ${login} is retried before the message is held`, async t => {
    const f = await limitedFixture(t, 'openai', 'gpt-5.4', { pooled });
    f.signIn('owner@example.invalid', { main: 50 });
    f.usageFails(1);

    assert.equal(await f.beforeSend(), false);
    assert.equal(f.usageReads(), 2);
  });

  test(`${login} that reports no limits is never held by the reserve`, async t => {
    const f = await limitedFixture(t, 'openai', 'gpt-5.4', { pooled });
    f.signIn('owner@example.invalid', { main: 50 });
    f.withoutLimits();

    assert.equal(await f.beforeSend(), undefined);
    assert.equal(f.usageReads(), 1);
    if (pooled) await f.start();
  });
}

test('other parts of Host can read the same account facts and report rejected credentials, but cannot invalidate a login', async t => {
  const f = await limitedFixture(t, 'anthropic', MODEL, { pooled: true });
  f.signIn('owner@example.invalid', { main: 50 });
  const shared = activeHostSubscriptionAccounts()!.facts;
  const [{ id }] = readPool('anthropic')!.accounts as [SubscriptionAccountConfig];
  assert.deepEqual(Object.keys(shared).sort(), ['credentialOf', 'facts', 'known', 'onAccountChange', 'rejectCredential']);
  assert.equal('invalidate' in shared, false);

  assert.equal(await f.beforeSend(), false);
  assert.equal(shared.known('anthropic', id)?.identity, 'owner@example.invalid');
  assert.equal((await shared.facts('anthropic', id, () => {}))?.authenticated, true);
  assert.equal(f.usageReads(), 1);

  const changes: string[] = [];
  const stop = shared.onAccountChange(({ reason }) => { changes.push(reason); });
  f.signIn('second@example.invalid', { main: 50 });
  f.later(MINUTE);
  await f.beforeSend();
  stop();
  f.signIn('third@example.invalid', { main: 50 });
  f.later(MINUTE);
  await f.beforeSend();
  assert.deepEqual(changes, ['account-switch']);
});

test('a model found by refreshing the list can be chosen at once, by a new task and by one already running', async t => {
  const f = await limitedFixture(t, 'openai', 'gpt-old', { pooled: true });
  const offered = ['gpt-old'];
  const engine = {
    kind: 'codex',
    async refreshLocalModels({ onModelsListed }: { onModelsListed(models: object[]): unknown }) {
      await onModelsListed(offered.map(id => ({ id, model: id, displayName: id })));
      return true;
    },
    async disposeAccountHosts() {},
    async readAccountRateLimits() { return { rateLimits: { limitId: 'codex', planType: 'plus', ...f.codexWindow(10) } }; },
  };
  f.accounts.attachCodex(engine as never, {} as never);
  t.after(() => setDiscoveredCodexModels([]));
  f.signIn('second@example.invalid', { main: 10 });
  const start = (model: string, task: string) => f.accounts.acquire('openai', model, [`task:${task}`]);
  const running = (await start('gpt-old', 'running'))!;
  await assert.rejects(running.changeModel('gpt-new', async () => {}));
  await assert.rejects(start('gpt-new', 'fresh'));

  offered.push('gpt-new');
  const agent = f.accounts.wrap(engine as never, { getState: async () => ({ authenticated: true, authSource: 'oauth' }) } as never) as unknown as typeof engine;
  assert.equal(await agent.refreshLocalModels({ providerId: 'openai', credentialMode: 'oauth-bearer' } as never), true);

  let applied = 0;
  await running.changeModel('gpt-new', async () => { applied++; });
  assert.equal(applied, 1);
  (await start('gpt-new', 'fresh'))!.release();
  running.release();
});

async function remoteChat(context: TestContext, f: Awaited<ReturnType<typeof limitedFixture>>, trust: 'guest' | 'owner', reserve: number) {
  const t = lifoCleanup(context);
  const reached: string[] = [];
  const switches: string[] = [];
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const handle = { id: 'native', agentKind: 'claude-code', model: MODEL, setInteractionResolver() {},
    send: async () => { reached.push('send'); }, steer: async () => { reached.push('steer'); }, abort: async () => {}, close: async () => finish(),
    events: () => ({ async *[Symbol.asyncIterator]() { await closed; } }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }) };
  const hosting = createHostBuiltinRemoteHosting({
    getMaker: () => ({ listAvailableAgents: () => ['claude-code'] }) as never,
    readProviders: async () => [], isRemoteProviderInvocationAllowed: () => true, piAgentHome: () => f.profile,
    modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null, shareReservePercent: reserve }) }),
    readInheritedReserve: () => 0, readBoundSubscriptionBelowReserve: readHostBoundSubscriptionReserveHold, readBoundPluginEngineBelowReserve: async () => undefined,
  });
  const host = createRemoteAgentHost({ ...hosting, startHosted: async ({ hostSessionId }) => {
    await writeAccountBindings([`task:${hostSessionId}`], 'anthropic', f.id);
    return handle as never;
  }, runsRoot: path.join(f.profile, 'runs'), captureOwner: () => 'owner', isOwnerCurrent: () => true,
    isControllerAuthorized: () => true, controllerTrust: () => trust, providerAccess: { resolve: async () => 'anthropic', isAllowed: () => true },
    bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: [MODEL], release() {} }),
    canSwitchLocalAccount: async ({ providerId }) => { switches.push(providerId); return false; } });
  t.after(() => host.dispose());
  const poller = new RemoteAgentPoller(async args =>
    JSON.parse(JSON.stringify(await host.handle(trust === 'guest' ? providerShareGuestPeer('share', 'member', 'guest-device') : 'my-other-computer', JSON.parse(JSON.stringify(args[0]))) ?? null)));
  const client = new RemoteAgentRunClient(randomUUID(), poller, { onEvent() {}, onState() {}, onWs() {}, onClosed() {},
    onRequest: async () => ({ type: 'callback', value: undefined }) }, randomUUID);
  t.after(() => client.abandon('test-finished'));
  await client.open('claude-code', { sessionId: 'task', virtualWorkspace: true, acceptsGroupSwitch: true, groupAssigned: true,
    options: { model: MODEL, providerId: 'anthropic' }, workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' },
    projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [] });
  return { reached, switches, call: (method: 'send' | 'steer') => client.call(method, [{ content: 'hello', attachments: [] }]) };
}

const SHARED_RESERVE = /REMOTE_AGENT_UNAVAILABLE.*owner quota reserve/;
for (const [visitor, trust, held] of [['a guest', 'guest', SHARED_RESERVE], ['your other computer', 'owner', QUOTA_UNREADABLE]] as const) {
  for (const [saved, used] of [['no saved usage', null], ['older saved usage well above the reserve', 10]] as const) {
    test(`with ${saved}, a message from ${visitor} waits on the same account while account reads are refused, and the next one is sent once they work again`, async t => {
      const f = await limitedFixture(t, 'anthropic', MODEL, { pooled: true });
      f.signIn('owner@example.invalid', { main: 50 });
      if (used !== null) await f.save('owner@example.invalid', used);
      const task = await remoteChat(t, f, trust, RESERVE);

      f.accountsHeld(true);
      await assert.rejects(task.call('send'), held);
      await assert.rejects(task.call('steer'), held);
      assert.deepEqual([task.reached, task.switches], [[], []]);

      f.accountsHeld(false);
      await task.call('send');
      assert.deepEqual(task.reached, ['send']);

      f.signIn('owner@example.invalid', { main: 85 });
      f.later(4 * MINUTE);
      await assert.rejects(task.call('send'), trust === 'guest' ? SHARED_RESERVE : BELOW_RESERVE);
      assert.equal(task.switches.includes('anthropic'), trust === 'guest');
    });
  }
}

for (const [visitor, trust, held] of [['a guest', 'guest', SHARED_RESERVE], ['your other computer', 'owner', QUOTA_UNREADABLE]] as const) {
  test(`a message from ${visitor} that waits because usage was never read is not reported as below the reserve, and only a new message looks for another account`, async t => {
    const f = await limitedFixture(t, 'anthropic', MODEL, { pooled: true });
    f.signIn('owner@example.invalid', { main: 50 });
    f.usageUnreadable();
    const task = await remoteChat(t, f, trust, RESERVE);

    await assert.rejects(task.call('steer'), held);
    assert.equal(task.switches.length, 0);
    await assert.rejects(task.call('send'), held);

    assert.equal(task.switches.includes('anthropic'), trust === 'guest');
    assert.deepEqual(task.reached, []);
  });
}

test('a guest whose owner keeps no reserve is not stopped while account reads are refused', async t => {
  const f = await limitedFixture(t, 'anthropic', MODEL, { pooled: true });
  f.signIn('owner@example.invalid', { main: 50 });
  const task = await remoteChat(t, f, 'guest', 0);
  f.accountsHeld(true);

  await task.call('send');

  assert.deepEqual(task.reached, ['send']);
});

test('a network failure while reading usage does not stop a guest who was above the reserve', async t => {
  const f = await limitedFixture(t, 'anthropic', MODEL, { pooled: true });
  f.signIn('owner@example.invalid', { main: 50 });
  const task = await remoteChat(t, f, 'guest', RESERVE);
  await task.call('send');

  f.usageUnreadable();
  f.later(4 * MINUTE);
  await task.call('send');

  assert.deepEqual(task.reached, ['send', 'send']);
});

for (const [name, kind, model] of kinds) {
  test(`only a refused ${name} account read raises an error; one that fails or times out still gives an answer`, async t => {
    const f = await limitedFixture(t, kind, model, { pooled: true });
    f.signIn('owner@example.invalid', { main: 50 });
    f.accountsHeld(true);
    await assert.rejects(f.beforeSend(), /owner changed/);
    f.accountsHeld(false);
    assert.equal(await f.beforeSend(), false);

    f.usageUnreadable();
    f.later(4 * MINUTE);
    assert.equal(await f.beforeSend(), false);

    if (kind === 'anthropic') {
      f.loginUnreadable();
      f.later(11 * MINUTE);
      assert.equal(await f.beforeSend(), true);
    }
  });
}

test('while account reads are refused, a hosted ChatGPT task fails only that start or message', async t => {
  const f = await limitedFixture(t, 'openai', 'gpt-5.4', { pooled: false });
  f.signIn('owner@example.invalid', { main: 50 });
  const reached: string[] = [];
  const agent = f.accounts.wrap({ kind: 'codex', async startSession() {
    reached.push('start');
    return { id: 'thread', send: async () => { reached.push('send'); } };
  } } as unknown as BaseAgent, { getState: async () => ({ authenticated: true, authSource: 'oauth' }) } as never);
  const start = () => agent.startSession({ sessionId: 'hosted', providerId: 'openai', model: 'gpt-5.4', workingDir: '/',
    deviceHosted: { guest: false }, subscriptionReservePercent: RESERVE } as unknown as StartSessionOptions);
  const message = { type: 'user', content: 'hello' } as never;

  f.accountsHeld(true);
  await assert.rejects(start(), /owner changed/);
  f.accountsHeld(false);
  const session = await start();
  f.accountsHeld(true);
  await assert.rejects(session.send(message), /owner changed/);
  f.accountsHeld(false);
  await session.send(message);

  assert.deepEqual(reached, ['start', 'send']);
});

test('while account reads are refused, only text requested with a reserve skips the ChatGPT account', async t => {
  const f = await limitedFixture(t, 'openai', 'gpt-5.4', { pooled: false });
  f.signIn('owner@example.invalid', { main: 50 });
  t.after(() => setDiscoveredCodexModels([]));
  setDiscoveredCodexModels([{ id: 'gpt-5.4', name: 'gpt-5.4' }] as never);
  let logins = 0;
  const getLogin = async () => { logins++; throw new Error('this fixture sends no request'); };
  const { oneShot } = createHostAutoReview({
    userDataDir: f.profile, getMaker: () => ({ listAvailableAgents: () => [] }) as never,
    providerConfig: { grok: {}, oauth: { readCachedGenericOAuthAccessToken: () => null, getGenericOAuthLoginGeneration: () => 0 }, readKey: () => null, publicViews: () => [] } as never,
    bridge: () => ({ getChatgptBridgeAuth: getLogin, getChatgptBridgeAuthForDispatch: getLogin }) as never,
    logger: { debug() {}, info() {}, warn() {} },
  });
  const ask = (reservePercent?: number) => oneShot.requestExplicitUtilityText('hello', { providerId: 'openai', model: 'gpt-5.4', agentKind: 'codex',
    ...(reservePercent ? { reservePercent } : {}) });

  f.accountsHeld(true);
  const refused = await ask(RESERVE);
  assert.equal(refused.ok, false);
  assert.equal(logins, 0);
  await ask();
  assert.equal(logins, 1);

  f.accountsHeld(false);
  await ask(RESERVE);
  assert.equal(logins, 2);
});
