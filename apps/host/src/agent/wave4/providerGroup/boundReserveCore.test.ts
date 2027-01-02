import assert from 'node:assert/strict';
import test from 'node:test';
import { poolParityUsage } from '../../../../../desktop/src/main/subscription-accounts/__tests__/poolSchedulingParity.ts';
import type { SubscriptionPoolConfig } from '../../../../../desktop/src/shared/subscriptionAccounts.ts';
import { grantReserveForRequest, revokeReserveGrant } from '../../../../../desktop/src/main/subscription-accounts/reserveGrantCore.ts';
import type { HostBoundReserveBinding } from './boundReserveCore.ts';
import { createHostPoolSchedulingSources, type HostPoolAccountFacts } from './poolSchedulingSourcesCore.ts';

const NOW = Date.UTC(2026, 11, 23, 3, 0, 0);

function harness() {
  const state = {
    owner: 'owner-a' as string | null,
    held: false,
    holdGeneration: 0,
    pool: { strategy: 'order', accounts: [{ id: 'a', paused: false, limit: 1, weight: 1 }, { id: 'b', paused: false, limit: 1, weight: 1 }] } as unknown as SubscriptionPoolConfig,
    bindings: new Map<string, HostBoundReserveBinding>([['task:t1', { accountId: 'a' }]]),
    apiKeys: new Map<string, { providerId: string }>(),
    used: new Map<string, number | null>([['a', 90], ['b', 10]]),
    authenticated: true,
    defaultBound: true,
    reads: [] as string[],
    seenReserves: [] as Array<number | undefined>,
    onFacts: undefined as undefined | (() => void),
    failFacts: false,
    skipCheck: false,
    weekly: false,
  };
  const sources = createHostPoolSchedulingSources({
    owner: () => state.owner,
    resolve: providerId => {
      if (providerId === 'openai' || providerId === 'anthropic') return { kind: providerId, providerId };
      if (providerId === 'key-route') return { kind: 'openai', providerId, apiKey: true };
      if (providerId === 'created-route') return { kind: 'anthropic', providerId };
      return null;
    },
    readPool: () => state.pool,
    accountsOf: (_provider, accounts) => [...accounts],
    ownerOf: (provider, accountId) => accountId === 'owned' ? 'created-route' : provider,
    async facts(provider, accountId, check, { reservePercent } = {}): Promise<HostPoolAccountFacts | null> {
      state.reads.push(`${provider}:${accountId}`);
      state.seenReserves.push(reservePercent);
      state.onFacts?.();
      await Promise.resolve();
      if (!state.skipCheck) check();
      if (state.failFacts) throw new Error('facts failed');
      const used = state.used.get(accountId);
      if (used === undefined) return null;
      if (!state.authenticated) return { authenticated: false, usage: poolParityUsage(provider, { id: accountId, usedPercent: used, models: [] } as never, NOW) };
      if (state.weekly) return { authenticated: true, accountKey: accountId, usage: { claudeUsage: { updatedAt: NOW, fiveHour: null, scoped: [],
        sevenDay: { utilization: used ?? 0, resetsAt: NOW / 1000 + 72 * 3600 } } } as HostPoolAccountFacts['usage'] };
      return { authenticated: true, accountKey: accountId, usage: poolParityUsage(provider, { id: accountId, usedPercent: used, models: [] } as never, NOW) };
    },
    cooling: () => [],
    defaultBound: () => state.defaultBound,
    legacyProviderId: () => undefined,
    legacyCanRun: () => true,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    binding: key => state.bindings.get(key),
    apiKeyMember: accountId => state.apiKeys.get(accountId),
    now: () => NOW,
  });
  return { state, sources, read: (providerId = 'anthropic', model = 'claude-sonnet-5', reserve = 10, native?: string | null, session = 't1') =>
    sources.readBoundSubscriptionBelowReserve(providerId, session, model, reserve, native) };
}

test('the reserve verdict follows the bound account window and treats the reserve as inclusive', async () => {
  const { state, read } = harness();
  assert.equal(await read('anthropic', 'claude-sonnet-5', 10), true);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 9), false);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 11), true);
  state.used.set('a', 100);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 0), undefined, 'a used-up account without a reserve is not held by one');
  state.used.set('a', null);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 10), true);
  assert.deepEqual([...new Set(state.reads)], ['anthropic:a']);
  assert.deepEqual(state.seenReserves, [10, 9, 11, 10]);
});

test('the account reserve applies without any limit from the caller, and opens for the task the user allowed', async t => {
  const { state, read } = harness();
  state.pool = { ...state.pool, accounts: state.pool.accounts.map(account => ({ ...account, reservePercent: 20 })) } as SubscriptionPoolConfig;
  assert.equal(await read('anthropic', 'claude-sonnet-5', 0), false, 'the 5-hour window does not count');
  state.weekly = true;
  assert.equal(await read('anthropic', 'claude-sonnet-5', 0), true);
  t.after(() => revokeReserveGrant('t1'));
  grantReserveForRequest('t1');
  assert.equal(await read('anthropic', 'claude-sonnet-5', 0), undefined);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 30), false);
});

test('the other pool member never decides the bound verdict', async () => {
  const { state, read } = harness();
  state.used.set('b', 100);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5), false);
  state.bindings.set('task:t1', { accountId: 'b' });
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5), true);
});

test('OpenAI reads the Codex window and treats chatgpt/ models like the bare model', async () => {
  const { state, read } = harness();
  state.used.set('a', 95);
  state.pool = { ...state.pool, accounts: state.pool.accounts } as SubscriptionPoolConfig;
  assert.equal(await read('openai', 'gpt-6', 10), true);
  assert.equal(await read('openai', 'chatgpt/gpt-6', 10), true);
  assert.equal(await read('openai', 'gpt-6', 4), false);
  assert.equal(await read('openai', 'chatgpt/gpt-6', 4), false);
});

test('the task binding wins over the native session binding, which is the fallback', async () => {
  const { state, read } = harness();
  state.bindings.clear();
  state.bindings.set('native:sdk-1', { accountId: 'b' });
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5, 'sdk-1'), false);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5, null), undefined);
  state.bindings.set('task:t1', { accountId: 'a' });
  assert.equal(await read('anthropic', 'claude-sonnet-5', 10, 'sdk-1'), true);
  assert.deepEqual(state.reads.filter(entry => entry === 'anthropic:b').length, 1);
});

test('an API-key route or an API-key pool member is exempt from the reserve without reading usage', async () => {
  const { state, read } = harness();
  assert.equal(await read('key-route', 'gpt-6', 10), false);
  state.bindings.set('task:t1', { accountId: 'key-account' });
  state.apiKeys.set('key-account', { providerId: 'openai' });
  assert.equal(await read('openai', 'gpt-6', 10), false);
  assert.deepEqual(state.reads, []);
  state.apiKeys.set('key-account', { providerId: 'another-group' });
  assert.equal(await read('openai', 'gpt-6', 10), undefined);
  state.bindings.set('task:t1', { accountId: 'a' });
  state.apiKeys.set('a', { providerId: 'openai' });
  assert.equal(await read('anthropic', 'claude-sonnet-5', 10), true);
});

test('an unknown route, an unbound task, a mismatched route or an unusable account is unknown', async () => {
  const { state, read } = harness();
  assert.equal(await read('missing-route'), undefined);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 10, undefined, 'other-task'), undefined);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 10, undefined, ''), undefined);
  assert.equal(await read('created-route'), undefined);
  state.bindings.set('task:t1', { accountId: 'a', via: 'created-route' });
  assert.equal(await read('created-route'), true);
  state.bindings.set('task:t1', { accountId: 'owned' });
  state.pool = { ...state.pool, accounts: [...state.pool.accounts, { id: 'owned', paused: false, limit: 1, weight: 1 }] } as SubscriptionPoolConfig;
  state.used.set('owned', 90);
  assert.equal(await read('created-route'), true);
  assert.deepEqual(state.reads.filter(entry => entry === 'anthropic:a').length, 1);
  state.bindings.set('task:t1', { accountId: 'gone' });
  assert.equal(await read('anthropic'), undefined);
  state.bindings.set('task:t1', { accountId: 'a' });
  state.authenticated = false;
  assert.equal(await read('anthropic'), undefined);
  state.authenticated = true;
  state.used.delete('a');
  assert.equal(await read('openai', 'gpt-6'), true);
  assert.equal(await read('openai', 'gpt-6', 0), undefined);
});

test('a disconnected route and an unbound default account are unknown before any read', async () => {
  const { state, read } = harness();
  state.pool = { ...state.pool, disconnected: true } as SubscriptionPoolConfig;
  assert.equal(await read('anthropic'), undefined);
  assert.deepEqual(state.reads, []);
  state.pool = { ...state.pool, disconnected: false, accounts: [{ id: 'default', paused: false, limit: 1, weight: 1 }] } as unknown as SubscriptionPoolConfig;
  state.bindings.set('task:t1', { accountId: 'default' });
  state.used.set('default', 90);
  state.defaultBound = false;
  assert.equal(await read('anthropic'), undefined);
  state.defaultBound = true;
  assert.equal(await read('anthropic'), true);
});

test('a signed-out owner or a held profile reads nothing', async () => {
  const { state, read } = harness();
  state.owner = null;
  assert.equal(await read(), undefined);
  state.owner = 'owner-a';
  state.held = true;
  assert.equal(await read(), undefined);
  assert.deepEqual(state.reads, []);
});

test('an account switch, a hold, a rebinding or a pool change during the read discards the answer', async () => {
  type Harness = ReturnType<typeof harness>;
  const changes: [string, (h: Harness) => void][] = [
    ['owner', h => { h.state.owner = 'owner-b'; }],
    ['hold', h => { h.state.held = true; }],
    ['hold generation', h => { h.state.holdGeneration++; }],
    ['binding', h => { h.state.bindings.set('task:t1', { accountId: 'b' }); }],
    ['binding removed', h => { h.state.bindings.delete('task:t1'); }],
    ['account removed', h => { h.state.pool = { ...h.state.pool, accounts: h.state.pool.accounts.filter(account => account.id !== 'a') } as SubscriptionPoolConfig; }],
    ['disconnected', h => { h.state.pool = { ...h.state.pool, disconnected: true } as SubscriptionPoolConfig; }],
    ['accounts changed signal', h => h.sources.invalidate()],
    ['closed', h => h.sources.close()],
  ];
  for (const [name, change] of changes) {
    const fresh = harness();
    fresh.state.onFacts = () => change(fresh);
    assert.equal(await fresh.read(), undefined, name);
    assert.equal(fresh.state.reads.length, 1, name);
  }
  const quiet = harness();
  assert.equal(await quiet.read(), true);
});

test('a failed OpenAI read holds the task only while a reserve applies', async () => {
  const { state, read } = harness();
  assert.equal(await read('openai', 'gpt-6', 5), false);
  state.failFacts = true;
  assert.equal(await read('openai', 'gpt-6', 5), true);
  assert.equal(await read('openai', 'gpt-6', 0), undefined);
  state.failFacts = false;
  assert.equal(await read('openai', 'gpt-6', 5), false);
});

test('an unreadable Claude quota holds the task only while a reserve applies', async () => {
  const { state, read } = harness();
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5), false);
  state.failFacts = true;
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5), true);
  assert.equal(await read('anthropic', 'claude-sonnet-5', 0), undefined);
  state.failFacts = false;
  state.used.delete('a');
  assert.equal(await read('anthropic', 'claude-sonnet-5', 5), true);
});

test('a facts source that ignores the check callback is still fenced by the reader', async () => {
  type Harness = ReturnType<typeof harness>;
  const changes: [string, (h: Harness) => void][] = [
    ['owner', h => { h.state.owner = 'owner-b'; }],
    ['hold', h => { h.state.held = true; }],
    ['hold generation', h => { h.state.holdGeneration++; }],
    ['accounts changed signal', h => h.sources.invalidate()],
    ['closed', h => h.sources.close()],
  ];
  for (const [name, change] of changes) {
    const fresh = harness();
    fresh.state.skipCheck = true;
    fresh.state.onFacts = () => change(fresh);
    assert.equal(await fresh.read(), undefined, name);
  }
});
