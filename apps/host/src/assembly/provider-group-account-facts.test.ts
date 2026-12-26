import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { accountOwnerPrefix, defaultPool, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { setActiveHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { SubscriptionAccountChange, HostSubscriptionAccountFactsSource,
  SubscriptionAccountFactsOwner } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { hostProviderGroupAccountFactsReaders } from './provider-group-account-facts.ts';
import { createHostProviderGroupAccountPorts, type HostProviderGroupAccountPortsDeps } from './provider-group-account-ports.ts';
import { createHostProviderGroupStore, hostProviderGroupOwnerExecution, hostProviderGroupOwnerPool } from './provider-group-owner.ts';
import type { HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';

const MODEL = 'claude-fable-5-2';
const ok = () => {};
type ClaudeStatus = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['refreshClaudeCliLoginStatus']>>;
type ClaudeUsage = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['readClaudeCliPlanUsage']>>;

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-account-facts-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  await updatePool('anthropic', () => ({ ...defaultPool(), strategy: 'order', accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId }] }));
  await writeAccountBindings(['task:s1'], 'anthropic', accountId, undefined, ok);

  const state = { owner: 'owner-a', held: false, hold: 0, identity: 'a@example.invalid', used: 95, statusCalls: 0,
    gate: null as PromiseWithResolvers<void> | null, reached: null as PromiseWithResolvers<void> | null };
  const claudeNative: HostSubscriptionAccountFactsDeps['claude'] = {
    async refreshClaudeCliLoginStatus() {
      state.statusCalls++;
      const gate = state.gate;
      if (gate) {
        state.gate = null;
        state.reached?.resolve();
        await gate.promise;
      }
      return { loggedIn: true, email: state.identity } as ClaudeStatus;
    },
    async readClaudeCliPlanUsage() {
      return { rateLimits: { five_hour: { utilization: state.used, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } } as ClaudeUsage;
    },
  };
  const changes: SubscriptionAccountChange['reason'][] = [];
  const record = { owners: [] as SubscriptionAccountFactsOwner[], built: [] as HostSubscriptionAccountFactsSource[], listeners: 0, closed: 0 };
  const ports = createHostProviderGroupAccountPorts({
    services: {
      profileDir: profile,
      taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, assertWritable() {} },
      eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
    },
    providerConfig: () => ({ claudeNative, codexAccounts: { codexAccountState: () => assert.fail('no codex read in an anthropic pool') } }),
    maker: () => ({ readAgentAccountRateLimits: async () => assert.fail('no codex read in an anthropic pool') }),
    remoteProviderAccess: () => null,
    remoteModelAccess: () => null,
  });
  cleanup.after(() => ports.accounts.close());
  const real = ports.accountFacts;
  const factory = (owner: SubscriptionAccountFactsOwner): HostSubscriptionAccountFactsSource => {
    record.owners.push(owner);
    const source = real(owner);
    source.onAccountChange(change => changes.push(change.reason));
    const built: HostSubscriptionAccountFactsSource = {
      ...source,
      onAccountChange(listener) {
        record.listeners++;
        const off = source.onAccountChange(listener);
        return () => { record.listeners--; off(); };
      },
      close() { record.closed++; source.close(); },
    };
    record.built.push(built);
    return built;
  };
  const pool = hostProviderGroupOwnerPool({ pool: { legacyCanRun: () => true }, accountFacts: factory, isProfileHeld: () => state.held },
    { profileHoldGeneration: () => state.hold }, () => state.owner) ?? assert.fail('the owner built no pool');
  cleanup.after(() => pool.close());
  const below = () => pool.readBoundSubscriptionBelowReserve('anthropic', 's1', MODEL, 10);
  const pause = () => {
    state.gate = Promise.withResolvers<void>();
    state.reached = Promise.withResolvers<void>();
    const gate = state.gate, reached = state.reached;
    return { reached: reached.promise, release: () => gate.resolve() };
  };
  return { accountId, state, pool, below, pause, changes, record };
}

test('an account switch confirmed while a scheduling read is in flight voids that read, and the next read reads the new account', async t => {
  const f = await fixture(t);
  assert.equal(await f.below(), true);
  assert.equal(f.state.statusCalls, 1);
  f.pool.accountFacts.invalidate('anthropic', f.accountId, 'login');
  f.state.identity = 'b@example.invalid';
  f.state.used = 5;
  const gate = f.pause();
  const pending = f.below();
  await gate.reached;
  gate.release();
  assert.equal(await pending, undefined, 'the read that saw the switch is void');
  assert.deepEqual(f.changes, ['login', 'account-switch']);
  assert.equal(await f.below(), false, 'the next read answers for the new account');
  assert.equal(f.state.statusCalls, 2, 'the new account is read once and then cached');
});

test('a verified login is announced as a quota reset, while a passive login notice stays a login', async t => {
  const f = await fixture(t);
  assert.equal(await f.below(), true);
  f.pool.accountFacts.invalidate('anthropic', f.accountId, 'login');
  f.pool.loginVerified('anthropic', f.accountId);
  assert.deepEqual(f.changes, ['login', 'quota-reset']);
  assert.equal(await f.below(), true);
  assert.equal(f.state.statusCalls, 2, 'the verified login drops the cached facts');
});

test('an explicit account switch notice during a read voids it too', async t => {
  const f = await fixture(t);
  const gate = f.pause();
  const pending = f.below();
  await gate.reached;
  f.pool.accountFacts.invalidate('anthropic', f.accountId, 'account-switch');
  gate.release();
  assert.equal(await pending, undefined);
  assert.equal(await f.below(), true);
});

test('groups see an account that is being signed in from the account settings', async t => {
  const f = await fixture(t);
  let running: string | null = f.accountId;
  t.after(setActiveHostSubscriptionAccounts({ signingIn: (kind: string, id: string) => kind === 'anthropic' && id === running } as never));
  assert.equal((await f.pool.accountFacts.facts('anthropic', f.accountId, ok))?.signingIn, true);
  running = null;
  assert.notEqual((await f.pool.accountFacts.facts('anthropic', f.accountId, ok))?.signingIn, true);
});

test('during a hold the facts are refused and nothing is read; after the hold they are read again', async t => {
  const f = await fixture(t);
  assert.equal(await f.below(), true);
  assert.equal((await f.pool.accountFacts.facts('anthropic', f.accountId, ok))?.signingIn, undefined, 'no sign-in is running, so only the hold refuses');
  f.state.held = true;
  f.state.hold++;
  await assert.rejects(f.pool.accountFacts.facts('anthropic', f.accountId, ok), /PRECONDITION_FAILED|unavailable/i);
  assert.equal(await f.below(), undefined);
  assert.equal(f.state.statusCalls, 1, 'nothing is read while held');
  f.state.held = false;
  assert.equal(await f.below(), true);
  assert.equal(f.state.statusCalls, 2, 'the hold dropped the cache, so the account is read again');
});

test('after an owner change a different account is no switch, and after close the pool unsubscribes and closes its one facts source', async t => {
  const f = await fixture(t);
  assert.equal(await f.below(), true);
  f.state.owner = 'owner-b';
  f.state.identity = 'b@example.invalid';
  assert.equal(await f.below(), true, 'the first read under the new owner is not voided by a switch notice');
  assert.deepEqual(f.changes, []);
  assert.equal(f.record.listeners, 1);
  f.pool.close();
  f.pool.close();
  assert.deepEqual([f.record.listeners, f.record.closed], [0, 1]);
  f.pool.accountFacts.invalidate('anthropic', f.accountId, 'account-switch');
  assert.deepEqual(f.changes, [], 'a closed source sends no more notices');
  assert.equal(await f.below(), undefined);
});

test('a credential failure counts only for the owner that started the read: a late one from the previous owner is dropped', async t => {
  const f = await fixture(t);
  assert.equal(await f.below(), true);
  f.state.owner = 'owner-b';
  assert.equal(await f.below(), true);
  assert.equal(f.state.statusCalls, 2, 'the new owner reads the account itself');
  f.pool.accountFacts.rejectCredential('anthropic', f.accountId, { owner: 'owner-a' });
  assert.equal(f.pool.accountFacts.known('anthropic', f.accountId)?.authenticated, true, 'the previous owner\'s late failure changes nothing');
  assert.deepEqual(f.changes, []);
  f.pool.accountFacts.rejectCredential('anthropic', f.accountId, { owner: 'owner-b' });
  assert.equal(f.pool.accountFacts.known('anthropic', f.accountId)?.authenticated, false, 'the current owner\'s failure is recorded');
  assert.deepEqual(f.changes, ['token-invalidated']);
  assert.equal(await f.below(), undefined, 'a rejected credential is not scheduled on');
});

test('bound-reserve and the execution sources read through the one pool built on the one facts source', async t => {
  const f = await fixture(t);
  assert.equal(f.record.owners.length, 1, 'the owner builds the facts source once');
  assert.equal(f.pool.accountFacts, f.record.built[0]);
  const store = createHostProviderGroupStore();
  const execution = hostProviderGroupOwnerExecution(store, {
    executionGate: OPEN_EXECUTION_GATE,
    isMakerTurnRunning: () => false,
    deviceLink: () => ({}) as never,
    executionPrerequisites: { acquireAccount: () => async () => null },
  }, f.pool)() ?? assert.fail('no execution sources');
  assert.equal(execution.readBoundSubscriptionBelowReserve, f.pool.readBoundSubscriptionBelowReserve);
  const owner = f.record.owners[0]!;
  assert.equal(owner.owner(), 'owner-a');
  f.state.held = true;
  f.state.hold = 7;
  assert.deepEqual([owner.held(), owner.holdGeneration()], [true, 7], 'the facts source uses the owner\'s own hold sources');
});

test('the readers use the provider-config Claude CLI and only the maker rate limit read, resolved when called', async () => {
  const calls: string[] = [];
  let config: { claudeNative: HostSubscriptionAccountFactsDeps['claude'] } | null = null;
  let maker: { readAgentAccountRateLimits(agent: 'codex', providerId?: string): Promise<never> } | null = null;
  const readers = hostProviderGroupAccountFactsReaders({ providerConfig: () => config, maker: () => maker });
  await assert.rejects(readers.claude.refreshClaudeCliLoginStatus(), /UNSUPPORTED_CAPABILITY/);
  await assert.rejects(readers.codexRateLimits.readRateLimits('openai'), /UNSUPPORTED_CAPABILITY/);
  config = { claudeNative: {
    refreshClaudeCliLoginStatus: async options => { calls.push(`status ${options?.configDir}`); return { loggedIn: false } as ClaudeStatus; },
    readClaudeCliPlanUsage: async dir => { calls.push(`usage ${dir}`); return null; },
  } };
  maker = { readAgentAccountRateLimits: async (agent, providerId) => { calls.push(`${agent} ${providerId}`); return null as never; } };
  await readers.claude.refreshClaudeCliLoginStatus({ configDir: '/c' });
  await readers.claude.readClaudeCliPlanUsage('/c');
  await readers.codexRateLimits.readRateLimits('openai-2');
  assert.deepEqual(calls, ['status /c', 'usage /c', 'codex openai-2']);
});

test('the production ports read a legacy Codex account through the provider-config Codex state, and refuse it while provider-config is not loaded', async t => {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-account-ports-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const accountId = `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
  await updatePool('openai', () => ({ ...defaultPool(), strategy: 'order', accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId }],
    legacyCodexAccounts: { 'codex-work': accountId } }));
  const asked: string[] = [];
  let config: ReturnType<HostProviderGroupAccountPortsDeps['providerConfig']> = null;
  const ports = createHostProviderGroupAccountPorts({
    services: {
      profileDir: profile,
      taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, assertWritable() {} },
      eventHub: { publish() {}, subscribe: () => () => {} } as unknown as HostProviderGroupAccountPortsDeps['services']['eventHub'],
    },
    providerConfig: () => config,
    maker: () => null,
    remoteProviderAccess: () => null,
    remoteModelAccess: () => null,
  });
  cleanup.after(() => ports.accounts.close());
  const facts = ports.accountFacts({ owner: activeOwnerScopeKey, held: () => false, holdGeneration: () => 0 });
  cleanup.after(() => facts.close());
  const unloaded = await facts.facts('openai', accountId, ok);
  assert.equal(unloaded?.authenticated, false);
  assert.equal(unloaded?.unavailable, true, 'without provider-config the legacy account is unavailable, never assumed signed in');
  config = {
    claudeNative: { refreshClaudeCliLoginStatus: async () => assert.fail('no Claude read'), readClaudeCliPlanUsage: async () => assert.fail('no Claude read') },
    codexAccounts: { codexAccountState: providerId => { asked.push(providerId); return { authenticated: false }; } },
  };
  facts.invalidate('openai', accountId, 'login');
  const signedOut = await facts.facts('openai', accountId, ok);
  assert.deepEqual(asked, ['codex-work'], 'the loaded provider-config answers for the imported Codex connection');
  assert.equal(signedOut?.authenticated, false);
  assert.notEqual(signedOut?.unavailable, true, 'a signed-out connection is a known state, not an unavailable one');
});
