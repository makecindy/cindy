import assert from 'node:assert/strict';
import test from 'node:test';
import { POOL_PARITY_GOLDEN } from '../../../../../desktop/src/main/subscription-accounts/__tests__/poolSchedulingParityGolden.ts';
import { POOL_PARITY_MODELS, POOL_PARITY_SCENARIOS, poolParityCooling, poolParityIdentity, poolParityUsage,
  type PoolParityScenario } from '../../../../../desktop/src/main/subscription-accounts/__tests__/poolSchedulingParity.ts';
import type { SubscriptionPoolConfig, SubscriptionPoolScheduling } from '../../../../../desktop/src/shared/subscriptionAccounts.ts';
import { createHostPoolSchedulingSources, type HostPoolAccountFacts, type HostPoolSchedulingPorts } from './poolSchedulingSourcesCore.ts';

const SUMMARY: SubscriptionPoolScheduling = { version: 1, accounts: 2, running: 0, totalRunning: 0, full: false,
  urgency: null, fiveHourTight: false, headroom: null };

function poolOf(scenario: PoolParityScenario): SubscriptionPoolConfig {
  return {
    strategy: scenario.strategy ?? 'expiring',
    accounts: scenario.accounts.map(entry => ({ id: entry.id, paused: entry.paused === true, limit: entry.limit ?? 1, weight: 1 })),
    ...(scenario.disconnected ? { disconnected: true } : {}),
  } as SubscriptionPoolConfig;
}

function harness(scenario: PoolParityScenario, overrides: Partial<HostPoolSchedulingPorts> = {}) {
  const now = Date.now();
  const state = { owner: 'owner-a' as string | null, pool: poolOf(scenario), reads: 0 };
  const byId = new Map(scenario.accounts.map(entry => [entry.id, entry]));
  let switchPending = scenario.switchOwnerDuringRead === true;
  const ports: HostPoolSchedulingPorts = {
    owner: () => state.owner,
    resolve: providerId => providerId === 'openai' || providerId === 'anthropic' ? { kind: providerId, providerId } : null,
    readPool: provider => provider === scenario.provider ? state.pool : null,
    accountsOf: (_provider, accounts) => [...accounts],
    ownerOf: provider => provider,
    async facts(provider, accountId, check): Promise<HostPoolAccountFacts | null> {
      state.reads++;
      if (switchPending) {
        switchPending = false;
        state.owner = 'owner-b';
      }
      await Promise.resolve();
      check();
      const entry = byId.get(accountId);
      if (!entry || entry.auth === 'unreadable') return null;
      if (entry.auth === 'signed-out') return { authenticated: false };
      return { authenticated: true, accountKey: poolParityIdentity(entry), usage: poolParityUsage(provider, entry, now),
        models: entry.models ?? POOL_PARITY_MODELS };
    },
    cooling: (_provider, accountId) => [byId.get(accountId) ? poolParityCooling(byId.get(accountId)!, now) : undefined],
    defaultBound: () => scenario.defaultUnbound !== true,
    legacyProviderId: () => undefined,
    legacyCanRun: () => true,
    held: () => false,
    holdGeneration: () => 0,
    binding: () => undefined,
    apiKeyMember: () => undefined,
    now: () => now,
    ...overrides,
  };
  return { state, ports, sources: createHostPoolSchedulingSources(ports) };
}

const openPair = POOL_PARITY_SCENARIOS.find(scenario => scenario.name === 'openai two open accounts')!;

for (const scenario of POOL_PARITY_SCENARIOS) {
  test(`model availability matches the Desktop golden: ${scenario.name}`, async () => {
    const { sources } = harness(scenario);
    assert.equal(await sources.readSubscriptionPoolModelAvailability(scenario.provider, scenario.model),
      POOL_PARITY_GOLDEN[scenario.name]!.availability);
  });
}

test('every shared scenario has a Desktop golden entry', () => {
  assert.deepEqual(Object.keys(POOL_PARITY_GOLDEN).sort(), POOL_PARITY_SCENARIOS.map(scenario => scenario.name).sort());
});

test('a signed-out or held owner reads nothing', async () => {
  const { state, sources } = harness(openPair);
  state.owner = null;
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  assert.equal(state.reads, 0);
});

test('an accounts-changed signal during the read discards the answer', async () => {
  let sources!: ReturnType<typeof harness>['sources'];
  const built = harness(openPair, {
    async facts(_provider, _accountId, check) {
      sources.invalidate();
      await Promise.resolve();
      check();
      return { authenticated: true, accountKey: 'a', usage: poolParityUsage('openai', { id: 'x' }, Date.now()), models: ['gpt-6'] };
    },
  });
  sources = built.sources;
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
});

test('an accounts-changed signal after the facts are read, while cooling is read, still discards the answer', async () => {
  const built = harness(openPair, {
    cooling: () => {
      built.sources.invalidate();
      return [];
    },
  });
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
});

test('a late answer from a reader that ignores check is still dropped after an account switch', async () => {
  const built = harness(openPair, {
    async facts(provider, accountId) {
      built.state.owner = 'owner-b';
      return { authenticated: true, accountKey: accountId, usage: poolParityUsage(provider, { id: accountId }, Date.now()), models: ['gpt-6'] };
    },
  });
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
});

test('the same owner returning after another account does not revive an answer read across the switch', async () => {
  let calls = 0;
  const built = harness(openPair, {
    async facts(provider, accountId, check) {
      if (calls++ === 0) {
        built.state.owner = 'owner-b';
        built.sources.invalidate();
        built.state.owner = 'owner-a';
      }
      check();
      return { authenticated: true, accountKey: accountId, usage: poolParityUsage(provider, { id: accountId }, Date.now()), models: ['gpt-6'] };
    },
  });
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), true);
});

test('unreadable pool, account facts or cooling records make the answer unknown, not unavailable', async () => {
  const unreadablePool = harness(openPair, { readPool: () => { throw new Error('settings unreadable'); } });
  assert.equal(await unreadablePool.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  const unreadableFacts = harness(openPair, { facts: async () => { throw new Error('credential read failed'); } });
  assert.equal(await unreadableFacts.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  const unreadableCooling = harness(openPair, { cooling: () => { throw new Error('cooling file unreadable'); } });
  assert.equal(await unreadableCooling.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  const unknownProvider = harness(openPair);
  assert.equal(await unknownProvider.sources.readSubscriptionPoolModelAvailability('custom-route', 'gpt-6'), null);
});

test('an owner or allocator port that throws makes both reads unknown instead of rejecting', async () => {
  const owner = harness(openPair, { owner: () => { throw new Error('session store unreadable'); } });
  assert.equal(await owner.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  assert.equal(await owner.sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  const allocator = harness(openPair, { allocator: () => { throw new Error('allocator closed'); } });
  assert.equal(await allocator.sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
});

test('accounts removed or added while facts are read follow the pool re-read afterwards', async () => {
  const removed = harness(openPair, {});
  const removeFacts = removed.ports.facts;
  removed.ports.facts = async (...args) => {
    removed.state.pool = { ...removed.state.pool, accounts: removed.state.pool.accounts.slice(0, 1) };
    return removeFacts(...args);
  };
  const removedSources = createHostPoolSchedulingSources(removed.ports);
  assert.equal(await removedSources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), false);

  const added = harness(POOL_PARITY_SCENARIOS.find(scenario => scenario.name === 'openai model cooling and a signed-out sibling')!);
  const addFacts = added.ports.facts;
  added.ports.facts = async (...args) => {
    added.state.pool = { ...added.state.pool, accounts: [...added.state.pool.accounts, { id: 'late', paused: false, limit: 1, weight: 1 }] };
    return addFacts(...args);
  };
  const addedSources = createHostPoolSchedulingSources(added.ports);
  assert.equal(await addedSources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), false);
});

test('a signing-in account is not offered, while its open sibling still is', async () => {
  const signing = (accountId: string) => harness(openPair, {
    async facts(provider, id) {
      return { authenticated: true, signingIn: id === accountId, accountKey: id,
        usage: poolParityUsage(provider, { id }, Date.now()), models: ['gpt-6'] };
    },
  });
  assert.equal(await signing('default').sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), true);
  const both = harness(openPair, {
    async facts(provider, id) {
      return { authenticated: true, signingIn: true, accountKey: id, usage: poolParityUsage(provider, { id }, Date.now()), models: ['gpt-6'] };
    },
  });
  assert.equal(await both.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), false);
});

test('in-memory cooling from the allocator counts the same as persisted cooling', async () => {
  const now = Date.now();
  const built = harness(POOL_PARITY_SCENARIOS.find(scenario => scenario.name === 'openai cooling for another model only')!, {
    cooling: (_provider, accountId) => accountId === 'default' ? [undefined, { 'model:gpt-6': now + 60_000 }] : [undefined],
    now: () => now,
  });
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), false);
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'model-b'), true);
});

test('an imported account is only offered where its old connection allows the model', async () => {
  const calls: unknown[] = [];
  const built = harness(POOL_PARITY_SCENARIOS.find(scenario => scenario.name === 'openai model cooling and a signed-out sibling')!, {
    cooling: () => [undefined],
    legacyProviderId: accountId => accountId === 'default' ? 'openai-old' : undefined,
    legacyCanRun: (imported, model, access) => { calls.push([imported, model, access]); return !access.remote; },
  });
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6', { remote: true }), false);
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6', { ownComputer: true }), true);
  assert.deepEqual(calls, [
    ['openai-old', 'gpt-6', { remote: true, ownComputer: false, newRoute: true }],
    ['openai-old', 'gpt-6', { remote: false, ownComputer: true, newRoute: true }],
  ]);
});

test('scheduling is unknown until the Host has an account allocator', async () => {
  const { sources } = harness(openPair);
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  const empty = harness(openPair, { allocator: () => null });
  assert.equal(await empty.sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
});

test('scheduling passes the allocator dry run through only while the owner and accounts are unchanged', async () => {
  const seen: unknown[] = [];
  let next: () => Promise<unknown> = async () => SUMMARY;
  const built = harness(openPair, {
    allocator: () => ({ readSubscriptionPoolScheduling: async (...args) => { seen.push(args); return next() as never; } }),
  });
  const { sources, state } = built;
  assert.deepEqual(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6', { reservePercent: 10 }), SUMMARY);
  assert.deepEqual(seen, [['openai', 'gpt-6', { reservePercent: 10 }]]);
  next = async () => { state.owner = 'owner-b'; return SUMMARY; };
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  state.owner = 'owner-a';
  next = async () => { sources.invalidate(); return SUMMARY; };
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  next = async () => { throw new Error('[UNSUPPORTED_CAPABILITY] Mixed pool account cannot be proved'); };
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  next = async () => ({ version: 2, accounts: 1 });
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  next = async () => null;
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  state.owner = null;
  next = async () => SUMMARY;
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  assert.equal(seen.length, 6);
});

test('closing the sources ends both reads, including one already in flight', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const built = harness(openPair, {
    async facts(provider, accountId, check) {
      await gate;
      check();
      return { authenticated: true, accountKey: accountId, usage: poolParityUsage(provider, { id: accountId }, Date.now()), models: ['gpt-6'] };
    },
    allocator: () => ({ readSubscriptionPoolScheduling: async () => { await gate; return SUMMARY; } }),
  });
  const availability = built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6');
  const scheduling = built.sources.readSubscriptionPoolScheduling('openai', 'gpt-6');
  built.sources.close();
  release();
  assert.equal(await availability, null);
  assert.equal(await scheduling, null);
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
});

test('stale usage reads as no quota, the same way Desktop reads it', async () => {
  const now = Date.now();
  const stale = now - 7 * 24 * 60 * 60_000;
  const built = harness(openPair, {
    async facts(provider, accountId) {
      return { authenticated: true, accountKey: accountId, usage: poolParityUsage(provider, { id: accountId }, stale), models: ['gpt-6'] };
    },
    now: () => now,
  });
  assert.equal(await built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), false);
});

test('a legacy numeric cooldown is capped once, so accounts come back two minutes later as on Desktop', async () => {
  const start = Date.now();
  let clock = start;
  let raw = start + 60 * 60_000;
  const built = harness(openPair, { cooling: () => [raw], now: () => clock });
  const read = () => built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6');
  assert.equal(await read(), false);
  clock = start + 60_000;
  assert.equal(await read(), false);
  clock = start + 2 * 60_000 + 1;
  assert.equal(await read(), true);
  raw = start + 90 * 60_000;
  assert.equal(await read(), false);
});

test('another owner reading the same legacy cooldown caps it from its own first read', async () => {
  const start = Date.now();
  let clock = start;
  const built = harness(openPair, { cooling: () => [start + 60 * 60_000], now: () => clock });
  const read = () => built.sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6');
  assert.equal(await read(), false);
  clock = start + 3 * 60_000;
  assert.equal(await read(), true);
  built.state.owner = 'owner-b';
  assert.equal(await read(), false);
  built.state.owner = 'owner-a';
  assert.equal(await read(), false);
});
