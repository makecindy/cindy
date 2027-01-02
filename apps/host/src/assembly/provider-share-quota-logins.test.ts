import '../boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ProviderView } from '@cindy/model-providers';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createGrokOAuthService } from '../../../desktop/src/main/maker-host/grok-oauth-login.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { accountOwnerPrefix, readPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { createXaiSubscriptionUsageReader } from '../../../desktop/src/main/usage/xaiSubscriptionUsageRefresh.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { XaiSubscriptionUsageSnapshot } from '../../../desktop/src/shared/xaiSubscriptionUsage.js';
import {
  createHostSubscriptionAccountFacts,
  SUBSCRIPTION_ACCOUNT_FACTS_FAILURE_TTL_MS,
  SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS,
  type SubscriptionAccountAuthRead,
} from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { createShareQuotaLogins } from '../agent/wave4/providerShareQuotaLoginCore.js';
import { createHostShareQuotaInputs } from './provider-share-policy-inputs.js';

const UNAVAILABLE_CACHE_MS = 3_000;
const XAI_EXTRA = 'xai-second';
const NO_READ = async (): Promise<never> => { throw new Error('unexpected read'); };
const settled = () => new Promise<void>(resolve => { setImmediate(resolve); });
const inAnHour = () => Math.floor(Date.now() / 1000) + 3_600;

function view(id: string, native?: string): ProviderView {
  return { id, name: id, source: 'builtin', connected: true, models: {},
    auth: native ? { method: 'oauth', native } : { method: 'apiKey' } } as unknown as ProviderView;
}

const claudeUsage = (utilization: number) => ({
  source: 'oauth-endpoint', updatedAt: Date.now(), fiveHour: { utilization, resetsAt: inAnHour(), severity: 'normal' },
}) as never;
const codexBucket = (usedPercent: number) => ({
  planType: 'plus', limitId: 'codex', limitName: 'Codex', updatedAt: Date.now(),
  primary: { usedPercent, windowMinutes: 300, resetsAt: inAnHour() }, secondary: null,
});

function latch() {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    release: () => gate.resolve(),
    async pass() { reached.resolve(); await gate.promise; },
    heldBy: (work: Promise<unknown>) => Promise.race([reached.promise, work.then(() => assert.fail('finished without the read'))]),
  };
}

function grokLogins() {
  const secrets = new Map<string, string>();
  const renewals: object[] = [];
  const io = {
    read: (id: string) => secrets.get(id) ?? null,
    write: (id: string, value: string) => { secrets.set(id, value); return true; },
    remove: (id: string) => { secrets.delete(id); return true; },
  };
  const create = () => createGrokOAuthService({
    outboundFetch: (async () => Response.json(renewals.shift() ?? assert.fail('unexpected request'))) as never, openExternal: NO_READ, genericOAuthSecretIo: io as never,
    getProviderSecretStore: () => ({ get: io.read, set: io.write, remove: io.remove }) as never,
  });
  let service = create();
  const store = (id: string, token: string, identity?: string, expiresIn = 86_400_000) => {
    secrets.set(id, JSON.stringify({ access_token: token, refresh_token: 'refresh-' + token, obtained_at: Date.now(),
      expires_at: Date.now() + expiresIn, ...(identity ? { identity } : {}) }));
  };
  return {
    service: () => service,
    stored: io.read,
    writtenByDesktop: store,
    removedByDesktop: (id: string) => { secrets.delete(id); },
    restart(id: string) {
      const before = service.getGrokOAuthCredentialGeneration(id);
      service = create();
      while (service.getGrokOAuthCredentialGeneration(id) < before) service.resetGrokOAuthMemoryCache(id);
      assert.equal(service.getGrokOAuthCredentialGeneration(id), before);
    },
    signIn(id: string, token: string, identity?: string, expiresIn?: number) {
      store(id, token, identity, expiresIn);
      service.resetGrokOAuthMemoryCache(id);
    },
    renewTo(id: string, token: string) {
      renewals.push({ access_token: token, refresh_token: 'refresh-' + token, expires_in: 3_600 });
      return service.getGrokAccessToken(id);
    },
  };
}

function world(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-quota-logins-'));
  configureUserDataDir(root);
  const state = {
    owner: 'owner-a', grant: 1, held: false, hold: 0,
    bound: new Set<SubscriptionProvider>(['anthropic', 'openai']), signingIn: new Set<string>(),
    auth: new Map<string, SubscriptionAccountAuthRead | Error>(), used: new Map<string, number>(), poolUsage: new Set<string>(),
    providers: [view('xd'), view('byok'), view('anthropic', 'claude'), view('openai', 'codex'), view('xai', 'xai'), view(XAI_EXTRA, 'xai')],
    beforeAuth: async (_key: string) => {}, beforeUsage: async (_id: string) => {}, beforeList: async () => {}, poolUnreadable: false, outOfPool: '',
  };
  commitVolatileAppSession('cloud', state.owner, true);
  const handle = new Database(path.join(root, 'quota.sqlite'));
  handle.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
  setCurrentDbClient(client, state.owner);

  const factReads: string[] = [];
  const factUsageReads: string[] = [];
  const usageReads: string[] = [];
  const signedIn = (kind: SubscriptionProvider, id: string) => {
    const auth = state.auth.get(`${kind}:${id}`);
    return auth && !(auth instanceof Error) && auth.authenticated ? auth.identity : undefined;
  };
  const facts = createHostSubscriptionAccountFacts({
    pool(kind) {
      if (state.poolUnreadable) throw new Error('pool file is unreadable');
      const pool = readPool(kind);
      return pool && { ...pool, accounts: pool.accounts.filter(row => row.id !== state.outOfPool) };
    },
    defaultBound: kind => state.bound.has(kind),
    signingIn: (kind, id) => state.signingIn.has(`${kind}:${id}`),
    async readAuth(kind, id) {
      const key = `${kind}:${id}`;
      factReads.push(key);
      const auth = state.auth.get(key) ?? { authenticated: false };
      await state.beforeAuth(key);
      if (auth instanceof Error) throw auth;
      return auth;
    },
    async readUsage(kind, id) {
      factUsageReads.push(`${kind}:${id}`);
      const identity = signedIn(kind, id);
      if (!identity || !state.poolUsage.has(identity)) return undefined;
      const used = state.used.get(identity)!;
      return kind === 'anthropic' ? { claudeUsage: claudeUsage(used) }
        : { codexUsage: { appServerBuckets: { codex: codexBucket(used) }, webSnapshot: null } as never };
    },
    readModels: async () => undefined,
    unreachable: () => false,
  }, { owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold });

  const grok = grokLogins();
  const xaiReads: string[] = [];
  const xaiReaders = new Map<string, () => Promise<XaiSubscriptionUsageSnapshot | null>>();
  const xaiUsage = new Map<string, number>();
  function xaiReader(id: string) {
    let cached: XaiSubscriptionUsageSnapshot | null = null;
    let cachedToken = grok.service().peekGrokAccessToken(id);
    const reader = createXaiSubscriptionUsageReader({
      loginGeneration: () => 0,
      async readCredentials() {
        const accessToken = grok.service().peekGrokAccessToken(id);
        return accessToken ? { accessToken, loginGeneration: 0, renewalPending: false } : null;
      },
      async fetchSnapshot({ accessToken }) {
        xaiReads.push(accessToken);
        await settled();
        return { creditUsagePercent: xaiUsage.get(accessToken)!, resetsAt: inAnHour(), updatedAt: Date.now(), accountFingerprint: null };
      },
      async recordSnapshot(snapshot) { cached = snapshot; cachedToken = grok.service().peekGrokAccessToken(id); },
      async clearSnapshot() { cached = null; },
      readCachedSnapshot: async () => cached,
      now: Date.now, isUnauthorizedError: () => false, isRateLimitedError: () => false,
      onRefreshError(error) { throw error; },
    });
    return async () => {
      const token = grok.service().peekGrokAccessToken(id);
      if (token !== cachedToken) {
        cached = null;
        cachedToken = token;
        await reader.syncForCredentialChange();
      }
      const value = await reader.read();
      await state.beforeUsage(id);
      return value;
    };
  }

  const logins = createShareQuotaLogins({
    facts, owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold,
    resolve: resolveSubscriptionPoolProvider,
    xai: { owns: id => id === 'xai' || id === XAI_EXTRA, login: () => grok.service(), stored: grok.stored },
  });
  const lifecycle = {
    runtimeKey: () => 'runtime-' + state.owner, complete: () => [], refresh: async () => {}, memberExists: () => false,
    captureMemberWrite: () => { throw new Error('unexpected member access'); },
  };
  const quota = createHostShareQuotaInputs({
    lifecycle: () => lifecycle,
    capture() {
      const { grant, owner } = state;
      return { scope: 'runtime-' + owner, check() { if (grant !== state.grant || owner !== state.owner) throw new Error('revoked'); } };
    },
    ...logins,
    accountKind: () => 'personal',
    deviceLinkApiBaseUrl: () => 'https://link.invalid',
    modelAccessApiBaseUrl: () => 'https://model.invalid',
    providers: { async listProviders() { await state.beforeList(); return state.providers; } },
    usageService: {
      async readClaudeSubscription(id) {
        const identity = signedIn('anthropic', 'default');
        usageReads.push(`${id}:${identity}`);
        const value = claudeUsage(state.used.get(identity!)!);
        await state.beforeUsage(String(id));
        return value;
      },
      async readCodexRateLimits(id) {
        const identity = signedIn('openai', 'default');
        usageReads.push(`${id}:${identity}`);
        return { account: { email: null, accountId: null, planType: null }, rateLimits: codexBucket(state.used.get(identity!)!),
          rateLimitsByLimitId: null, rateLimitResetCredits: null, resetOffer: null };
      },
      async readXaiSubscription(id) {
        const key = String(id);
        usageReads.push(key);
        if (!xaiReaders.has(key)) xaiReaders.set(key, xaiReader(key));
        return xaiReaders.get(key)!();
      },
    },
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, triggerRefresh: NO_READ },
    serverApi: NO_READ,
  });

  t.after(() => {
    logins.close();
    facts.close();
    clearCurrentDbClient(client);
    handle.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    state, facts, logins, grok, factReads, factUsageReads, usageReads, xaiReads, xaiUsage,
    quota: (id: string) => quota.result(id),
    accounts: (id: string, options?: { cacheOnly?: boolean }) => quota.accounts(id, options),
    login(kind: SubscriptionProvider, id: string, identity: string, used: number, live = false) {
      state.auth.set(`${kind}:${id}`, { authenticated: true, identity, ...(kind === 'openai' ? { accountKey: 'key-' + identity } : {}) });
      state.used.set(identity, used);
      if (live) state.poolUsage.add(identity);
    },
    xaiLogin(id: string, token: string, used: number, identity?: string) {
      if (id === 'xai') bindNativeProviderAuth('xai');
      xaiUsage.set(token, used);
      grok.signIn(id, token, identity);
    },
    async pool(kind: SubscriptionProvider, ...names: string[]) {
      const ids = names.map((_, index) => `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-00000000000${index + 1}`);
      await updatePool(kind, pool => ({ ...pool,
        accounts: [...pool.accounts.filter(row => row.id === 'default'), ...ids.map(id => ({ id, paused: false, limit: 4, weight: 1 }))] }));
      return ids;
    },
  };
}

type Quota = Awaited<ReturnType<ReturnType<typeof world>['quota']>>;
const shown = (result: Quota) => [result.state, ...result.windows.map(row => row.remainingPercent)];
const members = (result: Quota) => (result.accounts ?? [result]).map(row => row.windows[0]?.remainingPercent);
const clock = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
async function later(t: TestContext) {
  await settled();
  await settled();
  t.mock.timers.tick(UNAVAILABLE_CACHE_MS);
}

for (const kind of ['anthropic', 'openai'] as const) {
  test('a cold start reads the login itself instead of waiting for another reader: ' + kind, async t => {
    const w = world(t);
    w.login(kind, 'default', 'a@example.invalid', 20);
    assert.equal(w.facts.known(kind, 'default'), null);
    assert.deepEqual(shown(await w.quota(kind)), ['ready', 80]);
    assert.deepEqual(w.factReads, [`${kind}:default`]);
    assert.deepEqual(w.usageReads, [`${kind}:a@example.invalid`]);
  });
}

test('a cold pool shows each account from the login facts, with stored usage only as a matching fallback', async t => {
  const w = world(t);
  const [first, second, third, fourth] = await w.pool('anthropic', 'first', 'second', 'third', 'fourth');
  w.state.bound.delete('anthropic');
  w.login('anthropic', first!, 'a@example.invalid', 10, true);
  w.login('anthropic', second!, 'b@example.invalid', 30);
  w.login('anthropic', third!, 'c@example.invalid', 50);
  w.login('anthropic', fourth!, 'd@example.invalid', 80, true);
  const store = (id: string, identity: string, used: number) => writeStoredAccountUsage('anthropic', id, {
    ...(claudeUsage(used) as object), subscriptionType: 'max', planTier: 'default_claude_max_20x', accountFingerprint: subscriptionUsageFingerprint('anthropic', { identity }),
  });
  await store(first!, 'a@example.invalid', 99);
  await store(second!, 'b@example.invalid', 40);
  await store(third!, 'someone-else@example.invalid', 60);
  await store(fourth!, 'someone-else@example.invalid', 60);
  const result = await w.quota('anthropic');
  assert.deepEqual(members(result), [90, 60, undefined, 20]);
  const tiers = result.accounts!.map(row => row.capacityTier);
  assert.ok(tiers[0]);
  assert.deepEqual(tiers, [tiers[0], tiers[0], undefined, undefined]);
  assert.deepEqual(w.factReads.sort(), [first, second, third, fourth].map(id => `anthropic:${id}`).sort());
  assert.deepEqual(w.usageReads, []);
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|fingerprint/i);
});

test('a cold Codex pool shows live buckets without any stored usage', async t => {
  const w = world(t);
  const [id] = await w.pool('openai', 'only');
  w.state.bound.delete('openai');
  w.login('openai', id!, 'a@example.invalid', 35, true);
  assert.deepEqual(shown(await w.quota('openai')), ['ready', 65]);
  assert.deepEqual(w.usageReads, []);
});

test('concurrent quota requests and another facts reader share one account read', async t => {
  const w = world(t);
  const gate = latch();
  w.state.beforeAuth = gate.pass;
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  const pending = [w.quota('anthropic'), w.quota('anthropic'), w.quota('anthropic'),
    w.facts.facts('anthropic', 'default', () => {})] as const;
  await gate.heldBy(Promise.all(pending));
  gate.release();
  const [a, b, c] = await Promise.all(pending);
  assert.deepEqual([a, b, c].map(shown), [['ready', 80], ['ready', 80], ['ready', 80]]);
  assert.deepEqual(w.factReads, ['anthropic:default']);
  assert.deepEqual(w.usageReads, ['anthropic:a@example.invalid']);
});

test('fresh facts are reused; expired facts are read again and a sign-out or failure is not covered by old values', async t => {
  clock(t);
  const w = world(t);
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  t.mock.timers.tick(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS - 1);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  assert.equal(w.factReads.length, 1);
  w.state.auth.set('anthropic:default', { authenticated: false, identity: 'a@example.invalid' });
  t.mock.timers.tick(1);
  const reads = w.usageReads.length;
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  assert.deepEqual([w.factReads.length, w.usageReads.length], [2, reads]);
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  t.mock.timers.tick(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  w.state.auth.set('anthropic:default', new Error('offline'));
  t.mock.timers.tick(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS);
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  t.mock.timers.tick(SUBSCRIPTION_ACCOUNT_FACTS_FAILURE_TTL_MS);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
});

test('an account switched during the first read shows only the new account', async t => {
  const w = world(t);
  const gate = latch();
  w.state.beforeAuth = gate.pass;
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  const pending = w.quota('anthropic');
  await gate.heldBy(pending);
  w.login('anthropic', 'default', 'b@example.invalid', 55);
  w.facts.invalidate('anthropic', 'default', 'account-switch');
  gate.release();
  assert.deepEqual(shown(await pending), ['ready', 45]);
  assert.deepEqual(w.usageReads, ['anthropic:b@example.invalid']);
});

test('an account switched while its usage is read drops that usage, for one account and for a pool', async t => {
  const w = world(t);
  const gate = latch();
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  w.state.beforeUsage = gate.pass;
  const pending = w.quota('anthropic');
  await gate.heldBy(pending);
  w.login('anthropic', 'default', 'b@example.invalid', 55);
  w.facts.invalidate('anthropic', 'default', 'account-switch');
  gate.release();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 45]);

  const [id] = await w.pool('openai', 'only');
  w.state.bound.delete('openai');
  w.login('openai', id!, 'a@example.invalid', 35, true);
  assert.deepEqual(shown(await w.quota('openai')), ['ready', 65]);
  const old = w.logins.subscriptionLogin('openai', id!)!;
  assert.ok(w.logins.subscriptionUsage('openai', id!, old));
  w.login('openai', id!, 'b@example.invalid', 75, true);
  w.facts.invalidate('openai', id!, 'account-switch');
  assert.deepEqual(shown(await w.quota('openai')), ['ready', 25]);
  const fresh = w.logins.subscriptionLogin('openai', id!)!;
  assert.ok(w.logins.subscriptionUsage('openai', id!, fresh));
  for (const stale of [old, { ...old, generation: fresh.generation }, { ...fresh, generation: old.generation }])
    assert.equal(w.logins.subscriptionUsage('openai', id!, stale), undefined);
});

const SLOW_READS = {
  'the default account': async (w: ReturnType<typeof world>) => {
    w.login('anthropic', 'default', 'a@example.invalid', 20);
    return { ids: ['default'], shows: [80], pauseAt: 'beforeUsage' as const };
  },
  'a pool': async (w: ReturnType<typeof world>) => {
    const ids = await w.pool('anthropic', 'first', 'second');
    w.state.bound.delete('anthropic');
    w.login('anthropic', ids[0]!, 'a@example.invalid', 20, true);
    w.login('anthropic', ids[1]!, 'c@example.invalid', 40, true);
    return { ids, shows: [80, 60], pauseAt: 'beforeList' as const };
  },
};

async function slowRead(t: TestContext, w: ReturnType<typeof world>, pauseAt: 'beforeUsage' | 'beforeList', passes: number, meanwhile: () => unknown) {
  const gate = latch();
  w.state[pauseAt] = gate.pass;
  const pending = w.quota('anthropic');
  await gate.heldBy(pending);
  await meanwhile();
  t.mock.timers.tick(passes);
  w.state[pauseAt] = async () => {};
  gate.release();
  return pending;
}

for (const [what, set] of Object.entries(SLOW_READS)) {
  test('a login replaced outside the app while a slow read outlives its facts is not shown with the old quota: ' + what, async t => {
    clock(t);
    const w = world(t);
    const { ids, pauseAt } = await set(w);
    const pending = slowRead(t, w, pauseAt, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, () => w.login('anthropic', ids[0]!, 'b@example.invalid', 55, ids.length > 1));
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(members(await w.quota('anthropic')), ids.length > 1 ? [45, 60] : [45]);
  });

  for (const [when, short, reads] of [['just before', 1, 1], ['once', 0, 2]] as const)
    test(`a slow read ending ${when} its facts expire reads each unchanged login ${reads} time(s) in all: ${what}`, async t => {
      clock(t);
      const w = world(t);
      const { ids, shows, pauseAt } = await set(w);
      const result = await slowRead(t, w, pauseAt, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS - short, () => {});
      assert.deepEqual(members(result), shows);
      assert.deepEqual(ids.map(id => w.factReads.filter(key => key === `anthropic:${id}`).length), ids.map(() => reads));
    });

  for (const failure of ['is gone', 'cannot be read', 'cannot even be looked up'] as const)
    test(`quota is unavailable when the login ${failure} after a slow read: ${what}`, async t => {
      clock(t);
      const w = world(t);
      const { ids, shows, pauseAt } = await set(w);
      const result = await slowRead(t, w, pauseAt, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, () => {
        if (failure === 'is gone') w.state.auth.set(`anthropic:${ids[0]}`, { authenticated: false });
        else if (failure === 'cannot be read') w.state.auth.set(`anthropic:${ids[0]}`, new Error('offline'));
        else w.state.poolUnreadable = true;
      });
      assert.deepEqual(shown(result), ['unavailable']);
      assert.equal(result.accounts, undefined);
      w.login('anthropic', ids[0]!, 'a@example.invalid', 20, ids.length > 1);
      w.state.poolUnreadable = false;
      t.mock.timers.tick(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS);
      assert.deepEqual(members(await w.quota('anthropic')), shows);
    });
}

test('an account that leaves the pool only while its expired login is read again is not shown with the old quota', async t => {
  clock(t);
  const w = world(t);
  const { ids, pauseAt } = await SLOW_READS['a pool'](w);
  const result = await slowRead(t, w, pauseAt, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, () => {
    w.login('anthropic', ids[0]!, 'b@example.invalid', 55, true);
    w.state.outOfPool = ids[0]!;
  });
  assert.deepEqual([shown(result), result.accounts], [['unavailable'], undefined]);
  assert.equal(w.facts.known('anthropic', ids[0]!)?.identity, 'a@example.invalid');
  w.state.outOfPool = '';
  await later(t);
  assert.deepEqual(members(await w.quota('anthropic')), [45, 60]);
});

test('a login that cannot be read again is not replaced by the expired one', async t => {
  clock(t);
  const w = world(t);
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  const reads = w.usageReads.length;
  t.mock.timers.tick(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS);
  w.state.poolUnreadable = true;
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  assert.equal(w.usageReads.length, reads);
  assert.equal(w.facts.known('anthropic', 'default')?.authenticated, true);
  w.state.poolUnreadable = false;
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
});

for (const passes of [0, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS])
  test(`pool members that change during a read of ${passes} ms are not mixed with the ones already read`, async t => {
    clock(t);
    const w = world(t);
    const { ids, pauseAt } = await SLOW_READS['a pool'](w);
    const result = await slowRead(t, w, pauseAt, passes, () => updatePool('anthropic', pool =>
      ({ ...pool, accounts: pool.accounts.map(row => row.id === ids[1] ? { ...row, paused: true } : row) })));
    assert.deepEqual(shown(result), ['unavailable']);
    assert.deepEqual(members(await w.quota('anthropic')), [80]);
  });

test('revoked sharing or a changed owner during the first read stops before any usage read', async t => {
  for (const change of ['grant', 'owner'] as const) {
    const w = world(t);
    const gate = latch();
    w.state.beforeAuth = gate.pass;
    w.login('anthropic', 'default', 'a@example.invalid', 20);
    const pending = w.quota('anthropic');
    await gate.heldBy(pending);
    const generation = w.logins.quotaGeneration();
    if (change === 'grant') w.state.grant++;
    else w.state.owner = 'owner-b';
    assert.equal(w.logins.quotaGeneration() > generation, change === 'owner');
    gate.release();
    await assert.rejects(pending, /revoked/);
    assert.deepEqual(w.usageReads, []);
    if (change === 'owner') w.login('anthropic', 'default', 'b@example.invalid', 55);
    assert.deepEqual(shown(await w.quota('anthropic')), ['ready', change === 'owner' ? 45 : 80]);
  }
});

test('a hold during the first read shows nothing and reads no usage until the hold ends', async t => {
  const w = world(t);
  const gate = latch();
  w.state.beforeAuth = gate.pass;
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  const pending = w.quota('anthropic');
  await gate.heldBy(pending);
  const generation = w.logins.quotaGeneration();
  w.state.held = true;
  w.state.hold++;
  assert.ok(w.logins.quotaGeneration() > generation);
  gate.release();
  assert.deepEqual(shown(await pending), ['unavailable']);
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  assert.deepEqual(w.factReads, ['anthropic:default']);
  assert.deepEqual(w.usageReads, []);
  w.state.held = false;
  w.login('anthropic', 'default', 'b@example.invalid', 55);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 45]);
});

test('only accounts that can serve the provider are read, and an account removed meanwhile is not shown', async t => {
  const w = world(t);
  const [first, second] = await w.pool('anthropic', 'first', 'second');
  w.state.bound.delete('anthropic');
  w.login('anthropic', first!, 'a@example.invalid', 10, true);
  w.login('anthropic', second!, 'b@example.invalid', 30, true);
  const pause = (id: string) => updatePool('anthropic', pool => ({ ...pool,
    accounts: pool.accounts.map(row => row.id === id ? { ...row, paused: true } : row) }));
  await pause(second!);
  assert.deepEqual(members(await w.quota('anthropic')), [90]);
  assert.deepEqual(w.factReads, [`anthropic:${first}`]);
  const gate = latch();
  w.facts.invalidate('anthropic', first!, 'login');
  w.state.beforeAuth = gate.pass;
  const pending = w.quota('anthropic');
  await gate.heldBy(pending);
  await pause(first!);
  gate.release();
  assert.deepEqual(shown(await pending), ['unavailable']);
  w.factReads.length = 0;
  for (const id of ['byok', 'xai', XAI_EXTRA, 'acp-plugin:sample-plugin:sample']) await w.quota(id);
  assert.deepEqual(w.factReads, []);
});

test('a sign-in in progress and a closed share show no quota', async t => {
  const w = world(t);
  w.login('anthropic', 'default', 'a@example.invalid', 20);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  w.state.signingIn.add('anthropic:default');
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  w.state.signingIn.clear();
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  w.xaiLogin('xai', 'token-a', 36, 'a@example.invalid');
  w.facts.invalidate('anthropic', 'default', 'login');
  const reads = [w.factReads.length, w.usageReads.length];
  const generation = w.logins.quotaGeneration();
  w.logins.close();
  assert.ok(w.logins.quotaGeneration() > generation);
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  assert.deepEqual(shown(await w.quota('xai')), ['unavailable']);
  assert.deepEqual([w.factReads.length, w.usageReads.length], reads);
  assert.equal((await w.facts.facts('anthropic', 'default', () => {}))?.authenticated, true);
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  assert.equal(w.usageReads.length, reads[1]);
});

for (const id of ['xai', XAI_EXTRA]) {
  test('xAI quota follows the xAI login of its own account: ' + id, async t => {
    clock(t);
    const w = world(t);
    const next = async () => { await later(t); return shown(await w.quota(id)); };
    assert.deepEqual(await next(), ['unavailable']);
    assert.deepEqual(w.usageReads, []);
    w.xaiLogin(id, 'token-a', 36, 'a@example.invalid');
    assert.deepEqual(await next(), ['unavailable']);
    assert.deepEqual(await next(), ['ready', 64]);
    assert.deepEqual(w.xaiReads, ['token-a']);
    const reads = w.usageReads.length;
    assert.deepEqual(await next(), ['ready', 64]);
    assert.equal(w.usageReads.length, reads);

    w.xaiLogin(id, 'token-b', 71, 'b@example.invalid');
    assert.deepEqual(await next(), ['unavailable']);
    assert.deepEqual(await next(), ['ready', 29]);

    w.grok.service().logoutGrok(id);
    const signedOut = w.usageReads.length;
    assert.deepEqual(await next(), ['unavailable']);
    assert.equal(w.usageReads.length, signedOut);
    assert.deepEqual(w.xaiReads, ['token-a', 'token-b']);
    assert.deepEqual(w.factReads, []);
  });
}

test('xAI usage read across a login change is dropped, even when the same account signs in again', async t => {
  clock(t);
  for (const identity of ['b@example.invalid', 'a@example.invalid']) {
    const w = world(t);
    w.xaiLogin('xai', 'token-a', 36, 'a@example.invalid');
    await w.quota('xai');
    await later(t);
    const gate = latch();
    w.state.beforeUsage = gate.pass;
    const pending = w.quota('xai');
    await gate.heldBy(pending);
    w.xaiLogin('xai', 'token-b', 71, identity);
    w.state.beforeUsage = async () => {};
    gate.release();
    assert.deepEqual(shown(await pending), ['unavailable']);
    await w.quota('xai');
    await later(t);
    assert.deepEqual(shown(await w.quota('xai')), ['ready', 29]);
  }
});

test('xAI quota is not carried over a hold, a new owner or a restarted login service', async t => {
  clock(t);
  for (const change of ['hold', 'owner', 'service'] as const) {
    const w = world(t);
    w.xaiLogin('xai', 'token-a', 36, 'a@example.invalid');
    await w.quota('xai');
    await later(t);
    assert.deepEqual(shown(await w.quota('xai')), ['ready', 64]);
    const reads = w.usageReads.length;
    const before = w.logins.standaloneLogin('xai');
    if (change === 'hold') {
      w.state.held = true;
      w.state.hold++;
      assert.equal(w.logins.standaloneLogin('xai'), null);
      assert.deepEqual(shown(await w.quota('xai')), ['unavailable']);
      assert.equal(w.usageReads.length, reads);
      w.state.held = false;
    } else if (change === 'owner') {
      w.state.owner = 'owner-b';
      commitVolatileAppSession('cloud', 'owner-b', true);
      assert.equal(w.logins.standaloneLogin('xai'), 'not-applicable');
      assert.deepEqual(shown(await w.quota('xai')), ['unavailable']);
      assert.equal(w.usageReads.length, reads);
      continue;
    } else w.grok.restart('xai');
    const after = w.logins.standaloneLogin('xai');
    assert.ok(before && after && before !== 'not-applicable' && after !== 'not-applicable');
    assert.equal(after.usageFingerprint, before.usageFingerprint);
    assert.ok(after.generation > before.generation);
    await w.quota('xai');
    assert.equal(w.usageReads.length, reads + 1);
  }
});

test('an xAI login replaced or removed by the desktop during a hold is not used until this computer reads it again', async t => {
  clock(t);
  for (const id of ['xai', XAI_EXTRA]) {
    for (const replaced of [true, false]) {
      const w = world(t);
      w.xaiLogin(id, 'token-a', 36, 'a@example.invalid');
      await w.quota(id);
      await later(t);
      assert.deepEqual(shown(await w.quota(id)), ['ready', 64]);
      const reads = w.usageReads.length;
      w.state.held = true;
      w.state.hold++;
      if (replaced) w.grok.writtenByDesktop(id, 'token-b', 'b@example.invalid');
      else w.grok.removedByDesktop(id);
      w.state.held = false;
      await later(t);
      assert.equal(w.grok.service().peekGrokAccessToken(id), 'token-a');
      assert.deepEqual(shown(await w.quota(id)), ['unavailable']);
      assert.equal(w.usageReads.length, reads);
      if (!replaced) continue;
      w.xaiUsage.set('token-b', 71);
      w.grok.service().resetGrokOAuthMemoryCache(id);
      await w.quota(id);
      await later(t);
      assert.deepEqual(shown(await w.quota(id)), ['ready', 29]);
    }
  }
});

test('an xAI login needs no account name, and other providers still need their own login', async t => {
  clock(t);
  const w = world(t);
  const listed = w.state.providers;
  w.state.providers = [...listed.filter(row => row.id !== 'xai'), view('xai'), view('claude-extra', 'claude')];
  assert.deepEqual(shown(await w.quota('xai')), ['unsupported']);
  w.state.providers = [...listed, view('claude-extra', 'claude')];
  w.xaiLogin('xai', 'token-a', 36);
  await w.quota('xai');
  await later(t);
  assert.deepEqual(shown(await w.quota('xai')), ['ready', 64]);
  w.usageReads.length = 0;
  w.xaiLogin('claude-extra', 'token-other', 5, 'a@example.invalid');
  assert.equal(w.logins.standaloneLogin('claude-extra'), 'not-applicable');
  assert.deepEqual(shown(await w.quota('claude-extra')), ['unavailable']);
  assert.deepEqual(shown(await w.quota('anthropic')), ['unavailable']);
  assert.deepEqual(shown(await w.quota('openai')), ['unavailable']);
  assert.deepEqual(w.usageReads, []);
});

test('an xAI login without an account name is a new login after signing in, signing out or a reset, but not after a renewal', async t => {
  for (const id of ['xai', XAI_EXTRA]) {
    const w = world(t);
    const stamp = () => {
      const login = w.logins.standaloneLogin(id);
      assert.ok(login && login !== 'not-applicable');
      assert.ok(login.usageFingerprint.trim());
      return login;
    };
    if (id === 'xai') bindNativeProviderAuth('xai');
    w.grok.signIn(id, 'token-a', undefined, 60_000);
    const first = stamp();
    assert.equal(await w.grok.renewTo(id, 'token-a2'), 'token-a2');
    assert.deepEqual(stamp(), first);
    w.grok.signIn(id, 'token-b');
    const second = stamp();
    w.grok.service().resetGrokOAuthMemoryCache(id);
    const third = stamp();
    w.grok.service().logoutGrok(id);
    assert.equal(w.logins.standaloneLogin(id), 'not-applicable');
    w.xaiLogin(id, 'token-b', 71);
    const stamps = [first, second, third, stamp()].map(login => JSON.stringify(login));
    assert.equal(new Set(stamps).size, 4);
  }
});

test('two xAI accounts keep separate logins and never expose the account name', async t => {
  clock(t);
  const w = world(t);
  w.xaiLogin('xai', 'token-a', 36, 'a@example.invalid');
  w.xaiLogin(XAI_EXTRA, 'token-b', 71, 'b@example.invalid');
  await w.quota('xai');
  await w.quota(XAI_EXTRA);
  await later(t);
  const [first, second] = [await w.quota('xai'), await w.quota(XAI_EXTRA)];
  assert.deepEqual([shown(first), shown(second)], [['ready', 64], ['ready', 29]]);
  const stamps = [w.logins.standaloneLogin('xai'), w.logins.standaloneLogin(XAI_EXTRA)];
  assert.doesNotMatch(JSON.stringify([first, second, stamps]), /example\.invalid|token-/);
  const untouched = w.logins.standaloneLogin('xai');
  w.xaiLogin(XAI_EXTRA, 'token-c', 12, 'c@example.invalid');
  assert.deepEqual(w.logins.standaloneLogin('xai'), untouched);
  assert.notDeepEqual(w.logins.standaloneLogin(XAI_EXTRA), stamps[1]);
});

test('idle cacheOnly Host pool quota reads preserve cached quota after usage TTL without probing live usage and drop stale quota on account switch', async t => {
  clock(t);
  const w = world(t);
  const [slot] = await w.pool('anthropic', 'member');
  w.state.bound.delete('anthropic');
  w.login('anthropic', slot!, 'alice@example.invalid', 20, true);
  assert.deepEqual(shown(await w.quota('anthropic')), ['ready', 80]);
  assert.deepEqual(w.factUsageReads, [`anthropic:${slot}`]);
  w.factUsageReads.length = 0;

  t.mock.timers.tick(15 * 60_000);
  const idle = await w.accounts('anthropic', { cacheOnly: true });
  assert.equal(idle.length, 1);
  assert.equal(idle[0]?.state, 'ready');
  assert.equal(idle[0]?.windows[0]?.remainingPercent, 80);
  assert.deepEqual(w.factUsageReads, []);

  w.login('anthropic', slot!, 'bob@example.invalid', 50, true);
  t.mock.timers.tick(31_000);
  const switched = await w.accounts('anthropic', { cacheOnly: true });
  assert.equal(switched.length, 1);
  assert.equal(switched[0]?.state, 'unavailable');
  assert.deepEqual(w.factUsageReads, []);

  const liveAfterSwitch = await w.quota('anthropic');
  assert.deepEqual(shown(liveAfterSwitch), ['ready', 50]);
  assert.deepEqual(w.factUsageReads, [`anthropic:${slot}`]);
});
