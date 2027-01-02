import '../loaders/test-home.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { providerGroupCodexUsageFromReads } from '../../../desktop/src/main/provider-group/usage.js';
import { accountOwnerPrefix, defaultPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionAccountConfig,
  type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSubscriptionAccountFacts, subscriptionCredentialFingerprint, type SubscriptionAccountChange,
  type SubscriptionAccountFactsReaders } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

const START = 1_900_000_000_000;
const ok = () => {};
const refused = { code: 'PRECONDITION_FAILED' };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
type ClaudeStatus = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['refreshClaudeCliLoginStatus']>>;
type ClaudeUsage = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['readClaudeCliPlanUsage']>>;

function writeCodexLogin(directory: string, email: string, workspace: string) {
  const token = `fake-access-${randomUUID()}`;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({
    account: { email }, tokens: { access_token: token, account_id: workspace },
  }));
  return token;
}

function writeModelSnapshot(accountId: string, accountKey: string, slugs: string[]) {
  const file = ownerScopedUserDataPath('model-discovery', `codex-pool-${accountId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ accountKey, confirmedAt: START - 60_000,
    entries: slugs.map(slug => ({ slug, visibility: 'list', supported_in_api: true })) }));
}

function rateLimits(usedPercent: number, creditExpiresAt: number) {
  return {
    rateLimits: { limitId: 'codex', planType: 'plus',
      primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor((START + 3_600_000) / 1000) }, secondary: null },
    rateLimitResetCredits: { credits: [
      { status: 'available', resetType: 'codexRateLimits', expiresAt: creditExpiresAt },
      { status: 'used', resetType: 'codexRateLimits', expiresAt: creditExpiresAt + 1 },
    ] },
  };
}

async function fixture(t: TestContext, pools: Partial<Record<SubscriptionProvider, Partial<SubscriptionAccountConfig>[]>>) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-account-facts-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const ids: Record<string, string> = {};
  for (const provider of ['openai', 'anthropic'] as const) {
    const rows = (pools[provider] ?? []).map(account => {
      const id = account.id ?? `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
      return { ...DEFAULT_SUBSCRIPTION_ACCOUNT, ...account, id };
    });
    rows.forEach((row, index) => { ids[`${provider}${index}`] = row.id; });
    if (rows.length) await updatePool(provider, () => ({ ...defaultPool(), accounts: rows }));
  }
  const state = {
    now: START, owner: 'owner-a', held: false, hold: 0, signing: new Set<string>(),
    claude: new Map<string, ClaudeStatus | Error | Promise<ClaudeStatus>>(),
    claudeUsage: new Map<string, ClaudeUsage | Error>(),
    codex: new Map<string, unknown>(),
    statusCalls: [] as { configDir?: string; force?: boolean; requireFresh?: boolean }[],
    usageCalls: [] as (string | undefined)[],
    codexCalls: [] as string[],
  };
  const deps: HostSubscriptionAccountFactsDeps = {
    owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold, now: () => state.now,
    codexHome: () => path.join(tmp, 'codex-home'),
    signingIn: (provider, accountId) => state.signing.has(`${provider}:${accountId}`),
    claude: {
      async refreshClaudeCliLoginStatus(options) {
        state.statusCalls.push({ ...options });
        const value = state.claude.get(options?.configDir ?? '~');
        if (value instanceof Error) throw value;
        return value ?? { loggedIn: false };
      },
      async readClaudeCliPlanUsage(configDir) {
        state.usageCalls.push(configDir);
        const value = state.claudeUsage.get(configDir ?? '~');
        if (value instanceof Error) throw value;
        return value ?? null;
      },
    },
    codexRateLimits: {
      async readRateLimits(providerId) {
        state.codexCalls.push(providerId ?? '');
        const value = state.codex.get(providerId ?? '');
        if (value instanceof Error) throw value;
        return value as Awaited<ReturnType<HostSubscriptionAccountFactsDeps['codexRateLimits']['readRateLimits']>>;
      },
    },
  };
  const source = createHostSubscriptionAccountFactsSource(deps);
  cleanup.after(() => source.close());
  return { tmp, ids, state, source };
}

function tree(root: string): string[] {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      rows.push(`${path.relative(root, full)}:${entry.isDirectory() ? 'd' : stat.size}:${stat.mtimeMs}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return rows;
}

test('an OpenAI pool account reports its own login, quota, reset credits and confirmed models', async t => {
  const dir = path.join(os.tmpdir(), `facts-a-${randomUUID()}`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeCodexLogin(dir, 'a@example.invalid', 'workspace-a');
  const accountKey = codexAccountDisplayKey('a@example.invalid', 'workspace-a')!;
  const f = await fixture(t, { openai: [{ linkedLogin: { directory: dir, identity: 'a@example.invalid', accountKey } }] });
  const id = f.ids.openai0!;
  writeModelSnapshot(id, accountKey, ['gpt-5.2', 'gpt-5.2-codex']);
  const raw = rateLimits(40, Math.floor((START + 86_400_000) / 1000));
  f.state.codex.set(`openai-account:${id}`, raw);
  assert.deepEqual(await f.source.facts('openai', id, ok), {
    authenticated: true, identity: 'a@example.invalid', accountKey,
    usage: { codexUsage: providerGroupCodexUsageFromReads(null, raw, START), codexResetCreditExpiries: [START + 86_400_000] },
    models: ['gpt-5.2', 'gpt-5.2-codex'],
  });
  assert.deepEqual(f.state.codexCalls, [`openai-account:${id}`]);
  assert.deepEqual(f.source.known('openai', id)?.models, ['gpt-5.2', 'gpt-5.2-codex']);
});

test('a linked OpenAI login that switched account or workspace, an API key login and an unbound default read as signed out', async t => {
  const dir = path.join(os.tmpdir(), `facts-b-${randomUUID()}`);
  const keyDir = path.join(os.tmpdir(), `facts-k-${randomUUID()}`);
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(keyDir, { recursive: true, force: true }); });
  writeCodexLogin(dir, 'other@example.invalid', 'workspace-a');
  fs.mkdirSync(keyDir, { recursive: true });
  fs.writeFileSync(path.join(keyDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fake-test-key' }));
  const accountKey = codexAccountDisplayKey('b@example.invalid', 'workspace-a')!;
  const f = await fixture(t, { openai: [
    { linkedLogin: { directory: dir, identity: 'b@example.invalid', accountKey } },
    { linkedLogin: { directory: keyDir, identity: 'k@example.invalid', accountKey: codexAccountDisplayKey('k@example.invalid', 'workspace-k')! } },
    {},
  ] });
  const unlinkedDir = path.join(os.homedir(), `.codex-${f.ids.openai2!}`);
  const defaultDir = path.join(os.homedir(), '.codex');
  t.after(() => { fs.rmSync(unlinkedDir, { recursive: true, force: true }); fs.rmSync(defaultDir, { recursive: true, force: true }); });
  fs.mkdirSync(unlinkedDir, { recursive: true });
  fs.writeFileSync(path.join(unlinkedDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fake-test-key' }));
  writeCodexLogin(defaultDir, 'default@example.invalid', 'workspace-default');
  const id = f.ids.openai0!;
  writeModelSnapshot(id, accountKey, ['gpt-5.2']);
  assert.deepEqual(await f.source.facts('openai', id, ok), { authenticated: false, identity: 'b@example.invalid' });
  writeCodexLogin(dir, 'B@example.invalid', 'workspace-b');
  f.source.invalidate('openai', id, 'account-switch');
  assert.deepEqual(await f.source.facts('openai', id, ok), { authenticated: false, identity: 'b@example.invalid' });
  writeCodexLogin(dir, ' B@example.invalid ', 'workspace-a');
  f.source.invalidate('openai', id, 'login');
  assert.equal((await f.source.facts('openai', id, ok))?.accountKey, accountKey);
  assert.deepEqual(await f.source.facts('openai', f.ids.openai1!, ok), { authenticated: false, identity: 'k@example.invalid' });
  assert.deepEqual(await f.source.facts('openai', f.ids.openai2!, ok), { authenticated: false });
  assert.deepEqual(await f.source.facts('openai', 'default', ok), { authenticated: false });
  assert.deepEqual(f.state.codexCalls, [`openai-account:${id}`]);
  assert.equal(await f.source.facts('openai', `cindy-${accountOwnerPrefix()}-${randomUUID()}`, ok), null);
});

test('reads inside thirty seconds come from cache, concurrent reads share one read, and quota is reused for three minutes', async t => {
  const dir = path.join(os.tmpdir(), `facts-c-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = await fixture(t, { anthropic: [{ linkedLogin: { directory: dir, identity: 'c@example.invalid' } }] });
  const id = f.ids.anthropic0!;
  const status = deferred<ClaudeStatus>();
  f.state.claude.set(dir, status.promise);
  f.state.claudeUsage.set(dir, { rateLimits: { five_hour: { utilization: 30, resets_at: new Date(START + 3_600_000).toISOString() } } } as ClaudeUsage);
  const both = Promise.all([f.source.facts('anthropic', id, ok), f.source.facts('anthropic', id, ok)]);
  status.resolve({ loggedIn: true, email: 'c@example.invalid' });
  const [first, second] = await both;
  assert.equal(first?.authenticated, true);
  assert.ok(first?.usage?.claudeUsage);
  assert.deepEqual(second, first);
  assert.deepEqual(f.state.statusCalls, [{ configDir: dir, force: true, requireFresh: true }]);
  assert.equal(f.state.usageCalls.length, 1);
  f.state.now = START + 29_999;
  await f.source.facts('anthropic', id, ok);
  assert.equal(f.state.statusCalls.length, 1);
  f.state.now = START + 30_000;
  f.state.claude.set(dir, { loggedIn: true, email: 'c@example.invalid' });
  assert.deepEqual((await f.source.facts('anthropic', id, ok))?.usage, first?.usage);
  assert.equal(f.state.statusCalls.length, 2);
  assert.equal(f.state.usageCalls.length, 1);
  f.state.now = START + 180_000;
  await f.source.facts('anthropic', id, ok);
  assert.equal(f.state.statusCalls.length, 3);
  assert.equal(f.state.usageCalls.length, 2);
});

test('Claude reads follow the saved identities, refuse a mismatched long-lived token and pause quota reads after a failure', async t => {
  const f = await fixture(t, { anthropic: [
    { reloginIdentity: 'r@example.invalid' },
    { lastConfirmedIdentity: 'l@example.invalid', longLivedToken: { verification: 'mismatch' } },
    { lastConfirmedIdentity: 'q@example.invalid' },
  ] });
  const [relogin, mismatch, quota] = [f.ids.anthropic0!, f.ids.anthropic1!, f.ids.anthropic2!];
  const dirOf = (id: string) => path.join(os.homedir(), `.claude-${id}`);
  f.state.claude.set(dirOf(relogin), { loggedIn: true, email: 'someone-else@example.invalid' });
  assert.deepEqual(await f.source.facts('anthropic', relogin, ok), { authenticated: false, identity: 'r@example.invalid' });
  assert.deepEqual(f.state.statusCalls.at(-1), { configDir: dirOf(relogin), force: true, requireFresh: true });
  f.state.claude.set(dirOf(mismatch), { loggedIn: true, longLivedToken: 'settings' });
  assert.deepEqual(await f.source.facts('anthropic', mismatch, ok), { authenticated: false, identity: 'l@example.invalid' });
  assert.deepEqual(f.state.statusCalls.at(-1), { configDir: dirOf(mismatch) });
  f.state.claude.set(dirOf(quota), { loggedIn: false });
  assert.deepEqual(await f.source.facts('anthropic', quota, ok), { authenticated: false, identity: 'q@example.invalid' });
  f.state.claude.set(dirOf(quota), { loggedIn: true, email: 'q@example.invalid' });
  f.source.invalidate('anthropic', quota, 'login');
  const before = f.state.usageCalls.length;
  assert.deepEqual(await f.source.facts('anthropic', quota, ok), { authenticated: true, identity: 'q@example.invalid' });
  assert.equal(f.state.usageCalls.length, before + 1);
  f.state.now = START + 30_000;
  await f.source.facts('anthropic', quota, ok);
  assert.equal(f.state.usageCalls.length, before + 1);
  f.state.now = START + 180_000;
  await f.source.facts('anthropic', quota, ok);
  assert.equal(f.state.usageCalls.length, before + 2);
  assert.equal(f.state.usageCalls.every(dir => dir === dirOf(quota)), true);
});

test('a failed read is unavailable with the saved identity, retried after three seconds, and unreachable OpenAI reads back off to a minute', async () => {
  let now = START;
  let reads = 0;
  const openaiReads: number[] = [];
  const failure = Object.assign(new Error('connection closed'), { unreachableForTest: true });
  const pool = (provider: SubscriptionProvider) => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: 'acct',
    ...(provider === 'anthropic' ? { lastConfirmedIdentity: 'saved@example.invalid' } : {}) }] });
  const readers: SubscriptionAccountFactsReaders = {
    pool, defaultBound: () => true, signingIn: () => false,
    async readAuth(provider) { if (provider === 'openai') openaiReads.push(now); else reads++; throw failure; },
    async readUsage() { return undefined; },
    async readModels() { return undefined; },
    unreachable: error => (error as { unreachableForTest?: boolean }).unreachableForTest === true,
  };
  const source = createHostSubscriptionAccountFacts(readers, { owner: () => 'owner-a', held: () => false, holdGeneration: () => 0, now: () => now });
  assert.deepEqual(await source.facts('anthropic', 'acct', ok), { authenticated: false, unavailable: true, identity: 'saved@example.invalid' });
  now += 2_999;
  await source.facts('anthropic', 'acct', ok);
  assert.equal(reads, 1);
  now += 1;
  await source.facts('anthropic', 'acct', ok);
  assert.equal(reads, 2);
  for (let step = 0; step < 300 && openaiReads.length < 8; step++) {
    assert.deepEqual(await source.facts('openai', 'acct', ok), { authenticated: false, unavailable: true });
    now += 1_000;
  }
  assert.deepEqual(openaiReads.slice(1).map((at, index) => at - openaiReads[index]!),
    [3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000]);
  source.close();
});

test('with a reserve set, ChatGPT usage is read again after thirty seconds and Claude usage only near the reserve; without one both keep it for three minutes', async () => {
  const seconds = (value: number) => value * 1_000;
  for (const [provider, used, reservePercent, expected] of [
    ['openai', 20, 10, [0, 30, 60, 90, 120, 150, 180]], ['openai', 95, 0, [0, 180]],
    ['anthropic', 85, 10, [0, 30, 60, 90, 120, 150, 180]], ['anthropic', 50, 10, [0, 180]], ['anthropic', 95, 0, [0, 180]],
  ] as const) {
    let now = START;
    const reads: number[] = [];
    const source = usageReads(provider, () => now, async () => { reads.push((now - START) / 1_000); return used; });
    for (; now <= START + seconds(180); now += seconds(10)) await source.facts(provider, 'acct', ok, { reservePercent });
    assert.deepEqual(reads, expected, `${provider} at ${used}% with reserve ${reservePercent}`);
    source.close();
  }
});

test('a check against the reserve does not settle for an older reading another caller is still waiting on, and failed readings wait thirty seconds', async () => {
  let now = START;
  let used: number | undefined = 50;
  let reads = 0;
  const source = usageReads('openai', () => now, async () => { reads++; return used; });
  const usedPercent = (facts: { usage?: { codexUsage?: unknown } } | null) =>
    (facts?.usage?.codexUsage as ReturnType<typeof providerGroupCodexUsageFromReads> | undefined)?.appServerBuckets?.codex?.primary?.usedPercent;
  await source.facts('openai', 'acct', ok);
  now += 60_000;
  used = 95;
  const [ordinary, guarded] = await Promise.all([source.facts('openai', 'acct', ok), source.facts('openai', 'acct', ok, { reservePercent: 10 })]);
  assert.deepEqual([usedPercent(ordinary), usedPercent(guarded), reads], [50, 95, 2]);

  used = undefined;
  now += 30_000;
  for (let step = 0; step < 3; step++) assert.equal(usedPercent(await source.facts('openai', 'acct', ok, { reservePercent: 10 })), 95);
  assert.equal(reads, 3);
  now += 30_000;
  await source.facts('openai', 'acct', ok, { reservePercent: 10 });
  assert.equal(reads, 4);
  source.close();
});

test('a check of a linked login never settles for a read that began before another program replaced the login', async () => {
  for (const provider of ['anthropic', 'openai'] as const) {
    let who = 'a@example.invalid';
    let logins = 0;
    const keyOf = (identity: string) => `${identity}|workspace-1`;
    const quota = deferred<undefined>();
    const asked = deferred<void>();
    const second = deferred<void>();
    const secondStarted = deferred<void>();
    const source = createHostSubscriptionAccountFacts({
      pool: () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: 'acct', linkedLogin: { directory: '/fake', identity: 'a@example.invalid',
        ...(provider === 'openai' ? { accountKey: keyOf('a@example.invalid') } : {}) } }] }),
      defaultBound: () => true, signingIn: () => false,
      async readAuth() {
        const seen = { authenticated: true, identity: who, ...(provider === 'openai' ? { accountKey: keyOf(who) } : {}) };
        if (++logins === 2) { secondStarted.resolve(); await second.promise; }
        return seen;
      },
      async readUsage() { asked.resolve(); return quota.promise; },
      async readModels() { return undefined; },
      unreachable: () => false,
    }, { owner: () => 'owner-a', held: () => false, holdGeneration: () => 0, now: () => START });

    const background = source.facts(provider, 'acct', ok);
    await asked.promise;
    who = 'b@example.invalid';
    const checks = [source.facts(provider, 'acct', ok, { fresh: true }), source.facts(provider, 'acct', ok, { fresh: true })];
    quota.resolve(undefined);
    await secondStarted.promise;
    who = 'a@example.invalid';
    const last = source.facts(provider, 'acct', ok, { fresh: true });
    second.resolve();

    assert.equal((await background)?.authenticated, true, provider);
    for (const check of checks) assert.deepEqual(await check, { authenticated: false, identity: 'a@example.invalid' }, provider);
    assert.equal((await last)?.authenticated, true, `${provider}: a check made after that read began gets its own`);
    assert.equal(logins, 3, `${provider}: checks waiting together share one new read`);
    source.close();
  }
});

test('a check waiting its turn starts no login read once the desktop app holds the profile', async () => {
  for (const [fresh, reservePercent] of [[true, 0], [false, 10]] as const) {
    const s = { held: false, hold: 0, logins: 0 };
    const quota = deferred<undefined>();
    const asked = deferred<void>();
    const source = createHostSubscriptionAccountFacts({
      pool: () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: 'acct' }] }),
      defaultBound: () => true, signingIn: () => false,
      async readAuth() { s.logins++; return { authenticated: true, identity: 'a@example.invalid', accountKey: 'a@example.invalid|workspace-1' }; },
      async readUsage() { asked.resolve(); return quota.promise; },
      async readModels() { return undefined; },
      unreachable: () => false,
    }, { owner: () => 'owner-a', held: () => s.held, holdGeneration: () => s.hold, now: () => START });

    const background = assert.rejects(source.facts('openai', 'acct', ok), refused);
    await asked.promise;
    const waiting = assert.rejects(source.facts('openai', 'acct', ok, { fresh, reservePercent }), refused);
    s.held = true;
    s.hold = 1;
    quota.resolve(undefined);
    await Promise.all([background, waiting]);

    assert.equal(s.logins, 1, fresh ? 'fresh check' : 'reserve check');
    source.close();
  }
});

test('hold, owner change and close drop cached facts and discard a read in flight', async t => {
  const dir = path.join(os.tmpdir(), `facts-d-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = await fixture(t, { anthropic: [{ linkedLogin: { directory: dir, identity: 'd@example.invalid' } }] });
  const id = f.ids.anthropic0!;
  f.state.claude.set(dir, { loggedIn: true, email: 'd@example.invalid' });
  assert.equal((await f.source.facts('anthropic', id, ok))?.authenticated, true);
  f.state.held = true;
  await assert.rejects(f.source.facts('anthropic', id, ok), refused);
  assert.equal(f.source.known('anthropic', id), null);
  f.state.held = false;
  assert.equal((await f.source.facts('anthropic', id, ok))?.authenticated, true);
  assert.equal(f.state.statusCalls.length, 2);
  const held = deferred<ClaudeStatus>();
  f.state.claude.set(dir, held.promise);
  f.state.now = START + 30_000;
  const duringHold = f.source.facts('anthropic', id, ok);
  f.state.held = true;
  f.state.hold = 1;
  held.resolve({ loggedIn: true, email: 'd@example.invalid' });
  await assert.rejects(duringHold, refused);
  f.state.held = false;
  const switching = deferred<ClaudeStatus>();
  f.state.claude.set(dir, switching.promise);
  const duringSwitch = f.source.facts('anthropic', id, ok);
  f.state.owner = 'owner-b';
  assert.equal(f.source.known('anthropic', id), null);
  switching.resolve({ loggedIn: true, email: 'old-owner@example.invalid' });
  f.state.claude.set(dir, { loggedIn: false });
  assert.deepEqual(await duringSwitch, { authenticated: false, identity: 'd@example.invalid' });
  const beforeRoundTrip = f.state.statusCalls.length;
  f.state.owner = 'owner-c';
  assert.deepEqual(await f.source.facts('anthropic', 'default', ok), { authenticated: false });
  f.state.owner = 'owner-b';
  f.state.claude.set(dir, { loggedIn: true, email: 'd@example.invalid' });
  assert.equal((await f.source.facts('anthropic', id, ok))?.authenticated, true);
  assert.equal(f.state.statusCalls.length, beforeRoundTrip + 1);
  const stale = () => { throw Object.assign(new Error('request ended'), { code: 'OWNER_CHANGED' }); };
  await assert.rejects(f.source.facts('anthropic', id, stale), { code: 'OWNER_CHANGED' });
  assert.equal(f.state.statusCalls.length, beforeRoundTrip + 1);
  f.source.close();
  assert.equal(f.source.known('anthropic', id), null);
  await assert.rejects(f.source.facts('anthropic', id, ok), refused);
});

test('sign-out, login, account switch and quota reset discard the account read in flight and are announced', async t => {
  const dir = path.join(os.tmpdir(), `facts-e-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = await fixture(t, { anthropic: [{ linkedLogin: { directory: dir, identity: 'e@example.invalid' } }, {}] });
  const id = f.ids.anthropic0!;
  const changes: SubscriptionAccountChange[] = [];
  const stop = f.source.onAccountChange(change => changes.push(change));
  f.source.onAccountChange(() => { throw new Error('listener failure stays local'); });
  const signingOut = deferred<ClaudeStatus>();
  f.state.claude.set(dir, signingOut.promise);
  const pending = f.source.facts('anthropic', id, ok);
  f.source.invalidate('anthropic', id, 'logout');
  signingOut.resolve({ loggedIn: true, email: 'e@example.invalid' });
  f.state.claude.set(dir, { loggedIn: false });
  assert.deepEqual(await pending, { authenticated: false, identity: 'e@example.invalid' });
  assert.equal(f.state.statusCalls.length, 2);
  assert.deepEqual(f.state.usageCalls, []);
  f.state.claude.set(dir, { loggedIn: true, email: 'e@example.invalid' });
  f.source.invalidate('anthropic', null, 'login');
  assert.equal((await f.source.facts('anthropic', id, ok))?.authenticated, true);
  f.source.invalidate('anthropic', id, 'quota-reset');
  f.source.rejectCredential('anthropic', id, { owner: f.state.owner });
  assert.equal(f.source.known('anthropic', id), null);
  const other = f.ids.anthropic1!;
  const otherDir = path.join(os.homedir(), `.claude-${other}`);
  f.state.claude.set(otherDir, { loggedIn: true, email: 'first@example.invalid' });
  await f.source.facts('anthropic', other, ok);
  f.state.now = START + 30_000;
  f.state.claude.set(otherDir, { loggedIn: true, email: 'second@example.invalid' });
  assert.equal((await f.source.facts('anthropic', other, ok))?.identity, 'second@example.invalid');
  stop();
  f.source.invalidate('anthropic', other, 'logout');
  assert.deepEqual(changes, [
    { provider: 'anthropic', accountId: id, reason: 'logout' },
    { provider: 'anthropic', accountId: null, reason: 'login' },
    { provider: 'anthropic', accountId: id, reason: 'quota-reset' },
    { provider: 'anthropic', accountId: id, reason: 'token-invalidated' },
    { provider: 'anthropic', accountId: other, reason: 'account-switch' },
  ]);
});

test('a rejected OpenAI token keeps the account signed out until the token changes, and a rejected Claude login for one cache window', async t => {
  const dir = path.join(os.tmpdir(), `facts-f-${randomUUID()}`);
  const claudeDir = path.join(os.tmpdir(), `facts-g-${randomUUID()}`);
  fs.mkdirSync(claudeDir, { recursive: true });
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(claudeDir, { recursive: true, force: true }); });
  const first = writeCodexLogin(dir, 'f@example.invalid', 'workspace-f');
  const accountKey = codexAccountDisplayKey('f@example.invalid', 'workspace-f')!;
  const f = await fixture(t, {
    openai: [{ linkedLogin: { directory: dir, identity: 'f@example.invalid', accountKey } }],
    anthropic: [{ linkedLogin: { directory: claudeDir, identity: 'g@example.invalid' } }],
  });
  const id = f.ids.openai0!;
  const claudeId = f.ids.anthropic0!;
  const changes: SubscriptionAccountChange[] = [];
  f.source.onAccountChange(change => changes.push(change));
  assert.equal((await f.source.facts('openai', id, ok))?.authenticated, true);
  f.source.rejectCredential('openai', id, { owner: f.state.owner });
  assert.deepEqual(f.source.known('openai', id), { authenticated: false, identity: 'f@example.invalid' });
  assert.deepEqual(await f.source.facts('openai', id, ok), { authenticated: false, identity: 'f@example.invalid' });
  f.state.now = START + 30_000;
  assert.deepEqual(await f.source.facts('openai', id, ok), { authenticated: false, identity: 'f@example.invalid' });
  writeCodexLogin(dir, 'f@example.invalid', 'workspace-f');
  f.state.now = START + 60_000;
  assert.equal((await f.source.facts('openai', id, ok))?.authenticated, true);
  f.state.now = START + 90_000;
  const pending = f.source.facts('openai', id, ok);
  const second = writeCodexLogin(dir, 'f@example.invalid', 'workspace-f');
  f.source.rejectCredential('openai', id, { owner: f.state.owner, token: second });
  assert.deepEqual(await pending, { authenticated: false, identity: 'f@example.invalid' });
  f.state.now = START + 120_000;
  f.source.rejectCredential('openai', id, { owner: f.state.owner, token: first });
  f.state.now = START + 150_000;
  assert.deepEqual(await f.source.facts('openai', id, ok), { authenticated: false, identity: 'f@example.invalid' });
  writeCodexLogin(dir, 'f@example.invalid', 'workspace-f');
  f.state.now = START + 180_000;
  assert.equal((await f.source.facts('openai', id, ok))?.authenticated, true);
  f.state.claude.set(claudeDir, { loggedIn: true, email: 'g@example.invalid' });
  const quota = deferred<ClaudeUsage>();
  f.state.claudeUsage.set(claudeDir, quota.promise as unknown as ClaudeUsage);
  const reading = f.source.facts('anthropic', claudeId, ok);
  while (f.state.usageCalls.length === 0) await new Promise(resolve => setImmediate(resolve));
  f.source.rejectCredential('anthropic', claudeId, { owner: f.state.owner });
  quota.resolve(null);
  assert.deepEqual(await reading, { authenticated: false, identity: 'g@example.invalid' });
  assert.equal(f.state.usageCalls.length, 1);
  f.state.now = START + 209_999;
  f.source.invalidate('anthropic', claudeId, 'quota-reset');
  assert.deepEqual(await f.source.facts('anthropic', claudeId, ok), { authenticated: false, identity: 'g@example.invalid' });
  f.state.now = START + 210_000;
  f.source.invalidate('anthropic', claudeId, 'quota-reset');
  assert.equal((await f.source.facts('anthropic', claudeId, ok))?.authenticated, true);
  f.source.rejectCredential('anthropic', claudeId, { owner: f.state.owner });
  f.source.invalidate('anthropic', claudeId, 'login');
  assert.equal((await f.source.facts('anthropic', claudeId, ok))?.authenticated, true);
  assert.deepEqual(changes.map(change => change.reason), ['token-invalidated', 'token-invalidated', 'token-invalidated', 'token-invalidated',
    'quota-reset', 'quota-reset', 'token-invalidated', 'login']);
});

function usageReads(provider: SubscriptionProvider, now: () => number, read: () => Promise<number | undefined>) {
  return createHostSubscriptionAccountFacts({
    pool: () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: 'acct' }] }),
    defaultBound: () => true, signingIn: () => false,
    async readAuth() { return { authenticated: true, identity: 'a@example.invalid', ...(provider === 'openai' ? { accountKey: 'a@example.invalid|workspace-1' } : {}) }; },
    async readUsage() {
      const used = await read();
      const resetsAt = START / 1_000 + 86_400;
      return used === undefined ? undefined : provider === 'openai'
        ? { codexUsage: providerGroupCodexUsageFromReads(null, {
          rateLimits: { limitId: 'codex', primary: { usedPercent: used, windowDurationMins: 300, resetsAt }, secondary: null },
        }, now()) }
        : { claudeUsage: { updatedAt: now(), fiveHour: { utilization: used, resetsAt } } };
    },
    async readModels() { return undefined; },
    unreachable: () => false,
  } as unknown as SubscriptionAccountFactsReaders, { owner: () => 'owner-a', held: () => false, holdGeneration: () => 0, now });
}

function switchingSlots() {
  const s = { now: START, owner: 'owner-a', hold: 0, held: false, fail: false, unmarked: false,
    who: new Map<string, string | null>(), workspace: 'workspace-1', token: undefined as string | undefined };
  const changes: string[] = [];
  const source = createHostSubscriptionAccountFacts({
    pool: () => ({ ...defaultPool(), accounts: ['slot', 'other'].map(id => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id,
      lastConfirmedIdentity: 'saved@example.invalid' })) }),
    defaultBound: () => true, signingIn: () => false,
    async readAuth(provider, accountId) {
      if (s.fail) throw new Error('read failed');
      const who = s.who.get(accountId);
      if (!who) return { authenticated: false };
      if (s.unmarked) return { authenticated: true };
      return provider === 'openai' ? { authenticated: true, identity: who, accountKey: `${who.trim().toLowerCase()}|${s.workspace}`,
        ...(s.token ? { credential: subscriptionCredentialFingerprint(s.token) } : {}) }
        : { authenticated: true, identity: who };
    },
    async readUsage() { return undefined; },
    async readModels() { return undefined; },
    unreachable: () => false,
  }, { owner: () => s.owner, held: () => s.held, holdGeneration: () => s.hold, now: () => s.now });
  source.onAccountChange(change => changes.push(`${change.accountId}:${change.reason}`));
  const read = (provider: SubscriptionProvider, accountId = 'slot') => { s.now += 30_000; return source.facts(provider, accountId, ok); };
  return { s, changes, source, read };
}

test('a late rejection of a token the slot no longer uses leaves the newer login signed in instead of marking it signed out', async () => {
  for (const by of ['credential', 'token'] as const) {
    const f = switchingSlots();
    f.s.who.set('slot', 'a@example.invalid');
    f.s.token = 'fake-token-old';
    assert.equal((await f.read('openai'))?.authenticated, true, by);
    f.s.token = 'fake-token-new';
    assert.equal((await f.read('openai'))?.authenticated, true, by);
    f.source.rejectCredential('openai', 'slot', by === 'token' ? { owner: 'owner-a', token: 'fake-token-old' }
      : { owner: 'owner-a', credential: subscriptionCredentialFingerprint('fake-token-old') });
    assert.notEqual(f.source.known('openai', 'slot')?.authenticated, false, `${by}: what is known of the newer login never turns into signed out`);
    assert.equal((await f.source.facts('openai', 'slot', ok))?.authenticated, true, `${by}: the newer login is not marked signed out`);
    f.source.rejectCredential('openai', 'slot', { owner: 'owner-a', credential: subscriptionCredentialFingerprint('fake-token-new') });
    assert.equal((await f.source.facts('openai', 'slot', ok))?.authenticated, false, `${by}: rejecting the token in use still signs it out`);
    f.source.close();
  }
});

test('a late rejection of an old token never hides a newer login nobody has read yet: the next read looks at the login again, however often the old token fails', async () => {
  for (const by of ['credential', 'token'] as const) {
    const f = switchingSlots();
    const reject = (token: string) => f.source.rejectCredential('openai', 'slot', by === 'token' ? { owner: 'owner-a', token }
      : { owner: 'owner-a', credential: subscriptionCredentialFingerprint(token) });
    const signedIn = async () => (await f.source.facts('openai', 'slot', ok))?.authenticated;
    f.s.who.set('slot', 'a@example.invalid');
    f.s.token = 'fake-token-old';
    assert.equal((await f.read('openai'))?.authenticated, true, by);
    reject('fake-token-old');
    assert.equal(f.source.known('openai', 'slot')?.authenticated, false, `${by}: the rejected login shows as signed out at once`);
    assert.equal(await signedIn(), false, `${by}: the same token stays rejected`);
    f.s.token = 'fake-token-new';
    reject('fake-token-old');
    assert.equal(await signedIn(), true, `${by}: the newer login is usable on the next read`);
    f.s.token = 'fake-token-newer';
    reject('fake-token-new');
    reject('fake-token-new');
    assert.equal(await signedIn(), true, `${by}: repeated failures of the replaced token do not keep the newest login out`);

    f.s.who.set('slot', 'b@example.invalid');
    f.s.token = 'fake-token-b';
    f.changes.length = 0;
    reject('fake-token-newer');
    assert.equal((await f.source.facts('openai', 'slot', ok))?.identity, 'b@example.invalid', `${by}: another account signed in is read at once`);
    assert.deepEqual(f.changes, ['slot:token-invalidated', 'slot:account-switch'], `${by}: and its switch is announced once`);

    f.s.held = true;
    f.s.hold++;
    reject('fake-token-b');
    await assert.rejects(f.source.facts('openai', 'slot', ok), refused);
    f.s.held = false;
    assert.equal(await signedIn(), false, `${by}: a token rejected during a hold is still rejected after it`);
    f.s.token = 'fake-token-b2';
    reject('fake-token-b');
    assert.equal(await signedIn(), true, `${by}: and only that token, once the login has moved on`);

    f.s.owner = 'owner-b';
    reject('fake-token-b2');
    assert.equal(await signedIn(), true, `${by}: a failure from the previous owner rejects nothing for the new one`);
    f.source.close();
  }
});

test('a different account in a slot is announced once even after a sign-out, a failed read, a hold or an invalidation in between', async () => {
  for (const provider of ['openai', 'anthropic'] as const) {
    const f = switchingSlots();
    const login = async (who: string) => { f.s.who.set('slot', who); return (await f.read(provider))?.identity; };
    await login('a@example.invalid');
    assert.equal(await login('b@example.invalid'), 'b@example.invalid');
    f.s.who.set('slot', null);
    assert.equal((await f.read(provider))?.authenticated, false);
    assert.equal(await login('c@example.invalid'), 'c@example.invalid');
    f.s.fail = true;
    assert.equal((await f.read(provider))?.unavailable, true);
    f.s.fail = false;
    assert.equal(await login('d@example.invalid'), 'd@example.invalid');
    f.s.held = true;
    f.s.hold++;
    await assert.rejects(f.read(provider), refused);
    f.s.who.set('slot', 'e@example.invalid');
    f.s.held = false;
    f.s.hold++;
    assert.equal((await f.read(provider))?.identity, 'e@example.invalid');
    f.source.rejectCredential(provider, 'slot', { owner: f.s.owner });
    f.source.invalidate(provider, 'slot', 'logout');
    f.source.invalidate(provider, null, 'login');
    assert.equal(await login('f@example.invalid'), 'f@example.invalid');
    assert.deepEqual(f.changes, ['slot:account-switch', 'slot:account-switch', 'slot:account-switch', 'slot:account-switch',
      'slot:token-invalidated', 'slot:logout', 'null:login', 'slot:account-switch'], provider);
    f.source.close();
  }
  const f = switchingSlots();
  f.s.who.set('slot', 'w@example.invalid');
  await f.read('openai');
  f.s.workspace = 'workspace-2';
  assert.equal((await f.read('openai'))?.identity, 'w@example.invalid');
  assert.deepEqual(f.changes, ['slot:account-switch']);
  f.source.close();
});

test('the same account coming back, a login without an account mark, another slot or another owner is not announced as a switch', async () => {
  for (const provider of ['openai', 'anthropic'] as const) {
    const f = switchingSlots();
    f.s.who.set('slot', 'a@example.invalid');
    await f.read(provider);
    f.s.fail = true;
    await f.read(provider);
    f.s.fail = false;
    await f.read(provider);
    f.s.who.set('slot', null);
    await f.read(provider);
    f.s.who.set('slot', ' A@Example.invalid ');
    assert.equal((await f.read(provider))?.authenticated, true);
    f.source.rejectCredential(provider, 'slot', { owner: f.s.owner });
    f.source.invalidate(provider, 'slot', 'login');
    f.s.who.set('slot', 'a@example.invalid');
    await f.read(provider);
    f.s.unmarked = true;
    assert.equal((await f.read(provider))?.authenticated, true);
    f.s.unmarked = false;
    await f.read(provider);
    f.s.who.set('other', 'b@example.invalid');
    assert.equal((await f.read(provider, 'other'))?.identity, 'b@example.invalid');
    f.s.owner = 'owner-b';
    f.s.who.set('slot', 'c@example.invalid');
    assert.equal((await f.read(provider))?.identity, 'c@example.invalid');
    f.s.owner = 'owner-a';
    f.s.who.set('slot', 'a@example.invalid');
    assert.equal((await f.read(provider))?.identity, 'a@example.invalid');
    assert.deepEqual(f.changes, ['slot:token-invalidated', 'slot:login'], provider);
    f.s.unmarked = true;
    await f.read(provider);
    f.s.unmarked = false;
    f.s.who.set('slot', 'd@example.invalid');
    await f.read(provider);
    assert.deepEqual(f.changes.slice(2), ['slot:account-switch'], provider);
    f.source.close();
  }
});

test('a rejection reported for the current owner right after a switch or during a hold is kept, and a late one from the previous owner is ignored', async () => {
  for (const provider of ['openai', 'anthropic'] as const) {
    const switched = switchingSlots();
    switched.s.who.set('slot', 'a@example.invalid');
    switched.s.token = 'fake-token-a';
    assert.equal((await switched.read(provider))?.authenticated, true);
    switched.s.owner = 'owner-b';
    switched.s.who.set('slot', 'b@example.invalid');
    switched.s.token = 'fake-token-b';
    switched.source.rejectCredential(provider, 'slot', { owner: 'owner-b', token: 'fake-token-b' });
    assert.deepEqual(await switched.source.facts(provider, 'slot', ok), { authenticated: false, identity: 'b@example.invalid' }, provider);
    assert.deepEqual(switched.changes, ['slot:token-invalidated'], provider);
    switched.source.close();

    const held = switchingSlots();
    held.s.who.set('slot', 'a@example.invalid');
    held.s.token = 'fake-token-a';
    assert.equal((await held.read(provider))?.authenticated, true);
    held.s.held = true;
    held.s.hold++;
    assert.doesNotThrow(() => held.source.rejectCredential(provider, 'slot', { owner: 'owner-a', token: 'fake-token-a' }));
    held.s.held = false;
    assert.deepEqual(await held.source.facts(provider, 'slot', ok), { authenticated: false, identity: 'a@example.invalid' }, provider);
    assert.deepEqual(held.changes, ['slot:token-invalidated'], provider);
    held.source.close();

    const late = switchingSlots();
    late.s.who.set('slot', 'a@example.invalid');
    late.s.token = 'fake-token-a';
    assert.equal((await late.read(provider))?.authenticated, true);
    late.s.owner = 'owner-b';
    late.s.who.set('slot', 'b@example.invalid');
    late.s.token = 'fake-token-b';
    assert.equal((await late.read(provider))?.authenticated, true);
    late.source.rejectCredential(provider, 'slot', { owner: 'owner-a' });
    late.source.rejectCredential(provider, 'slot', { owner: 'owner-a', token: 'fake-token-a' });
    assert.equal(late.source.known(provider, 'slot')?.authenticated, true, provider);
    assert.deepEqual(await late.source.facts(provider, 'slot', ok), { authenticated: true, identity: 'b@example.invalid',
      ...(provider === 'openai' ? { accountKey: 'b@example.invalid|workspace-1' } : {}) }, provider);
    assert.deepEqual(late.changes, [], provider);
    late.source.close();
  }
});

test('a rejected OpenAI token keeps the account out while its token cannot be read, and only a different token clears the rejection', async () => {
  const f = switchingSlots();
  f.s.who.set('slot', 'a@example.invalid');
  f.s.token = 'fake-token-1';
  assert.equal((await f.read('openai'))?.authenticated, true);
  f.source.rejectCredential('openai', 'slot', { owner: 'owner-a', token: 'fake-token-1' });
  f.s.token = undefined;
  assert.deepEqual(await f.read('openai'), { authenticated: false, unavailable: true });
  f.s.token = 'fake-token-1';
  assert.deepEqual(await f.read('openai'), { authenticated: false, identity: 'a@example.invalid' });
  f.s.token = 'fake-token-2';
  assert.equal((await f.read('openai'))?.authenticated, true);
  f.s.token = undefined;
  assert.equal((await f.read('openai'))?.authenticated, true);
  f.source.close();
});

test('an empty Claude quota read keeps the last quota only for the same plan with a window still live, and a failed quota read keeps it', async t => {
  const f = await fixture(t, { anthropic: [{ lastConfirmedIdentity: 'p@example.invalid' }] });
  const id = f.ids.anthropic0!;
  const dir = path.join(os.homedir(), `.claude-${id}`);
  const resetsAt = Math.floor((START + 3_600_000) / 1000);
  const quota = (utilization: number) => ({ rateLimits: { five_hour: { utilization, resets_at: resetsAt } } });
  const fiveHour = async () => (await f.source.facts('anthropic', id, ok))?.usage?.claudeUsage?.fiveHour?.utilization;
  f.state.claude.set(dir, { loggedIn: true, email: 'p@example.invalid', subscriptionType: 'max' });
  f.state.claudeUsage.set(dir, quota(40));
  assert.equal(await fiveHour(), 40);
  f.state.now = START + 180_000;
  f.state.claudeUsage.set(dir, null);
  assert.equal(await fiveHour(), 40);
  f.state.now = START + 360_000;
  f.state.claudeUsage.set(dir, new Error('quota read failed'));
  assert.equal(await fiveHour(), 40);
  f.state.now = START + 540_000;
  f.state.claude.set(dir, { loggedIn: true, email: 'p@example.invalid', subscriptionType: 'pro' });
  f.state.claudeUsage.set(dir, null);
  assert.deepEqual(await f.source.facts('anthropic', id, ok), { authenticated: true, identity: 'p@example.invalid' });
  f.state.now = START + 720_000;
  f.state.claudeUsage.set(dir, quota(70));
  assert.equal(await fiveHour(), 70);
  f.state.now = START + 3_700_000;
  f.state.claudeUsage.set(dir, null);
  assert.deepEqual(await f.source.facts('anthropic', id, ok), { authenticated: true, identity: 'p@example.invalid' });
  assert.equal(f.state.usageCalls.length, 6);
});

test('a long-lived Claude token read without a plan is compared with the saved plan, so an empty quota read keeps the quota both ways and drops it for another plan', async t => {
  const cases = [
    ['both missing', undefined, undefined, 40],
    ['explicit max, then missing', 'max', undefined, 40],
    ['missing, then explicit max', undefined, 'max', 40],
    ['explicit max both times', 'max', 'max', 40],
    ['saved max, then explicit pro', undefined, 'pro', undefined],
  ] as const;
  const saved = { lastConfirmedIdentity: 'p@example.invalid', longLivedToken: { verification: 'verified' as const, plan: 'max' } };
  const f = await fixture(t, { anthropic: cases.map(() => saved) });
  const resetsAt = Math.floor((START + 3_600_000) / 1000);
  const slot = (index: number) => ({ id: f.ids[`anthropic${index}`]!, dir: path.join(os.homedir(), `.claude-${f.ids[`anthropic${index}`]}`) });
  const login = (plan: string | undefined): ClaudeStatus => ({ loggedIn: true, longLivedToken: 'settings', ...(plan ? { subscriptionType: plan } : {}) });
  const fiveHour = async (id: string) => (await f.source.facts('anthropic', id, ok))?.usage?.claudeUsage?.fiveHour?.utilization;
  for (const [index, [, first]] of cases.entries()) {
    const { id, dir } = slot(index);
    f.state.claude.set(dir, login(first));
    f.state.claudeUsage.set(dir, { rateLimits: { five_hour: { utilization: 40, resets_at: resetsAt } } } as unknown as ClaudeUsage);
    assert.equal(await fiveHour(id), 40);
  }
  f.state.now = START + 180_000;
  const kept: Record<string, number | undefined> = {};
  for (const [index, [name, , second]] of cases.entries()) {
    const { id, dir } = slot(index);
    f.state.claude.set(dir, login(second));
    f.state.claudeUsage.set(dir, null);
    const facts = await f.source.facts('anthropic', id, ok);
    assert.equal(facts?.identity, 'p@example.invalid', name);
    assert.equal(facts?.authenticated, true, name);
    kept[name] = facts?.usage?.claudeUsage?.fiveHour?.utilization;
  }
  assert.deepEqual(kept, Object.fromEntries(cases.map(([name, , , expected]) => [name, expected])));
});

test('the saved long-lived plan stands in only for a long-lived token read without an identity, so an empty quota read drops the quota after a real plan change, a read with an identity or an ordinary login', async t => {
  const email = 'p@example.invalid';
  const cases: [string, ClaudeStatus, ClaudeStatus, string | undefined][] = [
    ['login on pro, then a bare token saved as max', { loggedIn: true, email, subscriptionType: 'pro' }, { loggedIn: true, longLivedToken: 'settings' }, email],
    ['login on max, then a token with an identity and no plan', { loggedIn: true, email, subscriptionType: 'max' }, { loggedIn: true, longLivedToken: 'settings', email }, email],
    ['ordinary login on max, then without identity or plan', { loggedIn: true, subscriptionType: 'max' }, { loggedIn: true }, undefined],
  ];
  const f = await fixture(t, { anthropic: cases.map(() => ({ lastConfirmedIdentity: email, longLivedToken: { verification: 'verified' as const, plan: 'max' } })) });
  const slot = (index: number) => ({ id: f.ids[`anthropic${index}`]!, dir: path.join(os.homedir(), `.claude-${f.ids[`anthropic${index}`]}`) });
  const resetsAt = Math.floor((START + 3_600_000) / 1000);
  for (const [index, [name, first]] of cases.entries()) {
    const { id, dir } = slot(index);
    f.state.claude.set(dir, first);
    f.state.claudeUsage.set(dir, { rateLimits: { five_hour: { utilization: 40, resets_at: resetsAt } } } as unknown as ClaudeUsage);
    assert.equal((await f.source.facts('anthropic', id, ok))?.usage?.claudeUsage?.fiveHour?.utilization, 40, name);
  }
  f.state.now = START + 180_000;
  for (const [index, [name, , second, identity]] of cases.entries()) {
    const { id, dir } = slot(index);
    f.state.claude.set(dir, second);
    f.state.claudeUsage.set(dir, null);
    assert.deepEqual(await f.source.facts('anthropic', id, ok), { authenticated: true, ...(identity ? { identity } : {}) }, name);
  }
});

test('a signed-out result from a rejected Claude login is cached only until the rejection window ends, after a hold or a cleared cache too', async t => {
  const f = await fixture(t, { anthropic: ['r', 's', 'u'].map(name => ({ lastConfirmedIdentity: `${name}@example.invalid` })) });
  const held = f.ids.anthropic0!, cleared = f.ids.anthropic1!, cached = f.ids.anthropic2!;
  for (const [id, email] of [[held, 'r@example.invalid'], [cleared, 's@example.invalid'], [cached, 'u@example.invalid']] as const) {
    f.state.claude.set(path.join(os.homedir(), `.claude-${id}`), { loggedIn: true, email });
  }
  const signedIn = async (id: string, at: number) => { f.state.now = START + at; return (await f.source.facts('anthropic', id, ok))?.authenticated; };
  assert.equal(await signedIn(held, 0), true);
  assert.equal(await signedIn(cleared, 0), true);
  f.state.held = true;
  f.state.hold++;
  f.state.now = START + 1_000;
  f.source.rejectCredential('anthropic', held, { owner: f.state.owner });
  f.source.rejectCredential('anthropic', cleared, { owner: f.state.owner });
  f.state.held = false;
  assert.equal(await signedIn(held, 20_000), false);
  assert.equal(await signedIn(cleared, 10_000), false);
  f.state.now = START + 20_000;
  f.source.invalidate('anthropic', cleared, 'quota-reset');
  assert.equal(await signedIn(cleared, 20_000), false);
  const rows = [];
  for (const at of [30_999, 31_000]) rows.push([at - 1_000, await signedIn(held, at), await signedIn(cleared, at)]);
  assert.deepEqual(rows, [[29_999, false, false], [30_000, true, true]]);
  assert.equal(await signedIn(cached, 32_000), true);
  f.source.rejectCredential('anthropic', cached, { owner: f.state.owner });
  const reads = f.state.statusCalls.length;
  const rewritten = [];
  for (const at of [61_999, 62_000]) rewritten.push([at - 32_000, await signedIn(cached, at), f.state.statusCalls.length - reads]);
  assert.deepEqual(rewritten, [[29_999, false, 0], [30_000, true, 1]]);
});

test('a bound default account stops reading as signed in once its binding is removed, including from the cache', async t => {
  const f = await fixture(t, {});
  bindNativeProviderAuth('anthropic');
  f.state.claude.set('~', { loggedIn: true, email: 'default@example.invalid' });
  assert.deepEqual(await f.source.facts('anthropic', 'default', ok), { authenticated: true, identity: 'default@example.invalid' });
  assert.equal(f.source.known('anthropic', 'default')?.authenticated, true);
  unbindNativeProviderAuth('anthropic');
  assert.deepEqual(f.source.known('anthropic', 'default'), { authenticated: false });
  assert.deepEqual(await f.source.facts('anthropic', 'default', ok), { authenticated: false });
  assert.equal(f.state.statusCalls.length, 1);
});

test('an account that is signing in reports signingIn without being read', async t => {
  const f = await fixture(t, { anthropic: [{}] });
  const id = f.ids.anthropic0!;
  f.state.signing.add(`anthropic:${id}`);
  assert.deepEqual(await f.source.facts('anthropic', id, ok), { authenticated: false, signingIn: true });
  assert.deepEqual(f.source.known('anthropic', id), { authenticated: false, signingIn: true }, 'also before anything was ever read');
  assert.equal(f.state.statusCalls.length, 0);
  f.state.signing.clear();
  f.state.claude.set(path.join(os.homedir(), `.claude-${id}`), { loggedIn: true, email: 's@example.invalid' });
  await f.source.facts('anthropic', id, ok);
  f.state.signing.add(`anthropic:${id}`);
  assert.deepEqual(await f.source.facts('anthropic', id, ok), { authenticated: true, identity: 's@example.invalid', signingIn: true });
  assert.equal(f.state.statusCalls.length, 1);
});

test('reading facts writes nothing to the profile or account directories', async t => {
  const f = await fixture(t, {});
  const dir = path.join(f.tmp, 'logins', 'codex-a');
  const claudeDir = path.join(f.tmp, 'logins', 'claude-a');
  writeCodexLogin(dir, 'w@example.invalid', 'workspace-w');
  fs.mkdirSync(claudeDir, { recursive: true });
  const accountKey = codexAccountDisplayKey('w@example.invalid', 'workspace-w')!;
  const openaiId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  const claudeId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  const failedId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  await updatePool('openai', () => ({ ...defaultPool(), accounts: [
    { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: openaiId, linkedLogin: { directory: dir, identity: 'w@example.invalid', accountKey } },
  ] }));
  await updatePool('anthropic', () => ({ ...defaultPool(), accounts: [
    { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: claudeId, lastConfirmedIdentity: 'old@example.invalid',
      longLivedToken: { verification: 'verified', plan: 'pro' }, linkedLogin: { directory: claudeDir, identity: 'new@example.invalid' } },
    { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: failedId, lastConfirmedIdentity: 'gone@example.invalid' },
  ] }));
  writeModelSnapshot(openaiId, accountKey, ['gpt-5.2']);
  f.state.codex.set(`openai-account:${openaiId}`, rateLimits(10, Math.floor((START + 86_400_000) / 1000)));
  f.state.claude.set(claudeDir, { loggedIn: true, email: 'new@example.invalid', longLivedToken: 'settings', subscriptionType: 'max' });
  f.state.claudeUsage.set(claudeDir, null);
  f.state.claude.set(path.join(os.homedir(), `.claude-${failedId}`), new Error('claude unavailable'));
  const before = tree(f.tmp);
  await f.source.facts('openai', openaiId, ok);
  await f.source.facts('openai', 'default', ok);
  await f.source.facts('anthropic', claudeId, ok);
  await f.source.facts('anthropic', failedId, ok);
  f.source.invalidate('openai', null, 'logout');
  writeCodexLogin(dir, 'w@example.invalid', 'workspace-w');
  const afterLogin = tree(f.tmp);
  await f.source.facts('openai', openaiId, ok);
  assert.deepEqual(tree(f.tmp), afterLogin);
  assert.deepEqual(before.filter(row => !row.startsWith(path.join('logins', 'codex-a'))),
    afterLogin.filter(row => !row.startsWith(path.join('logins', 'codex-a'))));
  assert.equal((await f.source.facts('anthropic', claudeId, ok))?.identity, 'new@example.invalid');
});

test('cacheOnly facts validate local identity without probing live usage, drop stale quota on switch, and let subsequent live reads probe immediately', async t => {
  const f = await fixture(t, { anthropic: [{}] });
  const id = f.ids.anthropic0!;
  const dir = path.join(os.homedir(), `.claude-${id}`);
  const resetsAt = Math.floor((START + 3_600_000) / 1000);
  f.state.claude.set(dir, { loggedIn: true, email: 'alice@example.invalid', subscriptionType: 'pro' });
  f.state.claudeUsage.set(dir, { rateLimits: { five_hour: { utilization: 25, resets_at: resetsAt } } } as unknown as ClaudeUsage);

  const coldCached = await f.source.facts('anthropic', id, ok, { cacheOnly: true });
  assert.equal(coldCached?.authenticated, true);
  assert.equal(coldCached?.identity, 'alice@example.invalid');
  assert.equal(coldCached?.usage, undefined);
  assert.deepEqual(f.state.usageCalls, []);

  const live = await f.source.facts('anthropic', id, ok);
  assert.equal(live?.usage?.claudeUsage?.fiveHour?.utilization, 25);
  assert.equal(f.state.usageCalls.length, 1);

  f.state.now = START + 15 * 60_000;
  const idleCached = await f.source.facts('anthropic', id, ok, { cacheOnly: true });
  assert.equal(idleCached?.identity, 'alice@example.invalid');
  assert.equal(idleCached?.usage?.claudeUsage?.fiveHour?.utilization, 25);
  assert.equal(f.state.usageCalls.length, 1);

  const secondIdle = await f.source.facts('anthropic', id, ok, { cacheOnly: true });
  assert.equal(secondIdle?.usage?.claudeUsage?.fiveHour?.utilization, 25);
  assert.equal(f.state.usageCalls.length, 1);

  const liveAfterIdle = await f.source.facts('anthropic', id, ok);
  assert.equal(liveAfterIdle?.usage?.claudeUsage?.fiveHour?.utilization, 25);
  assert.equal(f.state.usageCalls.length, 2);

  f.state.now = START + 30 * 60_000;
  const gate = deferred<ClaudeStatus>();
  f.state.claude.set(dir, gate.promise);
  const inFlightCacheOnly = f.source.facts('anthropic', id, ok, { cacheOnly: true });
  const concurrentLive = f.source.facts('anthropic', id, ok);
  gate.resolve({ loggedIn: true, email: 'alice@example.invalid', subscriptionType: 'pro' });
  f.state.claude.set(dir, { loggedIn: true, email: 'alice@example.invalid', subscriptionType: 'pro' });
  const [cachedResult, liveResult] = await Promise.all([inFlightCacheOnly, concurrentLive]);
  assert.equal(cachedResult?.usage?.claudeUsage?.fiveHour?.utilization, 25);
  assert.equal(liveResult?.usage?.claudeUsage?.fiveHour?.utilization, 25);
  assert.equal(f.state.usageCalls.length, 3);

  f.state.now = START + 45 * 60_000;
  f.state.claude.set(dir, { loggedIn: true, email: 'bob@example.invalid', subscriptionType: 'max' });
  const switched = await f.source.facts('anthropic', id, ok, { cacheOnly: true });
  assert.equal(switched?.identity, 'bob@example.invalid');
  assert.equal(switched?.usage, undefined);
  assert.equal(f.state.usageCalls.length, 3);
});

for (const [name, options] of [['checks the reserve', { reservePercent: 10 }], ['asks for a fresh answer', { fresh: true }]] as const) {
  test(`a cacheOnly read never stands in for one that ${name}`, async t => {
    const f = await fixture(t, { anthropic: [{}] });
    const id = f.ids.anthropic0!;
    const dir = path.join(os.homedir(), `.claude-${id}`);
    f.state.claude.set(dir, { loggedIn: true, email: 'alice@example.invalid', subscriptionType: 'pro' });
    f.state.claudeUsage.set(dir, { rateLimits: { five_hour: { utilization: 25, resets_at: Math.floor((START + 3_600_000) / 1000) } } } as unknown as ClaudeUsage);
    const used = (facts: Awaited<ReturnType<typeof f.source.facts>>) => facts?.usage?.claudeUsage?.fiveHour?.utilization;

    assert.equal(used(await f.source.facts('anthropic', id, ok, { cacheOnly: true })), undefined);
    assert.equal(used(await f.source.facts('anthropic', id, ok, options)), 25);
    assert.equal(f.state.usageCalls.length, 1);

    f.source.invalidate('anthropic', id, 'login');
    const [local, live] = await Promise.all([f.source.facts('anthropic', id, ok, { cacheOnly: true }), f.source.facts('anthropic', id, ok, options)]);
    assert.equal(used(local), undefined);
    assert.equal(used(live), 25);
    assert.equal(f.state.usageCalls.length, 2);
  });
}
