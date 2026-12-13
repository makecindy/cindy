import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { catalogActivity } from '../../../desktop/src/main/model-groups/catalogActivity.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { buildAiModelGroupDiscovery } from '../../../desktop/src/main/model-groups/aiDiscovery.ts';
import { catalogQuota } from '../../../desktop/src/main/model-groups/catalogQuota.ts';
import { describeModelCatalog } from '../../../desktop/src/main/model-groups/modelCatalog.ts';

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
    received: () => ({ capabilities: { quota: false }, status: { quota: 'disabled' }, quota: { accounts: [{}] } }) });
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

test('project activity reads usage metadata only and excludes shared, private and expired rows', async () => {
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'catalog-test');
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, model, provider_id, agent_device_id, source, workspace_kind,
        status DEFAULT 'active', orca_role, orca_remote_lead, remote_host_id, im_user_id);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id, role DEFAULT 'assistant', agent_kind DEFAULT 'codex',
        created_at INTEGER, agent_meta, rewind_at);
      CREATE INDEX idx_messages_created_at ON messages(created_at,id);
      CREATE TABLE shared_task_events(session_id);
      INSERT INTO shared_task_events VALUES ('shared')`);
    for (const id of ['desktop', 'scheduler', 'shared', 'bot', 'dialogue', 'old']) {
      const source = ['scheduler', 'bot'].includes(id) ? id : 'desktop';
      db.prepare('INSERT INTO sessions(id,model,source,workspace_kind) VALUES (?,?,?,?)')
        .run(id, 'later-selection', source, id === 'dialogue' ? id : 'project');
      db.prepare('INSERT INTO messages(session_id,created_at,agent_meta) VALUES (?,?,?)')
        .run(id, now - (id === 'old' ? 9 * 86400000 : 10), JSON.stringify({ turnUsageDetails: {
          model: 'Astra', inputTokens: 50, outputTokens: 10, providerId: 'xd', providerName: 'secret',
          billingSource: 'cindy-ai', actualAmounts: [{ currency: id === 'scheduler' ? 'USD' : 'CNY',
            kind: 'actual-cost', approximate: false, amount: 1 }] } }));
    }
    const result = await catalogActivity({ scenario: 'project', days: 7 }, now);
    assert.equal(result.samples, 2);
    assert.deepEqual(result.cindy_ai_local, { tokens: 120, actual_cost: { USD: 1, CNY: 1 }, coverage: 'attributed_only_excludes_estimates' });
    assert.deepEqual(result.frequent.map(item => item.origin).sort(), ['automation', 'desktop']);
    assert.doesNotMatch(JSON.stringify(result), /secret|later-selection|explicit_switch/);
    assert.equal((await catalogActivity({ scenario: 'all', days: 30 }, now)).samples, 4);
  } finally { clearCurrentDbClient(client); db.close(); }
});

test('shared readings require visibility and keep member policy separate from provider money', () => {
  const quota = catalogQuota([], { now, accounts: () => null, received: () => ({
    capabilities: { quota: true }, status: { quota: 'ready' },
    memberBudget: { enabled: true, state: 'recorded', rules: [{ id: 'private', models: ['Neon'],
      limitPercent: 50, usedPercent: 20, blocked: false }] },
    quota: { partial: true, accounts: [{ state: 'ready', updatedAt: now - 600000,
      balance: { currency: 'USD', remaining: 8, total: 10, resetsAt: null } }] },
  }) });
  const result = quota({ provider: 'provider', device: 'share:peer', model: 'Neon' });
  assert.equal(result.reason, 'partial');
  assert.deepEqual([...result.pools.values()].map(p => [p.unit, p.status]),
    [['percent_of_member_tokens', 'age_unknown'], ['USD', 'stale']]);
  assert.doesNotMatch(JSON.stringify([...result.pools]), /private/);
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
