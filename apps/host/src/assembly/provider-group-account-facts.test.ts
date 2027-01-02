import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../../../desktop/src/main/provider-group/cooling.js';
import { clearSubscriptionAccountCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import { freezeDesktopProviders } from '../../../desktop/src/main/provider-group/writeBarrierCore.js';
import { saveCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { poolBoundBelowReserve } from '../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { accountDirectory, accountOwnerPrefix, defaultPool, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { writeStoredAccountUsage, writeStoredLegacyAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { activeHostSubscriptionAccounts, setActiveHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import { reserveMixedAccount } from '../agent/wave4/providerGroup/mixedPoolCore.js';
import { SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS, type SubscriptionAccountChange } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { readHostBoundSubscriptionBelowReserve } from '../device-link-usage-plugins.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.ts';
import { createHostProviderGroupAccountPorts, type HostProviderGroupAccountPortsDeps } from './provider-group-account-ports.ts';
import { createHostProviderGroupStore, hostProviderGroupOwnerAccountSources, hostProviderGroupOwnerExecution, hostProviderGroupOwnerPool } from './provider-group-owner.ts';
import { createHostSubscriptionAccounts, type HostSubscriptionAccountsDeps } from './subscription-accounts.js';
import type { HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

async function removeOnceSaved(folder: string) {
  const writes = freezeDesktopProviders();
  try {
    await writes.drain(new AbortController().signal, () => {});
  } finally {
    writes.resume();
  }
  await fs.promises.rm(folder, { recursive: true, force: true });
}

const CLAUDE_MODEL = 'claude-fable-5-2';
const CODEX_MODEL = 'gpt-5.4';
const RESERVE = 20;
const MINUTE = 60_000;
const BELOW_RESERVE = /MODEL_SELECTION_UNAVAILABLE.*belowReserve/;
const ok = () => {};
type ClaudeStatus = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['refreshClaudeCliLoginStatus']>>;
type ClaudeSignIn = Awaited<ReturnType<HostSubscriptionAccountsDeps['claude']['runClaudeCliLogin']>>;
type ClaudeUsage = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['readClaudeCliPlanUsage']>>;

const KINDS: readonly [string, SubscriptionProvider, string][] = [
  ['Claude', 'anthropic', CLAUDE_MODEL],
  ['ChatGPT', 'openai', CODEX_MODEL],
];

async function sharedFixture(
  t: TestContext,
  kind: SubscriptionProvider,
  model: string,
  options: { pooled: boolean; useDefaultAccount?: boolean },
) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-shared-facts-')));
  cleanup.after(() => removeOnceSaved(tmp));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const codexHome = path.join(profile, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  configureAppDataDir(tmp);
  const ownerId = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  const opened = new Database(':memory:');
  opened.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const client = createDbClientForHandle({ db: opened, drizzle: drizzle(opened, { schema }) });
  setCurrentDbClient(client, ownerId);
  cleanup.after(() => {
    clearCurrentDbClient(client);
    opened.close();
  });

  let accountId = 'default';
  if (options.pooled) {
    if (options.useDefaultAccount) {
      bindNativeProviderAuth(kind);
      const extraId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
      await updatePool(kind, () => ({
        ...defaultPool(),
        ...(kind === 'openai' ? { legacyCodexDefault: true } : {}),
        strategy: 'order',
        accounts: [
          { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: 'default' },
          { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: extraId },
        ],
      }));
      await writeAccountBindings(['task:s1'], kind, 'default', undefined, ok);
    } else {
      accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
      await updatePool(kind, () => ({ ...defaultPool(), strategy: 'order', accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId }] }));
      await writeAccountBindings(['task:s1'], kind, accountId, undefined, ok);
    }
  } else {
    bindNativeProviderAuth(kind);
  }

  let elapsed = 0;
  const baseNow = Date.now;
  t.mock.method(Date, 'now', () => baseNow() - 600_000 + elapsed);
  const inAnHour = () => Math.floor(Date.now() / 1000) + 3_600;
  const codexWindow = (usedPercent: number) => ({
    primary: { usedPercent, windowDurationMins: 300, resetsAt: inAnHour() },
    secondary: null,
  });

  const state = {
    owner: activeOwnerScopeKey(),
    sharedHeld: false,
    sharedHold: 0,
    groupHeld: false,
    groupHold: 0,
    email: 'first@example.invalid',
    limits: { main: 10 } as { main: number; model?: number } | null,
    statusCalls: 0,
    usageCalls: 0,
    upstreamListeners: 0,
    claudeSignIn: async (): Promise<ClaudeSignIn> => assert.fail('no Claude sign-in'),
  };

  const accounts = createHostSubscriptionAccounts({
    remoteInvocationAllowed: () => false,
    claude: {
      runClaudeCliLogin: () => state.claudeSignIn(),
      refreshClaudeCliLoginStatus: async () => {
        state.statusCalls++;
        return { loggedIn: true, email: state.email } as ClaudeStatus;
      },
      readClaudeCliPlanUsage: async () => {
        state.usageCalls++;
        if (!state.limits) throw new Error('usage cannot be read');
        const window = (utilization: number) => ({ utilization, resets_at: new Date(Date.now() + 60 * MINUTE).toISOString() });
        return {
          rateLimits: {
            five_hour: window(state.limits.main),
            ...(state.limits.model === undefined ? {} : { seven_day: window(state.limits.model) }),
          },
        } as ClaudeUsage;
      },
    },
    codexHome: () => codexHome,
    legacyCodexProvider: () => ({ authenticated: false }),
    held: () => state.sharedHeld,
    holdGeneration: () => state.sharedHold,
    changed() {}, loadChanged() {},
    assertWritable() {},
    outboundFetch: async () => { throw new Error('this fixture sends no request'); },
    republish: async () => {}, codexAccounts: { loginCodexAccount: async () => assert.fail('no ChatGPT sign-in') }, codexBinary: () => null, profileDir: profile,
  });
  cleanup.after(() => accounts.close());
  accounts.attachCodex({
    async readAccountRateLimits() {
      state.usageCalls++;
      if (!state.limits) throw new Error('usage cannot be read');
      const main = { limitId: 'codex', planType: 'plus', ...codexWindow(state.limits.main) };
      return {
        rateLimits: main,
        rateLimitsByLimitId: {
          codex: main,
          ...(state.limits.model === undefined
            ? {}
            : { [model]: { limitId: model, limitName: model, planType: 'plus', ...codexWindow(state.limits.model) } }),
        },
      };
    },
  } as never, { getState: async () => assert.fail('no main sign-in'), triggerLogin: async () => assert.fail('no main sign-in') });

  const realFacts = accounts.facts;
  const retireSpy = setActiveHostSubscriptionAccounts({
    ...accounts,
    facts: {
      facts: (...args) => realFacts.facts(...args),
      known: (...args) => realFacts.known(...args),
      ...(realFacts.credentialOf ? { credentialOf: (...args) => realFacts.credentialOf!(...args) } : {}),
      rejectCredential: (...args) => realFacts.rejectCredential(...args),
      onAccountChange(listener) {
        state.upstreamListeners++;
        const off = realFacts.onAccountChange(listener);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          state.upstreamListeners--;
          off();
        };
      },
    },
  });
  cleanup.after(() => retireSpy());

  const signIn = (email: string, limits: { main: number; model?: number }) => {
    state.email = email;
    state.limits = limits;
    if (kind === 'anthropic') return;
    const directory = accountId === 'default' ? codexHome : accountDirectory(kind, accountId);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({
      account: { email },
      tokens: { access_token: `synthetic-${email}`, account_id: 'workspace' },
    }));
  };
  signIn(state.email, state.limits!);

  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const makeGroup = () => {
    const ports = createHostProviderGroupAccountPorts({
      services: {
        profileDir: profile,
        taskWriteAdmission: {
          readOwnerStamp: getActiveDataOwnerPushStamp,
          isOwnerBoundaryPending: () => false,
          assertWritable() {},
        },
        eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
        profileHolds,
        profileWritableListeners,
      },
      remoteProviderAccess: () => null,
      remoteModelAccess: () => null,
    });
    cleanup.after(() => ports.accounts.close());
    const pool = hostProviderGroupOwnerPool(
      { pool: { legacyCanRun: () => true }, accountFacts: ports.accountFacts, isProfileHeld: () => state.groupHeld },
      { profileHoldGeneration: () => state.groupHold },
      () => state.owner,
    ) ?? assert.fail('the owner built no pool');
    cleanup.after(() => pool.close());
    const changes: SubscriptionAccountChange['reason'][] = [];
    const offChange = pool.accountFacts.onAccountChange(change => changes.push(change.reason));
    cleanup.after(() => offChange());
    return { ports, pool, changes };
  };

  const primary = makeGroup();
  const groupAdapterBelow = async (pool = primary.pool) => {
    const info = await pool.accountFacts.facts(kind, accountId, ok, { reservePercent: RESERVE });
    return info?.authenticated && info.usage ? poolBoundBelowReserve(kind, info.usage, model, RESERVE, Date.now()) : undefined;
  };

  return {
    accountId,
    state,
    accounts,
    profileHolds,
    profileWritableListeners,
    ports: primary.ports,
    pool: primary.pool,
    changes: primary.changes,
    makeGroup,
    signIn,
    usageUnreadable: () => { state.limits = null; },
    later: (ms: number) => { elapsed += ms; },
    groupBelow: (pool = primary.pool) => pool.readBoundSubscriptionBelowReserve(kind, 's1', model, RESERVE),
    groupAdapterBelow,
    legacyHostBelow: () => readHostBoundSubscriptionBelowReserve(kind, 's1', model, RESERVE),
    hostHold: () => accounts.boundReserveHold(kind, accountId, model, RESERVE),
    start: async () => {
      (await accounts.acquire(kind, model, ['task:s1'], false, { resuming: true, reservePercent: RESERVE }))!.release();
    },
    save: (email: string | null, used: number, { by = 'desktop' }: { by?: 'desktop' | 'host' } = {}) =>
      (by === 'desktop' ? writeStoredAccountUsage : writeStoredLegacyAccountUsage)(kind, accountId, {
        ...(kind === 'anthropic'
          ? { fiveHour: { utilization: used, resetsAt: inAnHour() }, sevenDay: null, scoped: [], rateLimitStatus: null, representativeClaim: null }
          : { limitId: 'codex', ...codexWindow(used) }),
        ...(email
          ? { accountFingerprint: subscriptionUsageFingerprint(kind, { identity: email, accountKey: codexAccountDisplayKey(email, 'workspace') ?? undefined }) }
          : {}),
        updatedAt: Date.now(),
      }),
  };
}

for (const [name, kind, model] of KINDS) {
  test(`${name}: provider-group reads and Host launches share activeHostSubscriptionAccounts().facts with single read and local-only invalidate`, async t => {
    const f = await sharedFixture(t, kind, model, { pooled: true });

    assert.equal(typeof f.pool.accountFacts.credentialOf, 'function', 'shared group facts adapter exposes credentialOf');
    assert.equal(await f.groupBelow(), false);
    assert.equal(f.state.usageCalls, 1);

    assert.equal(await f.hostHold(), false);
    await f.start();
    assert.equal(f.state.usageCalls, 1, 'Host reserve check and launch reuse the exact same shared facts cache');
    assert.equal(
      f.pool.accountFacts.known(kind, f.accountId)?.identity,
      activeHostSubscriptionAccounts()!.facts.known(kind, f.accountId)?.identity,
    );

    f.pool.loginVerified(kind, f.accountId);
    assert.deepEqual(f.changes, ['quota-reset']);
    assert.equal(activeHostSubscriptionAccounts()!.facts.known(kind, f.accountId)?.authenticated, true,
      'local invalidate stays local and does not drop shared facts cache');

    const store = createHostProviderGroupStore();
    const execution = hostProviderGroupOwnerExecution(store, {
      executionGate: OPEN_EXECUTION_GATE,
      isMakerTurnRunning: () => false,
      deviceLink: () => ({}) as never,
      executionPrerequisites: { acquireAccount: () => async () => null },
    }, f.pool)() ?? assert.fail('no execution sources');
    assert.equal(execution.readBoundSubscriptionBelowReserve, f.pool.readBoundSubscriptionBelowReserve);
  });

  test(`${name}: login swap in no-pool and pooled mode immediately updates provider-group reserve and launch judgement`, async t => {
    const noPool = await sharedFixture(t, kind, model, { pooled: false });
    assert.equal(await noPool.groupAdapterBelow(), false);
    assert.equal(await noPool.legacyHostBelow(), false);
    assert.equal(await noPool.hostHold(), false);
    assert.equal(noPool.state.usageCalls, 1, 'no-pool group facts and Host reserve share a single live read');

    noPool.signIn('second@example.invalid', { main: 90 });
    noPool.accounts.loginChanged(kind);

    assert.equal(await noPool.groupAdapterBelow(), true, 'no-pool: group facts adapter sees new login quota immediately without stale TTL');
    assert.equal(await noPool.legacyHostBelow(), true);
    assert.equal(await noPool.hostHold(), 'belowReserve');
    assert.equal(noPool.pool.accountFacts.known(kind, 'default')?.identity, 'second@example.invalid');
    assert.ok(noPool.changes.includes('login'), 'no-pool: group receives upstream login change notice');

    const pooled = await sharedFixture(t, kind, model, { pooled: true, useDefaultAccount: true });
    assert.equal(await pooled.groupBelow(), false);
    await pooled.start();

    pooled.signIn('second-pool@example.invalid', { main: 90 });
    pooled.accounts.loginChanged(kind, false);
    assert.equal(await pooled.groupBelow(), undefined, 'pooled: read that witnesses the account-switch is voided by pool invalidation');
    assert.ok(pooled.changes.includes('login') && pooled.changes.includes('account-switch'));
    assert.equal(await pooled.groupBelow(), true, 'pooled: next bound-reserve read sees new login quota immediately without stale TTL');
    await assert.rejects(pooled.start, BELOW_RESERVE);
    assert.equal(pooled.pool.accountFacts.known(kind, 'default')?.identity, 'second-pool@example.invalid');
  });

  test(`${name}: when live usage fails, a newer saved reading updates provider-group bound-reserve and launch judgement`, async t => {
    const f = await sharedFixture(t, kind, model, { pooled: true });
    assert.equal(await f.groupBelow(), false);

    f.usageUnreadable();
    f.later(4 * MINUTE);
    await f.save('first@example.invalid', 90);

    assert.equal(await f.groupBelow(), true, 'group bound-reserve forwards reservePercent and uses newer saved reading when live usage fails');
    await assert.rejects(f.start, BELOW_RESERVE);

    f.later(MINUTE);
    await f.save('first@example.invalid', 15);
    assert.equal(await f.groupBelow(), false, 'even newer saved reading clears reserve block for group');
    await f.start();
  });

  test(`${name}: no-pool main login prefers the newer of Host and desktop saved readings after live failure`, async t => {
    const f = await sharedFixture(t, kind, model, { pooled: false });
    await f.save('first@example.invalid', 10);
    f.later(MINUTE);
    assert.equal(await f.groupAdapterBelow(), false);
    assert.equal(await f.legacyHostBelow(), false);

    f.usageUnreadable();
    f.later(4 * MINUTE);
    await f.save(kind === 'anthropic' ? null : 'first@example.invalid', 88, { by: 'host' });
    assert.equal(await f.groupAdapterBelow(), true);
    assert.equal(await f.legacyHostBelow(), true);

    f.later(MINUTE);
    await f.save('first@example.invalid', 20, { by: 'desktop' });
    assert.equal(await f.groupAdapterBelow(), false);
    assert.equal(await f.legacyHostBelow(), false);
  });
}

test('profile hold and group restart unsubscribe from shared facts without closing the shared instance', async t => {
  const f = await sharedFixture(t, 'anthropic', CLAUDE_MODEL, { pooled: true, useDefaultAccount: true });
  assert.equal(f.state.upstreamListeners, 1, 'adapter subscribes once to shared facts');
  assert.equal(await f.groupBelow(), false);
  const readsBeforeHold = f.state.usageCalls;

  f.state.groupHeld = true;
  f.state.groupHold++;
  f.profileHolds.notify();
  assert.equal(f.state.upstreamListeners, 0, 'profile hold unsubscribes immediately from shared facts');
  assert.equal(f.pool.accountFacts.known('anthropic', f.accountId), null);
  await assert.rejects(f.pool.accountFacts.facts('anthropic', f.accountId, ok), /PRECONDITION_FAILED/);
  assert.equal(await f.groupBelow(), undefined);
  assert.equal(f.state.usageCalls, readsBeforeHold, 'held group triggers zero shared reads');
  assert.equal(await f.hostHold(), false, 'shared subscription accounts stay alive during group hold');

  assert.equal(f.profileWritableListeners.size, 1, 'adapter subscribes to profileWritableListeners');

  f.state.groupHeld = false;
  for (const listener of [...f.profileWritableListeners]) listener();
  assert.equal(f.state.upstreamListeners, 1, 'releasing hold via profileWritableListeners re-subscribes immediately without calling profileHolds.notify');

  f.signIn('after-hold@example.invalid', { main: 92 });
  f.accounts.loginChanged('anthropic', false);
  assert.ok(f.changes.includes('login'), 're-subscribed adapter receives login change emitted right after hold release before any group read');
  assert.equal(await f.hostHold(), 'belowReserve', 'ordinary Host read detects account-switch right after hold release');
  assert.ok(f.changes.includes('account-switch'), 're-subscribed adapter receives upstream account-switch before any group read');
  assert.equal(await f.groupBelow(), true);

  f.pool.close();
  f.pool.close();
  await f.ports.accounts.close();
  assert.equal(f.state.upstreamListeners, 0, 'restart/close unsubscribes from shared facts');
  assert.equal(f.profileWritableListeners.size, 0, 'restart/close removes profileWritableListeners callback');
  await assert.rejects(f.pool.accountFacts.facts('anthropic', f.accountId, ok), /PRECONDITION_FAILED/);
  assert.equal(f.pool.accountFacts.known('anthropic', f.accountId), null);
  assert.equal(await f.groupBelow(), undefined);

  assert.equal(await f.hostHold(), 'belowReserve', 'closing group pool never closes the shared activeHostSubscriptionAccounts instance');

  const restarted = f.makeGroup();
  assert.equal(f.state.upstreamListeners, 1, 'restarted group attaches cleanly to the surviving shared instance');
  assert.equal(await f.groupBelow(restarted.pool), true);
  assert.equal(restarted.pool.accountFacts.known('anthropic', f.accountId)?.identity, 'after-hold@example.invalid');
});

test('groups see an account being signed in from the account settings, then read the new login once, with one notice for it', async t => {
  const f = await sharedFixture(t, 'anthropic', CLAUDE_MODEL, { pooled: true });
  const composed = hostProviderGroupOwnerAccountSources({ pool: f.ports.pool, accountFacts: f.ports.accountFacts, accounts: f.ports.accounts });
  const pool = hostProviderGroupOwnerPool({ pool: composed.pool, accountFacts: composed.accountFacts, isProfileHeld: () => false },
    { profileHoldGeneration: () => 0 }) ?? assert.fail('the owner built no pool');
  t.after(() => pool.close());
  const changes: SubscriptionAccountChange['reason'][] = [];
  pool.accountFacts.onAccountChange(change => changes.push(change.reason));
  assert.equal(await f.groupBelow(pool), false);
  const reads = f.state.statusCalls;
  const page = Promise.withResolvers<ClaudeSignIn>();
  const opened = Promise.withResolvers<void>();
  f.state.claudeSignIn = () => { opened.resolve(); return page.promise; };
  const login = f.accounts.change({ action: 'login', providerId: 'anthropic', accountId: f.accountId, loginKey: 'one' });
  await opened.promise;
  assert.equal((await pool.accountFacts.facts('anthropic', f.accountId, ok))?.signingIn, true);
  assert.equal(pool.accountFacts.known('anthropic', f.accountId)?.signingIn, true);
  assert.deepEqual(changes, []);

  f.signIn(f.state.email, { main: 90 });
  page.resolve({ ok: true, status: { loggedIn: true, email: f.state.email } });
  await login;
  assert.deepEqual(changes, ['quota-reset', 'login']);
  assert.equal((await pool.accountFacts.facts('anthropic', f.accountId, ok))?.signingIn, undefined);
  assert.equal(await f.groupBelow(pool), true, 'groups judge by the quota of the new login');
  assert.equal(f.state.statusCalls, reads + 1, 'groups and the account settings share one read of it');
});

test('ports fail closed when activeHostSubscriptionAccounts is absent without creating a second source', async t => {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-no-shared-')));
  cleanup.after(() => removeOnceSaved(tmp));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  assert.equal(activeHostSubscriptionAccounts(), null);
  const ports = createHostProviderGroupAccountPorts({
    services: {
      profileDir: profile,
      taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, assertWritable() {} },
      eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
    },
    remoteProviderAccess: () => null,
    remoteModelAccess: () => null,
  });
  cleanup.after(() => ports.accounts.close());
  const facts = ports.accountFacts({ owner: activeOwnerScopeKey, held: () => false, holdGeneration: () => 0 });
  const off = facts.onAccountChange(() => {});
  assert.equal(facts.known('openai', 'default'), null);
  assert.equal(facts.credentialOf?.('openai', 'default'), undefined);
  await assert.rejects(facts.facts('openai', 'default', ok), /PRECONDITION_FAILED/);
  off();
  facts.close();
  facts.close();
});

test('the production ports read a legacy Codex account through the shared subscription accounts source', async t => {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-account-ports-')));
  cleanup.after(() => removeOnceSaved(tmp));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const codexHome = path.join(profile, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  await updatePool('openai', () => ({
    ...defaultPool(),
    strategy: 'order',
    accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId }],
    legacyCodexAccounts: { 'codex-work': accountId },
  }));
  const asked: string[] = [];
  let loaded = false;
  const accounts = createHostSubscriptionAccounts({
    remoteInvocationAllowed: () => false,
    claude: {
      refreshClaudeCliLoginStatus: async () => assert.fail('no Claude read'),
      readClaudeCliPlanUsage: async () => assert.fail('no Claude read'),
      runClaudeCliLogin: async () => assert.fail('no Claude sign-in'),
    },
    codexHome: () => codexHome,
    legacyCodexProvider: providerId => {
      asked.push(providerId);
      return loaded ? { authenticated: false } : { authenticated: false, errorReason: 'provider_unavailable' };
    },
    held: () => false,
    holdGeneration: () => 0,
    changed() {}, loadChanged() {},
    assertWritable() {},
    outboundFetch: async () => { throw new Error('this fixture sends no request'); },
    republish: async () => {}, codexAccounts: { loginCodexAccount: async () => assert.fail('no ChatGPT sign-in') }, codexBinary: () => null, profileDir: profile,
  });
  cleanup.after(() => accounts.close());

  const ports = createHostProviderGroupAccountPorts({
    services: {
      profileDir: profile,
      taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, assertWritable() {} },
      eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
    },
    remoteProviderAccess: () => null,
    remoteModelAccess: () => null,
  });
  cleanup.after(() => ports.accounts.close());
  const facts = ports.accountFacts({ owner: activeOwnerScopeKey, held: () => false, holdGeneration: () => 0 });
  cleanup.after(() => facts.close());
  const unloaded = await facts.facts('openai', accountId, ok);
  assert.equal(unloaded?.authenticated, false);
  assert.equal(unloaded?.unavailable, true, 'unavailable legacy Codex connection stays unavailable via shared facts');
  loaded = true;
  accounts.loginChanged('codex-work', false);
  const signedOut = await facts.facts('openai', accountId, ok);
  assert.deepEqual(asked, ['codex-work', 'codex-work']);
  assert.equal(signedOut?.authenticated, false);
  assert.notEqual(signedOut?.unavailable, true);
});

const authFailed = () => Object.assign(new Error('on hold'), { sdkError: 'account_on_hold' });

async function twoAccountRejectionFixture(t: TestContext, kind: SubscriptionProvider, model: string) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-shared-reject-')));
  cleanup.after(() => removeOnceSaved(tmp));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const codexHome = path.join(profile, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  configureAppDataDir(tmp);
  const ownerId = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

  const prefix = accountOwnerPrefix();
  const s1 = `cindy-${prefix}-${randomUUID()}`;
  const s2 = `cindy-${prefix}-${randomUUID()}`;
  await updatePool(kind, () => ({
    ...defaultPool(),
    strategy: 'order',
    accounts: [
      { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: s1 },
      { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: s2 },
    ],
  }));

  let elapsed = 0;
  const baseNow = Date.now;
  t.mock.method(Date, 'now', () => baseNow() - 600_000 + elapsed);
  const inAnHour = () => Math.floor(Date.now() / 1000) + 3_600;
  const codexWindow = (usedPercent: number) => ({
    primary: { usedPercent, windowDurationMins: 300, resetsAt: inAnHour() },
    secondary: null,
  });

  const writeOpenAiAuth = async (accountId: string, email: string, token: string, workspace: string) => {
    const dir = accountDirectory('openai', accountId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      account: { email },
      tokens: { access_token: token, refresh_token: `rt-${token}`, account_id: workspace },
    }));
    const key = codexAccountDisplayKey(email, workspace);
    assert.ok(key);
    await saveCodexModelSnapshot(
      accountId,
      key,
      { confirmedAt: Date.now(), models: [{ id: model, name: model, contextWindow: 128_000, efforts: [], defaultEffort: null }] },
      () => true,
    );
  };

  if (kind === 'openai') {
    await writeOpenAiAuth(s1, 'alice@example.invalid', 'tok-s1-v1', 'ws-s1');
    await writeOpenAiAuth(s2, 'bob@example.invalid', 'tok-s2-v1', 'ws-s2');
  }

  const state = {
    owner: activeOwnerScopeKey(),
    sharedHeld: false,
    sharedHold: 0,
    groupHeld: false,
    groupHold: 0,
  };

  const accounts = createHostSubscriptionAccounts({
    remoteInvocationAllowed: () => false,
    claude: {
      runClaudeCliLogin: async () => assert.fail('no Claude sign-in'),
      refreshClaudeCliLoginStatus: async options => {
        const dir = options?.configDir ?? '';
        const email = dir.includes(s1) ? 'alice@example.invalid' : dir.includes(s2) ? 'bob@example.invalid' : '';
        return (email ? { loggedIn: true, email } : { loggedIn: false }) as ClaudeStatus;
      },
      readClaudeCliPlanUsage: async () => ({
        rateLimits: { five_hour: { utilization: 10, resets_at: new Date(Date.now() + 60 * MINUTE).toISOString() } },
      }) as ClaudeUsage,
    },
    codexHome: () => codexHome,
    legacyCodexProvider: () => ({ authenticated: false }),
    held: () => state.sharedHeld,
    holdGeneration: () => state.sharedHold,
    changed() {}, loadChanged() {},
    assertWritable() {},
    outboundFetch: async () => { throw new Error('this fixture sends no request'); },
    republish: async () => {}, codexAccounts: { loginCodexAccount: async () => assert.fail('no ChatGPT sign-in') }, codexBinary: () => null, profileDir: profile,
  });
  cleanup.after(() => accounts.close());
  accounts.attachCodex({
    async readAccountRateLimits() {
      const main = { limitId: 'codex', planType: 'plus', ...codexWindow(10) };
      return { rateLimits: main, rateLimitsByLimitId: { codex: main } };
    },
  } as never, { getState: async () => assert.fail('no main sign-in'), triggerLogin: async () => assert.fail('no main sign-in') });

  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const ports = createHostProviderGroupAccountPorts({
    services: {
      profileDir: profile,
      taskWriteAdmission: {
        readOwnerStamp: getActiveDataOwnerPushStamp,
        isOwnerBoundaryPending: () => false,
        assertWritable() { if (state.groupHeld) throw new Error('profile held'); },
      },
      eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
      profileHolds,
      profileWritableListeners,
    },
    remoteProviderAccess: () => null,
    remoteModelAccess: () => null,
    now: () => Date.now(),
  });
  cleanup.after(() => ports.accounts.close());

  const composed = hostProviderGroupOwnerAccountSources({
    pool: ports.pool,
    accountFacts: ports.accountFacts,
    accounts: ports.accounts,
  });
  const pool = hostProviderGroupOwnerPool(
    { pool: composed.pool, accountFacts: composed.accountFacts, isProfileHeld: () => state.groupHeld },
    { profileHoldGeneration: () => state.groupHold },
    () => state.owner,
  ) ?? assert.fail('owner built no pool');
  cleanup.after(() => pool.close());

  const claudeAllocator = kind === 'anthropic'
    ? createHostMixedAccountAllocator({
      kind: 'anthropic',
      facts: pool.accountFacts,
      coolingStore: createHostSubscriptionCoolingStore(() => state.groupHold),
      apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
      routeAllows: () => false,
      legacyCanRun: () => false,
      assertWritable() { if (state.groupHeld) throw new Error('profile held'); },
      now: () => Date.now(),
    })
    : null;
  if (claudeAllocator) cleanup.after(() => claudeAllocator.close());

  const acquireGroup = async (sessionId = randomUUID()) => {
    if (kind === 'openai') {
      const acquire = ports.accounts.acquireAccount() ?? assert.fail('openai group allocator is ready');
      const lease = await reserveMixedAccount({
        sessionId,
        providerId: 'openai',
        model,
        nativeId: null,
        agent: 'codex',
        remote: false,
        resuming: false,
        exclude: new Set(),
      }, acquire, ok);
      assert.ok(lease);
      return {
        accountId: lease.accountId,
        failAuth: () => lease.failure(authFailed()),
        release: () => lease.release(),
      };
    }
    const lease = await claudeAllocator!.acquire('anthropic', model, [`task:${sessionId}`], false, {
      includeApiKeys: true,
      remote: false,
      ownComputer: false,
      agent: 'claude-code',
      resuming: false,
      exclude: new Set(),
    }, ok);
    assert.ok(lease);
    return {
      accountId: lease.accountId,
      failAuth: () => lease.observeFailure(authFailed(), model, 'start'),
      release: () => lease.release(),
    };
  };

  return {
    s1,
    s2,
    state,
    accounts,
    ports,
    pool,
    profileHolds,
    profileWritableListeners,
    acquireGroup,
    writeOpenAiAuth,
    later: (ms: number) => { elapsed += ms; },
  };
}

for (const [name, kind, model] of KINDS) {
  test(`${name}: group auth failure marks bad login unavailable past cooldown and cache in shared facts so ordinary tasks see signed-out too, and recovers by source rules`, async t => {
    const f = await twoAccountRejectionFixture(t, kind, model);
    const first = await f.acquireGroup();
    assert.equal(first.accountId, f.s1);
    assert.equal(first.failAuth(), true);
    first.release();

    assert.equal(f.accounts.facts.known(kind, f.s1)?.authenticated, false, 'ordinary Host facts.known sees group-reported bad login as signed-out');
    assert.equal((await f.accounts.facts.facts(kind, f.s1, ok))?.authenticated, false, 'ordinary Host facts.facts sees group-reported bad login as signed-out');
    const ordinary = await f.accounts.acquire(kind, model, [`task:ord-${randomUUID()}`], false);
    assert.equal(ordinary?.accountId, f.s2, 'ordinary Host task skips group-rejected account and picks healthy account');
    ordinary?.release();

    await clearSubscriptionAccountCooling(kind, f.s1);
    if (kind === 'openai') {
      f.later(PROVIDER_GROUP_FAILURE_COOLDOWN_MS + SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS + 1_000);
      const afterCooldown = await f.acquireGroup();
      assert.equal(afterCooldown.accountId, f.s2, 'ChatGPT bad token stays unselected past cooldown and facts TTL while s2 runs');
      afterCooldown.release();
      assert.equal((await f.accounts.facts.facts('openai', f.s1, ok))?.authenticated, false);

      await f.writeOpenAiAuth(f.s1, 'alice@example.invalid', 'tok-s1-v2', 'ws-s1');
      f.later(SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS + 1_000);
      const recovered = await f.acquireGroup();
      assert.equal(recovered.accountId, f.s1, 'ChatGPT account recovers once auth.json has a new token');
      recovered.release();
      assert.equal((await f.accounts.facts.facts('openai', f.s1, ok))?.authenticated, true);
    } else {
      f.pool.accountFacts.invalidate('anthropic', f.s1, 'quota-reset');
      const whileWindowActive = await f.acquireGroup();
      assert.equal(whileWindowActive.accountId, f.s2, 'Claude bad login stays unselected after cooling cleared during rejection window while s2 runs');
      whileWindowActive.release();
      assert.equal((await f.accounts.facts.facts('anthropic', f.s1, ok))?.authenticated, false);

      f.later(PROVIDER_GROUP_FAILURE_COOLDOWN_MS + SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS + 1_000);
      const recovered = await f.acquireGroup();
      assert.equal(recovered.accountId, f.s1, 'Claude account recovers after source rejection window elapses');
      recovered.release();
      assert.equal((await f.accounts.facts.facts('anthropic', f.s1, ok))?.authenticated, true);
    }
  });

  test(`${name}: late auth failure during hold, after owner change, or after close affects no account in shared facts`, async t => {
    const f = await twoAccountRejectionFixture(t, kind, model);
    const warm = await f.acquireGroup();
    assert.equal(warm.accountId, f.s1);
    const cred = f.pool.accountFacts.credentialOf?.(kind, f.s1);
    if (kind === 'openai') assert.ok(cred, 'ChatGPT group facts exposes credentialOf from shared facts');
    warm.release();

    f.state.groupHeld = true;
    f.state.groupHold++;
    f.profileHolds.notify();
    f.pool.accountFacts.rejectCredential(kind, f.s1, { owner: f.state.owner, ...(cred ? { credential: cred } : {}) });
    f.state.groupHeld = false;
    for (const listener of [...f.profileWritableListeners]) listener();
    assert.equal((await f.accounts.facts.facts(kind, f.s1, ok))?.authenticated, true, 'failure during hold must not reject shared account');
    const afterHold = await f.acquireGroup();
    assert.equal(afterHold.accountId, f.s1);
    afterHold.release();

    const originalOwner = f.state.owner;
    f.state.owner = `owner-next-${randomUUID()}`;
    f.pool.accountFacts.rejectCredential(kind, f.s1, { owner: originalOwner, ...(cred ? { credential: cred } : {}) });
    f.state.owner = originalOwner;
    assert.equal((await f.accounts.facts.facts(kind, f.s1, ok))?.authenticated, true, 'failure with stale owner must not reject shared account');
    const afterOwner = await f.acquireGroup();
    assert.equal(afterOwner.accountId, f.s1);
    afterOwner.release();

    f.pool.close();
    f.pool.accountFacts.rejectCredential(kind, f.s1, { owner: f.state.owner, ...(cred ? { credential: cred } : {}) });
    assert.equal((await f.accounts.facts.facts(kind, f.s1, ok))?.authenticated, true, 'failure after close must not reject shared account');
    const ord = await f.accounts.acquire(kind, model, [`task:ord-close-${randomUUID()}`], false);
    assert.equal(ord?.accountId, f.s1);
    ord?.release();
  });

  test(`${name}: without activeHostSubscriptionAccounts, group refuses execution and never creates a second facts source`, async t => {
    const cleanup = lifoCleanup(t);
    const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-no-shared-exec-')));
    cleanup.after(() => removeOnceSaved(tmp));
    const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
    fs.mkdirSync(profile, { recursive: true });
    configureAppDataDir(tmp);
    configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
    cleanup.after(() => commitVolatileAppSession('signed-out', null, true));

    const accId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
    await updatePool(kind, () => ({ ...defaultPool(), strategy: 'order', accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accId }] }));
    if (kind === 'openai') {
      const dir = accountDirectory('openai', accId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
        account: { email: 'fallback-should-not-run@example.invalid' },
        tokens: { access_token: 'tok-fallback', refresh_token: 'rt', account_id: 'ws-fb' },
      }));
      const key = codexAccountDisplayKey('fallback-should-not-run@example.invalid', 'ws-fb')!;
      await saveCodexModelSnapshot(accId, key, { confirmedAt: Date.now(), models: [{ id: model, name: model, contextWindow: 128_000, efforts: [], defaultEffort: null }] }, () => true);
    }

    assert.equal(activeHostSubscriptionAccounts(), null);
    const ports = createHostProviderGroupAccountPorts({
      services: {
        profileDir: profile,
        taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, assertWritable() {} },
        eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
      },
      remoteProviderAccess: () => null,
      remoteModelAccess: () => null,
    });
    cleanup.after(() => ports.accounts.close());
    const composed = hostProviderGroupOwnerAccountSources({
      pool: ports.pool,
      accountFacts: ports.accountFacts,
      accounts: ports.accounts,
    });
    const pool = hostProviderGroupOwnerPool(
      { pool: composed.pool, accountFacts: composed.accountFacts, isProfileHeld: () => false },
      { profileHoldGeneration: () => 0 },
      activeOwnerScopeKey,
    ) ?? assert.fail('owner built no pool');
    cleanup.after(() => pool.close());

    await assert.rejects(pool.accountFacts.facts(kind, accId, ok), /PRECONDITION_FAILED/);
    assert.equal(pool.accountFacts.known(kind, accId), null);
    assert.equal(pool.accountFacts.credentialOf?.(kind, accId), undefined);

    if (kind === 'openai') {
      const acquire = ports.accounts.acquireAccount() ?? assert.fail('allocator present');
      await assert.rejects(
        reserveMixedAccount({
          sessionId: randomUUID(),
          providerId: 'openai',
          model,
          nativeId: null,
          agent: 'codex',
          remote: false,
          resuming: false,
          exclude: new Set(),
        }, acquire, ok),
        /No subscription account is available|PRECONDITION_FAILED/,
      );
    } else {
      const alloc = createHostMixedAccountAllocator({
        kind: 'anthropic',
        facts: pool.accountFacts,
        coolingStore: createHostSubscriptionCoolingStore(() => 0),
        apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
        routeAllows: () => false,
        legacyCanRun: () => false,
        assertWritable() {},
      });
      cleanup.after(() => alloc.close());
      await assert.rejects(
        alloc.acquire('anthropic', model, [`task:${randomUUID()}`], false, {
          includeApiKeys: true,
          remote: false,
          ownComputer: false,
          agent: 'claude-code',
          resuming: false,
          exclude: new Set(),
        }, ok),
        /No subscription account is available|PRECONDITION_FAILED/,
      );
    }
  });
}
