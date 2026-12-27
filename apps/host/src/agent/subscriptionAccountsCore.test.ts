import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { NATIVE_SUBSCRIPTION_ACCOUNT, type BaseAgent, type StartSessionOptions } from '@cindy/maker-core';

import { configureHostOwner } from './claude-auth.mjs';
import type { HostChatgptAccounts } from './chatgptAccountsCore.js';
import { createHostSubscriptionAccountsCore, subscriptionAccountStatus } from './subscriptionAccountsCore.js';
import { createMixedAccountAllocator } from './wave4/providerGroup/mixedAccountCore.js';
import type { HostSubscriptionAccountFacts } from './wave4/providerGroup/subscriptionAccountFactsCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { createSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { defaultPool, readAccountBinding, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionAccountConfig } from '../../../desktop/src/shared/subscriptionAccounts.js';

const MODEL = 'claude-sonnet-4-6';
const LIMITED = /SUBSCRIPTION_ACCOUNT_LIMITED/;
const usage = (utilization: number): HostSubscriptionAccountFacts['usage'] =>
  ({ claudeUsage: { updatedAt: Date.now(), fiveHour: { utilization, resetsAt: Date.now() / 1000 + 3_600 } } });
const signedIn = (identity: string, used = 10): HostSubscriptionAccountFacts =>
  ({ authenticated: true, signingIn: false, identity: `${identity}@example.invalid`, usage: usage(used) }) as HostSubscriptionAccountFacts;
const signedOut = { authenticated: false, signingIn: false } as HostSubscriptionAccountFacts;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

async function fixture(context: TestContext, accounts: (Partial<SubscriptionAccountConfig> & { facts?: HostSubscriptionAccountFacts })[],
  { disconnected = false } = {}) {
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
  await updatePool('anthropic', () => ({ ...defaultPool(), strategy: 'order', accounts: rows, ...(disconnected ? { disconnected: true } : {}) }));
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
  };
  const allocator = createMixedAccountAllocator({
    kind: 'anthropic', subscription: (id, check) => facts.facts('anthropic', id, check), knownSubscription: id => facts.known('anthropic', id),
    apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
    routeAllows: () => false, legacyCanRun: () => false, assertWritable: () => {}, rejectCredential: id => facts.rejectCredential('anthropic', id),
  });
  t.after(() => allocator.close());
  const core = createHostSubscriptionAccountsCore({ facts, allocators: { anthropic: allocator, openai: allocator }, chatgpt: {} as HostChatgptAccounts, readLegacySubscriptionBelowReserve: async () => undefined, held: () => state.held, holdGeneration: () => state.generation,
    changed: () => { state.changed++; }, firstReadMs: 0 });
  const start = (taskId: string, options = {}) => core.acquire('anthropic', MODEL, [`task:${taskId}`], false, options);
  const bound = (taskId: string) => readAccountBinding(`task:${taskId}`, 'anthropic')?.accountId;
  return { ids: rows.map(row => row.id), known, next, state, core, start, bound };
}

test('running out of quota stops the task on its own account, says when it resets, and never moves it', async t => {
  const f = await fixture(t, [{ facts: signedIn('a') }, { facts: signedIn('b') }]);
  const [first] = f.ids;
  const lease = await f.start('t1');
  await lease!.bind(['task:t1']);
  assert.equal(lease!.accountId, first);
  lease!.assertDispatchable();

  f.known.set(first!, signedIn('a', 100));

  assert.throws(() => lease!.assertDispatchable(), (error: Error) => LIMITED.test(error.message) && /resetAtMs=\d+/.test(error.message));
  assert.equal(lease!.observeFailure(new Error('You have hit your usage limit'), MODEL, 'run'), false);
  lease!.release();
  await assert.rejects(async () => f.start('t1'), LIMITED);
  assert.equal(f.bound('t1'), first);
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

test('whether an account is below the reserve kept from others comes from its own current quota, and is unknown when that cannot be read', async t => {
  const f = await fixture(t, [{ facts: signedIn('a', 95) }, { facts: signedIn('b', 50) }, { facts: { ...signedIn('c'), usage: undefined } },
    { facts: { ...signedIn('d', 95), authenticated: false } }]);
  const below = (id: string) => f.core.belowReserve('anthropic', id, MODEL, 10);
  assert.deepEqual(await Promise.all(f.ids.map(below)), [true, false, undefined, undefined]);

  f.known.set(f.ids[1]!, signedIn('b', 91));
  assert.equal(await below(f.ids[1]!), true);
  f.state.held = true;
  await assert.rejects(below(f.ids[0]!), /owner changed/);
});

test('account status names the reason an account cannot run', () => {
  assert.equal(subscriptionAccountStatus('anthropic', signedIn('a')), 'ready');
  assert.equal(subscriptionAccountStatus('anthropic', signedIn('a', 100)), 'limited');
  assert.equal(subscriptionAccountStatus('anthropic', signedOut), 'signed-out');
  assert.equal(subscriptionAccountStatus('anthropic', { ...signedOut, unavailable: true }), 'unavailable');
});
