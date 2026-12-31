import '../boot-settings.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { accountOwnerPrefix, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { createHostShareQuotaInputs } from './provider-share-policy-inputs.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import { createShareQuotaInputs, readShareQuotaPool, type SharePoolPlacement, type ShareQuotaInputs, type ShareQuotaPool } from '../agent/wave4/providerShareQuotaInputsCore.js';
import { createProviderShareQuotaAccountLocal } from '../agent/wave4/providerShareQuotaAccountLocalCore.js';
import type { DocumentRegistration } from './request-document.js';

const engine = 'acp-plugin:sample-plugin:sample';
const modelEndpoint = 'https://model.invalid';
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc', owner: { dataOwnerId: 'owner', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const credits = {
  available: '7', scale: 9, observedAt: '2026-10-19T00:00:00Z', ledgerUpdatedAt: null,
  plan: { remaining: '4', used: '6', total: '10' }, purchased: { remaining: '3', used: null, total: null },
  promotional: { remaining: '0', used: '0', total: '0' }, promotionalGrants: [], promotionalGrantsComplete: true,
  promotionalGrantConsistency: 'OBSERVED', email: 'private@example.test',
};
const subscription = () => ({ updatedAt: Date.now(), fiveHour: { utilization: 20, resetsAt: null } });
const bucket = () => ({
  planType: 'plus', limitId: 'codex', limitName: 'Codex', updatedAt: Date.now(),
  primary: { usedPercent: 40, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 9000 }, secondary: null,
});
function provider(id: string, native?: string) {
  return { id, name: id, source: 'builtin', connected: true,
    auth: native ? { method: 'oauth', native } : { method: 'apiKey' } } as unknown as ProviderView;
}

function fixture() {
  const calls: string[] = [];
  const state = {
    runtime: 'a', grant: 1, epoch: 0, held: false, owner: 'org' as 'personal' | 'org' | null,
    server: modelEndpoint, link: 'link-a', remaining: 60, suspended: false,
    providers: [provider('xd'), provider('anthropic', 'claude'), provider('openai', 'codex'), provider('xai', 'xai')],
    pool: undefined as ShareQuotaPool | undefined,
    cloudRead: async () => credits,
    afterRead: () => {},
    preflight: () => {},
  };
  const lifecycle = {
    runtimeKey: () => state.runtime, complete: () => [], refresh: async () => {}, memberExists: () => false,
    captureMemberWrite() { throw new Error('unexpected member access'); },
  };
  const inputs: ShareQuotaInputs = {
    lifecycle: () => lifecycle,
    capture() {
      const generation = state.grant;
      return { scope: state.runtime, check() {
        if (state.held || generation !== state.grant) throw new Error('revoked');
      } };
    },
    quotaGeneration: () => state.epoch,
    prepareLogins: async () => {},
    liveUsage: () => undefined,
    standaloneLogin: id => id === 'xd' ? 'not-applicable' : { usageFingerprint: 'current', generation: 1 },
    accountKind: () => state.owner,
    deviceLinkApiBaseUrl: () => state.link,
    modelAccessApiBaseUrl: () => state.server,
    providers: { async listProviders(options) {
      assert.deepEqual(options, { allowSideEffects: false });
      calls.push('list');
      return state.providers;
    } },
    usageService: {
      async readClaudeSubscription(id, options) {
        calls.push(String(id) + (options?.fresh ? ':fresh' : ':cached'));
        state.afterRead();
        return options?.fresh ? subscription() : null;
      },
      async readXaiSubscription(id) { calls.push('xai:' + id); return null; },
      async readCodexRateLimits(id) { calls.push('codex:' + id); throw new Error('offline'); },
    },
    enterpriseQuota: {
      async triggerRefresh(force) { calls.push('org:' + force); state.afterRead(); },
      readSnapshot() {
        return { fetchedAt: Date.now(), maxBudget: 100, spend: 100 - state.remaining, currency: 'USD', todaySpend: null };
      },
      readQuotaClear: () => null,
    },
    async serverApi<T>(path: string, init: Parameters<ShareQuotaInputs['serverApi']>[1]) {
      assert.equal(path, '/api/model-access/credit-usage');
      assert.equal(init.timeoutMs, 20_000);
      assert.equal(init.redactErrorDetails, true);
      assert.equal(init.baseUrl, modelEndpoint);
      state.preflight();
      init.beforeDispatch?.();
      assert.equal(init.authAdmission?.(), true);
      calls.push('cloud');
      const response = await state.cloudRead();
      state.afterRead();
      return response as T;
    },
    pluginEngineSuspended: () => state.suspended,
    async pluginEnginePoolUsages(id) {
      calls.push('plugin:' + id);
      state.afterRead();
      return [{ usage: { updatedAt: Date.now(), windows: [{ label: 'weekly', remainingPercent: 77 }] } }];
    },
    pool: () => state.pool,
    legacyCodexProvider: () => undefined,
    async readUsage(kind, id) {
      calls.push('pool:' + kind + ':' + id);
      const accountFingerprint = state.pool?.accounts.find(row => row.id === id)?.identity;
      state.afterRead();
      return { accountFingerprint, ...subscription(), appServerBuckets: { codex: bucket() } };
    },
  };
  const quota = createShareQuotaInputs(inputs);
  const local = createProviderShareQuotaAccountLocal({ quota, assertCurrent() {} });
  const read = async (providerId: string) => {
    const result = await local(registration, 'quota-account')!.prepare({ action: 'quota-account', providerId }, {
      registration, signal: registration.signal, assertCurrent() {},
    });
    assert.ok('result' in result);
    return result.result;
  };
  return { calls, state, inputs, quota, read };
}

test('the quota command projects a cloud balance and suppresses private ledger details', async () => {
  const f = fixture();
  f.state.owner = 'personal';
  const view = await f.quota.result('xd');
  assert.equal(view.state, 'ready');
  assert.equal(view.balance?.remaining, 7);
  assert.deepEqual(view.balance?.pools.map(row => row.remaining), [4, 3, 0]);
  assert.doesNotMatch(JSON.stringify(view), /private|email|promotionalGrants/);
  assert.deepEqual(await f.read('xd'), view);
  assert.deepEqual(f.calls.filter(c => c !== 'list'), ['cloud']);
});

test('an unknown membership does not read an organization balance or personal credits', async () => {
  const f = fixture();
  f.state.owner = null;
  const result = await f.quota.result('xd');
  assert.equal(result.state, 'unavailable');
  assert.equal(result.balance, null);
  assert.deepEqual(f.calls.filter(c => c !== 'list'), []);
});

test('an enterprise quota refresh is not reused across a change in account, endpoint or policy', async () => {
  const f = fixture();
  for (const change of [
    () => {}, () => { f.state.runtime = 'b'; }, () => { f.state.epoch++; }, () => { f.state.grant++; },
    () => { f.state.link += '-next'; }, () => { f.state.server += '/other'; },
  ]) {
    change();
    f.state.remaining++;
    const result = await f.quota.result('xd');
    assert.equal(result.balance?.remaining, f.state.remaining);
  }
  assert.equal(f.calls.filter(c => c === 'org:false').length, 6);
});

test('account kind selects a new reader even when the provider descriptor has not changed', async () => {
  const f = fixture();
  assert.equal((await f.quota.result('xd')).balance?.remaining, 60);
  f.state.owner = 'personal';
  assert.equal((await f.quota.result('xd')).balance?.remaining, 7);
});

test('incomplete cloud or enterprise quota is unavailable without extrapolation', async () => {
  const f = fixture();
  f.inputs.enterpriseQuota.readSnapshot = () => null;
  assert.equal((await f.quota.result('xd')).state, 'unavailable');
  f.state.owner = 'personal';
  f.state.cloudRead = async () => { throw new Error('offline'); };
  assert.equal((await f.quota.result('xd')).state, 'unavailable');
  f.state.server = '';
  assert.equal((await f.quota.result('xd')).state, 'unavailable');
  assert.equal(f.calls.filter(c => c === 'cloud').length, 1);
});

test('an expired lease between reading the endpoint and dispatch cannot send a credit request', async () => {
  const f = fixture();
  f.state.owner = 'personal';
  f.state.preflight = () => { f.state.held = true; };
  await assert.rejects(f.read('xd'), /revoked/);
  assert.equal(f.calls.includes('cloud'), false);
});

test('endpoint, policy and lease loss reject late results even if the service catches an error', async () => {
  for (const change of ['endpoint', 'epoch', 'grant', 'runtime']) {
    const f = fixture();
    f.state.owner = 'personal';
    f.state.afterRead = () => {
      if (change === 'endpoint') f.state.server += '/b';
      if (change === 'epoch') f.state.epoch++;
      if (change === 'grant') f.state.grant++;
      if (change === 'runtime') f.state.runtime = 'b';
    };
    await assert.rejects(f.read('xd'), /revoked|scope changed|unavailable/);
    assert.equal(f.calls.filter(c => c === 'cloud').length, 1);
  }
});

test('a provider removed during a quota read loses the positive result', async () => {
  const f = fixture();
  f.state.afterRead = () => { f.state.providers = []; };
  const view = await f.quota.result('xd');
  assert.equal(view.state, 'unavailable');
  assert.equal(view.balance, null);
});

test('single subscriptions use the Host usage service and Claude refreshes only empty windows', async () => {
  const f = fixture();
  const result = await f.quota.result('anthropic');
  assert.equal(result.state, 'ready');
  assert.equal(result.windows[0]?.remainingPercent, 80);
  assert.equal((await f.quota.result('openai')).state, 'unavailable');
  assert.equal((await f.quota.result('xai')).state, 'unavailable');
  assert.deepEqual(f.calls.filter(c => c !== 'list'), ['anthropic:cached', 'anthropic:fresh', 'codex:openai', 'xai:xai']);
});

test('a single subscription shows the usage its login facts already hold, without a second read by the usage service', async () => {
  for (const [id, kind, usage, remaining] of [
    ['anthropic', 'anthropic', { claudeUsage: subscription() }, 80],
    ['openai', 'openai', { codexUsage: { webSnapshot: null, appServerBuckets: { codex: bucket() } } }, 60],
  ] as const) {
    const f = fixture();
    f.inputs.standaloneLogin = () => ({ usageFingerprint: 'current', generation: 1, live: { kind, id: 'default', usage: usage as never } });
    const result = await f.read(id) as { state: string; windows: { remainingPercent: number }[] };
    assert.deepEqual([result.state, result.windows.map(row => row.remainingPercent)], ['ready', [remaining]]);
    assert.deepEqual(f.calls.filter(call => /:(cached|fresh)$|^codex:/.test(call)), []);
  }
});

test('late revocation prevents a fresh retry from the next account', async () => {
  const f = fixture();
  f.state.afterRead = () => { f.state.grant++; };
  await assert.rejects(f.read('anthropic'), /revoked/);
  assert.equal(f.calls.includes('anthropic:fresh'), false);
});

test('plugin quota respects suspension both before and after the account read', async () => {
  const f = fixture();
  f.inputs.prepareLogins = async () => assert.fail('plugin engines have no subscription login');
  assert.equal((await f.quota.result(engine)).windows[0]?.remainingPercent, 77);
  f.state.suspended = true;
  assert.equal((await f.quota.result(engine)).state, 'unavailable');
  f.state.suspended = false;
  f.state.afterRead = () => { f.state.suspended = true; };
  assert.equal((await f.quota.result(engine)).state, 'unavailable');
  assert.deepEqual(f.calls, ['plugin:' + engine, 'plugin:' + engine]);
});

test('pool snapshots retain separate accounts and coalesce duplicate profiles', async () => {
  const f = fixture();
  f.state.pool = { kind: 'anthropic', poolId: 'anthropic', accounts: ['a', 'b', 'duplicate'].map(id =>
    ({ id, generation: 1, identity: id === 'duplicate' ? 'a' : id })) };
  const result = await f.quota.result('anthropic');
  assert.equal(result.accounts?.length, 2);
  assert.deepEqual(result.accounts?.map(row => row.windows[0]?.remainingPercent), [80, 80]);
  assert.doesNotMatch(JSON.stringify(result), /private-directory|identity|duplicate/);
  assert.equal(f.calls.includes('anthropic:cached'), false);
});

test('Codex pool reads actual bucket snapshots without reading the default account', async () => {
  const f = fixture();
  f.state.pool = { kind: 'openai', poolId: 'openai', accounts: [{ id: 'source', identity: 'a', generation: 1 }] };
  const result = await f.quota.result('openai');
  assert.equal(result.state, 'ready');
  assert.equal(result.windows[0]?.remainingPercent, 60);
  assert.equal(f.calls.includes('codex:openai'), false);
});

test('empty, removed and reassigned pool accounts cannot fall back to a standalone quota', async () => {
  for (const replacement of [[], [{ id: 'a', identity: 'new', generation: 1 }], undefined]) {
    const f = fixture();
    f.state.pool = { kind: 'anthropic', poolId: 'anthropic', accounts: [{ id: 'a', identity: 'old', generation: 1 }] };
    f.state.afterRead = () => { f.state.pool = replacement && { kind: 'anthropic', poolId: 'anthropic', accounts: replacement }; };
    assert.equal((await f.quota.result('anthropic')).state, 'unavailable');
    assert.equal(f.calls.includes('anthropic:cached'), false);
  }
});

test('empty authoritative pools and missing generations never invent a quota', async () => {
  const f = fixture();
  f.state.pool = { kind: 'openai', poolId: 'openai', accounts: [] };
  assert.equal((await f.quota.result('openai')).state, 'unavailable');
  assert.deepEqual(f.calls, ['list']);
  f.state.epoch = -1;
  await assert.rejects(f.read('xd'), /scope changed/);
});

function placement() {
  const state = { loggedIn: true, revision: 1, pool: 'anthropic', paused: false, disconnected: false, readable: true };
  const inputs: SharePoolPlacement = {
    readable: () => state.readable,
    resolve: id => ({ kind: 'anthropic', providerId: id, ownAccount: 'a' }),
    pinned: ref => ref.providerId === 'alias' ? 'a' : undefined,
    placement: (_kind, id) => id === 'a' ? state.pool : 'anthropic',
    read: () => ({ disconnected: state.disconnected, accounts: [{ id: 'a', paused: state.paused }, { id: 'b', paused: false }] }),
    login: (_kind, id) => state.loggedIn ? { usageFingerprint: 'active-' + id, generation: state.revision } : null,
  };
  return { inputs, state };
}

test('an alias reads the moved account from its actual pool without revealing the other accounts', async () => {
  const f = fixture(), p = placement();
  f.state.providers = [provider('alias', 'claude')];
  f.inputs.pool = id => readShareQuotaPool(id, p.inputs);
  f.state.pool = f.inputs.pool('alias');
  assert.deepEqual(f.state.pool?.accounts.map(row => row.id), ['a']);
  const result = await f.quota.result('alias');
  assert.equal(result.windows[0]?.remainingPercent, 80);
  assert.equal(result.accounts, undefined);
  assert.deepEqual(f.calls, ['pool:anthropic:a', 'list']);
  p.state.pool = 'other';
  f.state.pool = f.inputs.pool('alias');
  assert.equal((await f.quota.result('alias')).state, 'ready');
  assert.equal(f.state.pool?.poolId, 'other');
  assert.equal(f.calls.at(-2), 'pool:anthropic:a');
});

test('a stored quota alone cannot establish login after sign-out or a pool disconnection', async () => {
  for (const field of ['loggedIn', 'paused', 'disconnected'] as const) {
    const f = fixture(), p = placement();
    f.state.providers = [provider('alias', 'claude')];
    f.inputs.pool = id => readShareQuotaPool(id, p.inputs);
    f.state.pool = f.inputs.pool('alias');
    p.state[field] = field !== 'loggedIn';
    assert.equal((await f.quota.result('alias')).state, 'unavailable');
    assert.deepEqual(f.calls, ['list']);
  }
});

test('rechecks login generation through delivery, including a same-account login during listProviders', async () => {
  for (const step of ['snapshot', 'list']) {
    const f = fixture(), p = placement();
    f.inputs.pool = id => readShareQuotaPool(id, p.inputs);
    f.state.pool = f.inputs.pool('anthropic');
    if (step === 'snapshot') f.state.afterRead = () => { p.state.loggedIn = false; };
    else f.inputs.providers.listProviders = async () => { p.state.revision++; return f.state.providers; };
    const response = await f.quota.result('anthropic');
    assert.equal(response.state, 'unavailable');
    assert.equal(response.accounts, undefined);
    assert.deepEqual(response.windows, []);
  }
});

test('unreadable pool configuration cannot silently turn a pooled account into a standalone read', async () => {
  const f = fixture(), p = placement();
  p.state.readable = false;
  f.inputs.pool = id => readShareQuotaPool(id, p.inputs);
  await assert.rejects(f.read('anthropic'), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.calls, []);
});

test('an imported subscription uses the actual owner pool and stored usage until the login expires', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-policy-quota-'));
  const owner = 'quota-owner';
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', owner, true);
  const handle = new Database(path.join(root, 'quota.sqlite'));
  handle.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
  setCurrentDbClient(client, owner);
  t.after(() => {
    clearCurrentDbClient(client);
    handle.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const id = 'cindy-' + accountOwnerPrefix() + '-00000000-0000-4000-8000-000000000042';
  const alias = 'codex-imported';
  await updatePool('openai', pool => ({
    ...pool, legacyCodexAccounts: { [alias]: id },
    accounts: [...pool.accounts, { id, paused: false, limit: 4, weight: 1 }],
  }));
  await writeStoredAccountUsage('openai', id, {
    appServerBuckets: { codex: bucket() }, accountFingerprint: 'test-profile', updatedAt: Date.now(),
  });
  const f = fixture();
  f.state.providers.push(provider(alias, 'codex'));
  let authenticated = true, fingerprint = 'test-profile';
  const quota = createHostShareQuotaInputs({
    ...f.inputs,
    prepareLogin: async () => {},
    subscriptionUsage: () => undefined,
    subscriptionLogin: (kind, accountId) => authenticated && kind === 'openai' && id === accountId
      ? { usageFingerprint: fingerprint, generation: 1 } : null,
  });
  const pooled = await quota.result('openai');
  assert.equal(pooled.state, 'ready');
  assert.equal(pooled.windows[0]?.remainingPercent, 60);
  const pooledAccounts = await quota.accounts('openai', { cacheOnly: true });
  assert.equal(pooledAccounts.length, 1);
  assert.equal(pooledAccounts[0]?.windows[0]?.remainingPercent, 60);
  const moved = await quota.result(alias);
  assert.deepEqual(moved, pooled);
  assert.doesNotMatch(JSON.stringify(moved), /test-profile|codex-imported/);
  fingerprint = 'another-profile';
  assert.equal((await quota.result(alias)).state, 'unavailable');
  fingerprint = 'test-profile';
  authenticated = false;
  assert.equal((await quota.result(alias)).state, 'unavailable');
  assert.equal((await quota.result('openai')).state, 'unavailable');
  authenticated = true;
  await updatePool('openai', pool => ({
    ...pool, accounts: pool.accounts.map(row => row.id === id ? { ...row, paused: true } : row),
  }));
  assert.equal((await quota.result(alias)).state, 'unavailable');
  assert.deepEqual(f.calls.filter(call => call !== 'list'), []);
});

test('old account usage keys are scoped to the actual account and require a matching fingerprint', async () => {
  const f = fixture();
  const keys: string[][] = [];
  f.inputs.legacyCodexProvider = id => id === 'moved' ? 'codex-imported' : undefined;
  f.inputs.readUsage = async (_kind, id, fallback) => {
    keys.push([...fallback]);
    return { ...subscription(), appServerBuckets: { codex: bucket() }, accountFingerprint: id };
  };
  f.state.pool = { kind: 'openai', poolId: 'openai', accounts: ['default', 'moved'].map(id => ({ id, identity: id, generation: 1 })) };
  assert.equal((await f.quota.result('openai')).accounts?.length, 2);
  f.state.pool = { kind: 'anthropic', poolId: 'anthropic', accounts: [{ id: 'default', identity: 'different', generation: 1 }] };
  assert.equal((await f.quota.result('anthropic')).state, 'unavailable');
  assert.deepEqual(keys, [['codex'], ['codex:codex-imported'], ['claude-code']]);
});

function standalone(id: string) {
  const f = fixture();
  const login = { usageFingerprint: 'opaque-profile', generation: 1 };
  let available = true;
  let count = 0;
  const observe = () => { count++; f.state.afterRead(); };
  f.inputs.standaloneLogin = () => available ? login : null;
  f.inputs.usageService.readClaudeSubscription = async () => { observe(); return subscription(); };
  f.inputs.usageService.readXaiSubscription = async () => {
    observe();
    return { updatedAt: Date.now(), creditUsagePercent: 36, resetsAt: Math.floor(Date.now() / 1000) + 900 };
  };
  f.inputs.usageService.readCodexRateLimits = async () => {
    observe();
    return { account: { email: null, accountId: null, planType: null }, rateLimits: bucket(),
      rateLimitsByLimitId: null, rateLimitResetCredits: null, resetOffer: null };
  };
  return { ...f, login, readQuota: () => f.quota.result(id), count: () => count, logout: () => { available = false; } };
}

for (const id of ['anthropic', 'openai', 'xai']) {
  test('standalone quota follows login identity and generation without changing the provider: ' + id, async () => {
    const f = standalone(id);
    const first = await f.readQuota();
    assert.equal(first.state, 'ready');
    assert.doesNotMatch(JSON.stringify(first), /opaque-profile|generation/);
    assert.deepEqual(await f.readQuota(), first);
    assert.equal(f.count(), 1);
    f.login.usageFingerprint = 'other-profile';
    assert.equal((await f.readQuota()).state, 'ready');
    assert.equal(f.count(), 2);
    f.login.generation++;
    assert.equal((await f.readQuota()).state, 'ready');
    assert.equal(f.count(), 3);
    f.logout();
    assert.equal((await f.readQuota()).state, 'unavailable');
    assert.equal(f.count(), 3);
  });

  test('standalone quota with missing or changed login cannot supply windows: ' + id, async () => {
    const f = standalone(id);
    f.state.afterRead = () => { f.login.generation++; };
    assert.equal((await f.readQuota()).state, 'unavailable');
    f.state.afterRead = () => {};
    assert.equal((await f.readQuota()).state, 'ready');
    assert.equal(f.count(), 2);
    const g = standalone(id);
    g.logout();
    assert.equal((await g.readQuota()).state, 'unavailable');
    assert.equal(g.count(), 0);
  });
}

test('disconnected primary and empty account pools never reuse standalone windows', async () => {
  const f = standalone('anthropic'), p = placement();
  assert.equal((await f.readQuota()).state, 'ready');
  p.state.disconnected = true;
  f.inputs.pool = id => readShareQuotaPool(id, p.inputs);
  assert.equal((await f.readQuota()).state, 'unavailable');
  p.state.disconnected = false;
  p.state.loggedIn = false;
  assert.equal((await f.readQuota()).state, 'unavailable');
  assert.equal(f.count(), 1);
});

test('accounts() forwards cacheOnly to login preparation, Claude, xAI, Codex cache, plugin engines, and enterprise XD without triggering live refreshes', async () => {
  const f = fixture();
  const prepareOptions: Array<{ providerId: string; options: { cacheOnly?: boolean } | undefined }> = [];
  const pluginOptions: Array<{ cacheOnly?: boolean } | undefined> = [];
  const claudeOptions: Array<{ fresh?: boolean; background?: boolean; cacheOnly?: boolean } | undefined> = [];
  const xaiOptions: Array<{ fresh?: boolean; cacheOnly?: boolean } | undefined> = [];
  let codexLiveCalls = 0;
  let codexCacheCalls = 0;
  f.inputs.prepareLogins = async (providerId, _check, options) => {
    prepareOptions.push({ providerId, options });
  };
  f.inputs.usageService.readClaudeSubscription = async (_id, options) => {
    claudeOptions.push(options);
    return subscription();
  };
  f.inputs.usageService.readXaiSubscription = async (_id, options) => {
    xaiOptions.push(options);
    return { updatedAt: Date.now(), creditUsagePercent: 30, resetsAt: Math.floor(Date.now() / 1000) + 900 };
  };
  f.inputs.usageService.readCodexRateLimits = async () => {
    codexLiveCalls += 1;
    throw new Error('live codex should not run in cacheOnly mode');
  };
  f.inputs.codexCachedUsage = async () => {
    codexCacheCalls += 1;
    return { appServerBuckets: { codex: bucket() }, updatedAt: Date.now() };
  };
  f.inputs.pluginEnginePoolUsages = async (_id, options) => {
    pluginOptions.push(options);
    return [{ usage: { updatedAt: Date.now(), windows: [{ label: 'weekly', remainingPercent: 77 }] } }];
  };

  const claudeCached = await f.quota.accounts('anthropic', { cacheOnly: true });
  assert.equal(claudeCached.length, 1);
  assert.equal(claudeCached[0]?.windows[0]?.remainingPercent, 80);
  assert.deepEqual(claudeOptions, [{ cacheOnly: true }]);
  assert.deepEqual(prepareOptions.slice(0, 2), [
    { providerId: 'anthropic', options: { cacheOnly: true } },
    { providerId: 'anthropic', options: { cacheOnly: true } },
  ]);

  const xaiCached = await f.quota.accounts('xai', { cacheOnly: true });
  assert.equal(xaiCached.length, 1);
  assert.equal(xaiCached[0]?.windows[0]?.remainingPercent, 70);
  assert.deepEqual(xaiOptions, [{ cacheOnly: true }]);

  const codexCached = await f.quota.accounts('openai', { cacheOnly: true });
  assert.equal(codexCached.length, 1);
  assert.equal(codexCached[0]?.windows[0]?.remainingPercent, 60);
  assert.equal(codexCacheCalls, 1);
  assert.equal(codexLiveCalls, 0);

  const pluginCached = await f.quota.accounts(engine, { cacheOnly: true });
  assert.equal(pluginCached.length, 1);
  assert.equal(pluginCached[0]?.windows[0]?.remainingPercent, 77);
  assert.deepEqual(pluginOptions, [{ cacheOnly: true }]);

  const xdCached = await f.quota.accounts('xd', { cacheOnly: true });
  assert.equal(xdCached.length, 1);
  assert.equal(xdCached[0]?.balance?.remaining, 60);
  assert.equal(f.calls.includes('org:false'), false);

  const xdActive = await f.quota.accounts('xd', { cacheOnly: false });
  assert.equal(xdActive[0]?.balance?.remaining, 60);
  assert.equal(f.calls.includes('org:false'), true);
  assert.deepEqual(prepareOptions.slice(-2), [
    { providerId: 'xd', options: { cacheOnly: false } },
    { providerId: 'xd', options: { cacheOnly: false } },
  ]);
});
