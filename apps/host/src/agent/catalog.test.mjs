import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { catalogActivity, catalogDefaults } from '../../../desktop/src/main/model-groups/catalogActivity.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { buildAiModelGroupDiscovery } from '../../../desktop/src/main/model-groups/aiDiscovery.ts';
import { catalogPoolAccounts, catalogQuota, catalogStandaloneAccount, findLocalCatalogSubscription } from '../../../desktop/src/main/model-groups/catalogQuota.ts';
import { claudeSource, codexSource, copilotSource, stepFunPlanSource, subscriptionPoolRoutingAccounts, codexPoolPayload } from '../../../desktop/src/main/menubar/collect.ts';
import { projectProviderInfo } from '../../../desktop/src/main/cindy-brain/providerInfoSlot.ts';
import { parseProviderShareInsights } from '../../../desktop/src/shared/providerShareInsights.ts';
import { configureOwnerContext } from '../../../desktop/src/main/ownerContext.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { clearModelVisibilityMirror, setModelVisibilityMirror } from '../../../desktop/src/main/maker-host/model-visibility-mirror.ts';
import { hostCatalogContext } from './catalog.ts';
import { pluginEngineHostRoutedProviderId } from '../../../desktop/src/shared/pluginEngines.ts';
import { describeModelCatalog, safeProviderId } from '../../../desktop/src/main/model-groups/modelCatalog.ts';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const now = Date.UTC(2026, 0, 1);
const candidate = (model, index) => ({ agentKind: 'codex', providerId: 'p' + index, model });
const neon = [1, 2, 3].map(i => candidate('Neon', i));
const config = { routes: [
  { id: 'fixed', name: 'Neon', parent: { id: 'parent', name: 'Cloud', model: 'Neon' }, strategy: 'order', candidates: neon },
  { id: 'mixed', name: 'Team', strategy: 'expiring', candidates: [
    ...[6, 7, 8].map(i => candidate('Astra', i)), ...neon.map(c => ({ ...c, tier: 'secondary' })),
    ...[1, 2, 3, 4, 5].map(i => ({ ...candidate('Opus', i), tier: 'fallback' })),
  ] },
] };
const providers = Array.from({ length: 8 }, (_, i) => ({
  id: 'p' + (i + 1), name: 'Source', connected: true, auth: { method: 'oauth' },
  models: { codex: ['Neon', 'Astra', 'Opus'].map(id => ({ id, name: id })) },
}));
const window = (minutes, usedPercent, models) => ({ kind: minutes === 300 ? 'session' : 'week',
  models, windowMinutes: minutes, usedPercent, resetsAtMs: now + minutes * 60000 });
const cache = { now, accounts: s => (s.model === 'Astra' ? ['private-a', 'private-b'] : ['private-a']).map((id, i) => ({
  id, updated: now, state: 'ready', windows: [window(300, i ? 80 : 10, ['Astra', 'Neon']), window(10080, 65), window(300, 77, ['Opus'])],
})) };
const context = { providers, config, pluginEngines: [], defaults: { model_group: 'mixed' },
  quota: catalogQuota(providers, cache), activity: { reason: 'no_samples' } };
const catalog = { ok: true, ...buildAiModelGroupDiscovery(config, context),
  codex: ['Neon', 'Astra'].map((id, i) => ({ id, label: id, providers: [providers[i ? 5 : 0]] })),
  pi: [{ id: 'Neon', label: 'Neon', providers: [providers[0]] }] };

test('ordinary task reads the compact model catalog over the helper transport and retains the legacy response', async () => {
  const server = createXdtHelperMcpServer({ resolveSurface: async () => 'default',
    listAvailableModels: async params => {
      assert.equal(params.callerSessionId, 'ordinary');
      return params.overview ? { ok: true, overview: describeModelCatalog(params, catalog, context) } : catalog;
    } }, { sessionId: 'ordinary', agentKind: 'pi', workingDir: '/repo' });
  const client = new Client({ name: 'catalog-query', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(a), server.connect(b)]);
    const read = async args => JSON.parse((await client.callTool({ name: 'call_tool',
      arguments: { name: 'list_available_models', args } })).content[0].text);
    const legacy = await read({});
    assert.equal(legacy.codex.length, 2);
    assert.equal(legacy.custom_routes[0].sources, 11);
    assert.equal(legacy.pools, undefined);
    const result = await read({ query: 'neon', scenario: 'project' });
    assert.deepEqual(result.choices.map(c => c.kind), ['merged_provider', 'custom', 'direct', 'direct']);
    assert.equal(result.choices[0].match, 'fixed_model');
    assert.deepEqual(result.choices[1].select, { device: 'local', model_group: 'mixed' });
    assert.equal(result.choices[1].combinations, 11);
    assert.equal(result.choices[1].unique_sources, 8);
    assert.equal(result.choices[1].members[3].tier, 'secondary');
    assert.deepEqual(result.members[result.choices[2].member].pools, result.members[result.choices[3].member].pools);
    assert.doesNotMatch(JSON.stringify(result), /private-|selection_guidance/);
    const astra = await read({ query: 'ASTRA' });
    const refs = astra.members[astra.choices[1].member].pools;
    assert.deepEqual(refs.map(id => astra.pools[id].remaining), [90, 35, 20, 35]);
    assert.equal(new Set(refs.map(id => astra.pools[id].account_ref)).size, 2);
    assert.equal((await read({ query: 'missing' })).total, 0);
  } finally { await client.close(); await server.close(); }
});

test('quota scopes reject expired readings, foreign models, disabled share insights and wrong devices', () => {
  const s = { provider: 'acp-plugin:antigravity', agent: 'acp', model: 'Neon', label: 'Neon', device: 'local' };
  const read = catalogQuota([], { now, accounts: () => [{ id: 'secret', state: 'ready', updated: now,
    windows: [window(300, 1, ['Opus']), { ...window(300, 34, ['Neon']), resetsAtMs: now - 1 }] }],
    received: () => ({ sourceName: 'Shared', insights: { capabilities: { quota: false }, status: { quota: 'disabled' }, quota: { accounts: [{}] } } }) });
  assert.deepEqual([...read(s).pools.values()].map(p => [p.status, p.remaining]), [['expired', null]]);
  assert.equal(read({ ...s, device: 'share:external' }).pools.size, 0);
  assert.equal(read({ ...s, device: 'remote' }).reason, 'remote_incomplete');
  assert.equal(read({ ...s, account: 'other' }).pools.size, 0);
  const remote = describeModelCatalog({ executionDeviceId: 'remote', overview: { query: 'neon', offset: 0 } }, catalog);
  assert.deepEqual(remote.pools, {});
  assert.equal(remote.choices.find(row => row.kind === 'direct').select.provider_id, undefined);
});

test('separates server quota, daily guidance, personal money and missing balance', () => {
  const view = [{ id: 'xd', auth: { method: 'managed' } }];
  const s = { provider: 'xd', device: 'local' };
  const read = extra => catalogQuota(view, { ...cache, ...extra })(s);
  assert.equal(read({}).reason, 'balance_unavailable');
  const enterprise = read({ enterprise: { maxBudget: 100, spend: 40, todaySpend: 3, dailyLimitEnabled: true,
    fetchedAt: now, currency: 'CNY' } });
  assert.deepEqual([...enterprise.pools.values()].map(p => [p.period, p.remaining]), [['month', 60], ['day', null]]);
  const wallet = read({ wallet: { currency: 'USD', available: 38, observedAtMs: now, promoExpiry: { expiresAtMs: now + 1 } } });
  assert.equal([...wallet.pools.values()][0].reset_at, null);
  assert.doesNotMatch(JSON.stringify([...wallet.pools.values()]), /token/i);
});

test('only local enterprise sources can expose confirmed unlimited usage or invalidation', () => {
  const gateway = { id: 'xd', connected: true, auth: { method: 'managed' } };
  const source = { provider: 'xd', device: 'local' };
  const wallet = { currency: 'USD', available: 12, observedAtMs: now };
  const read = (quotaState, provider = gateway) =>
    catalogQuota([provider], { ...cache, wallet, enterprise: { quotaState } });
  const unlimited = read('unlimited')(source);
  assert.equal(unlimited.origin, 'enterprise');
  assert.equal(unlimited.billing, 'enterprise_budget');
  assert.deepEqual([...unlimited.pools.values()].map(row => [row.basis, row.unlimited, row.remaining, row.updated_at]),
    [['server', true, undefined, null]]);
  const invalidated = read('invalidated')(source);
  assert.equal(invalidated.reason, 'quota_invalidated');
  assert.equal(invalidated.pools.size, 0);
  for (const device of ['remote', 'share:peer']) assert.equal(read('unlimited')({ ...source, device }).pools.size, 0);
  assert.notEqual(read('unlimited', { ...gateway, source: 'user' })(source).origin, 'enterprise');
});

test('StepFun projects each bucket once with its own balance, reset and expiry', () => {
  const provider = { id: 'stepfun-plan-cn', name: 'Step Plan', connected: true, auth: { method: 'apiKey' } };
  const reset = now + 60_000;
  const expiry = reset + 60_000;
  const buckets = [
    { total: '100', remaining: '0', usedPercent: 100, resetsAt: reset, expiresAt: expiry },
    { total: '500', remaining: '400', usedPercent: 20, resetsAt: reset, expiresAt: expiry },
    { total: '9007199254740999', remaining: '4503599627370499', usedPercent: 50, resetsAt: null, expiresAt: expiry },
  ];
  const snapshot = { status: 'ready', stale: false, snapshot: { kind: 'stepfun-plan-quota', fetchedAt: now, buckets } };
  const source = { provider: provider.id, device: 'local', agent: 'pi', model: 'step' };
  const rows = stepFunPlanSource(provider, snapshot, now);
  const info = projectProviderInfo({ providerId: provider.id },
    { source: rows, connected: true, topology: 'local', accessKind: 'api', billingMode: 'quota' }, new Date(now).toISOString());
  assert.deepEqual(info.quota, { status: 'available', updatedAt: now, windows: [], balances: [
    { currency: 'credits', remaining: 0, total: 100, resetsAt: reset },
    { currency: 'credits', remaining: 400, total: 500, resetsAt: reset },
  ] });
  const query = (at, location, subscription) => catalogQuota([provider], { now: at,
    accounts: () => null, subscription: () => subscription,
    remote: () => [catalogStandaloneAccount(subscription, source.model, at)],
  })({ ...source, device: location }).pools;
  const values = pools => [...pools.values()].map(fact => [fact.unit, fact.remaining, fact.limit, fact.reset_at, fact.expires_at, fact.status]);
  for (const device of ['local', 'remote']) {
    const current = query(now, device, rows);
    assert.deepEqual(values(current), [
      ['credits', 0, 100, reset, expiry, 'cached'],
      ['credits', 400, 500, reset, expiry, 'cached'],
      ['percent', 50, 100, null, expiry, 'cached'],
    ]);
    assert.equal(new Set([...current.values()].map(fact => fact.account_ref)).size, 1);
    assert.deepEqual(values(query(reset + 1, device, rows)).map(row => [row[1], row[5]]),
      [[null, 'expired'], [null, 'expired'], [50, 'cached']]);
    const updated = stepFunPlanSource(provider, { ...snapshot, snapshot: { ...snapshot.snapshot,
      buckets: [buckets[0], { ...buckets[1], remaining: '350', usedPercent: 30 }, buckets[2]],
    } }, now);
    assert.deepEqual([...query(now, device, updated).keys()], [...current.keys()]);
    const afterReset = stepFunPlanSource(provider, snapshot, reset + 1);
    assert.deepEqual([...query(reset + 1, device, afterReset).keys()], [[...current.keys()][2]]);
  }
});

test('host-routed ACP identifiers stay selectable while unvalidated values remain hidden', () => {
  const valid = pluginEngineHostRoutedProviderId('_root__grok-acp:grok', 'xai');
  const invalid = ['person@example.com', 'acp-plugin:_root__grok-acp:grok@user@example.com',
    'acp-plugin:_root__grok-acp:grok@https://example.com', 'acp-plugin:missing-harness@xai'];
  const pluginEngines = [valid, ...invalid].map(providerId => ({ providerId, name: 'Grok', available: true,
    models: [{ id: 'grok', label: 'Grok' }] }));
  const result = describeModelCatalog({ overview: { query: 'grok', offset: 0 } }, { ok: true, pluginEngines });
  assert.equal(result.choices[0].select.provider_id, valid);
  assert.deepEqual(result.choices.slice(1).map(choice => choice.select.provider_id), invalid.map(() => undefined));
  assert.deepEqual(Object.values(result.sources).map(source => source.provider_id).filter(Boolean), [valid]);
  for (const id of invalid) assert.equal(safeProviderId(id), undefined);
});

test('native usage fallback reads only the current local default account through the host adapter', () => {
  const views = ['openai', 'anthropic'].map(id => ({ id, connected: true, auth: { method: 'oauth' } }));
  const calls = [];
  const resetsAt = (now + 18_000_000) / 1000;
  const read = catalogQuota(views, { now, accounts: () => null, nativeUsage: {
    codex(id) {
      calls.push(id);
      return { primary: { usedPercent: 30, resetsAt, windowMinutes: 300 }, updatedAt: now };
    },
    claude() {
      calls.push('anthropic');
      return { fiveHour: { utilization: 20, resetsAt }, updatedAt: now };
    },
  } });
  const source = { provider: 'openai', device: 'local', agent: 'codex', model: 'Astra', label: 'Astra' };
  assert.equal(read({ ...source, device: 'other' }).reason, 'remote_incomplete');
  assert.equal(read({ ...source, device: 'share:other' }).pools.size, 0);
  assert.equal(read({ ...source, account: 'alternate' }).reason, 'account_unavailable');
  assert.deepEqual(calls, []);
  assert.deepEqual([...read(source).pools.values()].map(p => p.remaining), [70]);
  assert.deepEqual([...read({ ...source, provider: 'anthropic', agent: 'claude-code' }).pools.values()].map(p => p.remaining), [80]);
  assert.deepEqual(calls, ['openai', 'anthropic']);
});

test('remote quota preserves balances and windows only for eligible accounts', () => {
  const pos = { provider: 'acp-plugin:fixture', device: 'remote', agent: 'acp', model: 'Neon', label: 'Neon' };
  const balances = [{ currency: 'USD', amount: 8 }];
  const windows = [window(300, 80)];
  const account = { id: 'ready', status: 'ready', paused: false, windows, balances };
  const pool = { deviceId: pos.device, providerId: pos.provider, accounts: [
    account,
    { ...account, id: 'balance-only', status: 'limited', windows: [], balances: [{ currency: 'CNY', amount: 13 }] },
    { ...account, id: 'paused', paused: true },
    { ...account, id: 'signed-out', status: 'signed-out' },
    { ...account, id: 'other-model', routingModelIds: ['Opus'] },
  ] };
  const read = catalogQuota([], { now, accounts: () => null, remote: source => catalogPoolAccounts(pool, source.model, now) });
  const facts = [...read(pos).pools.values()];
  assert.deepEqual(facts.map(entry => [entry.state, entry.unit, entry.remaining]), [
    ['ready', 'percent', 20], ['ready', 'USD', 8], ['limited', 'CNY', 13],
    ['paused', undefined, undefined], ['signed-out', undefined, undefined],
  ]);
  assert.equal(facts[0].account_ref, facts[1].account_ref);
  assert.equal(facts[0].reset_at, now + 18_000_000);
});

test('remote Codex pool and standalone snapshots use the matching model window even when exhausted or expired', () => {
  const genericReset = now + 18_000_000;
  const sparkReset = now + 604_800_000;
  const sparkModel = 'gpt-5.3-codex-spark';
  const view = { id: 'openai', source: 'builtin', auth: { method: 'oauth' } };
  const usage = { codex: { buckets: {
    codex: { updatedAt: now, primary: { usedPercent: 10, resetsAt: genericReset / 1000, windowMinutes: 300 } },
    spark: { limitName: sparkModel, updatedAt: now - 1000,
      secondary: { usedPercent: 100, resetsAt: sparkReset / 1000, windowMinutes: 10080 } },
  } } };
  const account = { id: 'plan', paused: false, status: 'ready', usage };
  const input = { providerId: view.id, kind: 'openai', accounts: [account, { ...account, id: 'paused', paused: true }] };
  const remotePool = at => ({ providerId: view.id, deviceId: 'remote', accounts: subscriptionPoolRoutingAccounts(view, input, at) });
  const read = (at, remote) => catalogQuota([], { now: at, accounts: () => null, remote });
  const source = { device: 'remote', provider: view.id, agent: 'codex', model: sparkModel, label: 'Spark', account: 'plan' };
  const getWindow = (quota, selected) => [...quota(selected).pools.values()][0];
  const fromPool = read(now, selected => catalogPoolAccounts(remotePool(now), selected.model, now));
  const scoped = getWindow(fromPool, source);
  assert.deepEqual([scoped.remaining, scoped.reset_at, scoped.updated_at], [0, sparkReset, now - 1000]);
  const generic = getWindow(fromPool, { ...source, model: 'gpt-6.3-astra' });
  assert.deepEqual([generic.remaining, generic.reset_at], [90, genericReset]);
  assert.equal(scoped.account_ref, generic.account_ref);
  assert.equal(getWindow(fromPool, { ...source, account: 'paused' }).remaining, undefined);
  const single = codexSource(view, codexPoolPayload(usage.codex), now);
  const standalone = read(now, selected => [catalogStandaloneAccount(single, selected.model, now)]);
  assert.equal(getWindow(standalone, { ...source, account: undefined }).remaining, 0);
  const expiredAt = now + 19_000_000;
  const expiredUsage = { codex: { buckets: { ...usage.codex.buckets,
    spark: { ...usage.codex.buckets.spark, secondary: { ...usage.codex.buckets.spark.secondary, resetsAt: genericReset / 1000 } },
  } } };
  const freshGeneric = expiredUsage.codex.buckets.codex;
  expiredUsage.codex.buckets.codex = { ...freshGeneric, primary: { ...freshGeneric.primary, resetsAt: sparkReset / 1000 } };
  const expiredPool = { ...input, accounts: [{ ...account, usage: expiredUsage }] };
  const expired = read(expiredAt, selected => catalogPoolAccounts({
    accounts: subscriptionPoolRoutingAccounts(view, expiredPool, expiredAt),
  }, selected.model, expiredAt));
  assert.equal(getWindow(expired, source).reason, 'no_applicable_window');
  assert.equal(getWindow(expired, { ...source, model: 'gpt-6.3-astra' }).remaining, 90);
});

test('sharing gates provider account readings independently of the authorized member budget', () => {
  for (const status of ['disabled', 'unavailable']) {
    const insights = parseProviderShareInsights({
      version: 1, capabilities: { quota: status !== 'disabled', usage: false }, status: { quota: status, usage: 'disabled' },
      quota: null, usage: null,
      memberBudget: { state: 'recorded', enabled: true, windowStart: '2026-01-01', windowEnd: '2026-01-07',
        nextWindowAt: now + 604_800_000, totalTokens: 100, recommendedModel: null,
        rules: [{ id: 'private', models: ['Neon'], tokens: 20, usedPercent: 20, limitPercent: 30, wouldBlock: false, blocked: false }],
      },
    });
    assert.ok(insights);
    const quota = catalogQuota([], { now, accounts: () => null, received: () => ({ insights, sourceName: 'Shared provider' }) });
    const source = { provider: 'provider', device: 'share:peer', model: 'Neon' };
    const result = quota(source);
    assert.equal(result.reason, status);
    assert.deepEqual([...result.pools.values()].map(p => [p.unit, p.used, p.limit, p.next_window_at]),
      [['percent_of_member_tokens', 20, 30, now + 604_800_000]]);
    assert.equal(quota({ ...source, model: 'Opus' }).pools.size, 0);
  }
});

test('local display-only plans retain cached quota without using a shared, pooled or remote row', () => {
  const source = { provider: 'coding', device: 'local', agent: 'pi', model: 'qwen3', label: 'Qwen3' };
  const provider = { id: source.provider, connected: true, auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://coding.dashscope.aliyuncs.com/v1', catalogPresetId: 'aliyun-bailian-coding' } } };
  const plan = { kind: 'subscription', family: 'bailian-coding', providerId: source.provider, routingAgent: source.agent,
    credits: null, prepaidUsd: null, updatedAtMs: now, windows: [window(10080, 70)] };
  const display = [
    { ...plan, shared: { label: 'shared' } }, { ...plan, device: { id: 'remote' } },
    { ...plan, pooled: true }, { ...plan, providerId: 'other' }, { ...plan, routingAgent: 'codex' },
    { ...plan, lastSeenAtMs: now - 1000 }, plan,
  ];
  const unrelatedRouting = [{ ...plan, routingAgent: 'claude-code' }];
  assert.equal(findLocalCatalogSubscription(source, unrelatedRouting, display, provider), plan);
  const routingPlan = { ...plan, windows: [window(10080, 40)] };
  assert.equal(findLocalCatalogSubscription(source, [routingPlan], display, provider), routingPlan);
  assert.equal(findLocalCatalogSubscription(source, unrelatedRouting, display.slice(0, -1), provider), undefined);
  const read = catalogQuota([provider],
    { now, accounts: () => null, subscription: (s, view) => findLocalCatalogSubscription(s, unrelatedRouting, display, view) });
  const result = read(source);
  assert.equal(result.billing, 'subscription');
  assert.deepEqual([...result.pools.values()].map(p => [p.remaining, p.unit, p.reset_at, p.status]),
    [[30, 'percent', now + 604_800_000, 'cached']]);
});

test('display-only quota applies only to runtimes on the matching plan endpoint', () => {
  for (const [family, route] of [
    ['qianfan-personal', { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal' }],
    ['bailian-personal', { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn' }],
    ['bailian-coding', { upstream: 'https://coding.dashscope.aliyuncs.com/v1', catalogPresetId: 'aliyun-bailian-coding' }],
  ]) {
    const provider = { id: 'mixed', connected: true, auth: { method: 'apiKey' },
      routing: { pi: route, codex: { upstream: 'https://example.test/v1' }, 'claude-code': { ...route, disabled: true } } };
    const display = [{ kind: 'subscription', providerId: provider.id, family, windows: [window(10080, 70)],
      credits: null, prepaidUsd: null, updatedAtMs: now }];
    const query = catalogQuota([provider], { now, accounts: () => null,
      subscription: (source, view) => findLocalCatalogSubscription(source, [], display, view) });
    for (const agent of ['codex', 'claude-code', 'pi']) {
      const result = query({ device: 'local', provider: provider.id, model: 'One', agent });
      assert.equal(result.billing, agent === 'pi' ? 'subscription' : 'metered_possible');
      assert.equal(result.pools.size, agent === 'pi' ? 1 : 0);
    }
  }
});

test('standalone quota projects credits, windows and balances the same way locally and remotely', () => {
  const source = { provider: 'openai', agent: 'codex', model: 'Astra', label: 'Astra' };
  const plan = { family: 'codex', updatedAtMs: now, credits: 27, prepaidUsd: 6,
    windows: [window(300, 90)], balances: [{ currency: 'CNY', amount: 8 }] };
  for (const entry of [plan, { ...plan, windows: [], prepaidUsd: null, balances: [] },
    { ...plan, credits: 0 }, { ...plan, credits: null, creditsUnlimited: true }]) {
    const read = catalogQuota([], { now, accounts: () => null, subscription: () => entry,
      remote: s => [catalogStandaloneAccount(entry, s.model, now)] });
    const local = [...read({ ...source, device: 'local' }).pools.values()];
    const remote = [...read({ ...source, device: 'peer' }).pools.values()];
    assert.deepEqual(remote.map(({ account_ref, ...value }) => value), local.map(({ account_ref, ...value }) => value));
    const credits = remote.find(fact => fact.unit === 'credits');
    assert.equal(credits.remaining, entry.creditsUnlimited ? undefined : entry.credits);
    assert.equal(credits.unlimited, entry.creditsUnlimited);
    assert.equal(remote.some(fact => fact.reason === 'no_applicable_window'), false);
  }
});

test('Codex credits retain known values across local usage, remote pool snapshots and standalone subscriptions', () => {
  const provider = { id: 'openai', source: 'builtin', auth: { method: 'oauth' }, routing: {} };
  const source = { provider: provider.id, agent: 'codex', model: 'Astra', label: 'Astra' };
  const cases = [
    [{ hasCredits: true, unlimited: false, balance: '27' }, { unit: 'credits', remaining: 27 }],
    [{ hasCredits: false, unlimited: false, balance: null }, { unit: 'credits', remaining: 0 }],
    [{ hasCredits: true, unlimited: true, balance: null }, { unit: 'credits', unlimited: true }],
    [{ hasCredits: true, unlimited: false, balance: ' ' }, null],
    [null, null],
  ];
  for (const [credits, expected] of cases) {
    const codex = { credits, buckets: { codex: { updatedAt: now, primary: {
      usedPercent: 10, resetsAt: (now + 18_000_000) / 1000, windowMinutes: 300,
    } } } };
    const account = { id: 'plan', paused: false, status: 'ready', usage: { codex } };
    const configured = { providerId: provider.id, kind: 'openai', accounts: [
      account, { ...account, id: 'paused', paused: true }, { ...account, id: 'api-key', apiKey: {} },
    ] };
    const pool = { ...configured, accounts: subscriptionPoolRoutingAccounts(provider, configured, now) };
    const read = catalogQuota([], { now, accounts: () => [{ id: account.id, state: 'ready', usage: account.usage }],
      remote: s => catalogPoolAccounts(pool, s.model, now) });
    const standalone = catalogQuota([], { now, accounts: () => null,
      remote: s => [catalogStandaloneAccount(codexSource(provider, codexPoolPayload(codex), now), s.model, now)] });
    const result = quota => [...quota.pools.values()].map(({ unit, remaining, unlimited }) => ({
      unit, ...(remaining !== undefined ? { remaining } : {}), ...(unlimited !== undefined ? { unlimited } : {}),
    }));
    const query = { ...source, device: 'remote', account: 'plan' };
    const expectedFacts = [{ unit: 'percent', remaining: 90 }, ...(expected ? [expected] : [])];
    assert.deepEqual(result(read(query)), expectedFacts);
    assert.deepEqual(result(read({ ...query, device: 'local' })), expectedFacts);
    assert.deepEqual(result(standalone({ ...query, account: undefined })), expectedFacts);
    for (const account of ['paused', 'api-key']) {
      assert.equal(result(read({ ...query, account })).some(fact => fact.unit === 'credits'), false);
    }
  }
});

test('unlimited plan quota survives without numeric windows, balances or Codex credits', () => {
  const provider = { id: 'copilot', source: 'user', auth: { method: 'oauth' }, routing: {} };
  const reading = copilotSource(provider, { status: 'ready', stale: false, snapshot: {
    kind: 'copilot-quota', plan: 'individual', unit: null, state: 'unlimited', hasQuota: true,
    used: null, remaining: null, percentRemaining: null, resetsAt: null, fetchedAt: now,
  } }, now);
  const read = catalogQuota([], { now, accounts: () => null, subscription: () => reading,
    remote: s => [catalogStandaloneAccount(reading, s.model, now)],
    received: () => ({ sourceName: 'Copilot', insights: { capabilities: { quota: true }, status: { quota: 'ready' },
      quota: { accounts: [{ state: 'unlimited', updatedAt: now }] } } }),
  });
  for (const device of ['local', 'remote', 'share:peer']) {
    const result = read({ device, provider: provider.id, agent: 'pi', model: 'One' });
    assert.equal(result.reason, undefined);
    assert.deepEqual([...result.pools.values()].map(p => [p.unlimited, p.remaining, p.unit]), [[true, undefined, undefined]]);
  }
});

test('pool billing and quota use the same selected account on local and remote devices', () => {
  const accounts = [
    { id: 'plan', state: 'ready', updated: now, windows: [window(300, 25)] },
    { id: 'metered', state: 'ready', payg: true },
  ];
  const quota = catalogQuota([], { now, accounts: () => accounts, remote: () => accounts });
  for (const device of ['local', 'remote']) {
    const source = { device, provider: 'openai', agent: 'codex', model: 'Astra', label: 'Astra' };
    const pinned = quota({ ...source, account: 'plan' });
    assert.equal(pinned.billing, 'subscription');
    assert.deepEqual([...pinned.pools.values()].map(p => p.remaining), [75]);
    assert.equal(quota({ ...source, account: 'metered' }).billing, 'metered_possible');
    assert.equal(quota(source).billing, 'metered_possible');
    const missing = quota({ ...source, account: 'missing' });
    assert.equal(missing.billing, 'unknown');
    assert.equal(missing.reason, 'account_unavailable');
    assert.equal(missing.pools.size, 0);
  }
});

test('members on one source retain their own billing across runtimes', () => {
  const model = { id: 'Neon', label: 'Neon', providers: [providers[0]] };
  const quota = s => ({ ...context.quota(s), billing: s.agent === 'codex' ? 'metered_possible' : 'subscription' });
  const result = describeModelCatalog({ overview: { query: 'neon', offset: 0 } },
    { ok: true, codex: [model], pi: [model] }, { ...context, quota });
  const members = result.choices.map(choice => result.members[choice.member]);
  assert.deepEqual(members.map(member => member.billing), ['metered_possible', 'subscription']);
  assert.equal(members[0].source, members[1].source);
  assert.equal(result.sources[members[0].source].billing, undefined);
});

test('Claude overage blocks the account independently of numeric windows until the authoritative reset', () => {
  const provider = { id: 'anthropic', auth: { method: 'oauth' }, routing: {} };
  const reset = now + 18_000_000;
  const claude = { updatedAt: now, usingOverage: true, representativeClaim: 'five_hour',
    fiveHour: { utilization: 92, resetsAt: reset / 1000 } };
  const pool = { providerId: provider.id, kind: 'anthropic', accounts: [{ id: 'default', paused: false, status: 'ready', usage: { claude } }] };
  const source = { provider: provider.id, agent: 'claude-code', model: 'claude-sonnet', label: 'Sonnet' };
  const cached = claudeSource(provider, claude, now);
  const accounts = subscriptionPoolRoutingAccounts(provider, pool, now);
  const read = (at, standalone = false) => catalogQuota([], { now: at,
    accounts: () => standalone ? null : [{ id: 'default', state: 'ready', usage: { claude } }],
    remote: s => standalone ? [catalogStandaloneAccount(cached, s.model, at)] : catalogPoolAccounts({ accounts }, s.model, at),
    subscription: () => cached });
  for (const [device, standalone] of [['local', false], ['remote', false], ['local', true], ['remote', true]]) {
    const choice = { ...source, device };
    const facts = [...read(now, standalone)(choice).pools.values()];
    assert.equal(facts.find(fact => fact.blocked)?.reset_at, reset);
    assert.equal(facts.find(fact => fact.unit === 'percent')?.remaining, 8);
    assert.equal([...read(reset + 1, standalone)(choice).pools.values()].some(fact => fact.blocked), false);
  }
});

test('Claude scoped blockers retain their target across choices and reuse the global account blocker', () => {
  const provider = { id: 'anthropic', auth: { method: 'oauth' },
    models: { 'claude-code': [] }, routing: {} };
  const sonnet = 'claude-sonnet-4-6';
  const sonnetAlias = 'claude-sonnet-4-6[1m]';
  const opus = 'claude-opus-4-8';
  const haiku = 'claude-haiku-4-5';
  const sonnetReset = now + 3_600_000;
  const opusReset = now + 86_400_000;
  const scoped = [
    { modelDisplayName: 'Sonnet', utilization: 100, resetsAt: sonnetReset / 1000 },
    { modelDisplayName: 'Opus', utilization: 100, resetsAt: opusReset / 1000 },
  ];
  const report = ({ at = now, reverse = false, globalReset } = {}) => {
    const claude = { updatedAt: now, scoped, fiveHour: globalReset
      ? { utilization: 100, resetsAt: globalReset / 1000 } : { utilization: 50 } };
    const quota = catalogQuota([provider], { now: at,
      accounts: () => [{ id: 'default', state: 'ready', usage: { claude } }],
    });
    const models = [sonnet, sonnetAlias, opus, haiku];
    const result = describeModelCatalog({ overview: { query: 'claude', offset: 0 } }, { ok: true,
      claude_code: (reverse ? [...models].reverse() : models).map(id => ({ id, label: id, providers: [provider] })),
    }, { ...context, config: { routes: [] }, providers: [provider], quota });
    return Object.fromEntries(result.choices.map(choice => {
      const member = result.members[choice.member];
      const ref = member.pools.find(id => result.pools[id].blocked);
      return [member.model, ref ? { ref, ...result.pools[ref] } : null];
    }));
  };
  const result = report();
  assert.equal(result[sonnet].reset_at, sonnetReset);
  assert.equal(result[sonnet].ref, result[sonnetAlias].ref);
  assert.equal(result[opus].reset_at, opusReset);
  assert.notEqual(result[opus].ref, result[sonnet].ref);
  assert.equal(result[opus].account_ref, result[sonnet].account_ref);
  assert.equal(result[haiku], null);
  assert.deepEqual(report({ reverse: true }), result);
  const restored = report({ at: sonnetReset + 1 });
  assert.equal(restored[sonnet], null);
  assert.equal(restored[opus].ref, result[opus].ref);
  const common = report({ globalReset: opusReset + 5000 });
  assert.deepEqual([...new Set(Object.values(common).map(blocker => blocker.ref))], [common[haiku].ref]);
});

test('Claude numeric windows use provider scope IDs before display labels across catalog readings', () => {
  const provider = { id: 'anthropic', auth: { method: 'oauth' }, routing: {} };
  const opus = 'claude-opus-4-8';
  const sonnet = 'claude-sonnet-4-6';
  const reset = now + 86_400_000;
  const usage = { claude: { updatedAt: now, sevenDay: { utilization: 10, resetsAt: reset / 1000 },
    scoped: [
      { modelId: opus, modelDisplayName: 'Other', utilization: 95, resetsAt: reset / 1000 },
      { modelId: sonnet, modelDisplayName: 'Opus', utilization: 70, resetsAt: reset / 1000 },
      { modelDisplayName: 'Haiku', utilization: 50, resetsAt: reset / 1000 },
    ] } };
  const account = { id: 'default', paused: false, status: 'ready', usage };
  const cached = claudeSource(provider, usage.claude, now);
  const accounts = subscriptionPoolRoutingAccounts(provider, { providerId: provider.id, kind: 'anthropic', accounts: [account] }, now);
  const expected = [[opus, 'Opus', 5], [opus + '[1m]', 'Opus', 5], [sonnet, 'Sonnet', 30], ['claude-haiku', 'Haiku', 50]];
  for (const [device, standalone] of [['local', false], ['remote', false], ['local', true], ['remote', true]]) {
    const read = catalogQuota([], { now, accounts: () => standalone ? null : [{ ...account, state: account.status }],
      subscription: () => cached,
      remote: source => standalone ? [catalogStandaloneAccount(cached, source.model, now)] : catalogPoolAccounts({ accounts }, source.model, now),
    });
    const refs = expected.map(([model, label, remaining]) => {
      const rows = [...read({ device, provider: provider.id, agent: 'claude-code', model, label }).pools];
      assert.deepEqual(rows.map(([, window]) => [window.remaining, window.reset_at]), [[90, reset], [remaining, reset]]);
      return rows[1][0];
    });
    assert.equal(refs[0], refs[1]);
    assert.equal(new Set(refs).size, 3);
  }
  assert.deepEqual(cached.windows.filter(window => window.kind === 'scoped').map(window => window.label), ['Other', 'Opus', 'Haiku']);
});

test('projected account cooldowns follow model scope and leave numeric windows intact', () => {
  const provider = { id: 'openai', name: 'OpenAI', auth: { method: 'oauth' }, routing: {} };
  const model = 'gpt-6.3-astra';
  const accountRetry = now + 60_000;
  const modelRetry = now + 120_000;
  const reset = now + 18_000_000;
  const usage = { codex: { buckets: { codex: { primary: { usedPercent: 20, resetsAt: reset / 1000, windowMinutes: 300 }, updatedAt: now } } } };
  const coolingScopes = { '': accountRetry, [`model:${model}`]: modelRetry, 'model:expired': now - 1 };
  const account = { id: 'private-account', paused: false, status: 'ready', coolingScopes, usage };
  const remote = { deviceId: 'remote', providerId: provider.id,
    accounts: subscriptionPoolRoutingAccounts(provider, { providerId: provider.id, kind: 'openai',
      accounts: [account, { ...account, id: 'paused', paused: true }] }, now) };
  const request = { provider: provider.id, device: 'remote', agent: 'codex', model };
  const blockers = result => [...result.pools].filter(([, fact]) => fact.blocked);
  const query = (at, source = request) => catalogQuota([], { now: at, accounts: () => null,
    remote: s => catalogPoolAccounts(remote, s.model, at) })(source);
  const initial = query(now);
  assert.deepEqual(blockers(initial).map(([, fact]) => [fact.reason, fact.retry_at, fact.reset_at]),
    [['account_cooldown', accountRetry, undefined], ['account_cooldown', modelRetry, undefined]]);
  assert.deepEqual(blockers(query(now, { ...request, model: 'chatgpt/' + model })), blockers(initial));
  assert.deepEqual(blockers(query(now, { ...request, model: 'expired' })), [blockers(initial)[0]]);
  assert.deepEqual(blockers(query(accountRetry)), [blockers(initial)[1]]);
  assert.deepEqual(blockers(query(modelRetry)), []);
  assert.deepEqual([...initial.pools.values()].filter(row => row.unit === 'percent').map(row => [row.remaining, row.reset_at]),
    [[80, reset]]);
  const shared = { sourceName: 'Shared', insights: {
    capabilities: { quota: true }, status: { quota: 'ready' },
    quota: { accounts: [{ state: 'ready', updatedAt: now, windows: [],
      routing: { models: [model], coolingScopes }, balance: { currency: 'USD', remaining: 5, total: 10 } }] },
  } };
  const readShared = allowed => catalogQuota([], { now, accounts: () => null,
    received: () => ({ ...shared, insights: { ...shared.insights, capabilities: { quota: allowed } } }),
  })({ ...request, device: 'share:peer' });
  assert.deepEqual(blockers(readShared(true)).map(([, fact]) => fact.retry_at), [accountRetry, modelRetry]);
  assert.deepEqual(blockers(readShared(false)), []);
  assert.doesNotMatch(JSON.stringify([...initial.pools]), /private-account/);
});

test('project activity reads usage metadata only and excludes shared, private and expired rows', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-catalog-activity-'));
  configureAppDataDir(root);
  configureUserDataDir(root);
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'catalog-test');
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, model, provider_id, agent_kind DEFAULT 'codex', agent_device_id, source, workspace_kind,
        status DEFAULT 'active', orca_role, orca_remote_lead, remote_host_id, im_user_id);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id, role DEFAULT 'assistant', agent_kind DEFAULT 'codex',
        created_at INTEGER, agent_meta, rewind_at);
      CREATE INDEX idx_messages_created_at ON messages(created_at,id);
      CREATE TABLE shared_task_events(session_id);
      INSERT INTO shared_task_events VALUES ('shared')`);
    for (const id of ['desktop', 'scheduled-in-desktop', 'scheduler', 'manual-in-scheduler', 'shared', 'bot', 'dialogue', 'old', 'marked-goal', 'unattributed-goal']) {
      const source = id === 'bot' ? id : id.endsWith('scheduler') ? 'scheduler' : 'desktop';
      const automation = id === 'marked-goal' ? { kind: 'goal' }
        : id === 'scheduler' || id === 'scheduled-in-desktop' ? { kind: 'scheduler', runId: 'secret-run' } : null;
      db.prepare('INSERT INTO sessions(id,model,source,workspace_kind) VALUES (?,?,?,?)')
        .run(id, 'later-selection', source, id === 'dialogue' ? id : 'project');
      db.prepare('INSERT INTO messages(session_id,created_at,agent_meta) VALUES (?,?,?)')
        .run(id, now - (id === 'old' ? 9 * 86400000 : 10), JSON.stringify({
          ...(automation ? { origin: automation } : {}),
          turnUsageDetails: {
            model: ({ 'scheduled-in-desktop': 'Neon', 'manual-in-scheduler': 'Opus',
              'marked-goal': 'Fable', 'unattributed-goal': 'Mythos' })[id] ?? 'Astra',
            inputTokens: 50, outputTokens: 10, providerId: 'xd', providerName: 'secret', billingSource: 'cindy-ai',
            actualAmounts: [{ currency: automation ? 'USD' : 'CNY', kind: 'actual-cost', approximate: false, amount: 1 }],
          },
        }));
    }
    const result = await catalogActivity({ scenario: 'project', days: 7 }, now);
    assert.equal(result.samples, 6);
    assert.equal(result.unattributed_samples, 3);
    assert.deepEqual(result.cindy_ai_local, { tokens: 360, actual_cost: { USD: 3, CNY: 3 }, coverage: 'attributed_only_excludes_estimates' });
    assert.deepEqual(result.frequent.filter(item => item.origin === 'automation').map(item => item.model).sort(), ['Astra', 'Fable', 'Neon']);
    assert.deepEqual(result.frequent.filter(item => item.origin === 'unknown').map(item => item.model).sort(), ['Astra', 'Mythos', 'Opus']);
    assert.equal(result.frequent.some(item => item.origin === 'desktop'), false);
    assert.doesNotMatch(JSON.stringify(result), /secret|later-selection|explicit_switch/);
    const routed = ['xai', 'fixture-alternate'].map(id => pluginEngineHostRoutedProviderId('_root__grok-acp:grok', id));
    db.prepare('UPDATE sessions SET provider_id = ? WHERE id = ?').run(routed[0], 'desktop');
    db.prepare('UPDATE messages SET agent_kind = ?, agent_meta = ? WHERE session_id = ?').run('acp', JSON.stringify({
      turnUsageDetails: { model: 'grok', inputTokens: 60, perModelTokens: routed.map(providerId => ({ model: 'grok', providerId, inputTokens: 30, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 })) },
    }), 'desktop');
    assert.equal((await catalogDefaults('desktop')).task.provider_id, routed[0]);
    const all = await catalogActivity({ scenario: 'all', days: 30 }, now);
    assert.equal(all.samples, 8);
    assert.deepEqual(all.frequent.filter(item => item.model === 'grok').map(item => [item.provider_id, item.count]), routed.map(id => [id, 1]));
  } finally {
    clearCurrentDbClient(client);
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('shared readings require visibility and keep member policy separate from provider money', () => {
  const insights = {
    capabilities: { quota: true }, status: { quota: 'ready' },
    memberBudget: { enabled: true, state: 'recorded', rules: [{ id: 'private', models: ['Neon'],
      limitPercent: 50, usedPercent: 20, blocked: false }] },
    quota: { partial: true, accounts: [
      { state: 'ready', updatedAt: now - 600000, windows: [],
        balance: { currency: 'USD', remaining: 8, total: 10, resetsAt: null } },
      { state: 'ready', updatedAt: now, windows: [
        { kind: 'session', remainingPercent: 0, windowMinutes: 300, resetsAt: now + 18_000_000 },
        { kind: 'week', models: ['Opus'], remainingPercent: 40, windowMinutes: 10080, resetsAt: now + 604_800_000 },
      ], balance: { currency: 'CNY', remaining: 20, total: 50, resetsAt: null } },
    ] },
  };
  const quota = catalogQuota([], { now, accounts: () => null, received: () => ({ insights, sourceName: 'Shared' }) });
  const result = quota({ provider: 'provider', device: 'share:peer', model: 'Neon' });
  assert.equal(result.reason, 'partial');
  const pools = [...result.pools.values()];
  assert.deepEqual(pools.map(p => [p.unit, p.status]),
    [['percent_of_member_tokens', 'age_unknown'], ['USD', 'stale'], ['CNY', 'cached'], ['percent', 'cached']]);
  assert.equal(pools[3].account_ref, pools[2].account_ref);
  assert.equal(pools[3].remaining, null);
  assert.equal(pools[3].account_remaining, 0);
  assert.equal(pools[3].reason, 'model_applicability_unknown');
  assert.equal(pools[3].reset_at, now + 18_000_000);
  assert.doesNotMatch(JSON.stringify([...result.pools]), /private/);
});

test('received share keeps a generic Codex allowance separate from model-scoped readings', () => {
  const provider = { id: 'openai', name: 'OpenAI', auth: { method: 'oauth' } };
  const spark = 'gpt-5.3-codex-spark';
  const astra = 'gpt-6.3-astra';
  const resetsAt = now + 18_000_000;
  const payload = { appServerBuckets: {
    codex: { primary: { usedPercent: 10, windowMinutes: 300, resetsAt: resetsAt / 1000 }, updatedAt: now },
    spark: { limitName: spark, primary: { usedPercent: 100, windowMinutes: 300, resetsAt: resetsAt / 1000 }, updatedAt: now },
  } };
  const [generic] = codexSource(provider, payload, now).windows;
  assert.equal(codexSource(provider, payload, now, spark).windows[0].usedPercent, 100);
  const summary = { kind: generic.kind, label: generic.label ?? null, remainingPercent: 100 - generic.usedPercent,
    windowMinutes: generic.windowMinutes, resetsAt: generic.resetsAtMs };
  const request = { provider: provider.id, device: 'share:peer', agent: 'codex', model: spark, label: 'Spark' };
  const read = (windows, { source = request, allowed = true, at = now, group = false } = {}) => {
    const insights = parseProviderShareInsights({ version: 1, usage: null,
      capabilities: { quota: allowed, usage: false }, status: { quota: allowed ? 'ready' : 'disabled', usage: 'disabled' },
      quota: { group, partial: false, accounts: [{ state: 'ready', updatedAt: now, windows, balance: null }] },
    });
    assert.ok(insights);
    return catalogQuota([], { now: at, accounts: () => null,
      received: () => ({ insights, sourceName: 'Shared' }),
    })(source);
  };
  const genericOnly = read([summary]);
  assert.equal(genericOnly.reason, 'model_applicability_unknown');
  const [accountRef, account] = [...genericOnly.pools][0];
  assert.deepEqual([account.remaining, account.account_remaining, account.reset_at], [null, 90, resetsAt]);
  const scoped = { ...summary, remainingPercent: 0, models: [spark] };
  const exact = read([summary, scoped]);
  assert.deepEqual([...exact.pools.values()].map(row => [row.remaining, row.account_remaining]), [[null, 90], [0, undefined]]);
  const mixed = read([summary, scoped], { group: true, source: { ...request, provider: 'group', agent: 'pi', model: astra } });
  assert.deepEqual([...mixed.pools.values()].map(row => [row.remaining, row.account_remaining]), [[null, 90]]);
  assert.equal([...read([summary], { source: { ...request, model: astra } }).pools.keys()][0], accountRef);
  const [expired] = read([summary], { at: resetsAt }).pools.values();
  assert.deepEqual([expired.remaining, expired.account_remaining, expired.reason], [null, null, 'expired']);
  assert.equal(read([summary, scoped], { allowed: false }).pools.size, 0);
});

test('compact catalog continues across pages and excludes invisible direct sources', () => {
  const data = { ok: true, codex: Array.from({ length: 20 }, (_, i) => ({
    id: 'Neon' + i, label: 'Neon', providers: [providers[0]],
  })) };
  const request = offset => describeModelCatalog({ overview: { query: 'neon', offset } }, data, {
    ...context, visibility: (_agent, _provider, model) => model !== 'Neon0',
  });
  const page = request(0);
  assert.equal(page.total, 19);
  assert.equal(page.next_offset, 16);
  assert.equal(request(page.next_offset).choices.length, 3);
  assert.equal(page.choices[0].select.model, 'Neon1');
});

test('the local device ID preserves direct pins and a provider name also matches groups', () => {
  const named = { ...providers[0], name: 'Example Vendor' };
  const data = { ...catalog, codex: [{ id: 'Neon', label: 'Neon', providers: [named, providers[1]] }], pi: undefined };
  const local = { ...context, providers: [named, ...providers.slice(1)] };
  const query = (text, device) => describeModelCatalog({
    executionDeviceId: device, agent: 'codex', overview: { query: text, offset: 0 },
  }, data, local, 'self-device');
  const byName = query('example vendor', 'self-device');
  assert.deepEqual(byName.choices.map(choice => choice.kind), ['merged_provider', 'custom', 'direct']);
  assert.deepEqual(query('neon', 'self-device'), query('neon', 'local'));
  const direct = query('neon', 'self-device').choices.filter(choice => choice.kind === 'direct' && choice.select.agent_kind === 'codex');
  assert.deepEqual(direct.map(choice => choice.select.provider_id), ['p1', 'p2']);
});

test('merged route availability includes members beyond the response limit', () => {
  const route = { ...config.routes[0], candidates: [
    ...Array.from({ length: 48 }, (_, i) => candidate('Neon', i + 100)), neon[0],
  ] };
  const groupConfig = { routes: [route] };
  const local = { ...context, config: groupConfig };
  const data = { ok: true, ...buildAiModelGroupDiscovery(groupConfig, local) };
  const [choice] = describeModelCatalog({ overview: { query: 'neon', offset: 0 } }, data, local).choices;
  assert.equal(choice.available, true);
  assert.equal(choice.combinations, 49);
  assert.equal(choice.members.length, 48);
  assert.equal(choice.incomplete, true);
});

test('a truncated mixed route keeps matching members and their quota and tier', () => {
  const route = { ...config.routes[1], candidates: [
    ...Array.from({ length: 48 }, (_, i) => candidate('Opus', i + 100)),
    { ...neon[0], tier: 'fallback' }, { ...neon[1], tier: 'secondary' },
  ] };
  const groupConfig = { routes: [route] };
  const local = { ...context, config: groupConfig };
  const data = { ok: true, ...buildAiModelGroupDiscovery(groupConfig, local) };
  const result = describeModelCatalog({ overview: { query: 'neon', offset: 0 } }, data, local);
  const [choice] = result.choices;
  assert.equal(choice.match, 'includes');
  assert.equal(choice.combinations, 50);
  assert.equal(choice.incomplete, true);
  assert.equal(choice.members.length, 48);
  assert.deepEqual(choice.members.slice(0, 2).map(row => row.tier), ['fallback', 'secondary']);
  assert.deepEqual(choice.members.slice(0, 2).map(row => result.members[row.member].model), ['Neon', 'Neon']);
  assert.equal(result.pools[result.members[choice.members[0].member].pools[0]].remaining, 90);
});

test('legacy Antigravity names filter model-family windows for direct and grouped ACP choices', () => {
  const providerId = 'acp-plugin:test-plugin:engine';
  const model = 'gemini-3.1-pro';
  const engine = { providerId, name: 'Antigravity', available: true, availability: { state: 'available' },
    models: [{ id: model, label: 'Gemini 3.1 Pro', displayName: 'Gemini 3.1 Pro' }] };
  const route = { ...config.routes[1], candidates: [{ agentKind: 'acp', providerId, model }] };
  const local = { ...context, config: { routes: [route] }, pluginEngines: [engine],
    quota: catalogQuota([], { now, accounts: () => [{ id: 'default', state: 'ready', updated: now,
      windows: [{ ...window(10080, 20), label: 'Gemini Models · weekly' },
        { ...window(10080, 100), label: 'Claude and GPT models · weekly' }],
    }] }) };
  const data = { ok: true, customRoutes: [{ id: route.id, name: route.name, models: [model], sources: 1 }],
    pluginEngines: [engine] };
  const result = describeModelCatalog({ overview: { query: 'gemini', offset: 0 } }, data, local);
  assert.deepEqual(result.choices.map(choice => choice.kind), ['custom', 'direct']);
  assert.equal(result.choices[0].members[0].member, result.choices[1].member);
  assert.deepEqual(Object.values(result.pools).map(pool => pool.remaining), [80]);
  const direct = describeModelCatalog({ overview: { query: 'gemini', offset: 0 } }, { ...data, customRoutes: [] }, local);
  assert.deepEqual(Object.values(direct.pools).map(pool => pool.remaining), [80]);
});

test('Host catalog reads the current model visibility mirror for direct choices', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-catalog-'));
  configureAppDataDir(root);
  configureUserDataDir(root);
  configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }), fallbackBaseDir: () => root });
  const models = ['shown', 'overridden', 'default-hidden'].map(id => ({ id, defaultEnabled: id !== 'default-hidden' }));
  const visible = { id: 'fixture-visible', name: 'Visible', connected: true, auth: { method: 'apiKey' }, models: { codex: models }, routing: {} };
  const hidden = { ...visible, id: 'fixture-hidden', name: 'Hidden', hidden: true };
  setModelVisibilityMirror({ 'codex:fixture-visible:overridden': false });
  try {
    const overview = { query: '', offset: 0, scenario: 'all', days: 7 };
    const host = await hostCatalogContext(overview, 'fixture', [visible, hidden]);
    const data = { ok: true, codex: models.map(({ id }) => ({ id, label: id, providers: [visible, hidden] })) };
    const result = describeModelCatalog({ overview }, data, host);
    assert.deepEqual(result.choices.filter(c => c.kind === 'direct').map(c => [c.select.provider_id, c.select.model]),
      [['fixture-visible', 'shown']]);
  } finally {
    clearModelVisibilityMirror();
    rmSync(root, { recursive: true, force: true });
  }
});
