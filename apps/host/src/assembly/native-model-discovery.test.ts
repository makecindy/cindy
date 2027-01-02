import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { AuthState, CodexModelListItem, Maker } from '@cindy/maker-core';
import { NATIVE_SUBSCRIPTION_ACCOUNT } from '@cindy/maker-core';

import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostAgentAuth } from '../agent/auth-service.ts';
import { createHostModelContext } from '../agent/model-context.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import {
  getActiveCatalog,
  setAnthropicDiscoveredModels,
  setDiscoveredCodexModels,
} from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { mapCodexAppServerModelsToCatalog } from '../../../desktop/src/main/maker-host/codexModelMapping.ts';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.ts';
import {
  publishClaudeCliLoginStatus,
  resetClaudeCliLoginStatusForTest,
} from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.ts';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { saveCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.ts';
import { accountDirectory, accountOwnerPrefix, updatePool } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { createHostChatgptAccounts } from '../agent/chatgptAccountsCore.ts';
import { createAnthropicModelDiscovery } from '../../../desktop/src/main/maker-host/model-discovery/anthropicDiscoveryCore.ts';
import { createHostNativeModelDiscovery } from './native-model-discovery.ts';

const TEST_TIMEOUT_MS = 120_000;
let ownerSeq = 0;

function fakeJwt(accountId: string, email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    sub: accountId,
    email,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })).toString('base64url');
  return `${header}.${body}.sig`;
}

function codexItem(slug: string, name: string): CodexModelListItem {
  return {
    id: slug,
    model: slug,
    displayName: name,
    description: `${name} description`,
    hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'high', description: '' }],
    defaultReasoningEffort: 'high',
    additionalSpeedTiers: [],
    serviceTiers: [],
    isDefault: false,
  };
}

async function setupHostFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const ownerId = `owner-native-discovery-${process.pid}-${++ownerSeq}`;
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-native-discovery-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  setCurrentDbClient(client, ownerId);
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose().catch(() => undefined);
  });
  resetClaudeCliLoginStatusForTest();
  setAnthropicDiscoveredModels([]);
  setDiscoveredCodexModels([]);
  t.after(() => {
    resetClaudeCliLoginStatusForTest();
    setAnthropicDiscoveredModels([]);
    setDiscoveredCodexModels([]);
  });
  const credentials = await createCredentialStore({
    userDataDir: profileDir,
    codec: {
      encrypt: value => Buffer.from(value).toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString(),
    },
  });
  let held = false;
  let holdGen = 0;
  const pushes: { channel: string; payload: unknown }[] = [];
  const config = createHostProviderConfig({
    profileDir,
    ownerId,
    credentials,
    openExternal: async () => { throw new Error('fixture never opens browser'); },
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
    publish: (channel, payload) => { pushes.push({ channel, payload }); },
  });
  t.after(async () => { await config.close().catch(() => undefined); });
  const modelContext = createHostModelContext({
    readGatewayKey: () => null,
    hasCodexOAuthLogin: () => true,
    codexAccountState: id => config.codexAccounts.codexAccountState(id),
    projectCatalog: config.piGoogleAiUltra.projectCatalog,
    readSubscriptionPoolCodexModels: config.nativeModelDiscovery.readSubscriptionPoolCodexModels,
    readSubscriptionPoolClaudeModels: config.nativeModelDiscovery.readSubscriptionPoolClaudeModels,
  });
  return {
    ownerId,
    profileDir,
    config,
    modelContext,
    pushes,
    after: t.after,
    setHeld(next: boolean) {
      if (held !== next) {
        held = next;
        holdGen += 1;
        if (next) config.nativeModelDiscovery.pauseForHold();
      }
    },
    bumpHoldGen() {
      holdGen += 1;
    },
    holdGen: () => holdGen,
  };
}

test('Host offline startup reuses Desktop anthropic-models.json cache and aligns window/mobile views with Host selectable catalog', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'offline@example.test' });
  const cacheDir = path.join(f.profileDir, 'model-discovery');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'anthropic-models.json'), JSON.stringify({
    fetchedAt: new Date().toISOString(),
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Claude Opus 4.6',
        group: 'anthropic',
        contextWindow: 1_000_000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        status: 'active',
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        group: 'anthropic',
        contextWindow: 1_000_000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        status: 'active',
      },
    ],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  const views = await f.config.publicViews();
  const anthropicView = views.find(v => v.id === 'anthropic');
  const selectable = f.modelContext.getSelectableCatalog().providers.find(p => p.id === 'anthropic');

  assert.equal(anthropicView?.connected, true);
  assert.deepEqual(
    anthropicView?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-6', 'claude-sonnet-4-6'],
  );
  assert.deepEqual(
    selectable?.models['claude-code']?.map(m => m.id),
    anthropicView?.models['claude-code']?.map(m => m.id),
  );
});

test('Claude discovery lists models, preserves list on failure or shrink, refreshes on account switch, and clears on logout', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'user-a@example.test' });
  await f.config.loadCatalog({ disableFetch: true });

  let mode: 'full' | 'shrink' | 'fail' | 'account-b' = 'full';
  let accountBApplied = Promise.withResolvers<void>();
  const changedProviders: string[] = [];
  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        if (mode === 'fail') throw new Error('network down');
        const rows = mode === 'full'
          ? [
              { value: 'claude-opus-4-7', displayName: 'Opus 4.7', supportsFastMode: true },
              { value: 'claude-sonnet-4-7', displayName: 'Sonnet 4.7' },
              { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', supportsEffort: false },
            ]
          : mode === 'shrink'
            ? [{ value: 'claude-sonnet-4-7', displayName: 'Sonnet 4.7', supportsFastMode: true }]
            : [{ value: 'claude-sonnet-4-8', displayName: 'Sonnet 4.8' }];
        options?.onSupportedModels?.(rows);
        return true;
      },
    },
    claudeAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
    onModelsChanged: providerId => {
      changedProviders.push(providerId);
      if (mode === 'account-b' && getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.some(m => m.id === 'claude-sonnet-4-8')) {
        accountBApplied.resolve();
      }
    },
  });

  await f.config.nativeModelDiscovery.resume();
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  const cacheFile = path.join(f.profileDir, 'model-discovery', 'anthropic-models.json');
  assert.equal(fs.existsSync(cacheFile), true);
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-7', 'claude-haiku-4-5'],
  );
  assert.ok(changedProviders.includes('anthropic'));

  mode = 'fail';
  assert.equal(await f.config.nativeModelDiscovery.refresh('anthropic', { force: true }), false);
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-7', 'claude-haiku-4-5'],
    'failure keeps previous Claude list',
  );

  mode = 'shrink';
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-7', 'claude-haiku-4-5'],
    'fewer models returned preserves previous Claude list instead of shrinking',
  );

  mode = 'account-b';
  accountBApplied = Promise.withResolvers<void>();
  f.config.nativeModelDiscovery.authChanged('anthropic', true, { email: 'user-b@example.test' });
  await accountBApplied.promise;
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-sonnet-4-8'],
  );

  unbindNativeProviderAuth('anthropic', { revoked: true });
  f.config.nativeModelDiscovery.authChanged('anthropic', false);
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
  );
  assert.equal(
    f.modelContext.getSelectableCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.length ?? 0,
    0,
  );
  const persistedOnLogout = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { accountKey?: string };
  assert.equal(typeof persistedOnLogout.accountKey, 'string');
});

test('extra Claude subscription accounts merge with Desktop pool rules across main and separate providers', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const extraDir = path.join(f.profileDir, 'extra-claude-home');
  const sepDir = path.join(f.profileDir, 'sep-claude-home');
  fs.mkdirSync(extraDir, { recursive: true });
  fs.mkdirSync(sepDir, { recursive: true });
  const prefix = accountOwnerPrefix();
  const extraId = `cindy-${prefix}-22222222-2222-2222-2222-222222222222`;
  const sepId = `cindy-${prefix}-33333333-3333-3333-3333-333333333333`;
  const sepProviderId = 'anthropic-sub-abcdef12';
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  const placementFile = ownerScopedUserDataPath('subscription-account-placement.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      anthropic: {
        strategy: 'round-robin',
        accounts: [
          { id: 'default', paused: false, limit: 4, weight: 1 },
          { id: extraId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: extraDir, identity: 'extra@example.test' } },
          { id: sepId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: sepDir, identity: 'sep@example.test' } },
        ],
      },
    },
    bindings: {},
  }));
  fs.writeFileSync(placementFile, JSON.stringify({
    accounts: { [`anthropic:${sepId}`]: sepProviderId },
    providers: { [sepProviderId]: { kind: 'anthropic', name: 'Claude Team', account: sepId } },
    strategies: {},
  }));
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'main@example.test' });

  await f.config.loadCatalog({ disableFetch: true });

  const factsByAccount = new Map<string, { authenticated: boolean; identity?: string }>([
    ['default', { authenticated: true, identity: 'main@example.test' }],
    [extraId, { authenticated: true, identity: 'extra@example.test' }],
    [sepId, { authenticated: true, identity: 'sep@example.test' }],
  ]);
  const discovery = createHostNativeModelDiscovery({
    profileDir: f.profileDir,
    codexHome: () => path.join(f.profileDir, 'codex-home'),
    subscriptionAccounts: () => ({
      connected: () => true,
      warm: async () => {},
      facts: {
        known: (_kind, accountId) => factsByAccount.get(accountId) ?? null,
        facts: async (_kind, accountId) => factsByAccount.get(accountId) ?? null,
        rejectCredential: () => false,
        onAccountChange: () => () => {},
      },
    }),
    isCurrent: () => true,
    isHeld: () => false,
    holdGeneration: () => 0,
  });
  f.after(async () => { discovery.close(); await discovery.waitForIdleForTest(); });
  discovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        const account = options?.[NATIVE_SUBSCRIPTION_ACCOUNT];
        if (account?.defaultProfile) {
          options?.onSupportedModels?.([
            { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
            { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', supportsEffort: false },
          ]);
        } else if (account?.configDir === extraDir) {
          options?.onSupportedModels?.([
            { value: 'claude-opus-4-7', displayName: 'Opus 4.7' },
            { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
          ]);
        } else if (account?.configDir === sepDir) {
          options?.onSupportedModels?.([
            { value: 'claude-opus-4-8', displayName: 'Opus 4.8' },
          ]);
        }
        return true;
      },
    },
  });

  assert.equal(await discovery.refresh('anthropic', { force: true }), true);
  assert.deepEqual(
    discovery.readSubscriptionPoolClaudeModels('anthropic')?.map(m => m.id),
    ['claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-opus-4-7'],
  );
  assert.deepEqual(
    discovery.readSubscriptionPoolClaudeModels(sepProviderId)?.map(m => m.id),
    ['claude-opus-4-8'],
  );
  const pooledContext = createHostModelContext({
    readGatewayKey: () => null,
    hasCodexOAuthLogin: () => false,
    codexAccountState: () => ({ authenticated: false }),
    readSubscriptionPoolClaudeModels: discovery.readSubscriptionPoolClaudeModels,
    readSubscriptionPoolCodexModels: discovery.readSubscriptionPoolCodexModels,
  });
  const catalog = pooledContext.getSelectableCatalog();
  assert.deepEqual(
    catalog.providers.find(p => p.id === 'anthropic')?.models['claude-code']?.map(m => m.id).sort(),
    ['claude-haiku-4-5', 'claude-opus-4-7', 'claude-sonnet-4-6'],
  );
  assert.deepEqual(
    catalog.providers.find(p => p.id === sepProviderId)?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-8'],
  );
});

test('ChatGPT primary account (no extra accounts): offline startup cache, live refresh, shrink retention, and logout clear', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-primary', 'primary@example.test') },
  }));
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: new Date().toISOString(),
    client_version: '0.180.0',
    models: [
      { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', supported_in_api: true, priority: 1, context_window: 272_000 },
      { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', visibility: 'list', supported_in_api: true, priority: 2, context_window: 272_000 },
    ],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  const views = await f.config.publicViews();
  const openaiView = views.find(v => v.id === 'openai');
  const selectable = f.modelContext.getSelectableCatalog().providers.find(p => p.id === 'openai');

  assert.equal(openaiView?.connected, true);
  assert.deepEqual(openaiView?.models.codex?.map(m => m.id), ['gpt-5.4', 'gpt-5.4-mini']);
  assert.deepEqual(selectable?.models.codex?.map(m => m.id), ['gpt-5.4', 'gpt-5.4-mini']);
  assert.ok((openaiView?.models['claude-code']?.length ?? 0) > 0, 'chatgpt/* bridge models are projected from Codex list');

  let probeMode: 'shrink' | 'expand' = 'shrink';
  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'codex') return false;
        await options?.onModelsListed?.(
          probeMode === 'shrink'
            ? [codexItem('gpt-5.4', 'GPT-5.4')]
            : [codexItem('gpt-5.4', 'GPT-5.4'), codexItem('gpt-5.4-mini', 'GPT-5.4 Mini'), codexItem('gpt-5.5', 'GPT-5.5')],
        );
        return true;
      },
    },
    codexAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });

  await f.config.nativeModelDiscovery.refresh('openai', { force: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.4-mini'],
    'fewer Codex models returned preserves previous list',
  );

  probeMode = 'expand';
  await f.config.nativeModelDiscovery.refresh('openai', { force: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.5'],
  );

  f.config.nativeModelDiscovery.authChanged('openai', false);
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex ?? [],
    [],
  );
  assert.deepEqual(
    f.modelContext.getSelectableCatalog().providers.find(p => p.id === 'openai')?.models.codex ?? [],
    [],
  );
});

test('ChatGPT with extra accounts: Host exposes merged Codex snapshots on startup before any manual refresh', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  const extraDir = path.join(f.profileDir, 'extra-codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: {
      access_token: fakeJwt('acct-default', 'main@example.test'),
      id_token: fakeJwt('acct-default', 'main@example.test'),
      account_id: 'acct-default',
    },
  }));
  fs.writeFileSync(path.join(extraDir, 'auth.json'), JSON.stringify({
    tokens: {
      access_token: fakeJwt('acct-extra', 'extra@example.test'),
      id_token: fakeJwt('acct-extra', 'extra@example.test'),
      account_id: 'acct-extra',
    },
  }));
  const defaultKey = codexAccountDisplayKey('main@example.test', 'acct-default')!;
  const extraKey = codexAccountDisplayKey('extra@example.test', 'acct-extra')!;
  const extraAccountId = `cindy-${accountOwnerPrefix()}-11111111-1111-1111-1111-111111111111`;
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      openai: {
        legacyCodexDefault: true,
        strategy: 'round-robin',
        accounts: [
          { id: 'default', paused: false, limit: 4, weight: 1 },
          { id: extraAccountId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: extraDir, identity: 'extra@example.test', accountKey: extraKey } },
        ],
      },
    },
    bindings: {},
  }));
  await saveCodexModelSnapshot('default', defaultKey, {
    confirmedAt: Date.now(),
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['medium', 'high'], defaultEffort: 'high', status: 'active' }],
  }, () => true);
  await saveCodexModelSnapshot(extraAccountId, extraKey, {
    confirmedAt: Date.now(),
    models: [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['medium', 'high'], defaultEffort: 'high', status: 'active' }],
  }, () => true);

  await f.config.loadCatalog({ disableFetch: true });
  const views = await f.config.publicViews();
  const openaiView = views.find(v => v.id === 'openai');
  const selectable = f.modelContext.getSelectableCatalog().providers.find(p => p.id === 'openai');

  assert.equal(openaiView?.connected, true);
  assert.deepEqual(openaiView?.models.codex?.map(m => m.id), ['gpt-5.4', 'gpt-5.4-mini']);
  assert.deepEqual(selectable?.models.codex?.map(m => m.id), ['gpt-5.4', 'gpt-5.4-mini']);
});

test('profile hold aborts probes without writing disk, and release resumes discovery and reflects Desktop changes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'hold@example.test' });
  await f.config.loadCatalog({ disableFetch: true });

  const cacheFile = path.join(f.profileDir, 'model-discovery', 'anthropic-models.json');
  let probeStarts = 0;
  const firstProbeEntered = Promise.withResolvers<void>();
  const blockedProbe = Promise.withResolvers<void>();
  let probeAborted = false;

  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        probeStarts += 1;
        if (probeStarts === 1) {
          options?.signal?.addEventListener('abort', () => { probeAborted = true; }, { once: true });
          firstProbeEntered.resolve();
          await blockedProbe.promise;
          options?.onSupportedModels?.([{ value: 'claude-stale-while-held', displayName: 'Stale' }]);
          return true;
        }
        options?.onSupportedModels?.([
          { value: 'claude-opus-4-6', displayName: 'Opus 4.6' },
          { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
        ]);
        return true;
      },
    },
    claudeAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });

  const firstProbe = f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  await firstProbeEntered.promise;
  assert.equal(probeStarts, 1);

  f.setHeld(true);
  assert.equal(probeAborted, true);
  blockedProbe.resolve();
  await firstProbe;
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.equal(fs.existsSync(cacheFile), false, 'held profile never writes cache file');
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
    'aborted probe result never publishes into catalog',
  );

  assert.equal(await f.config.nativeModelDiscovery.refresh('anthropic', { force: true }), false);
  assert.equal(probeStarts, 1, 'no new probe starts while held');

  f.setHeld(false);
  await f.config.nativeModelDiscovery.onProfileWritable();
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.equal(probeStarts, 2, 'releasing hold resumes discovery');
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-6', 'claude-sonnet-4-6'],
  );
  assert.equal(fs.existsSync(cacheFile), true);

  f.setHeld(true);
  unbindNativeProviderAuth('anthropic', { revoked: true });
  publishClaudeCliLoginStatus({ loggedIn: false });
  f.setHeld(false);
  await f.config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
    'logout that happened during Desktop hold clears stale Host models on release',
  );
});

test('owner switch and close drop in-flight results without deleting persisted Desktop cache', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'switch@example.test' });
  const cacheDir = path.join(f.profileDir, 'model-discovery');
  const cacheFile = path.join(cacheDir, 'anthropic-models.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    models: [{
      id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'anthropic',
      contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', status: 'active',
    }],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  assert.equal(getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.length, 1);

  await f.config.close();
  assert.equal(getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.length ?? 0, 0);
  assert.equal(fs.existsSync(cacheFile), true, 'closing Host runtime preserves Desktop disk cache');
});

test('Host auth service forwards Claude and Codex login/logout transitions to native model discovery', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  const events: Array<[string, boolean, unknown]> = [];
  let pendingLogin = Promise.withResolvers<AuthState>();
  let loginEntered = Promise.withResolvers<void>();
  const service = createHostAgentAuth({
    nativeModels: {
      authChanged: (id, authenticated, opts) => { events.push([id, authenticated, opts]); },
    },
    readApiKey: () => null,
    publish: () => {},
    maker: {
      triggerAgentLogin: async () => {
        pendingLogin = Promise.withResolvers<AuthState>();
        loginEntered.resolve();
        return pendingLogin.promise;
      },
      cancelAgentLogin: async () => {},
      getAgentAuthState: async () => ({ authenticated: false }),
      refreshAgentLocalModels: async () => false,
      logoutAgent: async () => {},
    } as unknown as Maker,
  });
  f.after(() => service.close());

  loginEntered = Promise.withResolvers<void>();
  const claudeLogin = service.invoke('maker:auth:trigger-login', ['claude-code'], 'win:1');
  await loginEntered.promise;
  pendingLogin.resolve({ authenticated: true, authSource: 'oauth', identity: 'a@example.test' });
  await claudeLogin;
  await service.invoke('maker:auth:logout', ['claude-code'], 'win:1');

  loginEntered = Promise.withResolvers<void>();
  const codexLogin = service.invoke('maker:auth:trigger-login', ['codex'], 'win:1');
  await loginEntered.promise;
  pendingLogin.resolve({ authenticated: true, authSource: 'oauth' });
  await codexLogin;
  await service.invoke('maker:auth:logout', ['codex'], 'win:1');

  assert.deepEqual(events, [
    ['anthropic', true, { email: 'a@example.test' }],
    ['anthropic', false, { email: undefined }],
    ['openai', true, { liveModelsApplied: false }],
    ['openai', false, { liveModelsApplied: false }],
  ]);
});

test('signing-in account skips model probes and keeps its previous list intact until login finishes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const extraDir = path.join(f.profileDir, 'signing-in-claude');
  fs.mkdirSync(extraDir, { recursive: true });
  const extraId = `cindy-${accountOwnerPrefix()}-44444444-4444-4444-4444-444444444444`;
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      anthropic: {
        strategy: 'round-robin',
        accounts: [
          { id: 'default', paused: false, limit: 4, weight: 1 },
          { id: extraId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: extraDir, identity: 'extra@example.test' } },
        ],
      },
    },
    bindings: {},
  }));
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'main@example.test' });
  await f.config.loadCatalog({ disableFetch: true });

  const signingInSet = new Set<string>();
  const probedDirs: string[] = [];
  const discovery = createHostNativeModelDiscovery({
    profileDir: f.profileDir,
    codexHome: () => path.join(f.profileDir, 'codex-home'),
    subscriptionAccounts: () => ({
      connected: () => true,
      warm: async () => {},
      signingIn: (kind, accountId) => signingInSet.has(`${kind}:${accountId}`),
      facts: {
        known: () => ({ authenticated: true, identity: 'extra@example.test' }),
        facts: async () => ({ authenticated: true, identity: 'extra@example.test' }),
        rejectCredential: () => false,
        onAccountChange: () => () => {},
      },
    }),
    isCurrent: () => true,
    isHeld: () => false,
    holdGeneration: () => 0,
  });
  f.after(async () => { discovery.close(); await discovery.waitForIdleForTest(); });
  discovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        const account = options?.[NATIVE_SUBSCRIPTION_ACCOUNT];
        probedDirs.push(account?.defaultProfile ? 'default' : (account?.configDir ?? 'unknown'));
        if (account?.defaultProfile) {
          options?.onSupportedModels?.([{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }]);
        } else {
          options?.onSupportedModels?.([{ value: 'claude-opus-4-7', displayName: 'Opus 4.7' }]);
        }
        return true;
      },
    },
  });

  assert.equal(await discovery.refresh('anthropic', { force: true }), true);
  assert.deepEqual(
    discovery.readSubscriptionPoolClaudeModels('anthropic')?.map(m => m.id),
    ['claude-sonnet-4-6', 'claude-opus-4-7'],
  );

  probedDirs.length = 0;
  signingInSet.add(`anthropic:${extraId}`);
  await discovery.refresh('anthropic', { force: true });
  assert.deepEqual(probedDirs, ['default'], 'signing-in account is not probed');
  assert.deepEqual(
    discovery.readSubscriptionPoolClaudeModels('anthropic')?.map(m => m.id),
    ['claude-sonnet-4-6', 'claude-opus-4-7'],
    'signing-in account preserves its previous model list',
  );
});

test('pool account login and removal flow from changed notification to window provider views', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const extraDir = path.join(f.profileDir, 'pool-change-claude');
  fs.mkdirSync(extraDir, { recursive: true });
  const extraId = `cindy-${accountOwnerPrefix()}-55555555-5555-5555-5555-555555555555`;
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      anthropic: {
        strategy: 'round-robin',
        accounts: [
          { id: 'default', paused: false, limit: 4, weight: 1 },
          { id: extraId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: extraDir, identity: 'extra@example.test' } },
        ],
      },
    },
    bindings: {},
  }));
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'main@example.test' });
  await f.config.loadCatalog({ disableFetch: true });

  const factsByAccount = new Map<string, { authenticated: boolean; identity?: string }>([
    ['default', { authenticated: true, identity: 'main@example.test' }],
    [extraId, { authenticated: true, identity: 'extra@example.test' }],
  ]);
  let changedGate = Promise.withResolvers<void>();
  const discovery = createHostNativeModelDiscovery({
    profileDir: f.profileDir,
    codexHome: () => path.join(f.profileDir, 'codex-home'),
    subscriptionAccounts: () => ({
      connected: () => true,
      warm: async () => {},
      facts: {
        known: (_kind, accountId) => factsByAccount.get(accountId) ?? null,
        facts: async (_kind, accountId) => factsByAccount.get(accountId) ?? null,
        rejectCredential: () => false,
        onAccountChange: () => () => {},
      },
    }),
    isCurrent: () => true,
    isHeld: () => false,
    holdGeneration: () => f.holdGen(),
    onModelsChanged: () => changedGate.resolve(),
  });
  f.after(async () => { discovery.close(); await discovery.waitForIdleForTest(); });
  discovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        const account = options?.[NATIVE_SUBSCRIPTION_ACCOUNT];
        if (account?.defaultProfile) {
          options?.onSupportedModels?.([{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }]);
        } else if (account?.configDir === extraDir) {
          options?.onSupportedModels?.([{ value: 'claude-opus-4-7', displayName: 'Opus 4.7' }]);
        }
        return true;
      },
    },
  });
  const modelContext = createHostModelContext({
    readGatewayKey: () => null,
    hasCodexOAuthLogin: () => false,
    codexAccountState: () => ({ authenticated: false }),
    readSubscriptionPoolClaudeModels: discovery.readSubscriptionPoolClaudeModels,
    readSubscriptionPoolCodexModels: discovery.readSubscriptionPoolCodexModels,
  });

  changedGate = Promise.withResolvers<void>();
  await discovery.resume();
  await changedGate.promise;
  await discovery.waitForIdleForTest();
  assert.deepEqual(
    modelContext.getSelectableCatalog().providers.find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id).sort(),
    ['claude-opus-4-7', 'claude-sonnet-4-6'],
  );

  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      anthropic: {
        strategy: 'round-robin',
        accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
      },
    },
    bindings: {},
  }));
  f.bumpHoldGen();
  changedGate = Promise.withResolvers<void>();
  discovery.onPoolChanged('anthropic');
  await changedGate.promise;
  await discovery.waitForIdleForTest();
  assert.deepEqual(
    modelContext.getSelectableCatalog().providers.find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-sonnet-4-6'],
    'removing extra account updates selectable catalog to remaining account models',
  );
});

test('offline CLI status failure preserves hydrated anthropic-models.json, while revoked binding and native-oauth commit sync state', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const cacheDir = path.join(f.profileDir, 'model-discovery');
  const cacheFile = path.join(cacheDir, 'anthropic-models.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    models: [{
      id: 'claude-opus-4-6', name: 'Claude Opus 4.6', group: 'anthropic',
      contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', status: 'active',
    }],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  f.config.nativeModelDiscovery.attachRuntime({
    maker: { refreshAgentLocalModels: async () => false },
    claudeAuth: async () => ({ authenticated: false, errorReason: 'not_connected' }),
  });

  await f.config.publicViews();
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.equal(fs.existsSync(cacheFile), true, 'offline/failed claude auth status does not delete anthropic-models.json');
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-6'],
    'offline/failed claude auth status keeps hydrated Claude models in memory',
  );

  f.config.onNativeOAuthCommitted('maker:claude-oauth:logout');
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
    'attached-window logout commit clears in-memory Claude models immediately',
  );
  assert.equal(fs.existsSync(cacheFile), true, 'logout commit leaves disk removal to Desktop commit or revoked cleanup');

  await f.config.nativeModelDiscovery.hydrateFromCache();
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
    'unidentified logout refuses to rehydrate untagged anthropic-models.json',
  );
  f.config.nativeModelDiscovery.noteClaudeModels('anthropic', [{
    value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'],
  }]);
  assert.equal(getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.length, 1);
  unbindNativeProviderAuth('anthropic', { revoked: true });
  await f.config.publicViews();
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
    'revoked unbound Claude auth clears stale Host models on publicViews early return',
  );
});

test('profile hold ABA generation fence prevents queued pre-hold writes or deletes from clobbering Desktop cache', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  const cacheFile = path.join(f.profileDir, 'model-discovery', 'anthropic-models.json');
  let held = false;
  let writeGen = 1;
  const discovery = createAnthropicModelDiscovery({
    cacheFilePath: () => cacheFile,
    hasConnectedClaudeAccount: () => true,
    hasConnectedSubscriptionPool: () => false,
    hasSubscriptionPool: () => false,
    refreshSubscriptionPoolModels: async () => false,
    resetDefaultSubscriptionDiscovery: () => {},
    setSubscriptionPoolProbe: () => {},
    applyDiscoveredModels: () => {},
    canWriteDisk: () => !held,
    writeGeneration: () => writeGen,
  });

  const modelA = [{
    id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'anthropic',
    contextWindow: 1_000_000, efforts: ['high'] as ['high'], defaultEffort: 'high' as const, status: 'active' as const,
  }];
  const desktopFresh = [{
    id: 'claude-opus-4-7', name: 'Claude Opus 4.7', group: 'anthropic',
    contextWindow: 1_000_000, efforts: ['high'] as ['high'], defaultEffort: 'high' as const, status: 'active' as const,
  }];

  const firstWrite = discovery.persistDiskCache(modelA);
  const secondWrite = discovery.persistDiskCache([{ ...modelA[0]!, id: 'claude-stale-pre-hold' }]);
  held = true;
  writeGen += 1;
  await firstWrite;
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: new Date().toISOString(), models: desktopFresh }));
  held = false;
  writeGen += 1;
  await secondWrite;
  await discovery.waitForIdleForTest();

  const onDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { models: Array<{ id: string }> };
  assert.deepEqual(onDisk.models.map(m => m.id), ['claude-opus-4-7'], 'post-ABA pre-hold queued write must not overwrite Desktop cache');
});

test('onProfileWritable reflects Desktop Codex account shrink and pool logout, while live noteCodexModels preserves shrink retention', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-a', 'a@example.test') },
  }));
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: new Date().toISOString(),
    client_version: '0.180.0',
    models: [
      { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', supported_in_api: true, priority: 1, context_window: 272_000 },
      { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', visibility: 'list', supported_in_api: true, priority: 2, context_window: 272_000 },
    ],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.4-mini'],
  );

  assert.equal(f.config.nativeModelDiscovery.noteCodexModels([codexItem('gpt-5.4', 'GPT-5.4')]), false);
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.4-mini'],
    'live noteCodexModels preserves previous list on shrink',
  );

  f.setHeld(true);
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: new Date().toISOString(),
    client_version: '0.180.0',
    models: [
      { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', visibility: 'list', supported_in_api: true, priority: 1, context_window: 272_000 },
    ],
  }));
  f.setHeld(false);
  await f.config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4-mini'],
    'post-hold hydration reflects Desktop switch to a ChatGPT account with fewer models',
  );
});

test('ChatGPT pool startup runs background refresh with AbortSignal and pool changed queues follow-up when refresh is in flight', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  const extraDir = path.join(f.profileDir, 'extra-codex-bg');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: {
      access_token: fakeJwt('acct-bg-1', 'bg1@example.test'),
      id_token: fakeJwt('acct-bg-1', 'bg1@example.test'),
      account_id: 'acct-bg-1',
    },
  }));
  fs.writeFileSync(path.join(extraDir, 'auth.json'), JSON.stringify({
    tokens: {
      access_token: fakeJwt('acct-bg-2', 'bg2@example.test'),
      id_token: fakeJwt('acct-bg-2', 'bg2@example.test'),
      account_id: 'acct-bg-2',
    },
  }));
  const defaultKey = codexAccountDisplayKey('bg1@example.test', 'acct-bg-1')!;
  const extraKey = codexAccountDisplayKey('bg2@example.test', 'acct-bg-2')!;
  const extraId = `cindy-${accountOwnerPrefix()}-66666666-6666-6666-6666-666666666666`;
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      openai: {
        legacyCodexDefault: true,
        strategy: 'round-robin',
        accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
      },
    },
    bindings: {},
  }));
  await saveCodexModelSnapshot('default', defaultKey, {
    confirmedAt: Date.now(),
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['high'], defaultEffort: 'high', status: 'active' }],
  }, () => true);

  await f.config.loadCatalog({ disableFetch: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4'],
    'cached pool snapshot is available immediately before background probe finishes',
  );

  const defaultProbeEntered = Promise.withResolvers<void>();
  const defaultProbeRelease = Promise.withResolvers<void>();
  const extraProbeDone = Promise.withResolvers<void>();
  const seenSignals: boolean[] = [];

  f.config.nativeModelDiscovery.attachRuntime({
    maker: { refreshAgentLocalModels: async () => false },
    discoverPoolCodexAccount: async (accountId, _key, signal) => {
      seenSignals.push(Boolean(signal));
      if (accountId === 'default') {
        defaultProbeEntered.resolve();
        await defaultProbeRelease.promise;
        return [
          { id: 'gpt-5.4', name: 'GPT-5.4', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['high'], defaultEffort: 'high', status: 'active' },
          { id: 'gpt-5.5', name: 'GPT-5.5', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['high'], defaultEffort: 'high', status: 'active' },
        ];
      }
      extraProbeDone.resolve();
      return [
        { id: 'gpt-5.5-pro', name: 'GPT-5.5 Pro', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['high'], defaultEffort: 'high', status: 'active' },
      ];
    },
  });

  await f.config.nativeModelDiscovery.resume();
  await defaultProbeEntered.promise;

  await updatePool('openai', current => ({
    ...current,
    accounts: [
      ...current.accounts,
      { id: extraId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: extraDir, identity: 'bg2@example.test', accountKey: extraKey } },
    ],
  }));
  f.config.nativeModelDiscovery.onPoolChanged('openai');
  defaultProbeRelease.resolve();
  await extraProbeDone.promise;
  await f.config.nativeModelDiscovery.refresh('openai', { force: false });

  assert.ok(seenSignals.length >= 2 && seenSignals.every(Boolean), 'AbortSignal is threaded into discoverPoolCodexAccount');
  const openaiView = (await f.config.publicViews()).find(v => v.id === 'openai');
  assert.deepEqual(
    openaiView?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.5', 'gpt-5.5-pro'],
    'follow-up pool refresh after in-flight changed notification surfaces newly added account models in window provider views',
  );
});

test('publicViews coalesces with in-flight Claude probe and post-hold Claude account switch allows smaller model list', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'acct-large@example.test' });
  await f.config.loadCatalog({ disableFetch: true });

  let probeCount = 0;
  let aborted = false;
  let mode: 'large' | 'small' = 'large';
  const probeStarted = Promise.withResolvers<void>();
  const probeRelease = Promise.withResolvers<void>();

  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        probeCount += 1;
        if (mode === 'large') {
          options?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
          probeStarted.resolve();
          await probeRelease.promise;
          options?.onSupportedModels?.([
            { value: 'claude-opus-4-7', displayName: 'Opus 4.7' },
            { value: 'claude-sonnet-4-7', displayName: 'Sonnet 4.7' },
            { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', supportsEffort: false },
          ]);
          return true;
        }
        options?.onSupportedModels?.([
          { value: 'claude-sonnet-4-7', displayName: 'Sonnet 4.7' },
        ]);
        return true;
      },
    },
    claudeAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });

  const first = f.config.nativeModelDiscovery.refresh('anthropic');
  await probeStarted.promise;
  await f.config.publicViews();
  assert.equal(aborted, false, 'publicViews must not abort an in-flight Claude discovery probe');
  assert.equal(probeCount, 1);
  probeRelease.resolve();
  await first;
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.equal((await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.length, 3);

  f.setHeld(true);
  mode = 'small';
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'acct-small@example.test' });
  f.setHeld(false);
  await f.config.nativeModelDiscovery.onProfileWritable();
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: false });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-sonnet-4-7'],
    'post-hold Claude account switch clears prior account shrink baseline',
  );
});

test('pooled Claude disk cache allows single-account shrink after pool removal and fences hydration across hold generation', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'single@example.test' });
  const cacheDir = path.join(f.profileDir, 'model-discovery');
  const cacheFile = path.join(cacheDir, 'anthropic-models.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    pooled: true,
    models: [
      { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', group: 'anthropic', contextWindow: 1_000_000, efforts: ['high'], defaultEffort: 'high', status: 'active' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'anthropic', contextWindow: 1_000_000, efforts: ['high'], defaultEffort: 'high', status: 'active' },
    ],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-6'],
    'offline startup still hydrates pooled cache',
  );

  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        options?.onSupportedModels?.([{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }]);
        return true;
      },
    },
    claudeAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });

  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-sonnet-4-6'],
    'single-account probe replaces stale merged pooled cache instead of keeping removed account models',
  );
  const rewritten = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { pooled?: boolean; models: Array<{ id: string }> };
  assert.equal(rewritten.pooled, undefined);
  assert.deepEqual(rewritten.models.map(m => m.id), ['claude-sonnet-4-6']);

  let writeGen = 1;
  let appliedCount = 0;
  const fenced = createAnthropicModelDiscovery({
    cacheFilePath: () => cacheFile,
    hasConnectedClaudeAccount: () => true,
    hasConnectedSubscriptionPool: () => false,
    hasSubscriptionPool: () => false,
    refreshSubscriptionPoolModels: async () => false,
    resetDefaultSubscriptionDiscovery: () => {},
    setSubscriptionPoolProbe: () => {},
    applyDiscoveredModels: () => { appliedCount += 1; },
    writeGeneration: () => writeGen,
  });
  const pendingLoad = fenced.loadFromDiskCache(writeGen);
  writeGen += 1;
  assert.equal(await pendingLoad, false, 'in-flight disk cache read aborted when hold generation advances');
  assert.equal(appliedCount, 0);
});

test('primary ChatGPT invalidation preserves healthy extra pool account snapshots in selector', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  const extraDir = path.join(f.profileDir, 'extra-codex-healthy');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-main', 'main@example.test'), id_token: fakeJwt('acct-main', 'main@example.test'), account_id: 'acct-main' },
  }));
  fs.writeFileSync(path.join(extraDir, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-healthy', 'healthy@example.test'), id_token: fakeJwt('acct-healthy', 'healthy@example.test'), account_id: 'acct-healthy' },
  }));
  const defaultKey = codexAccountDisplayKey('main@example.test', 'acct-main')!;
  const extraKey = codexAccountDisplayKey('healthy@example.test', 'acct-healthy')!;
  const extraId = `cindy-${accountOwnerPrefix()}-77777777-7777-7777-7777-777777777777`;
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: {
      openai: {
        legacyCodexDefault: true,
        strategy: 'round-robin',
        accounts: [
          { id: 'default', paused: false, limit: 4, weight: 1 },
          { id: extraId, paused: false, limit: 4, weight: 1, linkedLogin: { directory: extraDir, identity: 'healthy@example.test', accountKey: extraKey } },
        ],
      },
    },
    bindings: {},
  }));
  await saveCodexModelSnapshot('default', defaultKey, {
    confirmedAt: Date.now(),
    models: [{ id: 'gpt-5.4-primary-only', name: 'GPT-5.4 Primary', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['high'], defaultEffort: 'high', status: 'active' }],
  }, () => true);
  await saveCodexModelSnapshot(extraId, extraKey, {
    confirmedAt: Date.now(),
    models: [{ id: 'gpt-5.4-healthy', name: 'GPT-5.4 Healthy', group: 'gpt', contextWindow: 272_000, contextWindowVerified: true, efforts: ['high'], defaultEffort: 'high', status: 'active' }],
  }, () => true);

  await f.config.loadCatalog({ disableFetch: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4-primary-only', 'gpt-5.4-healthy'],
  );

  f.config.nativeModelDiscovery.authChanged('openai', false);
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4-healthy'],
    'invalidating primary ChatGPT login removes only default models and keeps healthy pool account models visible',
  );
  assert.deepEqual(
    f.modelContext.getSelectableCatalog().providers.find(p => p.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4-healthy'],
  );
});

test('Claude logout then login different account shows only new account models, while same account offline reuses cache', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'acct-a@example.test' });
  await f.config.loadCatalog({ disableFetch: true });

  let probeMode: 'acct-a' | 'acct-b' | 'offline' = 'acct-a';
  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'claude-code') return false;
        if (probeMode === 'offline') throw new Error('offline');
        const rows = probeMode === 'acct-a'
          ? [
              { value: 'claude-opus-4-7', displayName: 'Opus 4.7' },
              { value: 'claude-sonnet-4-7', displayName: 'Sonnet 4.7' },
              { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', supportsEffort: false },
            ]
          : [{ value: 'claude-sonnet-4-7', displayName: 'Sonnet 4.7' }];
        options?.onSupportedModels?.(rows);
        return true;
      },
    },
    claudeAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });

  await f.config.nativeModelDiscovery.resume();
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-7', 'claude-haiku-4-5'],
  );

  f.config.onNativeOAuthCommitted('maker:claude-oauth:logout');
  unbindNativeProviderAuth('anthropic', { revoked: true });
  publishClaudeCliLoginStatus({ loggedIn: false });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual((await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code'] ?? [], []);

  probeMode = 'offline';
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'acct-a@example.test' });
  f.config.nativeModelDiscovery.authChanged('anthropic', true, { email: 'acct-a@example.test' });
  await f.config.nativeModelDiscovery.hydrateFromCache();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-7', 'claude-haiku-4-5'],
    're-logging in as same account A offline still reuses cached list',
  );

  f.config.onNativeOAuthCommitted('maker:claude-oauth:logout');
  unbindNativeProviderAuth('anthropic', { revoked: true });
  publishClaudeCliLoginStatus({ loggedIn: false });
  await f.config.nativeModelDiscovery.waitForIdleForTest();

  probeMode = 'offline';
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'acct-b@example.test' });
  await f.config.nativeModelDiscovery.hydrateFromCache();
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code'] ?? [],
    [],
    'different account B must not hydrate account A cached list',
  );
  probeMode = 'acct-b';
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-sonnet-4-7'],
    'account B with fewer models shows only B models without being blocked by A list',
  );
});

test('ChatGPT primary logout then login different account shows only new account models, while same account offline reuses cache', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const writeCodexAuth = (id: string, email: string) => fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt(id, email), id_token: fakeJwt(id, email), account_id: id },
  }));
  writeCodexAuth('codex-a', 'a@example.test');
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: new Date().toISOString(),
    client_version: '0.180.0',
    models: [
      { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', supported_in_api: true, priority: 1, context_window: 272_000 },
      { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', visibility: 'list', supported_in_api: true, priority: 2, context_window: 272_000 },
    ],
  }));

  await f.config.loadCatalog({ disableFetch: true });
  let probeMode: 'offline' | 'acct-b' = 'offline';
  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, options) => {
        if (kind !== 'codex') return false;
        if (probeMode === 'offline') throw new Error('offline');
        await options?.onModelsListed?.([codexItem('gpt-5.4-mini', 'GPT-5.4 Mini')]);
        return true;
      },
    },
    codexAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.4-mini'],
  );

  f.config.nativeModelDiscovery.authChanged('openai', false);
  fs.rmSync(path.join(codexHome, 'models_cache.json'), { force: true });
  assert.deepEqual((await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex ?? [], []);

  probeMode = 'offline';
  writeCodexAuth('codex-a', 'a@example.test');
  await f.config.nativeModelDiscovery.hydrateFromCache();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4', 'gpt-5.4-mini'],
    're-logging in as same ChatGPT account A offline reuses A cached models even after models_cache.json removal',
  );

  f.config.nativeModelDiscovery.authChanged('openai', false);
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify({
    fetched_at: new Date().toISOString(),
    client_version: '0.180.0',
    models: [
      { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', supported_in_api: true, priority: 1, context_window: 272_000 },
      { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', visibility: 'list', supported_in_api: true, priority: 2, context_window: 272_000 },
    ],
  }));

  probeMode = 'acct-b';
  writeCodexAuth('codex-b', 'b@example.test');
  await f.config.nativeModelDiscovery.hydrateFromCache();
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'openai')?.models.codex ?? [],
    [],
    'different ChatGPT account B must not inherit stale account A models_cache.json',
  );
  await f.config.nativeModelDiscovery.refresh('openai', { force: true });
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4-mini'],
    'ChatGPT account B with fewer models shows only B models',
  );
});

test('forced ChatGPT pool discovery waits for aborted prior flight and starts a fresh probe instead of coalescing into undefined', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-force', 'force@example.test'), id_token: fakeJwt('acct-force', 'force@example.test'), account_id: 'acct-force' },
  }));
  const accountKey = codexAccountDisplayKey('force@example.test', 'acct-force')!;
  const poolFile = ownerScopedUserDataPath('subscription-accounts.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(poolFile, JSON.stringify({
    pools: { openai: { legacyCodexDefault: true, strategy: 'round-robin', accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }] } },
    bindings: {},
  }));

  let calls = 0;
  const firstEntered = Promise.withResolvers<void>();
  const disposeGate = Promise.withResolvers<void>();
  const chatgpt = createHostChatgptAccounts({
    codexHome: () => codexHome,
    outboundFetch: async () => new Response(null, { status: 200 }),
    captureCheck: () => () => {},
    engine: () => ({
      refreshLocalModels: async options => {
        calls += 1;
        if (calls === 1) {
          firstEntered.resolve();
          await new Promise<void>((_, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
          return false;
        }
        await options?.onModelsListed?.([codexItem('gpt-5.5', 'GPT-5.5')]);
        return true;
      },
      disposeAccountHosts: async () => {
        if (calls === 1) await disposeGate.promise;
      },
    }),
  });

  const c1 = new AbortController();
  const c2 = new AbortController();
  const first = chatgpt.discoverModels('default', accountKey, c1.signal, false);
  await firstEntered.promise;
  c1.abort();
  const forced = chatgpt.discoverModels('default', accountKey, c2.signal, true);
  disposeGate.resolve();
  assert.equal(await first, undefined);
  const models = await forced;
  assert.equal(calls, 2, 'forced discovery started a fresh probe after prior aborted flight settled');
  assert.deepEqual(models?.map(m => m.id), ['gpt-5.5']);
});

test('non-pool Claude onPoolChanged keeps shrink protection, pooled default noteCodexModels refreshes snapshot, and primary pool logout fences hydration', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  bindNativeProviderAuth('openai', { sharedSystem: false });
  publishClaudeCliLoginStatus({ loggedIn: true, email: 'test@example.test' });
  const cacheFile = path.join(f.profileDir, 'model-discovery', 'anthropic-models.json');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    models: [
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', group: 'anthropic', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'], status: 'active' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'anthropic', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'], status: 'active' },
    ],
  }));

  let claudeProbeCalls = 0;
  await f.config.loadCatalog({ disableFetch: true });
  f.config.nativeModelDiscovery.attachRuntime({
    maker: {
      refreshAgentLocalModels: async (kind, opts) => {
        if (kind !== 'claude-code') return false;
        claudeProbeCalls += 1;
        await opts?.onSupportedModels?.([{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }]);
        return true;
      },
    },
    claudeAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
    codexAuth: async () => ({ authenticated: true, authSource: 'oauth' }),
  });

  await f.config.publicViews();
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  f.config.nativeModelDiscovery.onPoolChanged('anthropic');
  await f.config.nativeModelDiscovery.refresh('anthropic', { force: true });
  await f.config.nativeModelDiscovery.waitForIdleForTest();
  assert.ok(claudeProbeCalls >= 1);
  assert.deepEqual(
    getActiveCatalog().providers.find(p => p.id === 'anthropic')?.models['claude-code']?.map(m => m.id),
    ['claude-opus-4-6', 'claude-sonnet-4-6'],
    'ordinary non-pool onPoolChanged must not arm shrink bypass',
  );

  const codexHome = path.join(f.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-def', 'def@example.test'), id_token: fakeJwt('acct-def', 'def@example.test'), account_id: 'acct-def' },
  }));
  const defaultKey = codexAccountDisplayKey('def@example.test', 'acct-def')!;
  const extraId = `cindy-${accountOwnerPrefix()}-66666666-6666-6666-6666-666666666666`;
  const extraDir = accountDirectory('openai', extraId);
  fs.mkdirSync(extraDir, { recursive: true });
  fs.writeFileSync(path.join(extraDir, 'auth.json'), JSON.stringify({
    tokens: { access_token: fakeJwt('acct-ext', 'ext@example.test'), id_token: fakeJwt('acct-ext', 'ext@example.test'), account_id: 'acct-ext' },
  }));
  const extraKey = codexAccountDisplayKey('ext@example.test', 'acct-ext')!;
  updatePool('openai', () => ({
    legacyCodexDefault: true,
    strategy: 'rotate',
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: extraId, paused: false, limit: 4, weight: 1 },
    ],
  }));
  await saveCodexModelSnapshot('default', defaultKey, {
    models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3', group: 'openai', contextWindow: 200_000, efforts: ['medium'], defaultEffort: 'medium', status: 'active' }],
    confirmedAt: Date.now() - 60_000,
  }, () => true);
  await saveCodexModelSnapshot(extraId, extraKey, {
    models: [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', group: 'openai', contextWindow: 200_000, efforts: ['medium'], defaultEffort: 'medium', status: 'active' }],
    confirmedAt: Date.now(),
  }, () => true);
  await f.config.nativeModelDiscovery.hydrateFromCache();
  assert.equal(f.config.nativeModelDiscovery.noteCodexModels([codexItem('gpt-5.5', 'GPT-5.5')]), true);
  await f.config.nativeModelDiscovery.syncCodexPoolSnapshots();
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id).sort(),
    ['gpt-5.4-mini', 'gpt-5.5'],
    'pooled legacy default noteCodexModels updates both live state and persisted snapshot',
  );

  const inFlightHydrate = f.config.nativeModelDiscovery.hydrateFromCache();
  f.config.nativeModelDiscovery.authChanged('openai', false);
  await inFlightHydrate;
  assert.deepEqual(
    (await f.config.publicViews()).find(v => v.id === 'openai')?.models.codex?.map(m => m.id),
    ['gpt-5.4-mini'],
    'primary ChatGPT logout in pool bumps codexAuthEpoch so in-flight hydration cannot restore default models',
  );
});

async function setupPooledDefaultCodex(t: TestContext) {
  const f = await setupHostFixture(t);
  bindNativeProviderAuth('openai', { sharedSystem: false });
  const codexHome = path.join(f.profileDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const token = fakeJwt('acct-note', 'note@example.test');
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: token, id_token: token, account_id: 'acct-note' },
  }));
  await updatePool('openai', () => ({
    legacyCodexDefault: true,
    strategy: 'rotate',
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  const snapshotFile = ownerScopedUserDataPath('model-discovery', 'codex-pool-default.json');
  return {
    f,
    codexHome,
    snapshotFile,
    savedModels: () => (JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as { entries: Array<{ slug: string }> }).entries.map(e => e.slug),
  };
}

for (const [reason, interrupt] of [
  ['a profile hold', f => f.setHeld(true)],
  ['a ChatGPT logout', f => f.config.nativeModelDiscovery.authChanged('openai', false)],
  ['close', f => f.config.nativeModelDiscovery.close()],
] satisfies Array<[string, (f: Awaited<ReturnType<typeof setupHostFixture>>) => void]>) {
  test(`${reason} while noteCodexModels identifies the account settles the pending save without writing`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const { f, codexHome, snapshotFile } = await setupPooledDefaultCodex(t);
    const unhandled: unknown[] = [];
    const record = (error: unknown) => { unhandled.push(error); };
    process.on('unhandledRejection', record);
    t.after(() => { process.off('unhandledRejection', record); });

    assert.equal(f.config.nativeModelDiscovery.noteCodexModels([codexItem('gpt-5.5', 'GPT-5.5')]), true);
    interrupt(f);
    await readCodexLocalAuthPreview(codexHome);
    await nextTurn();

    await assert.doesNotReject(f.config.nativeModelDiscovery.syncCodexPoolSnapshots());
    assert.deepEqual(unhandled, []);
    assert.equal(fs.existsSync(snapshotFile), false);
  });
}

test('syncCodexPoolSnapshots waits for the save that follows account identification', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { f, snapshotFile, savedModels } = await setupPooledDefaultCodex(t);
  assert.equal(f.config.nativeModelDiscovery.noteCodexModels([codexItem('gpt-5.5', 'GPT-5.5')]), true);
  await f.config.nativeModelDiscovery.syncCodexPoolSnapshots();
  assert.deepEqual(savedModels(), ['gpt-5.5']);
  assert.deepEqual(fs.readdirSync(path.dirname(snapshotFile)), ['codex-pool-default.json']);
});

async function setupNotedCodex(t: TestContext) {
  const pooled = await setupPooledDefaultCodex(t);
  let accountKey: string | undefined;
  let onChanged: (() => void) | undefined;
  let onCurrentCheck: (() => void) | undefined;
  let nextHome: string | undefined;
  const known = () => accountKey ? { authenticated: true, accountKey } : null;
  const discovery = createHostNativeModelDiscovery({
    profileDir: pooled.f.profileDir,
    codexHome: () => { const home = nextHome ?? pooled.codexHome; nextHome = undefined; return home; },
    subscriptionAccounts: () => ({
      facts: { known, facts: async () => known() } as never,
      connected: () => true,
      warm: () => undefined,
    }) as never,
    isCurrent: () => { onCurrentCheck?.(); return true; },
    isHeld: () => false,
    holdGeneration: () => 0,
    onModelsChanged: () => onChanged?.(),
  });
  pooled.f.after(() => discovery.close());
  return {
    ...pooled,
    discovery,
    noteKey: codexAccountDisplayKey('note@example.test', 'acct-note')!,
    identifyAccount: () => { accountKey = codexAccountDisplayKey('note@example.test', 'acct-note')!; },
    failNextAccountRead: () => { nextHome = path.join(pooled.f.profileDir, 'no-such-home'); },
    onNextChange: (step: () => void) => { onChanged = () => { onChanged = undefined; step(); }; },
    onCurrentCheck: (step: (() => void) | undefined) => { onCurrentCheck = step; },
    note: (ids: string[]) => discovery.noteCodexModels(ids.map(id => codexItem(id, id))),
    listed: () => discovery.readSubscriptionPoolCodexModels('openai')?.map(m => m.id),
    savedFiles: () => fs.readdirSync(path.dirname(pooled.snapshotFile)),
  };
}

type NotedCodex = Awaited<ReturnType<typeof setupNotedCodex>>;

function interceptReads(h: NotedCodex, file: string, step: (index: number) => void | Promise<void>) {
  const original = fs.promises.readFile;
  let reads = 0;
  fs.promises.readFile = (async (...args: Parameters<typeof original>) => {
    const index = args[0] === file ? reads++ : undefined;
    const result = await original(...args);
    if (index !== undefined) await step(index);
    return result;
  }) as typeof original;
  syncBuiltinESMExports();
  h.f.after(() => { fs.promises.readFile = original; syncBuiltinESMExports(); });
}

function gateAccountReads(h: NotedCodex) {
  const gates = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
  const release = (index: number) => gates[index]!.resolve();
  h.f.after(() => gates.forEach(gate => gate.resolve()));
  interceptReads(h, path.join(h.codexHome, 'auth.json'), index => gates[index]?.promise);
  return release;
}

const settleTurns = async () => { for (let turn = 0; turn < 200; turn += 1) await nextTurn(); };

function gateFirstSnapshotWrite(h: NotedCodex) {
  const original = fs.promises.writeFile;
  const reached = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let writes = 0;
  const restore = () => { fs.promises.writeFile = original; syncBuiltinESMExports(); };
  fs.promises.writeFile = (async (...args: Parameters<typeof original>) => {
    if (String(args[0]).startsWith(h.snapshotFile) && ++writes === 1) {
      reached.resolve();
      await finish.promise;
    }
    return original(...args);
  }) as typeof original;
  syncBuiltinESMExports();
  h.f.after(() => { finish.resolve(); restore(); });
  return {
    reached: reached.promise,
    release: () => finish.resolve(),
    fail: () => finish.reject(Object.assign(new Error('disk unavailable'), { code: 'EIO' })),
  };
}

const catalogOf = (ids: string[]) => mapCodexAppServerModelsToCatalog(ids.map(id => codexItem(id, id)));
const earlierList = ['gpt-5.3', 'gpt-5.4'];
const laterList = ['gpt-5.4', 'gpt-5.5'];
const longerList = ['gpt-5.3', 'gpt-5.4', 'gpt-5.5'];

for (const [title, first, second, kept] of [
  ['is the one kept and saved', earlierList, laterList, laterList],
  ['still keeps a longer earlier list of the same account', longerList, ['gpt-5.5'], longerList],
] satisfies Array<[string, string[], string[], string[]]>) {
  test(`a model list noted while an earlier one identifies its account ${title}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await setupNotedCodex(t);
    assert.equal(h.note(first), true);
    h.identifyAccount();
    assert.equal(h.note(second), true);
    await readCodexLocalAuthPreview(h.codexHome);
    await nextTurn();
    await h.discovery.syncCodexPoolSnapshots();
    assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: kept, saved: kept });
  });
}

for (const [title, start] of [
  ['right after an earlier one', h => { h.identifyAccount(); h.note(earlierList); h.note(laterList); }],
  ['while an earlier one is being written', h => { h.identifyAccount(); h.note(earlierList); }],
  ['inside the change notification of an earlier one', h => { h.onNextChange(() => { h.note(laterList); }); h.note(earlierList); }],
] satisfies Array<[string, (h: NotedCodex) => void]>) {
  test(`a model list noted ${title} is saved last and waited for`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await setupNotedCodex(t);
    const gate = gateFirstSnapshotWrite(h);
    start(h);
    await gate.reached;
    if (title.startsWith('while')) h.note(laterList);
    let synced = false;
    const syncing = h.discovery.syncCodexPoolSnapshots().then(() => { synced = true; });
    await settleTurns();
    const syncedWhileWriting = synced;
    gate.release();
    await syncing;
    assert.deepEqual({ syncedWhileWriting, saved: h.savedModels(), files: h.savedFiles(), listed: h.listed() },
      { syncedWhileWriting: false, saved: laterList, files: ['codex-pool-default.json'], listed: laterList });
  });
}

for (const [stage, check] of [['before', 1], ['while', 3]] satisfies Array<[string, number]>) {
  test(`a model list noted ${stage} a saved snapshot is reloaded stays in the selector`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await setupNotedCodex(t);
    h.identifyAccount();
    h.note(earlierList);
    await h.discovery.syncCodexPoolSnapshots();
    let checks = 0;
    h.onCurrentCheck(() => { if (++checks === check) { h.onCurrentCheck(undefined); h.note(laterList); } });
    await h.discovery.syncCodexPoolSnapshots();
    assert.ok(checks >= check);
    assert.deepEqual(h.listed(), laterList);
  });
}

test('a failed snapshot save keeps the noted list in the selector and does not block the next save', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  h.identifyAccount();
  h.note(earlierList);
  await h.discovery.syncCodexPoolSnapshots();
  const gate = gateFirstSnapshotWrite(h);
  h.note(laterList);
  await gate.reached;
  gate.fail();
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ listed: h.listed(), saved: h.savedModels(), files: h.savedFiles() },
    { listed: laterList, saved: earlierList, files: ['codex-pool-default.json'] });
  h.note(longerList);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: longerList, saved: longerList });
});

test('a save queued behind a failing one is still written', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  h.identifyAccount();
  const gate = gateFirstSnapshotWrite(h);
  h.note(earlierList);
  await gate.reached;
  h.note(laterList);
  gate.fail();
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ saved: h.savedModels(), files: h.savedFiles() }, { saved: laterList, files: ['codex-pool-default.json'] });
});

test('a longer list whose account read failed does not hold back the next list', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  h.failNextAccountRead();
  h.note(longerList);
  await h.discovery.syncCodexPoolSnapshots();
  h.note(['gpt-5.5']);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: ['gpt-5.5'], saved: ['gpt-5.5'] });
});

for (const failing of ['first', 'second']) {
  test(`overlapping account reads keep the newest list when the ${failing} read fails`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await setupNotedCodex(t);
    if (failing === 'first') h.failNextAccountRead();
    h.note(earlierList);
    if (failing === 'second') h.failNextAccountRead();
    h.note(laterList);
    await h.discovery.syncCodexPoolSnapshots();
    assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: laterList, saved: laterList });
  });
}

test('switching the ChatGPT account drops a longer list still waiting for the previous account', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  h.note(longerList);
  h.discovery.authChanged('openai', false);
  const token = fakeJwt('acct-next', 'next@example.test');
  fs.writeFileSync(path.join(h.codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: token, id_token: token, account_id: 'acct-next' },
  }));
  h.note(['gpt-5.5']);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: ['gpt-5.5'], saved: ['gpt-5.5'] });
  assert.equal(JSON.parse(fs.readFileSync(h.snapshotFile, 'utf8')).accountKey, codexAccountDisplayKey('next@example.test', 'acct-next'));
});

for (const [title, saved, kept] of [
  ['of the same length replaces the noted list', laterList, laterList],
  ['that is shorter keeps the longer noted list', ['gpt-5.5'], earlierList],
] satisfies Array<[string, string[], string[]]>) {
  test(`reloading a newer saved snapshot ${title}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await setupNotedCodex(t);
    h.identifyAccount();
    h.note(earlierList);
    await h.discovery.syncCodexPoolSnapshots();
    await saveCodexModelSnapshot('default', h.noteKey, {
      models: catalogOf(saved),
      confirmedAt: Date.now() + 1_000,
    }, () => true);
    await h.discovery.syncCodexPoolSnapshots();
    assert.deepEqual(h.listed(), kept);
  });
}

test('keeping the noted list on reload still shows the retained models of the saved snapshot', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  h.identifyAccount();
  h.note(laterList);
  await h.discovery.syncCodexPoolSnapshots();
  const confirmedAt = Date.now() - 60_000;
  await saveCodexModelSnapshot('default', h.noteKey, {
    models: catalogOf(earlierList), confirmedAt, retainedDisplay: { models: catalogOf(['gpt-5.2']), confirmedAt },
  }, () => true);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual(h.listed(), laterList);
  assert.deepEqual(h.discovery.readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(m => m.id).sort(), ['gpt-5.2', ...laterList]);
});

const extraEarlier = ['gpt-5.0', 'gpt-5.1'];

async function setupTwoCodexAccounts(t: TestContext) {
  const h = await setupNotedCodex(t);
  const extraId = `cindy-${accountOwnerPrefix()}-77777777-7777-7777-7777-777777777777`;
  const directory = accountDirectory('openai', extraId);
  fs.mkdirSync(directory, { recursive: true });
  const token = fakeJwt('acct-extra', 'extra@example.test');
  fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({
    tokens: { access_token: token, id_token: token, account_id: 'acct-extra' },
  }));
  await updatePool('openai', () => ({
    legacyCodexDefault: true,
    strategy: 'rotate',
    accounts: ['default', extraId].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
  }));
  const extraKey = codexAccountDisplayKey('extra@example.test', 'acct-extra')!;
  return {
    ...h,
    saveDefault: (ids: string[], confirmedAt: number) => saveCodexModelSnapshot('default', h.noteKey, { models: catalogOf(ids), confirmedAt }, () => true),
    saveExtra: (ids: string[], confirmedAt: number) => saveCodexModelSnapshot(extraId, extraKey, { models: catalogOf(ids), confirmedAt }, () => true),
    listedSorted: () => h.listed()?.sort(),
  };
}

for (const [title, loadedAhead] of [['earlier than', 300_000], ['the same as', 0]] satisfies Array<[string, number]>) {
  test(`a longer saved snapshot replaces a loaded list for every account when its time is ${title} the loaded one`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await setupTwoCodexAccounts(t);
    const now = Date.now();
    await h.saveDefault(earlierList, now + loadedAhead);
    await h.saveExtra(extraEarlier, now + loadedAhead);
    await h.discovery.hydrateFromCache();
    assert.deepEqual(h.listedSorted(), [...extraEarlier, ...earlierList]);
    await h.saveDefault(longerList, now);
    await h.saveExtra([...extraEarlier, 'gpt-5.2'], now);
    await h.discovery.syncCodexPoolSnapshots();
    assert.deepEqual(h.listedSorted(), [...extraEarlier, 'gpt-5.2', ...longerList]);
  });
}

test('a saved snapshot of the same length replaces a loaded list even when its time is earlier', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupTwoCodexAccounts(t);
  const now = Date.now();
  await h.saveDefault(earlierList, now);
  await h.saveExtra(extraEarlier, now);
  await h.discovery.hydrateFromCache();
  await h.saveDefault(laterList, now - 60_000);
  await h.saveExtra(['gpt-5.1', 'gpt-5.2'], now - 60_000);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual(h.listedSorted(), ['gpt-5.1', 'gpt-5.2', ...laterList]);
});

test('a shorter list noted while a longer snapshot is being read does not hide it when its save fails', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  await saveCodexModelSnapshot('default', h.noteKey, { models: catalogOf(longerList), confirmedAt: Date.now() - 60_000 }, () => true);
  const gate = gateFirstSnapshotWrite(h);
  const failed = gate.reached.then(() => gate.fail());
  interceptReads(h, h.snapshotFile, index => { if (index === 0) assert.equal(h.note(['gpt-5.5']), true); });
  await h.discovery.hydrateFromCache();
  const hydrated = h.listed();
  await failed;
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ hydrated, synced: h.listed(), saved: h.savedModels() }, { hydrated: longerList, synced: longerList, saved: longerList });
});

test('a longer list noted while an older snapshot is being read survives a reload that allows shorter lists', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  await saveCodexModelSnapshot('default', h.noteKey, { models: catalogOf(['gpt-5.5']), confirmedAt: Date.now() - 60_000 }, () => true);
  interceptReads(h, h.snapshotFile, index => { if (index === 0) assert.equal(h.note(longerList), true); });
  await h.discovery.hydrateFromCache(true);
  assert.deepEqual(h.listed(), longerList);
});

test('a slow account read from before an account switch does not keep a later failed list waiting', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  const release = gateAccountReads(h);
  h.note(earlierList);
  h.discovery.authChanged('openai', false);
  h.failNextAccountRead();
  h.note(longerList);
  await settleTurns();
  h.note(['gpt-5.5']);
  release(1);
  release(0);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: ['gpt-5.5'], saved: ['gpt-5.5'] });
});

test('an account read from before an account switch leaves the list waiting for the new account', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await setupNotedCodex(t);
  const release = gateAccountReads(h);
  h.note(earlierList);
  h.discovery.authChanged('openai', false);
  h.note(laterList);
  release(0);
  await settleTurns();
  assert.deepEqual(h.listed() ?? [], []);
  release(1);
  await h.discovery.syncCodexPoolSnapshots();
  assert.deepEqual({ listed: h.listed(), saved: h.savedModels() }, { listed: laterList, saved: laterList });
});
