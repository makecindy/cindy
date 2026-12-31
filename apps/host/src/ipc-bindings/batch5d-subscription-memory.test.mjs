import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildUserProvider } from '@cindy/model-providers';

import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_INSTANCE_HEADER,
  HOST_IPC_FAMILIES, checkHostIpcValue, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';

import { createHostServer } from '../server.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { mergeHostIpcBindings } from './index.ts';
import { createHostMemoryStatusReader, makerMemoryIpcBindings } from './maker-memory.ts';
import { makerSubscriptionAccountsIpcBindings } from './maker-subscription-accounts.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { activeOwnerScopeKey, beginAppSessionBoundary, getActiveAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  resetProviderAccountUsageForTest, setAccountUsageFetch, setAccountUsageKeyReader, setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader,
} from '../../../desktop/src/main/maker-host/provider-account-usage.ts';
import { setCustomProviders } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.ts';
import { apiKeyPoolMembers, saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import {
  accountDirectory,
  accountOwnerPrefix,
  readPool,
  updatePool,
  writeAccountBindings,
} from '../../../desktop/src/main/subscription-accounts/store.ts';
import { createSubscriptionProvider, writeSubscriptionAccountName } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { readHostProviderAccountUsage } from '../provider-account-usage.ts';
import { readPluginEnginePoolSnapshot, readPluginEnginePoolView, readPluginEngineSessionAccountSnapshot } from '../../../desktop/src/main/plugin-engine-accounts/runtime.ts';
import { readHostModelGroupTaskAccount } from '../agent/model-groups.ts';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { newPluginEngineAccountId, pluginEngineAccountRoot } from '../../../desktop/src/main/plugin-engine-accounts/paths.ts';
import { updatePluginEnginePool, writePluginEngineBindings } from '../../../desktop/src/main/plugin-engine-accounts/store.ts';
import { validateGhostManifest } from '../../../desktop/src/shared/ghost.ts';
import {
  readDefaultSubscriptionPoolView,
  readDefaultSubscriptionSessionAccount,
  readDefaultSubscriptionUsage,
} from '../device-link-usage-plugins.ts';

const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch5d-test-token';
const OWNER = 'owner-batch5d';
const OWNER_B = 'owner-batch5d-b';

const SUBSCRIPTION_ENTRY = HOST_IPC_FAMILIES['maker-subscription-accounts'].find(
  entry => entry.channel === 'maker:subscription-accounts',
);
const MEMORY_ENTRY = HOST_IPC_FAMILIES['maker-memory'].find(
  entry => entry.channel === 'maker:memory:get',
);
assert.ok(SUBSCRIPTION_ENTRY, 'maker:subscription-accounts must be registered');
assert.ok(MEMORY_ENTRY, 'maker:memory:get must be registered');

function treeFingerprint(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (stat.isDirectory()) walk(file);
      else out.push(`${path.relative(root, file)}:${stat.size}:${stat.mtimeMs}:${
        crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

async function createHarness(t) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5d-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));

  const queue = createInputQueue({
    getMaker: () => null, hub: { publish() {} }, sent() {}, readSession: async () => null,
  });
  let boundaryPending = false;
  let memoryReady = true;
  let hasMemoryManager = true;
  let hasCodexAgent = true;
  let codexStatus = null;
  let beforeSubscriptionRead = async () => {};
  const subscriptionTasks = new Map();
  const events = [];

  const claudeStatus = {
    enabled: true,
    source: 'agent-default',
    stats: { entryCount: 3, sizeBytes: 128, storagePath: path.join(profileDir, 'owners', 'memory') },
  };


  const bindings = mergeHostIpcBindings({
    'maker-memory': makerMemoryIpcBindings({
      readAgentMemoryStatus: createHostMemoryStatusReader({
        getRuntime: () => memoryReady ? ({
          instances: { 'claude-code': {}, codex: hasCodexAgent ? {} : null, pi: {} },
          codex: { readAppliedMemoryStatus: () => codexStatus },
          maker: { getAgentMemoryStatus: async kind => {
            assert.notEqual(kind, 'codex', 'Codex settings read must not start its app-server');
            return kind === 'pi' ? { enabled: true, source: 'host-runtime', stats: { entryCount: 2 } } : claudeStatus;
          } },
        }) : null,
        hasMemoryManager: () => hasMemoryManager,
      }),
    }),
    'maker-subscription-accounts': makerSubscriptionAccountsIpcBindings({
      readSession: (provider, query) => readDefaultSubscriptionSessionAccount(provider, query, { localView: true }),
      readPluginEngineSession: readPluginEngineSessionAccountSnapshot,
      readUsage: readDefaultSubscriptionUsage,
      readPool: async (providerId, options) => {
        await beforeSubscriptionRead();
        return readDefaultSubscriptionPoolView(providerId, { ...options, readTask: async id => subscriptionTasks.get(id) });
      },
      readPluginEnginePool: readPluginEnginePoolSnapshot,
      assertWritable: () => { if (queue.isHeldForDesktop()) throwIpcError('PRECONDITION_FAILED', 'Fixture Desktop owns the profile'); },
    }),
  });

  const route = createHostIpcRoute({
    instanceId: 'host-batch5d',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => boundaryPending,
    log: event => events.push(event),
    bindings,
    entries: [MEMORY_ENTRY, SUBSCRIPTION_ENTRY],
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch5d',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    profileHold: queue.profileHoldReason,
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: TOKEN,
    instanceId: 'host-batch5d',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });

  return {
    profileDir,
    events,
    invokeSubscription: (...args) => proxy.invoke(SUBSCRIPTION_ENTRY, args),
    invokeMemory: (...args) => proxy.invoke(MEMORY_ENTRY, args),
    holdForDesktop: () => queue.holdForDesktop('Fixture Desktop owns the profile'),
    held: queue.isHeldForDesktop,
    setBoundary: value => { boundaryPending = value; },
    setMemoryReady: value => { memoryReady = value; },
    setMemoryManager: value => { hasMemoryManager = value; },
    setCodexAgent: value => { hasCodexAgent = value; },
    setCodexStatus: next => { codexStatus = next; },
    setBeforeSubscriptionRead: hook => { beforeSubscriptionRead = hook; },
    subscriptionTasks,
    fingerprint: () => treeFingerprint(profileDir),
    rawPost: (entry, args, owner) => fetch(`http://127.0.0.1:${server.address().port}${hostIpcPath(entry.channel)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        [HOST_INSTANCE_HEADER]: 'host-batch5d',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'batch5d-document',
      },
      body: JSON.stringify({ args, owner }),
    }),
  };
}

async function seedSubscriptionStore(profileDir) {
  await updatePool('anthropic', pool => ({
    ...pool,
    strategy: 'order',
    accounts: pool.accounts,
  }));
  await writeAccountBindings(['task:sess-5d'], 'anthropic', 'default');
  await writeSubscriptionAccountName('anthropic', ['default'], 'Fixture account');
  bindNativeProviderAuth('anthropic', {
    identity: 'fixture@example.test',
    accountKey: 'fixture-account-key',
  });
  return {
    accountDirectory: accountDirectory('anthropic', 'default'),
    pool: await readPool('anthropic'),
  };
}

test('subscription reads use the Host owner store and write nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await seedSubscriptionStore(h.profileDir);
  const before = h.fingerprint();

  const pool = await h.invokeSubscription({ action: 'read', providerId: 'anthropic' });
  assert.equal(pool.providerId, 'anthropic');
  assert.equal(pool.kind, 'anthropic');
  assert.equal(pool.strategy, 'order');
  assert.equal(pool.accounts.length, 1);
  assert.equal(pool.accounts[0].status, 'ready');
  assert.equal(pool.accounts[0].label, 'Fixture account');

  const preview = await h.invokeSubscription({ action: 'preview', providerId: 'openai' });
  assert.equal(preview.providerId, 'openai');
  assert.equal(preview.accounts.length, 1);

  const session = await h.invokeSubscription({ action: 'session', providerId: 'anthropic', sessionId: 'sess-5d' });
  assert.equal(session.state, 'bound');
  assert.equal(session.account.isDefault, true);
  assert.equal(session.account.status, 'ready');

  const usage = await h.invokeSubscription({ action: 'usage' });
  assert.equal(usage.scope, 'local');
  assert.ok(Array.isArray(usage.accounts));

  const pluginSession = await h.invokeSubscription({
    action: 'session', providerId: 'acp-plugin:fixture:engine', sessionId: 'sess-5d',
  });
  assert.deepEqual(pluginSession, { providerId: 'acp-plugin:fixture:engine', state: 'unavailable' });
  assert.equal(checkHostIpcValue(SUBSCRIPTION_ENTRY.result, {
    providerId: 'acp-plugin:fixture:engine', state: 'unavailable', switchAvailable: true,
  }), null);

  assert.deepEqual(h.fingerprint(), before, 'reads must not write the Host profile');
  assert.deepEqual(h.events.filter(event => event.outcome === 'result_mismatch'), []);
});

test('refused subscription actions are typed and zero-write while held', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await seedSubscriptionStore(h.profileDir);
  const before = h.fingerprint();
  h.holdForDesktop();
  assert.equal(h.held(), true);

  for (const [code, request] of [
    ['UNSUPPORTED_CAPABILITY', { action: 'discover-logins', providerId: 'anthropic' }],
    ['UNSUPPORTED_CAPABILITY', { action: 'pick-login', providerId: 'anthropic' }],
    ['UNSUPPORTED_CAPABILITY', { action: 'attach-login', providerId: 'anthropic', receipt: '00000000-0000-0000-0000-000000000000' }],
    ['PRECONDITION_FAILED', { action: 'configure', providerId: 'anthropic', accountId: 'default', paused: true }],
    ['PRECONDITION_FAILED', { action: 'login', providerId: 'anthropic', accountId: 'default', loginKey: 'fixture-login' }],
  ]) {
    await assert.rejects(h.invokeSubscription(request), error => {
      assert.equal(error.code, code);
      return true;
    });
  }

  const pool = await h.invokeSubscription({ action: 'read', providerId: 'anthropic' });
  assert.equal(pool.providerId, 'anthropic');
  assert.deepEqual(h.fingerprint(), before, 'hold reads and refusal paths must not write the Host profile');
});

test('memory status maps Host maker state and stays read-only under hold', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const before = h.fingerprint();
  h.holdForDesktop();
  assert.equal(h.held(), true);

  const claude = await h.invokeMemory('claude-code');
  assert.equal(claude.enabled, true);
  assert.equal(claude.source, 'agent-default');
  assert.equal(claude.stats.entryCount, 3);
  await assert.rejects(h.invokeMemory('codex'), { code: 'PRECONDITION_FAILED' });
  h.setCodexStatus({ enabled: false, source: 'host-runtime' });
  assert.deepEqual(await h.invokeMemory('codex'), { enabled: false, source: 'host-runtime' });
  const pi = await h.invokeMemory('pi');
  assert.equal(pi.enabled, true);
  assert.equal(pi.source, 'host-runtime');
  assert.equal(pi.stats.entryCount, 2);

  await assert.rejects(h.invokeMemory('unknown-agent'), error => {
    assert.equal(error.code, 'INVALID_PARAMS');
    return true;
  });
  h.setCodexAgent(false);
  await assert.rejects(h.invokeMemory('codex'), { code: 'PRECONDITION_FAILED' });
  h.setCodexAgent(true);
  h.setMemoryManager(false);
  await assert.rejects(h.invokeMemory('codex'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invokeMemory('pi'), { code: 'PRECONDITION_FAILED' });
  h.setMemoryManager(true);
  h.setMemoryReady(false);
  for (const kind of ['claude-code', 'codex', 'pi']) {
    await assert.rejects(h.invokeMemory(kind), { code: 'PRECONDITION_FAILED' });
  }

  assert.deepEqual(h.fingerprint(), before, 'memory reads must not write the Host profile');
});

test('the held Host reads a native binding backup without repairing it', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await seedSubscriptionStore(h.profileDir);
  const file = path.join(h.profileDir, 'native-provider-auth.json');
  const backup = `${file}.bak`;
  fs.renameSync(file, backup);
  h.holdForDesktop();
  assert.equal(h.held(), true);
  const before = h.fingerprint();

  const pool = await h.invokeSubscription({ action: 'read', providerId: 'anthropic' });
  assert.equal(pool.accounts[0].status, 'ready');
  assert.deepEqual(h.fingerprint(), before);
  const usage = await h.invokeSubscription({ action: 'usage', providerId: 'anthropic' });
  assert.equal(usage.accounts.length, 1);
  assert.deepEqual(h.fingerprint(), before);
  const session = await h.invokeSubscription({ action: 'session', providerId: 'anthropic', sessionId: 'sess-5d' });
  assert.equal(session.account.status, 'ready');
  assert.deepEqual(h.fingerprint(), before);

  const binding = JSON.parse(fs.readFileSync(backup, 'utf8'));
  fs.writeFileSync(backup, JSON.stringify({ ...binding, revoked: { anthropic: OWNER_B } }));
  const revoked = h.fingerprint();
  assert.equal((await h.invokeSubscription({ action: 'read', providerId: 'anthropic' })).accounts[0].status, 'signed-out');
  assert.deepEqual(h.fingerprint(), revoked);
});

async function pluginQuotaHarness(t) {
  const h = await createHarness(t);
  const engineKey = 'fixture:engine';
  const providerId = `acp-plugin:${engineKey}`;
  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'fixture', name: 'Fixture', version: '1.0.0',
    entry: 'main.js', node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [{ id: 'engine', name: 'Engine', protocol: 'acp', entry: 'engine.js' }],
  });
  assert.equal(parsed.ok, true);
  const ghost = {
    manifest: parsed.manifest, dir: h.profileDir, enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    approvedHarnesses: ['engine'],
  };
  const probes = [];
  let identityOnly = false;
  configurePluginHarnessRegistry({
    listGhosts: () => { probes.push('roster'); return [ghost]; },
    isAvailable: () => true,
    readAvailability: () => ({ harnesses: [{
      id: 'engine', available: true, reportsUsage: true,
      accounts: { methods: identityOnly ? [] : [{ id: 'google', label: 'Google', kind: 'browser' }] },
    }] }),
    uiLocale: () => 'en',
    ownerScopeKey: activeOwnerScopeKey,
    accountRoot: pluginEngineAccountRoot,
    spawn: async () => assert.fail('read must not start an engine'),
    callAccount: async (_id, method, { accountDir }) => {
      probes.push(method);
      return accountDir
        ? { state: 'signed-in', identity: { email: 'other@example.test' }, models: ['model-other', 'model-quota'] }
        : { state: 'signed-in', identity: { email: 'plugin@example.test' }, models: ['model-original', 'model-quota'] };
    },
    readUsage: async (_id, _harness, accountDir) => {
      probes.push('usage');
      return { updatedAt: Date.now(), windows: accountDir ? [] : [{ label: 'Quota', models: ['model-quota'], remainingPercent: 0 }] };
    },
  });
  t.after(() => reconcilePluginHarnesses([]));
  return { h, engineKey, providerId, ghost, probes, useIdentityOnly() { identityOnly = true; } };
}

test('Host quota revalidates the profile on a filtered catalog read and fails closed on lookup errors', { timeout: TEST_TIMEOUT_MS }, async t => {
  await createHarness(t);
  const xai = { id: 'xai', name: 'xAI', source: 'builtin', auth: { method: 'oauth', native: 'xai' }, connected: true, routing: {} };
  for (const failure of ['lookup', 'profile']) {
    let current = true;
    let reads = 0;
    const result = await readHostProviderAccountUsage(async () => {
      if (reads) {
        if (failure === 'lookup') throw new Error('catalog unavailable');
        current = false;
      }
      return [xai];
    }, {
      readXaiSubscription: async () => {
        reads++;
        return { creditUsagePercent: 10, resetsAt: Date.now() / 1000 + 3600, updatedAt: Date.now() };
      },
    }, assert.fail, 'xai', () => current);
    assert.equal(reads, 1);
    assert.deepEqual(result, { status: 'unavailable', accounts: [] });
  }
});

test('Host quota revalidates catalog connections after concurrent reads', { timeout: TEST_TIMEOUT_MS }, async t => {
  await createHarness(t);
  t.after(resetProviderAccountUsageForTest);
  const kimi = {
    id: 'kimi-custom', name: 'Kimi', source: 'user', connected: true, auth: { method: 'apiKey' }, models: {}, agents: ['pi'],
    routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' } },
  };
  const xai = { id: 'xai', name: 'xAI', source: 'builtin', auth: { method: 'oauth', native: 'xai' }, connected: true, routing: {} };
  setAccountUsageProviderReader(id => id === kimi.id ? kimi : undefined);
  setAccountUsageOwnerStampReader(getActiveAppSession);
  setAccountUsageKeyReader(() => 'fixture');
  setAccountUsageFetch(async () => Response.json({
    usages: { limit_5h: { used_ratio: '0.23', reset_time: new Date(Date.now() + 3600000).toISOString() } },
  }));
  const read = replacement => {
    let providers = [kimi, xai];
    return readHostProviderAccountUsage(async () => providers, {
      readXaiSubscription: async () => {
        await new Promise(resolve => setImmediate(resolve));
        providers = replacement ? [replacement, xai] : [xai];
        return { creditUsagePercent: 10, resetsAt: Date.now() / 1000 + 3600, updatedAt: Date.now() };
      },
    }, assert.fail);
  };
  assert.ok((await read({ ...kimi })).accounts.some(row => row.providerId === kimi.id && row.status === 'available'));
  for (const change of [null, { suspended: true }, { removed: true }, { connected: false }, { subscriptionPoolAlias: true }, { routing: {} }]) {
    const result = await read(change && { ...kimi, ...change });
    assert.deepEqual(result.accounts.map(row => row.providerId), ['xai']);
  }
});

for (const removed of ['pool account', 'pooled engine', 'standalone engine']) {
  test('Host quota excludes a removed ' + removed + ' while another provider is pending', { timeout: TEST_TIMEOUT_MS }, async t => {
    const { engineKey, providerId, ghost, probes, useIdentityOnly } = await pluginQuotaHarness(t);
    const standalone = removed === 'standalone engine';
    if (standalone) useIdentityOnly();
    reconcilePluginHarnesses([ghost]);
    if (!standalone) await readPluginEnginePoolView(providerId);
    const read = async mutate => readHostProviderAccountUsage(async () => [
      { id: 'xai', name: 'xAI', source: 'builtin', auth: { method: 'oauth', native: 'xai' }, connected: true, routing: {} },
    ], {
      readXaiSubscription: async () => {
        await new Promise(resolve => setImmediate(resolve));
        await mutate();
        return { creditUsagePercent: 10, resetsAt: Date.now() / 1000 + 3600, updatedAt: Date.now() };
      },
    }, assert.fail);
    const before = await read(() => {});
    assert.ok(before.accounts.some(row => row.providerId === providerId && row.status === 'available'));
    probes.length = 0;
    const after = await read(() => removed === 'pool account'
      ? updatePluginEnginePool(engineKey, pool => ({ ...pool, accounts: [] }))
      : reconcilePluginHarnesses([]));
    assert.deepEqual(after.accounts.map(row => row.providerId), ['xai']);
    assert.equal(after.status, 'available');
    if (!standalone) assert.deepEqual(probes, []);
  });
}

test('plugin pool and bound session reads never start account or quota probes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { h, engineKey, providerId, ghost, probes, useIdentityOnly } = await pluginQuotaHarness(t);
  const cold = h.fingerprint();
  assert.equal((await h.invokeSubscription({ action: 'read', providerId })).configured, false);
  assert.deepEqual(probes, [], 'cold read must not reconcile installed plugins');
  assert.deepEqual(h.fingerprint(), cold);

  reconcilePluginHarnesses([ghost]);
  const pool = await h.invokeSubscription({ action: 'read', providerId });
  assert.equal(pool.pluginEngine.canRefreshUsage, undefined);
  await assert.rejects(h.invokeSubscription({ action: 'read', providerId, refreshUsageAccountId: 'default' }), { code: 'INVALID_PARAMS' });
  assert.deepEqual(probes, [], 'a published engine must not receive status or usage calls');
  assert.equal(pool.pluginEngine.statusReadOnly, true);
  assert.equal(pool.accounts[0].status, 'unavailable');
  const readQuota = () => readHostProviderAccountUsage(async () => [], null, assert.fail, providerId);
  assert.deepEqual(await readQuota(), { status: 'unavailable', accounts: [] });
  assert.equal(probes.some(probe => probe === 'accountStatus' || probe === 'usage'), false);
  probes.length = 0;
  assert.equal(fs.existsSync(ownerScopedUserDataPath('plugin-engine-accounts.json')), false);

  const secondId = newPluginEngineAccountId();
  await updatePluginEnginePool(engineKey, current => ({
    ...current,
    accounts: [
      ...current.accounts.map(account => ({ ...account, lastConfirmedIdentity: 'plugin@example.test' })),
      { id: secondId, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'other@example.test' },
    ],
  }));
  await writePluginEngineBindings(engineKey, ['task:plugin-task'], 'default');
  await writePluginEngineBindings(engineKey, ['native:plugin-native'], secondId);
  assert.equal(readHostModelGroupTaskAccount('plugin-task', providerId), 'default');
  assert.equal(readHostModelGroupTaskAccount('plugin-task', providerId, 'plugin-native'), secondId);
  const before = h.fingerprint();
  h.holdForDesktop();
  const result = await h.invokeSubscription({ action: 'session', providerId, sessionId: 'plugin-task' });
  assert.deepEqual(probes, [], 'a bound session with another pool member must not start probes');
  assert.equal(result.state, 'bound');
  assert.equal(result.account.status, 'unavailable');
  assert.deepEqual(h.fingerprint(), before);

  await readPluginEnginePoolView(providerId);
  const cachedAt = Date.now();
  const confirmed = h.fingerprint();
  probes.length = 0;
  const warmQuota = await readQuota();
  assert.equal(warmQuota.status, 'available');
  assert.equal(warmQuota.accounts[0].windows[0].usedPercent, 100);
  assert.equal(JSON.stringify(warmQuota).includes('@example.test'), false);
  assert.equal(probes.some(probe => probe === 'accountStatus' || probe === 'usage'), false);
  probes.length = 0;
  const cached = await h.invokeSubscription({ action: 'read', providerId, retryStatus: 'default' });
  assert.equal(cached.accounts[0].status, 'ready');
  assert.equal(cached.pluginEngine.statusReadOnly, true);
  assert.equal(cached.accounts[0].identity, 'plugin@example.test');
  const request = { action: 'session', providerId, sessionId: 'plugin-task' };
  for (const [model, canSwitch] of [['model-original', undefined], ['model-other', true], ['model-quota', true], ['model-neither', false]]) {
    const { account } = await h.invokeSubscription({ ...request, model });
    assert.equal(account.status, 'ready');
    assert.equal(account.blocked, canSwitch === undefined ? undefined : true);
    assert.equal(account.switchAvailable, canSwitch);
  }
  assert.deepEqual(probes, []);
  assert.deepEqual(h.fingerprint(), confirmed);

  const clock = t.mock.method(Date, 'now', () => cachedAt + 61_000);
  try {
    const expired = await h.invokeSubscription({ action: 'read', providerId });
    assert.equal(expired.accounts[0].status, 'unavailable');
    assert.equal(expired.pluginEngine.statusReadOnly, true);
    const { account } = await h.invokeSubscription({ ...request, model: 'model-other' });
    assert.equal(account.status, 'unavailable');
    assert.equal(account.blocked, undefined);
    assert.equal(account.switchAvailable, undefined);
    assert.deepEqual(probes, []);
    assert.deepEqual(h.fingerprint(), confirmed);
  } finally {
    clock.mock.restore();
  }

  useIdentityOnly();
  reconcilePluginHarnesses([ghost]);
  const identityOnlyPool = await h.invokeSubscription({ action: 'read', providerId });
  assert.deepEqual(identityOnlyPool.pluginEngine.methods, []);
  assert.deepEqual(await h.invokeSubscription({ action: 'session', providerId, sessionId: 'plugin-task' }),
    { providerId, state: 'legacy' });
  assert.deepEqual(probes, []);
  assert.deepEqual(h.fingerprint(), confirmed);

  configureHostOwner({ userDataDir: h.profileDir, ownerId: OWNER_B });
  const otherOwner = await h.invokeSubscription({ action: 'read', providerId });
  assert.deepEqual(otherOwner.accounts, []);
  assert.deepEqual(probes, []);
});

test('preview shows the native slot of an older empty pool without saving it', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await updatePool('anthropic', pool => ({ ...pool, accounts: [] }));
  const before = h.fingerprint();
  const read = await h.invokeSubscription({ action: 'read', providerId: 'anthropic' });
  assert.deepEqual(read.accounts, []);
  const preview = await h.invokeSubscription({ action: 'preview', providerId: 'anthropic' });
  assert.deepEqual(preview.accounts.map(account => account.id), ['default']);
  assert.equal(preview.defaultAdded, false);
  assert.deepEqual(h.fingerprint(), before);
});

test('Host pool reads preserve saved API-key members, mixed order and API-only pools', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const member = { connectionId: 'fixture-api', paused: true, weight: 3 };
  const standalone = { connectionId: 'fixture-standalone' };
  setCustomProviders([member, standalone].map(({ connectionId }) => buildUserProvider({
    id: connectionId, name: connectionId, auth: { method: 'apiKey' }, runtimes: {
      codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [{ id: 'gpt-4.1-mini', name: 'Mini' }] },
    },
  })));
  t.after(() => setCustomProviders([]));
  await updatePool('openai', pool => ({ ...pool, accounts: pool.accounts }));
  await saveApiKeyPoolMembers('openai', [member], () => {}, [member.connectionId, 'default']);
  await saveApiKeyPoolMembers(standalone.connectionId, [standalone], () => {});
  fs.writeFileSync(ownerScopedUserDataPath('openai-account-health.json'), JSON.stringify({ blocked: {
    [`${member.connectionId}:codex`]: { code: 'AUTH_INVALID' },
    [`${standalone.connectionId}:codex`]: { code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted', credential: 'Zml4dHVyZS1vbGQta2V5' },
  } }));
  const [saved] = apiKeyPoolMembers('openai');
  const [savedStandalone] = apiKeyPoolMembers(standalone.connectionId);
  await writeAccountBindings(['task:fixture-api-task'], 'openai', saved.id);
  await writeAccountBindings(['native:fixture-api-native'], 'openai', savedStandalone.id, standalone.connectionId);
  await writeAccountBindings(['task:fixture-api-moved'], 'openai', savedStandalone.id);
  h.holdForDesktop();
  const before = h.fingerprint();
  const mixed = await h.invokeSubscription({ action: 'read', providerId: 'openai', taskId: 'fixture-api-task' });
  assert.equal(mixed.configured, true);
  assert.equal(mixed.boundAccountId, saved.id);
  assert.deepEqual(mixed.accounts.map(account => account.id), [saved.id, 'default']);
  assert.deepEqual(mixed.accounts[0].apiKey, { connectionId: member.connectionId, checks: [{ agent: 'codex' }] });
  assert.equal(mixed.accounts[0].status, 'ready');
  assert.equal(mixed.accounts[0].paused, true);
  assert.equal(mixed.accounts[0].weight, 3);
  const apiOnly = await h.invokeSubscription({ action: 'read', providerId: standalone.connectionId });
  assert.equal(apiOnly.configured, true);
  assert.deepEqual(apiOnly.accounts.map(account => account.apiKey?.connectionId), [standalone.connectionId]);
  assert.equal(apiOnly.accounts[0].status, 'ready');
  assert.deepEqual(apiOnly.accounts[0].apiKey.checks, [{ agent: 'codex' }]);
  const session = await h.invokeSubscription({ action: 'session', providerId: 'openai', sessionId: 'fixture-api-task' });
  assert.equal(session.state, 'bound');
  assert.deepEqual(session.account, { kind: 'apiKey', isDefault: false, number: 1, paused: true, status: 'ready' });
  const standaloneSession = await h.invokeSubscription({
    action: 'session', providerId: 'openai', routeProviderId: standalone.connectionId, nativeSessionId: 'fixture-api-native',
  });
  assert.equal(standaloneSession.state, 'bound');
  assert.deepEqual(standaloneSession.account, { kind: 'apiKey', isDefault: false, number: 1, paused: false, status: 'ready' });
  const otherRoute = await h.invokeSubscription({
    action: 'session', providerId: 'openai', routeProviderId: 'openai', nativeSessionId: 'fixture-api-native',
  });
  assert.equal(otherRoute.state, 'unavailable');
  assert.equal(otherRoute.account, undefined);
  const movedSession = await h.invokeSubscription({
    action: 'session', providerId: 'openai', routeProviderId: 'openai', sessionId: 'fixture-api-moved',
  });
  assert.deepEqual(movedSession.account, { kind: 'apiKey', isDefault: false, number: 2, paused: false, status: 'ready' });
  setCustomProviders([]);
  const withoutEvidence = await h.invokeSubscription({ action: 'session', providerId: 'openai', sessionId: 'fixture-api-task' });
  assert.equal(withoutEvidence.state, 'bound');
  assert.equal(withoutEvidence.account.status, 'ready');
  const poolWithoutEvidence = await h.invokeSubscription({ action: 'read', providerId: 'openai' });
  assert.equal(poolWithoutEvidence.accounts.find(account => account.id === saved.id).status, 'unavailable');
  const preview = await h.invokeSubscription({ action: 'preview', providerId: 'openai' });
  assert.deepEqual(preview.accounts.map(account => account.id), ['default']);
  assert.deepEqual(h.fingerprint(), before);
});

test('task pool reads retain native affinity without selecting another member for unresolved tasks', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const accountId = `cindy-${accountOwnerPrefix()}-${crypto.randomUUID()}`;
  await updatePool('openai', pool => ({ ...pool, accounts: [...pool.accounts, { id: accountId, paused: false, limit: 4, weight: 1 }] }));
  await saveApiKeyPoolMembers('openai', [], () => {}, [accountId, 'default']);
  await writeAccountBindings(['native:fixture-native'], 'openai', accountId);
  await writeAccountBindings(['native:fixture-claude'], 'anthropic', 'default');
  await writeAccountBindings(['task:fixture-task-override'], 'openai', 'default');
  h.holdForDesktop();
  const before = h.fingerprint();
  const ordered = await h.invokeSubscription({ action: 'read', providerId: 'openai' });
  assert.deepEqual(ordered.accounts.map(account => account.id), [accountId, 'default']);
  const session = await h.invokeSubscription({ action: 'session', providerId: 'openai', nativeSessionId: 'fixture-native' });
  assert.equal(session.account.number, 1);
  const local = { agentKind: 'codex', sdkSessionId: 'fixture-native', providerId: 'openai' };
  for (const [name, metadata, expected] of [
    ['fixture-task-local', local, accountId],
    ['fixture-task-override', local, 'default'],
    ['fixture-task-remote', { ...local, agentDeviceId: 'peer' }, undefined],
    ['fixture-task-other-provider', { ...local, providerId: 'other' }, undefined],
    ['fixture-task-unresolved', { ...local, sdkSessionId: 'unbound' }, undefined],
    ['fixture-task-unknown', undefined, undefined],
    ['fixture-task-new', { agentKind: 'codex' }, null],
  ]) {
    h.subscriptionTasks.set(name, metadata);
    const pool = await h.invokeSubscription({ action: 'read', providerId: 'openai', taskId: name });
    assert.equal(pool.boundAccountId, expected, name);
    if (expected) assert.ok(pool.accounts.some(account => account.id === expected), name);
  }
  h.subscriptionTasks.set('fixture-task-claude', { agentKind: 'cc', sdkSessionId: 'fixture-claude', providerId: 'anthropic' });
  const claudePool = await h.invokeSubscription({ action: 'read', providerId: 'anthropic', taskId: 'fixture-task-claude' });
  assert.equal(claudePool.boundAccountId, 'default');
  assert.deepEqual(h.fingerprint(), before);
});

test('Codex preview only suppresses the shortcut for the same workspace or an already-bound default', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  const codexHome = path.join(h.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    account: { email: 'fixture@example.test' }, tokens: { access_token: 'fixture-not-a-token', account_id: 'workspace-fixture' },
  }));
  const accountId = `cindy-${accountOwnerPrefix()}-${crypto.randomUUID()}`;
  const preview = () => h.invokeSubscription({ action: 'preview', providerId: 'openai' });
  for (const [workspace, expected] of [['workspace-other', false], ['workspace-fixture', true]]) {
    await updatePool('openai', pool => ({ ...pool, accounts: [{
      id: accountId, paused: false, limit: 4, weight: 1, linkedLogin: {
        directory: codexHome, identity: 'fixture@example.test', accountKey: codexAccountDisplayKey('fixture@example.test', workspace),
      },
    }] }));
    const before = h.fingerprint();
    const result = await preview();
    assert.equal(result.accounts[0].status, 'ready');
    assert.equal(result.defaultAdded, expected);
    assert.deepEqual(h.fingerprint(), before);
  }
  await updatePool('openai', pool => ({ ...pool, legacyCodexDefault: true, accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }] }));
  assert.equal((await preview()).defaultAdded, true);
  const moved = await createSubscriptionProvider('openai', 'default', 'Fixture pool', () => '12345678');
  const before = h.fingerprint();
  const builtIn = await preview();
  assert.deepEqual(builtIn.accounts, []);
  assert.equal(builtIn.defaultAdded, false);
  const destination = await readDefaultSubscriptionPoolView(moved, { previewDefault: true });
  assert.deepEqual(destination.accounts.map(account => account.id), ['default']);
  assert.equal(destination.defaultAdded, true);
  assert.deepEqual(h.fingerprint(), before);
});

test('local sessions follow native account placement without lending it to other routes or remote views', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  for (const kind of ['anthropic', 'openai']) {
    const accountId = `cindy-${accountOwnerPrefix()}-${crypto.randomUUID()}`;
    await updatePool(kind, pool => ({ ...pool, disconnected: true, accounts: [...pool.accounts, {
      id: accountId, paused: false, limit: 4, weight: 1,
      linkedLogin: { directory: h.profileDir, identity: 'moved@example.test', accountKey: 'a'.repeat(64) },
    }] }));
    const destination = await createSubscriptionProvider(kind, accountId, 'Moved account', () => '12345678');
    const unrelated = await createSubscriptionProvider(kind, 'default', 'Other account', () => '87654321');
    await writeAccountBindings(['task:fixture-moved-task', 'native:fixture-moved-native'], kind, accountId);
    const query = { action: 'session', providerId: kind, sessionId: 'fixture-moved-task', routeProviderId: kind };
    const before = h.fingerprint();
    const original = await h.invokeSubscription(query);
    assert.equal(original.state, 'bound');
    assert.equal(original.account.ownerProviderId, destination);
    assert.equal(original.account.status, 'ready');
    assert.equal(original.account.identity, 'moved@example.test');
    const pool = await h.invokeSubscription({ action: 'read', providerId: destination });
    assert.equal(pool.accounts[0].identity, 'moved@example.test');
    for (const row of [original.account, pool.accounts[0]]) {
      assert.equal(row.linkedLogin, undefined);
      assert.equal(row.accountKey, undefined);
    }
    if (kind === 'openai') assert.equal(original.account.kind, 'subscription');
    const atDestination = await h.invokeSubscription({ ...query, routeProviderId: destination });
    assert.equal(atDestination.state, 'bound');
    assert.equal(atDestination.account.ownerProviderId, undefined);
    const wrongRoute = await h.invokeSubscription({ ...query, routeProviderId: unrelated });
    assert.equal(wrongRoute.state, 'unavailable');
    assert.equal(wrongRoute.account, undefined);
    const fromNative = await h.invokeSubscription({ ...query, sessionId: undefined, nativeSessionId: 'fixture-moved-native' });
    assert.equal(fromNative.account.ownerProviderId, destination);
    const remote = await readDefaultSubscriptionSessionAccount(kind, query);
    assert.equal(remote.state, 'bound');
    assert.equal(remote.account.ownerProviderId, undefined);
    assert.equal(remote.account.identity, undefined);
    assert.deepEqual(h.fingerprint(), before);
  }
});

test('all subscription projections stop at the first usage read after an owner switch', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await seedSubscriptionStore(h.profileDir);
  for (const read of [
    () => readDefaultSubscriptionPoolView('anthropic'),
    () => readDefaultSubscriptionUsage('anthropic'),
    () => readDefaultSubscriptionSessionAccount('anthropic', { sessionId: 'sess-5d' }),
  ]) {
    let queryCount = 0;
    const db = { queryOne: async () => {
      queryCount += 1;
      if (queryCount === 1) configureHostOwner({ userDataDir: h.profileDir, ownerId: OWNER_B });
      return null;
    } };
    setCurrentDbClient(db, OWNER);
    try {
      await assert.rejects(read(), { code: 'OWNER_CHANGED' });
      assert.equal(queryCount, 1);
    } finally {
      clearCurrentDbClient(db);
      configureHostOwner({ userDataDir: h.profileDir, ownerId: OWNER });
    }
  }
});

test('owner switch during a read returns 409 owner_scope_changed', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await seedSubscriptionStore(h.profileDir);

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.setBeforeSubscriptionRead(async () => {
    entered.resolve();
    await release.promise;
  });
  const ownerBefore = { ...getActiveDataOwnerPushStamp() };
  const pending = h.invokeSubscription({ action: 'read', providerId: 'anthropic' });
  const rawPending = h.rawPost(SUBSCRIPTION_ENTRY, [{ action: 'read', providerId: 'anthropic' }], ownerBefore);
  await entered.promise;
  configureHostOwner({ userDataDir: h.profileDir, ownerId: OWNER_B });
  release.resolve();
  await assert.rejects(pending, error => {
    assert.equal(error.code, 'OWNER_CHANGED');
    return true;
  });
  const raw = await rawPending;
  assert.equal(raw.status, 409);
  assert.equal((await raw.json()).error?.code, 'owner_scope_changed');
  configureHostOwner({ userDataDir: h.profileDir, ownerId: OWNER });
});

test('subscription read failures return a stable IPC code without store details', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  for (const code of ['ENOENT', 'SQLITE_BUSY']) {
    h.setBeforeSubscriptionRead(async () => {
      throw Object.assign(new Error('Could not open fixture private store'), { code });
    });
    const response = await h.rawPost(SUBSCRIPTION_ENTRY, [{ action: 'read', providerId: 'anthropic' }], getActiveDataOwnerPushStamp());
    assert.equal(response.status, 500);
    assert.deepEqual((await response.json()).error, {
      code: 'SUBSCRIPTION_ACCOUNT_FAILED', message: 'Could not read subscription accounts',
    });
  }
});

test('plugin subscription reads preserve a typed owner refusal from the snapshot', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const providerId = 'acp-plugin:fixture:engine';
  const release = beginAppSessionBoundary();
  try {
    for (const request of [{ action: 'read', providerId }, { action: 'session', providerId, sessionId: 'fixture-task' }]) {
      const response = await h.rawPost(SUBSCRIPTION_ENTRY, [request], getActiveDataOwnerPushStamp());
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error?.code, 'OWNER_CHANGED');
    }
  } finally {
    release();
  }
});

test('boundary pending refuses before touching the Host store', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  await seedSubscriptionStore(h.profileDir);
  const before = h.fingerprint();
  h.setBoundary(true);
  await assert.rejects(h.invokeSubscription({ action: 'read', providerId: 'anthropic' }), error => {
    assert.equal(error.code, 'OWNER_CHANGED');
    return true;
  });
  assert.deepEqual(h.fingerprint(), before);
});
