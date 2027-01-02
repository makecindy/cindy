import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ClaudeSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';
import { buildUserProvider, type ProviderView } from '@cindy/model-providers';
import type { GhostProviderInfoSnapshot } from '@cindy/plugin-protocol';
import {
  providerInfoSamples, SAMPLE_GROUP, SAMPLE_MODEL, SAMPLE_TASK, sampleCodexUsage, sampleProviders,
  type ProviderInfoSample, type SampleAccount,
} from '../../../desktop/src/main/cindy-brain/__tests__/providerInfoSamplesFixture.js';
import {
  activeOwnerScopeKey, beginAppSessionBoundary, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { getPluginHarnessRegistry } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setCustomProviders } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { hasClaudeNativeLoginReadOnly } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { registerPluginEnginesIpc } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { apiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { accountOwnerPrefix, readPool, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { writeStoredAccountUsage, writeStoredLegacyAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import type { ClaudeAccountUsageSnapshot } from '../../../desktop/src/main/usage/organizationAccountUsageCore.js';
import { configureAppDataDir, userDataPath } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { PluginProviderInfoServices } from '../assembly/plugin-provider-info.js';
import { wirePlugins, type PluginsServices } from '../assembly/wiring/plugins.js';
import { readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostEnterpriseQuotaReader } from './enterprise-quota.js';
import { createHostToolService } from './host-tools.js';
import { createHostSubscriptionAccountsCore, setActiveHostSubscriptionAccounts, type HostSubscriptionAccountsPorts } from './subscriptionAccountsCore.js';
import { createHostUsageService } from './usage-service.js';
import { createHostSubscriptionAccountFacts } from './wave4/providerGroup/subscriptionAccountFactsCore.js';

const now = Math.floor(Date.now() / 1000) * 1000;
const PRIVATE_IDENTITY = 'private-person@example.test';
const OTHER_IDENTITY = 'private-other@example.test';
const codexKey = (email: string) => codexAccountDisplayKey(email, 'private-workspace');
const layout = hostRuntimeLayout();
type Answer = GhostProviderInfoSnapshot & { errorCode?: string };

function fileHashes(root: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.endsWith('-shm'))
    .map(entry => path.join(entry.parentPath, entry.name)).sort()
    .map(file => [path.relative(root, file), createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-provider-info-')));
  cleanup.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const fetches = t.mock.method(globalThis, 'fetch', async () => { throw new Error('A read must stay offline'); });
  const confirmations = createHostConfirmations({ current: () => true });
  cleanup.after(() => confirmations.close());
  const state: {
    groups: string[]; revision: string; listed: number; listProviders(): Promise<ProviderView[]>;
    quota: ClaudeAccountUsageSnapshot | null; config: boolean; usage: PluginProviderInfoServices['hostUsageService'];
  } = {
    groups: ['usage'],
    revision: 'r1',
    listed: 0,
    listProviders: async () => sampleProviders(),
    quota: null,
    config: true,
    usage: { peekEnterpriseQuota: () => state.quota },
  };
  const services: PluginProviderInfoServices & { taskWriteAdmission: object } = {
    taskWriteAdmission: {},
    currentGateway: () => null,
    currentDeviceId: 'self',
    get hostUsageService() { return state.usage; },
    get providerConfig() {
      return state.config ? { publicViewsReadOnly: async () => { state.listed++; return state.listProviders(); } } : null;
    },
  };
  wirePlugins(services as unknown as PluginsServices);

  async function open(ownerId: string) {
    configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
    const opened = await openOwnerDatabase({
      userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
    cleanup.after(() => { clearCurrentDbClient(client); opened.db.close(); });
    setCurrentDbClient(client, ownerId);
    const scope = activeOwnerScopeKey();
    const service = createHostToolService({
      profileDir: profile, ownerId, current: () => activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending(),
      owner: getActiveDataOwnerPushStamp, getSession: () => undefined, confirmations, t: key => key,
      getGhost: () => ({ enabled: true, dir: '/fixture/quota', approval: { state: 'approved', revision: state.revision },
        manifest: { schemaVersion: 3, id: 'quota', name: 'Quota', version: '1.0.0', kind: 'chip', entry: 'main.js',
          agent: { hostTools: state.groups } } }) as unknown as InstalledGhost,
    });
    cleanup.after(() => service.close());
    return {
      changes: () => (opened.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n,
      addTask(id: string, values: Partial<typeof sessions.$inferInsert> = {}) {
        client.drizzle.insert(sessions).values({ id, agentKind: 'codex', model: 'fixture', providerId: 'openai', createdAt: now, updatedAt: now, ...values } as never).run();
      },
      close: service.close,
      async inspect(args: object, tool = 'inspect'): Promise<Answer> {
        const result = await service.request('quota', { type: 'host-tool-request', server: 'provider-info', tool, args }, () => true);
        return JSON.parse((result.content[0] as { text: string }).text);
      },
    };
  }
  return { root, state, fetches, open };
}

const accountId = (id: SampleAccount) => id === 'default' ? id : `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;

function signInCodex(email: string) {
  const home = userDataPath('codex-home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
    account: { email }, tokens: { access_token: 'private-fixture-token', account_id: 'private-workspace' },
  }));
}

async function saveUsage(id: SampleAccount, usedPercent: number, email = PRIVATE_IDENTITY) {
  const { buckets, ...usage } = sampleCodexUsage(usedPercent, now);
  await writeStoredAccountUsage('openai', accountId(id), { ...usage, appServerBuckets: buckets, accountFingerprint: codexKey(email), updatedAt: now });
}

async function saveUsageBeforePools(usedPercent: number) {
  const { buckets } = sampleCodexUsage(usedPercent, now);
  await writeStoredLegacyAccountUsage('openai', 'default', { ...buckets.codex, webSnapshot: null, appServerBuckets: buckets });
}

async function saveAccounts({ accounts, disconnected, savedBeforePools, boundAccount, group }: Partial<ProviderInfoSample>) {
  signInCodex(PRIVATE_IDENTITY);
  if (savedBeforePools !== undefined) await saveUsageBeforePools(savedBeforePools);
  if (accounts) {
    bindNativeProviderAuth('openai', { sharedSystem: true });
    await updatePool('openai', pool => ({ ...pool, ...(disconnected ? { disconnected } : {}), accounts: accounts.map(({ id, paused }) => ({
      id: accountId(id), paused: paused ?? false, limit: 4, weight: 1, lastConfirmedIdentity: PRIVATE_IDENTITY,
    })) }));
    for (const { id, usedPercent } of accounts) await saveUsage(id, usedPercent);
  }
  if (boundAccount === 'key') {
    fs.writeFileSync(ownerScopedUserDataPath('subscription-api-key-members.json'),
      JSON.stringify({ members: { 'private-key-connection': { providerId: 'openai' } } }));
  }
  if (boundAccount) await writeAccountBindings([`task:${SAMPLE_TASK}`], 'openai',
    boundAccount === 'key' ? apiKeyPoolMembers('openai')[0]!.id : accountId(boundAccount));
  if (group) {
    const file = ownerScopedUserDataPath('model-groups.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ routes: [{ id: SAMPLE_GROUP, name: 'Sample', strategy: 'order', candidates: group }] }));
  }
}

const withoutCapacity = (snapshot: Exclude<ProviderInfoSample['expected'], string>) => snapshot.quota
  ? { ...snapshot, quota: { ...snapshot.quota, windows: snapshot.quota.windows.map(({ capacity: _capacity, ...window }) => window) } }
  : snapshot;

for (const [index, sample] of providerInfoSamples(now).entries()) {
  const expected = sample.onHost ?? sample.expected;
  test(`Host answers ${sample.name}${sample.onHost ? ' without a quota' : ' like desktop'}, from saved records only`, async t => {
    const f = await fixture(t);
    const host = await f.open(`owner-${index}`);
    host.addTask(SAMPLE_TASK);
    await saveAccounts(sample);
    f.state.quota = sample.organizationQuota ?? null;
    f.state.listProviders = async () => sampleProviders(!sample.disconnected);
    const files = fileHashes(f.root), changes = host.changes();
    const answer = await host.inspect(sample.query);
    assert.deepEqual(fileHashes(f.root), files);
    assert.equal(host.changes(), changes);
    assert.equal(f.fetches.mock.callCount(), 0);
    assert.doesNotMatch(JSON.stringify(answer), /private|cindy-|fixture/);
    if (expected === 'NOT_FOUND') return assert.equal(answer.errorCode, 'NOT_FOUND');
    const { at, ok, ...snapshot } = answer;
    assert.equal(ok, true, JSON.stringify(answer));
    assert.ok(Date.parse(at) >= now);
    assert.deepEqual(snapshot, withoutCapacity(expected));
  });
}

test('only a plugin approved to read usage reaches provider records', async t => {
  const f = await fixture(t);
  const host = await f.open('owner');
  await saveAccounts({ accounts: [{ id: 'default', usedPercent: 27 }] });
  f.state.groups = ['terminal'];
  assert.equal((await host.inspect({ providerId: 'openai' })).errorCode, 'PERMISSION_DENIED');
  assert.equal(f.state.listed, 0);
  f.state.groups = ['usage'];
  assert.equal((await host.inspect({ providerId: 'openai' }, 'list')).errorCode, 'UNKNOWN_TOOL');
  assert.equal((await host.inspect({ providerId: 'openai', accountId: 'default' })).errorCode, 'INVALID_PARAMS');
  assert.equal(f.state.listed, 0);

  const listing = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.state.listProviders = async () => { started.resolve(); await listing.promise; return sampleProviders(); };
  const pending = host.inspect({ providerId: 'openai' });
  await started.promise;
  f.state.groups = [];
  listing.resolve();
  assert.equal((await pending).errorCode, 'PERMISSION_DENIED');
});

test('tasks and accounts of another sign-in stay out of reach', async t => {
  const f = await fixture(t);
  const first = await f.open('first');
  first.addTask('first-task');
  await saveAccounts({ accounts: [{ id: 'default', usedPercent: 27 }] });
  assert.equal((await first.inspect({ providerId: 'openai', sessionId: 'first-task' })).quota?.windows[0]?.usedPercent, 27);
  const release = beginAppSessionBoundary();
  try { assert.equal((await first.inspect({ providerId: 'openai' })).errorCode, 'PERMISSION_DENIED'); } finally { release(); }

  const second = await f.open('second');
  assert.equal((await first.inspect({ providerId: 'openai' })).errorCode, 'PERMISSION_DENIED');
  assert.equal((await second.inspect({ providerId: 'openai', sessionId: 'first-task' })).errorCode, 'PERMISSION_DENIED');
  const other = await second.inspect({ providerId: 'openai' });
  assert.deepEqual([other.quota?.status, other.quota?.windows], ['unavailable', []]);
  signInCodex(PRIVATE_IDENTITY);
  assert.equal((await second.inspect({ providerId: 'openai' })).quota?.status, 'unavailable');
  second.close();
  assert.equal((await second.inspect({ providerId: 'openai' })).errorCode, 'PERMISSION_DENIED');
});

test('a changed ChatGPT sign-in never shows the quota of the account before it', async t => {
  const f = await fixture(t);
  const host = await f.open('owner');
  const used = async (providerId = 'openai') => {
    const { quota } = await host.inspect({ providerId });
    return quota?.status === 'unavailable' ? 'unavailable' : quota?.windows[0]?.usedPercent;
  };
  signInCodex(PRIVATE_IDENTITY);
  await saveUsage('default', 91);
  assert.equal(await used(), 91);
  signInCodex(OTHER_IDENTITY);
  assert.equal(await used(), 'unavailable');
  await saveUsageBeforePools(12);
  assert.equal(await used(), 'unavailable');
  await saveUsage('default', 12, OTHER_IDENTITY);
  assert.equal(await used(), 12);
  fs.rmSync(path.join(userDataPath('codex-home'), 'auth.json'));
  assert.equal(await used(), 'unavailable');

  signInCodex(OTHER_IDENTITY);
  await updatePool('openai', pool => ({ ...pool, disconnected: true, accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }] }));
  await saveAccounts({ group: [{ providerId: 'openai', accountId: 'default', agentKind: 'codex', model: SAMPLE_MODEL }] });
  signInCodex(OTHER_IDENTITY);
  assert.equal(await used(), 'unavailable');
  assert.equal(await used(SAMPLE_GROUP), 'unavailable');
  await updatePool('openai', pool => ({ ...pool, disconnected: false }));
  assert.equal(await used(SAMPLE_GROUP), 12);
});

test('a changed Claude sign-in never shows the quota of the account before it', async t => {
  const f = await fixture(t);
  t.after(resetClaudeCliLoginStatusForTest);
  const host = await f.open('owner');
  f.state.listProviders = async () => [{ ...sampleProviders()[0]!, id: 'anthropic' }];
  const snapshot = (usedPercent: number, email: string, updatedAt: number): ClaudeSubscriptionUsageSnapshot => ({
    fiveHour: { utilization: usedPercent, resetsAt: now / 1000 + 3600 }, sevenDay: null, updatedAt,
    subscriptionType: 'max', accountFingerprint: subscriptionUsageFingerprint('anthropic', { identity: email }),
  });
  const signIn = (email: string) => publishClaudeCliLoginStatus({ loggedIn: true, email } as never);
  const used = async () => {
    const { quota } = await host.inspect({ providerId: 'anthropic' });
    return quota?.status === 'unavailable' ? 'unavailable' : quota?.windows[0]?.usedPercent;
  };
  await writeStoredAccountUsage('anthropic', 'default', snapshot(88, PRIVATE_IDENTITY, now - 1_000));
  assert.equal(await used(), 'unavailable');
  signIn(PRIVATE_IDENTITY);
  assert.equal(await used(), 88);
  await writeStoredLegacyAccountUsage('anthropic', 'default', snapshot(90, PRIVATE_IDENTITY, now));
  assert.equal(await used(), 90);
  signIn(OTHER_IDENTITY);
  assert.equal(await used(), 'unavailable');
  await writeStoredLegacyAccountUsage('anthropic', 'default', snapshot(5, OTHER_IDENTITY, now));
  assert.equal(await used(), 5);
});

test('sources Host does not have yet are reported as unknown, never guessed', async t => {
  const f = await fixture(t);
  const host = await f.open('owner');
  host.addTask('ssh-task', { remoteHostId: 'build-machine' });
  const facts = ({ connected, topology, accessKind, billingMode, quota }: Answer) => ({ connected, topology, accessKind, billingMode, quota });
  const unknown = { connected: false, accessKind: 'unknown', billingMode: 'unknown', quota: null };
  assert.deepEqual(facts(await host.inspect({ providerId: 'share:sample-grant' })), { ...unknown, topology: 'shared' });
  assert.deepEqual(facts(await host.inspect({ providerId: 'openai', sessionId: 'ssh-task' })), { ...unknown, topology: 'device' });
  assert.deepEqual((await host.inspect({ providerId: 'xd' })).quota, { status: 'unavailable', updatedAt: null, windows: [] });
  f.state.config = false;
  assert.equal((await host.inspect({ providerId: 'openai' })).errorCode, 'HOST_NOT_READY');
});

test('the organization budget is peeked without loading, clearing or announcing it', async t => {
  const f = await fixture(t);
  const host = await f.open('owner');
  let endpoint = 'https://quota-one.test', reads = 0, announced = 0;
  const reader = createHostEnterpriseQuotaReader({
    isOrgAccount: () => true, modelAccessApiBaseUrl: () => endpoint, isProfileHeld: () => false,
    fetchQuota: async () => { reads++; return { spend: 6, maxBudget: 10, currency: 'USD', budgetResetAt: null, todaySpend: 1, dailyLimitEnabled: false }; },
    onChanged: () => { announced++; },
  });
  f.state.usage = createHostUsageService({
    current: () => true, assertCurrent() {}, refuseWhileHeld() {}, isProfileHeld: () => false, emitScoped() {},
    usage: { peekClaudeAccountUsageSnapshot: () => reader.peekSnapshot() },
  });
  const quota = async () => (await host.inspect({ providerId: 'xd' })).quota;
  assert.equal((await quota())?.status, 'unavailable');
  assert.deepEqual([reads, announced], [0, 0]);
  await reader.triggerRefresh(true);
  assert.deepEqual((await quota())?.balances, [{ currency: 'USD', remaining: 4, total: 10, resetsAt: null }]);
  const before = [reads, announced], changes = host.changes();
  endpoint = 'https://quota-two.test';
  assert.equal((await quota())?.status, 'unavailable');
  assert.deepEqual([reads, announced], before);
  assert.equal(host.changes(), changes);
  endpoint = 'https://quota-one.test';
  assert.equal((await quota())?.balances?.[0]?.remaining, 4);
});

for (const declared of [false, true]) {
  test(`a read never asks a plugin engine ${declared ? 'that lists its own models ' : ''}to recheck its accounts`, async t => {
    const f = await fixture(t);
    const host = await f.open('owner');
    const engine = { key: 'demo:engine', ghostId: 'demo', name: 'Demo', availability: { state: 'available' }, accounts: { methods: [{ id: 'browser' }] },
      ...(declared ? { models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'] }] } : {}) };
    t.mock.method(getPluginHarnessRegistry(), 'list', () => [engine] as never);
    const models = t.mock.fn((_providerId: string, _pending?: Promise<unknown>[], _options?: { cachedOnly?: boolean }) => []);
    t.after(registerPluginEnginesIpc({
      handle() {}, assertTrusted() {}, broadcast() {}, notifyRemoteChanged() {},
      accountProviders: { list: () => [{ suffix: 'second' }], models, onChange: () => () => {} },
    }));
    models.mock.resetCalls();
    await host.inspect({ providerId: 'openai' });
    assert.deepEqual(models.mock.calls.map(call => call.arguments[2]?.cachedOnly), [true, true]);
  });
}

test('a plugin engine without saved usage keeps its connection state', async t => {
  const f = await fixture(t);
  const host = await f.open('owner');
  const engine = { key: 'demo:engine', ghostId: 'demo', name: 'Demo', reportsUsage: true, availability: { state: 'available' } };
  t.mock.method(getPluginHarnessRegistry(), 'list', () => [engine] as never);
  const answer = await host.inspect({ providerId: 'acp-plugin:demo:engine' });
  assert.deepEqual([answer.connected, answer.billingMode, answer.quota?.status], [true, 'quota', 'unavailable'], JSON.stringify(answer));
  assert.equal(f.state.listed, 0);
});

async function accountService(t: TestContext, kind: SubscriptionProvider, recorded: readonly SampleAccount[], unrecorded: readonly SampleAccount[] = []) {
  const f = await fixture(t);
  const host = await f.open('owner');
  bindNativeProviderAuth(kind, { sharedSystem: true });
  const row = (id: SampleAccount, identity?: string) => ({ id: accountId(id), paused: false, limit: 4, weight: 1, ...(identity ? { lastConfirmedIdentity: identity } : {}) });
  await updatePool(kind, pool => ({ ...pool, accounts: [...recorded.map(id => row(id, PRIVATE_IDENTITY)), ...unrecorded.map(id => row(id))] }));
  resetClaudeCliLoginStatusForTest();
  t.after(resetClaudeCliLoginStatusForTest);
  const asked = { signIn: 0, usage: 0 }, signedOut = new Set<string>(), silent = new Set<string>(), failing = new Set<string>(), signingIn = new Set<string>();
  const clock = { now };
  const scope = { owner: activeOwnerScopeKey, held: () => false, holdGeneration: () => 0 };
  const facts = createHostSubscriptionAccountFacts({
    pool: readPool, defaultBound: () => true, signingIn: (_kind, id) => signingIn.has(id), readModels: async () => undefined, unreachable: () => false,
    async readAuth(_kind, id) {
      asked.signIn++;
      if (silent.has(id)) await new Promise(() => {});
      if (failing.has(id)) throw new Error('The sign-in could not be checked');
      return signedOut.has(id) ? { authenticated: false } : { authenticated: true, identity: PRIVATE_IDENTITY, accountKey: id };
    },
    async readUsage() { asked.usage++; return {}; },
  }, { ...scope, now: () => clock.now });
  const idle = { load: () => 0, memoryCooling: () => undefined } as unknown as HostSubscriptionAccountsPorts['allocators']['openai'];
  const accounts = createHostSubscriptionAccountsCore({ ...scope, facts, allocators: { anthropic: idle, openai: idle },
    chatgpt: {} as HostSubscriptionAccountsPorts['chatgpt'], readLegacySubscriptionBelowReserve: async () => undefined,
    readStandaloneReserveHold: async () => null, changed() {} });
  const retire = setActiveHostSubscriptionAccounts({ ...accounts, signingIn: () => false, change: async () => { throw new Error('not used'); } });
  t.after(() => { retire(); facts.close(); });
  const signedInOnThisComputer = async () => kind === 'anthropic' ? hasClaudeNativeLoginReadOnly()
    : (await readCodexLocalAuthPreview(userDataPath('codex-home'))).authSource === 'oauth';
  f.state.listProviders = async () => [{ ...sampleProviders(accounts.connected(kind) ?? await signedInOnThisComputer())[0]!, id: kind }];
  return {
    asked, signedOut, silent, failing, signingIn, clock, accounts,
    signInOnThisComputer: () => kind === 'anthropic' ? publishClaudeCliLoginStatus({ loggedIn: true, email: PRIVATE_IDENTITY }) : signInCodex(PRIVATE_IDENTITY),
    addUnread: (id: string) => updatePool(kind, pool => ({ ...pool, accounts: [...pool!.accounts, { ...row('default', PRIVATE_IDENTITY), id }] })),
    refreshed: () => Promise.all(readPool(kind)!.accounts.map(account => facts.facts(kind, account.id, () => {}))),
    async ask() {
      const before = { ...asked };
      const answer = await host.inspect({ providerId: kind });
      assert.deepEqual(asked, before);
      return answer;
    },
  };
}

for (const kind of ['anthropic', 'openai'] as const) {
  test(`a question about ${kind} accounts never starts, asks or waits for anything, while the app keeps refreshing them`, async t => {
    const { ask, asked, silent, clock, accounts, addUnread, refreshed } = await accountService(t, kind, ['default', 'second']);
    signInCodex(PRIVATE_IDENTITY);
    const signedInWithoutQuota = async () => {
      const { connected, billingMode, quota } = await ask();
      assert.deepEqual([connected, billingMode, quota?.status, quota?.windows], [true, 'subscription', 'unavailable', []]);
    };
    await signedInWithoutQuota();
    await accounts.warm();
    assert.deepEqual(asked, { signIn: 2, usage: 2 });
    for (const seconds of [10, 40, 200]) {
      clock.now = now + seconds * 1000;
      await signedInWithoutQuota();
    }
    await readDefaultSubscriptionPoolView(kind, { localView: true });
    assert.equal(asked.signIn, 4);
    await refreshed();
    assert.deepEqual(asked, { signIn: 4, usage: 4 });

    const unread = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000003`;
    silent.add(unread);
    await addUnread(unread);
    await signedInWithoutQuota();
  });

  test(`${kind} accounts nobody has read or recorded are unknown, not signed out`, async t => {
    const { ask, signedOut, accounts } = await accountService(t, kind, [], ['second']);
    const { accessKind, billingMode, quota } = await ask();
    assert.deepEqual([accessKind, billingMode, quota], ['unknown', 'unknown', null]);
    signedOut.add(accountId('second'));
    await accounts.warm();
    const known = await ask();
    assert.deepEqual([known.connected, known.accessKind, known.billingMode, known.quota?.status], [false, 'subscription', 'subscription', 'unavailable']);
  });
}

for (const kind of ['anthropic', 'openai'] as const) test(`${kind} accounts whose last check failed are unknown, not signed out`, async t => {
  const { ask, failing, accounts } = await accountService(t, kind, ['second']);
  failing.add(accountId('second'));
  await accounts.warm();
  const { accessKind, billingMode, quota } = await ask();
  assert.deepEqual([accessKind, billingMode, quota], ['unknown', 'unknown', null]);
});

for (const kind of ['anthropic', 'openai'] as const) {
  test(`being signed in on this computer says nothing about other ${kind} accounts nobody has read`, async t => {
    const { ask, failing, accounts, signInOnThisComputer } = await accountService(t, kind, ['default'], ['second']);
    signInOnThisComputer();
    assert.equal((await ask()).connected, true);
    failing.add('default');
    await accounts.read(kind, 'default');
    const { accessKind, billingMode, quota } = await ask();
    assert.deepEqual([accessKind, billingMode, quota], ['unknown', 'unknown', null]);

    await updatePool(kind, pool => ({ ...pool, accounts: pool!.accounts.filter(account => account.id !== 'default') }));
    const withoutDefault = await ask();
    assert.deepEqual([withoutDefault.accessKind, withoutDefault.billingMode, withoutDefault.quota], ['unknown', 'unknown', null]);
  });

  test(`a ${kind} account that is signing in is unknown unless it was already signed in`, async t => {
    const { ask, signingIn, accounts } = await accountService(t, kind, ['second']);
    const state = async () => { const { connected, billingMode } = await ask(); return [connected, billingMode]; };
    signingIn.add(accountId('second'));
    assert.deepEqual(await state(), [false, 'unknown']);
    signingIn.clear();
    await accounts.warm();
    signingIn.add(accountId('second'));
    assert.deepEqual(await state(), [true, 'subscription']);
  });
}

test('a Claude account whose new sign-in was never confirmed is unknown until it is checked', async t => {
  const { ask, accounts } = await accountService(t, 'anthropic', ['default', 'second']);
  publishClaudeCliLoginStatus({ loggedIn: true, email: PRIVATE_IDENTITY });
  await updatePool('anthropic', pool => ({ ...pool, accounts: pool!.accounts.map(account => ({ ...account, reloginIdentity: PRIVATE_IDENTITY })) }));
  const { accessKind, billingMode, quota } = await ask();
  assert.deepEqual([accessKind, billingMode, quota], ['unknown', 'unknown', null]);
  await accounts.warm();
  assert.deepEqual([(await ask()).connected, (await ask()).billingMode], [true, 'subscription']);
});

test('a login that is known to be gone is never reported as connected', async t => {
  const chatgpt = await accountService(t, 'openai', ['default']);
  assert.deepEqual([(await chatgpt.ask()).connected, (await chatgpt.ask()).billingMode], [false, 'unknown']);
  const claude = await accountService(t, 'anthropic', ['default']);
  assert.equal((await claude.ask()).connected, true);
  publishClaudeCliLoginStatus({ loggedIn: false });
  assert.deepEqual([(await claude.ask()).connected, (await claude.ask()).billingMode], [false, 'subscription']);
});

test('a ChatGPT login nobody has read is not reported as connected once this computer uses an API key instead', async t => {
  const { ask } = await accountService(t, 'openai', ['default']);
  signInCodex(PRIVATE_IDENTITY);
  assert.equal((await ask()).connected, true);
  fs.writeFileSync(path.join(userDataPath('codex-home'), 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'private-fixture-key' }));
  const { connected, accessKind, billingMode, quota } = await ask();
  assert.deepEqual([connected, accessKind, billingMode, quota], [false, 'unknown', 'unknown', null]);
});

test('a single Claude login nobody has checked is unknown until it is checked or disconnected', async t => {
  const f = await fixture(t);
  const host = await f.open('owner');
  resetClaudeCliLoginStatusForTest();
  t.after(resetClaudeCliLoginStatusForTest);
  f.state.listProviders = async () => [{ ...sampleProviders(false)[0]!, id: 'anthropic' }];
  const answer = async () => { const { connected, billingMode } = await host.inspect({ providerId: 'anthropic' }); return [connected, billingMode]; };
  assert.deepEqual(await answer(), [false, 'unknown']);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  assert.deepEqual(await answer(), [false, 'unknown']);
  publishClaudeCliLoginStatus({ loggedIn: false });
  assert.deepEqual(await answer(), [false, 'subscription']);
  resetClaudeCliLoginStatusForTest();
  unbindNativeProviderAuth('anthropic', { revoked: true });
  assert.deepEqual(await answer(), [false, 'subscription']);
});

test('an API key connection beside a ChatGPT account nobody has read does not make that account connected', async t => {
  const { ask } = await accountService(t, 'openai', [], ['second']);
  setCustomProviders([buildUserProvider({ id: 'private-key-connection', name: 'Fixture', auth: { method: 'apiKey' }, runtimes: {
    codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [{ id: 'gpt-5-nano', name: 'GPT-5 nano' }] },
  } })]);
  t.after(() => setCustomProviders([]));
  fs.writeFileSync(ownerScopedUserDataPath('subscription-api-key-members.json'),
    JSON.stringify({ members: { 'private-key-connection': { providerId: 'openai' } } }));
  assert.equal((await readDefaultSubscriptionPoolView('openai', { localView: true, cachedOnly: true })).accounts.find(account => account.apiKey)?.status, 'ready');
  const { accessKind, billingMode, quota } = await ask();
  assert.deepEqual([accessKind, billingMode, quota], ['unknown', 'unknown', null]);
});

for (const state of ['unread', 'failed', 'signing in'] as const) test(`one account\'s quota is not given for a provider while another account is ${state}`, async t => {
  const { ask, signedOut, failing, signingIn, clock, accounts, refreshed } = await accountService(t, 'openai', ['default'], ['second']);
  signInCodex(PRIVATE_IDENTITY);
  await saveUsage('default', 27);
  await accounts.read('openai', 'default');
  if (state === 'failed') { failing.add(accountId('second')); await accounts.read('openai', accountId('second')); }
  if (state === 'signing in') signingIn.add(accountId('second'));
  const undecided = await ask();
  assert.deepEqual([undecided.connected, undecided.quota?.status], [true, 'unavailable']);
  failing.clear();
  signingIn.clear();
  signedOut.add(accountId('second'));
  clock.now += 5_000;
  await accounts.read('openai', accountId('second'));
  await refreshed();
  assert.equal((await ask()).quota?.windows[0]?.usedPercent, 27);
});

for (const state of ['failed', 'signing in'] as const) test(`the quota saved for the default login is held back while that login is ${state}, even when the other account is paused`, async t => {
  const { ask, failing, signingIn, clock, accounts, refreshed } = await accountService(t, 'openai', ['default', 'second']);
  signInCodex(PRIVATE_IDENTITY);
  await saveUsage('default', 27);
  await updatePool('openai', pool => ({ ...pool, accounts: pool!.accounts.map(account => ({ ...account, paused: account.id !== 'default' })) }));
  await accounts.read('openai', accountId('second'));
  if (state === 'failed') { failing.add('default'); await accounts.read('openai', 'default'); }
  if (state === 'signing in') signingIn.add('default');
  const undecided = await ask();
  assert.deepEqual([undecided.connected, undecided.quota?.status, undecided.quota?.windows], [true, 'unavailable', []]);
  failing.clear();
  signingIn.clear();
  clock.now += 5_000;
  await accounts.read('openai', 'default');
  await refreshed();
  assert.equal((await ask()).quota?.windows[0]?.usedPercent, 27);
});
