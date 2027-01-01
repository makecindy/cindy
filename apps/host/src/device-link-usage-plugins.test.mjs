import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import WebSocket from 'ws';
import {
  DeviceLinkClient,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  MODEL_FAVORITES_APPLY,
  MODEL_FAVORITES_CHANGED,
  MODEL_FAVORITES_GET,
  PROTOCOL_VERSION,
  providerShareGuestPeer,
  providerShareHostPeer,
  sharedTaskHostPeer,
} from '@cindy/device-link';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import { CLAUDE_QUOTA_STATE_READ } from '../../desktop/src/shared/claudeQuotaState.ts';
import { CONTROLLED_MODEL_CATALOG_CHANGED, CONTROLLED_MODEL_CATALOG_CHANNEL } from '../../desktop/src/shared/controlledModelCatalog.ts';
import {
  GHOST_COMPOSER_LIST_CHANNEL,
  projectGhostComposerEntries,
} from '../../desktop/src/shared/ghostComposer.ts';
import {
  DEFAULT_ACCOUNT_USAGE_SCOPE,
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  PROVIDER_ACCOUNT_USAGE_CHANNEL,
} from '../../desktop/src/shared/subscriptionAccounts.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { composerIconRef } from '../../desktop/src/main/cindy-brain/ghostComposerIpcCore.ts';
import { MAKER_INVOKE, MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.ts';
import {
  forgetClaudeSessionRoute,
  recordClaudeSessionRoute,
} from '../../desktop/src/main/maker-host/claude-session-route-registry.ts';
import {
  bindNativeProviderAuth,
  unbindNativeProviderAuth,
} from '../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { accountOwnerPrefix, readPool, updatePool, writeAccountBindings } from '../../desktop/src/main/subscription-accounts/store.ts';
import { runPluginEngineAccountCommand } from '../../desktop/src/main/plugin-engine-accounts/runtime.ts';
import { createSubscriptionProvider } from '../../desktop/src/main/subscription-accounts/placement.ts';
import { codexAccountDisplayKey } from '../../desktop/src/main/maker-host/codex-auth-identity.ts';
import {
  accountUsageStorageKey,
  readStoredAccountUsage,
  writeStoredAccountUsage,
} from '../../desktop/src/main/usage/accountUsageStorage.ts';
import { subscriptionPoolSources } from '../../desktop/src/main/menubar/collect.ts';
import { projectProviderAccountUsage } from '../../desktop/src/main/quota-overview/providerAccountUsage.ts';
import { decodeUsageDeviceRowsResponse } from '../../desktop/src/main/usage/usageDeviceRows.ts';
import { createHostEnterpriseQuotaReader } from './agent/enterprise-quota.ts';
import {
  createHostDefaultClaudeSubscriptionUsagePort,
  readDefaultSubscriptionPoolView,
  registerHostUsageAndPluginChannels,
  resolveHostPooledCodexAuthEnv,
  resolveHostPooledCodexAuthState,
} from './device-link-usage-plugins.ts';
import {
  readClaudeSubscriptionUsageSnapshot,
  recordClaudeSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
  recordCodexTurnUsage,
  recordTurnSpend,
  recordXaiSubscriptionUsageSnapshot,
} from '../../desktop/src/main/usageBroadcasterCore.ts';
import { activeOwnerScopeKey, beginAppSessionBoundary } from '../../desktop/src/main/appSessionState.ts';
import { bindUsageBroadcastPorts } from '../../desktop/src/main/usageBroadcastPorts.ts';
import { setActiveLedgerCurrency } from '../../desktop/src/main/usage/ledgerCurrency.ts';
import { runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { setActiveHostSubscriptionAccounts } from './agent/subscriptionAccountsCore.ts';
import { resetHostModelFavoritesForTest } from './agent/model-favorites.ts';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from './device-link.ts';
import { createEventHub } from './events.mjs';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

const OWNER_ID = 'host-usage-plugins-owner';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-usage-plugins-')));
const savedShared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
delete process.env.XDT_OFFICIAL_SHARED_PROFILE;

configureAppDataDir(path.join(root, 'app-data'));
configureHostOwner({ userDataDir: root, ownerId: OWNER_ID });
const layout = hostRuntimeLayout();
const opened = await openOwnerDatabase({
  userDataDir: root,
  ownerId: OWNER_ID,
  isPackaged: false,
  drizzleDir: layout.drizzleDir,
  sqliteVecExtPath: layout.sqliteVecPath,
});
const rawDbClient = createDbClientForHandle({
  db: opened.db,
  drizzle: opened.drizzle,
  dispose: async () => opened.db.close(),
});
let onBeforeAccountUsageQueryOneReturn = null;
const dbClient = {
  ...rawDbClient,
  async queryOne(sql, params) {
    const row = await rawDbClient.queryOne(sql, params);
    if (onBeforeAccountUsageQueryOneReturn && typeof sql === 'string' && sql.includes('account_usage_snapshots')) {
      await onBeforeAccountUsageQueryOneReturn(sql, params, row);
    }
    return row;
  },
};
setCurrentDbClient(dbClient, OWNER_ID);
setActiveLedgerCurrency('USD');
bindUsageBroadcastPorts({
  getAllWindows: () => [],
  getGatewayModelPricing: async () => null,
});

const waitFor = async (predicate, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    // real-wait: poll loopback WebSocket push delivery across relay hops
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
};

let held = null;
let apiKeyPresent = true;
const codexRateLimitReads = [];
let onBeforeCodexRateLimitReturn = null;
let onReadCodexAccountIdentity = null;
let claudeSubscriptionReaderOverride = null;
let pluginEngineAccountCommandOverride = null;
let orgAccount = true;
let enterpriseEndpoint = 'https://model-access.test';
let enterpriseQuotaPayload = {
  spend: 12.5,
  maxBudget: 100,
  currency: 'USD',
  budgetResetAt: '2027-01-01T00:00:00.000Z',
  dailyLimitEnabled: true,
  todaySpend: 3.25,
};
let enterpriseQuotaFetches = 0;
const enterpriseQuota = createHostEnterpriseQuotaReader({
  isOrgAccount: () => orgAccount,
  modelAccessApiBaseUrl: () => enterpriseEndpoint,
  isProfileHeld: () => Boolean(held),
  fetchQuota: async () => {
    enterpriseQuotaFetches += 1;
    return enterpriseQuotaPayload;
  },
});
const answerCalls = [];
const consumedResets = [];
const catalogInvokes = [];
let modelSourceRevoked = false;
const sharedReads = [];
const sharedRetries = [];
let sharedListStatus = 'complete';
let announceSharedChange;
let relay;
let host;
let controller;
let peerMac;
const pushes = [];
const providerQuotaReads = [];
let onProviderQuotaRead;

const sampleGhost = {
  manifest: {
    schemaVersion: 2,
    id: 'art',
    name: 'Art',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    command: 'art',
    tools: [{ name: 'draw', description: 'Draw', parameters: { type: 'object' } }],
  },
  dir: path.join(root, 'private-plugin-dir'),
  enabled: true,
  iconDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
};
const sampleProjectDir = path.join(root, 'project-alpha');

before(async () => {
  relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop', 'peer-mac'] });
  const hub = createEventHub();
  host = createHostDeviceLink({
    profileDir: root,
    worktree: createHostWorktreeLifecycle(root),
    version: 'test',
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: hub.subscribe,
    publish: hub.publish,
    sessionInTurn: () => false,
    isBusyForProjectArchive: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({}),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    disableShareAvailability: async () => {},
    profileHold: () => held,
    listAccountDeviceViews: async () => ({
      devices: [
        {
          deviceId: 'host',
          name: 'Host',
          platform: 'linux',
          online: true,
          remoteControlEnabled: true,
        },
        {
          deviceId: 'peer-mac',
          name: 'Peer Mac',
          platform: 'darwin',
          online: true,
          remoteControlEnabled: true,
        },
      ],
    }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    usage: {
      readApiKey: () => (apiKeyPresent ? 'sk-gateway-fixture' : null),
      readClaudeAccountUsageSnapshot: () => enterpriseQuota.readSnapshot(),
      readClaudeAccountQuotaClear: () => enterpriseQuota.readQuotaClear(),
      triggerClaudeAccountUsageRefresh: (force) => enterpriseQuota.triggerRefresh(force),
      readClaudeSubscriptionUsageSnapshot: async (providerId, options) => {
        if (claudeSubscriptionReaderOverride) {
          return claudeSubscriptionReaderOverride(providerId, options);
        }
        if (providerId && providerId !== 'anthropic') return null;
        return options?.fresh === true ? null : readClaudeSubscriptionUsageSnapshot();
      },
      codexRateLimits: {
        isOpenAiSubscriptionProviderId: (id) => id === 'openai-legacy-1',
        readRateLimits: async (providerId) => {
          codexRateLimitReads.push(providerId ?? 'openai');
          if (onBeforeCodexRateLimitReturn) onBeforeCodexRateLimitReturn(providerId ?? 'openai');
          return {
            rateLimits: {
              limitId: 'codex',
              limitName: 'Codex',
              primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1_900_000_000 },
              secondary: null,
              planType: 'plus',
            },
            rateLimitResetCredits: {
              availableCount: 1,
              credits: [
                {
                  id: 'credit-1',
                  status: 'available',
                  resetType: 'codexRateLimits',
                  grantedAt: 1_800_000_000,
                  expiresAt: 1_950_000_000,
                  title: 'Reset',
                  description: 'Reset limit',
                },
              ],
            },
          };
        },
        consumeResetCredit: async (params, providerId) => {
          consumedResets.push({ params, providerId });
          return { outcome: 'reset' };
        },
        readAccountIdentity: async (providerId) => {
          const override = await onReadCodexAccountIdentity?.(providerId);
          if (override) return override;
          return {
            email: providerId?.startsWith('openai-account:') ? 'pooled@example.com' : 'owner@example.com',
            accountId: providerId?.startsWith('openai-account:') ? 'acct-pooled999999' : 'acct-1234567890',
          };
        },
      },
    },
    subscriptionAccounts: {
      readProviderAccountUsage: async providerId => {
        providerQuotaReads.push(providerId);
        onProviderQuotaRead?.();
        return { status: 'stale', accounts: [] };
      },
      runPluginEngineAccountCommand: (command) =>
        pluginEngineAccountCommandOverride
          ? pluginEngineAccountCommandOverride(command)
          : runPluginEngineAccountCommand(command),
    },
    modelCatalog: {
      sharedLocations: async () => ({
        status: sharedListStatus, locations: [{ agentDeviceId: 'share:team', name: 'Anthropic · Teammate' }],
      }),
      onSharedLocationsChanged(listener) {
        announceSharedChange = listener;
        return () => { announceSharedChange = undefined; };
      },
      readShared: async (agentDeviceId, channel, invokeArgs) => {
        sharedReads.push({ agentDeviceId, channel, invokeArgs });
        return { ok: true, result: { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true }] } };
      },
      retryShared: async agentDeviceId => { sharedRetries.push(agentDeviceId); },
      assertSharedNotRemoved(shareId) {
        if (shareId === 'removed') throw new Error('[REMOTE_AGENT_SHARE_REMOVED] this share was removed');
      },
    },
    composerPlugins: {
      listAvailableGhosts: async () => [sampleGhost],
      disabledIds: (dir) => (dir === sampleProjectDir ? ['art'] : []),
    },
    pluginList: {
      isBotToolsetAvailable: (input) => input.toolsetId === 'browser',
    },
    mcpApps: {
      invoke: async () => ({}),
      answerPluginCall: async (caller, sessionId, raw) => {
        answerCalls.push({ caller, sessionId, raw });
        return { ok: true, result: { echoed: raw } };
      },
      releaseCaller: async () => {},
    },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  peerMac = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-peer-mac',
    getHello: () => ({ deviceName: 'Peer Mac', platform: 'darwin', appVersion: 'test', remoteControlEnabled: true }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  peerMac.onFrame(frame => {
    if (frame.kind === 'link-open') peerMac.sendLinkAccept('host', frame.id, { appVersion: 'test', allowlistHash: 'test', capabilities: [] });
    if (frame.kind !== 'invoke') return;
    catalogInvokes.push({ deviceId: 'peer-mac', channel: frame.payload.channel, invokeArgs: frame.payload.args });
    peerMac.sendInvokeResult('host', frame.id, modelSourceRevoked
      ? { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } }
      : { ok: true, result: [{ id: 'xd', name: 'Cindy AI', models: {} }] });
  });
  peerMac.start();
  await waitFor(() => peerMac.getStatus() === 'online');

  controller = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  controller.onFrame(frame => {
    if (frame.kind === 'push') pushes.push(frame.payload);
  });
  controller.start();
  await waitFor(() => controller.getStatus() === 'online');
  await controller.openLink('host', {
    controllerName: 'desktop',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
  });
  await controller.invoke('host', {
    channel: 'device-link:subscribe',
    args: [{ topics: ['sessions', 'session:sess-route'] }],
  });
});

after(async () => {
  forgetClaudeSessionRoute('sess-route');
  unbindNativeProviderAuth('anthropic');
  await resetHostModelFavoritesForTest().catch(() => {});
  controller?.stop();
  peerMac?.stop();
  await host?.stop();
  await relay?.close();
  clearCurrentDbClient(dbClient);
  await dbClient.dispose();
  if (savedShared === undefined) delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  else process.env.XDT_OFFICIAL_SHARED_PROFILE = savedShared;
  fs.rmSync(root, { recursive: true, force: true });
});

test('usage reads, device-rows, codex rate limits/resets, subscription usage, session route and api-key:present', async () => {
  await recordTurnSpend({ amount: 1.25, currency: 'USD', approximate: false, kind: 'actual-cost' });
  recordCodexTurnUsage({ promptTokens: 100, completionTokens: 25 });
  await recordCodexAccountUsageSnapshot({
    limitId: 'codex',
    primary: { usedPercent: 18, windowMinutes: 300, resetsAt: 1_900_000_000 },
    source: 'codex-app-server',
    updatedAt: Date.now(),
  });
  await recordClaudeSubscriptionUsageSnapshot({
    fiveHour: { utilization: 31, resetsAt: 1_900_000_000 },
    source: 'oauth-endpoint',
    updatedAt: Date.now(),
  });
  await recordXaiSubscriptionUsageSnapshot({
    planLabel: 'SuperGrok',
    creditUsagePercent: 12,
    resetsAt: 1_900_000_000,
    productUsage: [],
    prepaidBalance: null,
    source: 'xai-usage',
    updatedAt: Date.now(),
    accountFingerprint: 'fp-1',
  });

  const todayClaude = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_TODAY, args: ['claude-code'] });
  assert.equal(todayClaude.ok, true, JSON.stringify(todayClaude));
  assert.equal(todayClaude.result.costUsd, 1.25);

  const todayCodex = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_TODAY, args: ['codex'] });
  assert.equal(todayCodex.ok, true);
  assert.equal(todayCodex.result.totalTokens, 125);

  const badToday = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_TODAY, args: [123] });
  assert.equal(badToday.ok, false);
  assert.match(badToday.error.message, /\[INVALID_PARAMS\]/);

  const accountCodex = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_ACCOUNT, args: ['codex'] });
  assert.equal(accountCodex.ok, true, JSON.stringify(accountCodex));
  assert.equal(accountCodex.result.primary.usedPercent, 18);

  const rowsReply = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_DEVICE_ROWS, args: [{}] });
  assert.equal(rowsReply.ok, true, JSON.stringify(rowsReply));
  const decodedRows = await decodeUsageDeviceRowsResponse(rowsReply.result);
  assert.equal(decodedRows?.kind, 'rows');
  assert.equal(decodedRows.rows.spendDays.length, 1);

  const badRows = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_DEVICE_ROWS,
    args: [{ sinceDay: 'not-a-date' }],
  });
  assert.equal(badRows.ok, false);
  assert.match(badRows.error.message, /\[INVALID_PARAMS\]/);

  const claudeSub = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION, args: [] });
  assert.equal(claudeSub.ok, true, JSON.stringify(claudeSub));
  assert.equal(claudeSub.result.fiveHour.utilization, 31);

  const claudeSubFresh = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION,
    args: ['anthropic', true],
  });
  assert.equal(claudeSubFresh.ok, true, JSON.stringify(claudeSubFresh));
  assert.equal(claudeSubFresh.result, null);

  const xaiSub = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_XAI_SUBSCRIPTION, args: [] });
  assert.equal(xaiSub.ok, true, JSON.stringify(xaiSub));
  assert.equal(xaiSub.result.planLabel, 'SuperGrok');

  const orgFinite = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['claude-code', CLAUDE_QUOTA_STATE_READ],
  });
  assert.equal(orgFinite.ok, true, JSON.stringify(orgFinite));
  assert.equal(orgFinite.result.spend, 12.5);
  assert.equal(orgFinite.result.maxBudget, 100);
  assert.equal(orgFinite.result.todaySpend, 3.25);
  assert.equal(orgFinite.result.dailyLimitEnabled, true);

  enterpriseQuotaPayload = { spend: 5, maxBudget: null, currency: 'USD', budgetResetAt: null };
  enterpriseQuota.invalidate();
  const orgInvalidated = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['claude-code', CLAUDE_QUOTA_STATE_READ],
  });
  assert.equal(orgInvalidated.ok, true, JSON.stringify(orgInvalidated));
  assert.deepEqual(orgInvalidated.result, { quotaState: 'unlimited' });
  const orgLegacyUnlimited = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['claude-code'],
  });
  assert.equal(orgLegacyUnlimited.ok, true);
  assert.equal(orgLegacyUnlimited.result, null);

  const limits = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS, args: [] });
  assert.equal(limits.ok, true, JSON.stringify(limits));
  assert.equal(limits.result.account.email, 'ow***@example.com');
  assert.ok(limits.result.resetOffer?.idempotencyKey);
  assert.equal(limits.result.autoUse, undefined);

  const badReset = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET,
    args: ['not-a-uuid'],
  });
  assert.equal(badReset.ok, false);
  assert.match(badReset.error.message, /\[INVALID_PARAMS\]/);

  const resetReply = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET,
    args: [limits.result.resetOffer.idempotencyKey],
  });
  assert.equal(resetReply.ok, true, JSON.stringify(resetReply));
  assert.equal(resetReply.result.outcome, 'reset');
  assert.equal(consumedResets.length, 1);

  const badAutoUse = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RESET_AUTO_USE,
    args: [{ badKey: true }, 'acct-key'],
  });
  assert.equal(badAutoUse.ok, false);
  assert.match(badAutoUse.error.message, /\[INVALID_PARAMS\]/);

  const autoUse = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RESET_AUTO_USE,
    args: [{ enabled: true }, 'acct-key'],
  });
  assert.equal(autoUse.ok, false);
  assert.match(autoUse.error.message, /\[UNSUPPORTED_CAPABILITY\]/);

  const pooledAccountId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;
  await updatePool('openai', pool => ({
    ...pool,
    disconnected: false,
    accounts: [
      ...pool.accounts.filter(a => a.id !== pooledAccountId),
      { id: pooledAccountId, paused: false, weight: 1, lastConfirmedIdentity: 'pooled@example.com' },
    ],
  }));
  const pooledLimits = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
    args: [`openai-account:${pooledAccountId}`],
  });
  assert.equal(pooledLimits.ok, true, JSON.stringify(pooledLimits));
  assert.equal(pooledLimits.result.providerId, `openai-account:${pooledAccountId}`);
  assert.equal(pooledLimits.result.account.email, 'po***@example.com');

  const missingPooledLimits = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
    args: [`openai-account:cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000099`],
  });
  assert.equal(missingPooledLimits.ok, false);
  assert.match(missingPooledLimits.error.message, /\[PRECONDITION_FAILED\]/);

  pushes.length = 0;
  recordClaudeSessionRoute('sess-route', 'gateway');
  const route = await controller.invoke('host', {
    channel: MAKER_INVOKE.CLAUDE_SESSION_ROUTE_GET,
    args: ['sess-route'],
  });
  assert.equal(route.ok, true);
  assert.equal(route.result, 'gateway');
  await waitFor(() => pushes.some(p => p.channel === MAKER_PUSH.CLAUDE_SESSION_ROUTE_CHANGED && p.payload?.sessionId === 'sess-route'));

  const keyPresent = await controller.invoke('host', { channel: MAKER_INVOKE.API_KEY_PRESENT, args: [] });
  assert.deepEqual(keyPresent, { ok: true, result: { present: true } });
  apiKeyPresent = false;
  const keyAbsent = await controller.invoke('host', { channel: MAKER_INVOKE.API_KEY_PRESENT, args: [] });
  assert.deepEqual(keyAbsent, { ok: true, result: { present: false } });
  apiKeyPresent = true;
});

test('provider account quota over Device Link validates the filter and discards a read across an owner change', async () => {
  const read = (...args) => controller.invoke('host', { channel: PROVIDER_ACCOUNT_USAGE_CHANNEL, args });
  assert.deepEqual(await read({ providerId: 'acp-plugin:demo:cli' }), { ok: true, result: { status: 'stale', accounts: [] } });
  const stop = controller.onFrame(frame => {
    if (frame.kind === 'link-open') controller.sendLinkAccept(frame.src, frame.id, {
      appVersion: 'test', allowlistHash: '', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
    });
    if (frame.kind === 'invoke' && frame.payload.channel === PROVIDER_ACCOUNT_USAGE_CHANNEL) {
      assert.deepEqual(frame.payload.args, [{ providerId: 'kimi-code' }]);
      controller.sendInvokeResult(frame.src, frame.id, { ok: true, result: { status: 'available', accounts: [] } });
    }
  });
  try {
    assert.deepEqual(await host.invokeRemoteSubscriptionUsage('desktop', PROVIDER_ACCOUNT_USAGE_CHANNEL, [{ providerId: 'kimi-code' }], () => {}),
      { ok: true, result: { status: 'available', accounts: [] } });
  } finally { stop(); }
  for (const peer of [providerShareHostPeer('shared-provider', 'peer-mac'), sharedTaskHostPeer('shared-task', 'peer-mac')]) {
    await assert.rejects(host.invokeRemoteSubscriptionUsage(peer, PROVIDER_ACCOUNT_USAGE_CHANNEL, [{}], () => {}), /PERMISSION_DENIED/);
  }
  for (const args of [[], [{}, {}], [{ providerId: 'invalid/id' }], [{ secret: 'unexpected' }]]) {
    const invalid = await read(...args);
    assert.equal(invalid.ok, false);
    assert.match(invalid.error.message, /INVALID_PARAMS/);
  }
  assert.deepEqual(providerQuotaReads, ['acp-plugin:demo:cli']);
  let release;
  onProviderQuotaRead = () => { release = beginAppSessionBoundary(); };
  try {
    const denied = await read({});
    assert.ok(release);
    assert.equal(denied.ok, false);
    assert.match(denied.error.message, /PERMISSION_DENIED/);
  } finally {
    onProviderQuotaRead = undefined;
    release?.();
  }
});

test('subscription-accounts and subscription-pool:quota support reads, reject pool mutations with UNSUPPORTED_CAPABILITY, and enforce secret refusal', async () => {
  bindNativeProviderAuth('anthropic');
  await updatePool('anthropic', pool => ({ ...pool, disconnected: false }));
  await writeAccountBindings(['task:sess-sub-1'], 'anthropic', 'default');

  const usageView = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'usage', providerId: 'anthropic' }],
  });
  assert.equal(usageView.ok, true, JSON.stringify(usageView));
  assert.equal(usageView.result.scope, 'local');
  assert.equal(usageView.result.accounts.length, 1);
  assert.equal(usageView.result.accounts[0].provider, 'anthropic');

  const poolRead = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'read', providerId: 'anthropic', taskId: 'sess-sub-1' }],
  });
  assert.equal(poolRead.ok, true, JSON.stringify(poolRead));
  assert.equal(poolRead.result.providerId, 'anthropic');
  assert.equal(poolRead.result.boundAccountId, 'default');

  const sessionRead = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'session', providerId: 'anthropic', sessionId: 'sess-sub-1' }],
  });
  assert.equal(sessionRead.ok, true, JSON.stringify(sessionRead));
  assert.equal(sessionRead.result.state, 'bound');
  assert.equal(sessionRead.result.account.isDefault, true);

  for (const request of [
    { action: 'read', providerId: 'anthropic' },
    { action: 'usage', providerId: 'anthropic' },
    { action: 'session', providerId: 'anthropic', sessionId: 'sess-sub-1' },
  ]) {
    let release;
    onBeforeAccountUsageQueryOneReturn = () => { release ??= beginAppSessionBoundary(); };
    try {
      const denied = await controller.invoke('host', { channel: SUBSCRIPTION_ACCOUNTS_CHANNEL, args: [request] });
      assert.ok(release, request.action);
      assert.equal(denied.ok, false, request.action);
      assert.match(denied.error.message, /\[PERMISSION_DENIED\]/, request.action);
    } finally {
      onBeforeAccountUsageQueryOneReturn = null;
      release?.();
    }
  }

  const configureUnsupported = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'configure', providerId: 'anthropic', accountId: 'default', paused: true }],
  });
  assert.equal(configureUnsupported.ok, false);
  assert.match(configureUnsupported.error.message, /\[UNSUPPORTED_CAPABILITY\]/);
  assert.equal(readPool('anthropic')?.accounts.find(a => a.id === 'default')?.paused, false);

  const secretRejected = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{
      action: 'add',
      providerId: 'acp-plugin:demo-plugin:engine-a',
      loginKey: 'login-1',
      secret: 'top-secret-key',
    }],
  });
  assert.equal(secretRejected.ok, false);
  assert.match(secretRejected.error.message, /\[PERMISSION_DENIED\]/);

  pluginEngineAccountCommandOverride = async () => {
    throw new Error('account_mismatch');
  };
  try {
    const mismatch = await controller.invoke('host', {
      channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
      args: [{
        action: 'login',
        providerId: 'acp-plugin:antigravity:agy',
        accountId: 'default',
        loginKey: 'renew-1',
      }],
    });
    assert.equal(mismatch.ok, false, JSON.stringify(mismatch));
    assert.equal(
      mismatch.error.message,
      '[SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH] Sign in again with the selected account',
    );
  } finally {
    pluginEngineAccountCommandOverride = null;
  }

  const poolQuota = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: ['anthropic'],
  });
  assert.equal(poolQuota.ok, true, JSON.stringify(poolQuota));
  assert.equal(poolQuota.result.pooled, true);
  assert.equal(poolQuota.result.schedulingVersion, undefined);
  assert.equal(poolQuota.result.usage?.claudeUsage?.fiveHour?.utilization, 31);

  const pooledAccountId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;
  const createdOpenAi = await createSubscriptionProvider(
    'openai',
    pooledAccountId,
    'Second OpenAI Pool',
    () => 'deadbeef',
  );
  await writeStoredAccountUsage('openai', pooledAccountId, {
    appServerBuckets: {
      codex: {
        limitId: 'codex',
        limitName: 'Codex',
        updatedAt: Date.now(),
        primary: { usedPercent: 27, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
        secondary: null,
        planType: 'pro',
      },
    },
    updatedAt: Date.now(),
  });
  const createdPoolQuota = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: [createdOpenAi],
  });
  assert.equal(createdPoolQuota.ok, true, JSON.stringify(createdPoolQuota));
  assert.equal(createdPoolQuota.result.pooled, true);
  assert.equal(createdPoolQuota.result.schedulingVersion, undefined);
  assert.equal(createdPoolQuota.result.usage?.codexUsage?.nativeAccountPool, true);
  assert.equal(createdPoolQuota.result.usage?.codexUsage?.appServerBuckets?.codex?.primary?.usedPercent, 27);

  const updatedAt = Date.now() - 65 * 60_000;
  const credits = { hasCredits: true, unlimited: false, balance: '17' };
  await writeStoredAccountUsage('openai', pooledAccountId, { credits, updatedAt });
  const creditOnly = (await readDefaultSubscriptionPoolView(createdOpenAi)).accounts.find(a => a.id === pooledAccountId);
  assert.deepEqual(creditOnly.usage.codex, { buckets: {}, credits });
  assert.equal(creditOnly.usageUpdatedAt, updatedAt);
  const now = Date.now();
  for (const [reading, observedAt, status] of [
    [{ ...credits, observedAtMs: now - 600_000 }, now - 600_000, 'stale'],
    [{ ...credits, observedAtMs: null }, null, 'stale'],
    [{ ...credits, observedAtMs: 'bad' }, null, 'stale'],
    [{ ...credits, observedAtMs: now }, now, 'available'],
    [credits, now, 'available'],
  ]) {
    await writeStoredAccountUsage('openai', pooledAccountId, {
      updatedAt: now, credits: reading,
      appServerBuckets: { codex: { updatedAt: now, primary: {
        usedPercent: 27, windowMinutes: 300, resetsAt: Math.floor(now / 1000) + 3600,
      } } },
    });
    const pool = await readDefaultSubscriptionPoolView(createdOpenAi);
    const sources = subscriptionPoolSources({ id: createdOpenAi, subscriptionAccountPool: 'openai' }, pool, now);
    const result = projectProviderAccountUsage(sources, createdOpenAi, now).accounts[0];
    assert.equal(sources[0].quotaObservedAtMs, observedAt);
    assert.equal(result.credits, 17);
    assert.equal(result.windows[0].usedPercent, 27);
    assert.equal(result.status, status);
  }
  await writeStoredAccountUsage('openai', pooledAccountId, { credits: {}, updatedAt });
  const unknown = (await readDefaultSubscriptionPoolView(createdOpenAi)).accounts.find(a => a.id === pooledAccountId);
  assert.equal(unknown.usage, undefined);
  assert.equal(unknown.usageUpdatedAt, undefined);

  const poolAvail = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: ['anthropic', 'claude-sonnet-4-6'],
  });
  assert.equal(poolAvail.ok, true);
  assert.equal(poolAvail.result.available, null);

  const poolSched = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: ['anthropic', 'claude-sonnet-4-6', { scheduling: 1, ownComputer: true }],
  });
  assert.equal(poolSched.ok, true, JSON.stringify(poolSched));
  assert.equal(poolSched.result.scheduling, null);
});

test('the owner\'s phone changes accounts through the same commands as the window, while guests and a held profile are refused first', async () => {
  const ran = [];
  const deactivate = setActiveHostSubscriptionAccounts({ read: async () => null, cooling: () => undefined, running: () => 0, change: async command => {
    ran.push(command.action);
    if (command.action === 'remove') throw new Error('Account is in use');
    return 'anthropic';
  } });
  const request = { action: 'configure', providerId: 'anthropic', accountId: 'default', paused: true };
  const invoke = args => controller.invoke('host', { channel: SUBSCRIPTION_ACCOUNTS_CHANNEL, args: [args] });
  try {
    const changed = await invoke(request);
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.deepEqual([changed.result.providerId, ran.splice(0)], ['anthropic', ['configure']]);

    const inUse = await invoke({ action: 'remove', providerId: 'anthropic', accountId: 'default' });
    assert.match(inUse.error.message, /\[SUBSCRIPTION_ACCOUNT_FAILED\]/);
    assert.deepEqual(ran.splice(0), ['remove']);

    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
    const refused = await invoke(request);
    held = null;
    assert.match(refused.error.message, /Desktop holds this profile/);

    const handlers = new Map();
    const guests = registerHostUsageAndPluginChannels({
      registry: { register: (channel, handler) => { handlers.set(channel, handler); } },
      current: () => true, assertCurrent() {}, refuseWhileHeld() {}, isProfileHeld: () => false, isControllerAuthorized: () => true,
      emitScoped() {}, setRemoteSubscriptionUsageReaders() {}, computerLocations: async () => ({ status: 'complete', locations: [] }), readComputer: async () => ({}),
    });
    try {
      for (const caller of [{ controllerDeviceId: 'guest', sharedTask: {} }, { controllerDeviceId: providerShareGuestPeer('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'peer') }]) {
        await assert.rejects(async () => runDeviceLinkInvokeContext({ channel: SUBSCRIPTION_ACCOUNTS_CHANNEL, ...caller },
          () => handlers.get(SUBSCRIPTION_ACCOUNTS_CHANNEL)([request])), { code: 'PERMISSION_DENIED' });
      }
    } finally {
      guests.dispose();
    }
    assert.deepEqual(ran, [], 'nothing ran for a guest or while held');
  } finally {
    held = null;
    deactivate();
  }
});

test('the picker is offered this account\'s computers together with received shares, and each is read from its own side', async () => {
  const catalog = request => controller.invoke('host', { channel: CONTROLLED_MODEL_CATALOG_CHANNEL, args: [request] });
  const offered = [{ agentDeviceId: 'peer-mac', name: 'Peer Mac' }, { agentDeviceId: 'share:team', name: 'Anthropic · Teammate' }];
  assert.deepEqual(await catalog({ op: 'locations' }), { ok: true, result: { status: 'complete', locations: offered } });
  sharedListStatus = 'degraded';
  assert.deepEqual(await catalog({ op: 'locations' }), { ok: true, result: { status: 'degraded', locations: offered } });
  sharedListStatus = 'complete';

  const asked = catalogInvokes.length;
  const shared = await catalog({ op: 'read', agentDeviceId: 'share:team', channel: 'maker:provider:list', args: [] });
  assert.equal(shared.ok, true, JSON.stringify(shared));
  assert.equal(shared.result.providers[0].id, 'anthropic');
  assert.deepEqual(sharedReads, [{ agentDeviceId: 'share:team', channel: 'maker:provider:list', invokeArgs: [] }]);
  assert.equal(catalogInvokes.length, asked);

  assert.deepEqual(await catalog({ op: 'retry-share-directory', agentDeviceId: 'share:team' }), { ok: true, result: { ok: true } });
  assert.deepEqual(sharedRetries, ['share:team']);

  pushes.length = 0;
  announceSharedChange();
  await waitFor(() => pushes.some(push => push.channel === CONTROLLED_MODEL_CATALOG_CHANGED));
});

test('a connection that ends stops listening for share changes', () => {
  const listening = new Set();
  const unused = async () => assert.fail('nothing is read');
  const channels = registerHostUsageAndPluginChannels({
    registry: { register() {} }, current: () => true, assertCurrent() {}, refuseWhileHeld() {}, isProfileHeld: () => false,
    isControllerAuthorized: () => true, emitScoped() {}, setRemoteSubscriptionUsageReaders() {}, computerLocations: unused, readComputer: unused,
    modelCatalog: {
      sharedLocations: unused, readShared: unused, retryShared: unused, assertSharedNotRemoved() {},
      onSharedLocationsChanged(listener) { listening.add(listener); return () => { listening.delete(listener); }; },
    },
  });
  assert.equal(listening.size, 1);
  channels.dispose();
  assert.equal(listening.size, 0);
});

test('model-catalog:read and model-favorites get/apply/CAS/push work end-to-end', async () => {
  catalogInvokes.length = 0;

  const catalog = await controller.invoke('host', {
    channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
    args: [{ op: 'read', agentDeviceId: 'peer-mac', channel: 'maker:provider:list', args: [] }],
  });
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  assert.equal(catalog.result[0].id, 'xd');
  assert.deepEqual(catalogInvokes, [{ deviceId: 'peer-mac', channel: 'maker:provider:list', invokeArgs: [] }]);
  const removedShare = await controller.invoke('host', {
    channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
    args: [{ op: 'read', agentDeviceId: 'share:removed', channel: 'maker:provider:list', args: [] }],
  });
  assert.equal(removedShare.ok, false);
  assert.match(removedShare.error.message, /REMOTE_AGENT_SHARE_REMOVED/);
  assert.equal(catalogInvokes.length, 1);
  modelSourceRevoked = true;
  try {
    const denied = await controller.invoke('host', {
      channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
      args: [{ op: 'read', agentDeviceId: 'peer-mac', channel: 'maker:provider:list', args: [] }],
    });
    assert.equal(denied.ok, false);
    assert.match(denied.error.message, /DEVICE_LINK_ACCESS_REVOKED.*model computer.*task computer/i);
  } finally {
    modelSourceRevoked = false;
  }

  const badCatalog = await controller.invoke('host', {
    channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
    args: [{ op: 'read', agentDeviceId: 'peer-mac', channel: 'maker:not-allowed', args: [] }],
  });
  assert.equal(badCatalog.ok, false);
  assert.match(badCatalog.error.message, /\[INVALID_PARAMS\]/);

  const initialFavs = await controller.invoke('host', { channel: MODEL_FAVORITES_GET, args: [] });
  assert.deepEqual(initialFavs, { ok: true, result: [] });

  pushes.length = 0;
  const added = await controller.invoke('host', {
    channel: MODEL_FAVORITES_APPLY,
    args: [{ kind: 'add', item: { providerId: 'xd', modelId: 'claude-sonnet-4-6', agent: 'cc', effort: 'high' } }],
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.result.length, 1);
  assert.equal(added.result[0].uid, 'fav-1');
  await waitFor(() => pushes.some(p => p.channel === MODEL_FAVORITES_CHANGED));

  const updated = await controller.invoke('host', {
    channel: MODEL_FAVORITES_APPLY,
    args: [{
      kind: 'update',
      expected: added.result[0],
      item: { providerId: 'xd', modelId: 'claude-sonnet-4-6', agent: 'cc', effort: 'low', fast: true },
    }],
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.result[0].effort, 'low');
  assert.equal(updated.result[0].fast, true);

  const stale = await controller.invoke('host', {
    channel: MODEL_FAVORITES_APPLY,
    args: [{ kind: 'remove', expected: added.result[0] }],
  });
  assert.equal(stale.ok, false);
  assert.match(stale.error.message, /\[PRECONDITION_FAILED\]/);

  const removed = await controller.invoke('host', {
    channel: MODEL_FAVORITES_APPLY,
    args: [{ kind: 'remove', expected: updated.result[0] }],
  });
  assert.deepEqual(removed, { ok: true, result: [] });
});

test('ghosts:composer-list, maker:plugins:list, and maker:answer-plugin-call:v1 work and validate inputs', async () => {
  const iconTag = composerIconRef(sampleGhost.iconDataUrl);
  const desktopEntries = projectGhostComposerEntries([sampleGhost], []);
  assert.equal(desktopEntries.length, 1);
  assert.equal(desktopEntries[0].manifest.id, 'art');
  assert.equal(desktopEntries[0].iconDataUrl, sampleGhost.iconDataUrl);

  const legacyComposerList = await controller.invoke('host', {
    channel: GHOST_COMPOSER_LIST_CHANNEL,
    args: [sampleProjectDir],
  });
  assert.equal(legacyComposerList.ok, true, JSON.stringify(legacyComposerList));
  assert.equal(legacyComposerList.result.length, 1);
  assert.equal(legacyComposerList.result[0].manifest.id, 'art');
  assert.equal(legacyComposerList.result[0].iconRef, undefined, 'legacy controller must not receive iconRef');
  assert.equal(legacyComposerList.result[0].iconDataUrl, sampleGhost.iconDataUrl, 'legacy controller must receive inline icon');

  const coldModernComposerList = await controller.invoke('host', {
    channel: GHOST_COMPOSER_LIST_CHANNEL,
    args: [sampleProjectDir, { iconRefs: 1 }],
  });
  assert.equal(coldModernComposerList.ok, true, JSON.stringify(coldModernComposerList));
  assert.equal(coldModernComposerList.result[0].iconRef, iconTag);
  assert.equal(coldModernComposerList.result[0].iconDataUrl, sampleGhost.iconDataUrl, 'cold modern controller must receive inline icon');

  const composerList = await controller.invoke('host', {
    channel: GHOST_COMPOSER_LIST_CHANNEL,
    args: [sampleProjectDir, { iconRefs: 1, knownIcons: [iconTag] }],
  });
  assert.equal(composerList.ok, true, JSON.stringify(composerList));
  assert.equal(composerList.result.length, 1);
  assert.equal(composerList.result[0].manifest.id, 'art');
  assert.equal(composerList.result[0].enabled, false);
  assert.equal(composerList.result[0].iconRef, iconTag);
  assert.equal(composerList.result[0].iconDataUrl, undefined, 'known icon must be omitted');
  assert.equal(JSON.stringify(composerList.result).includes('private-plugin-dir'), false);

  const omitIconsComposerList = await controller.invoke('host', {
    channel: GHOST_COMPOSER_LIST_CHANNEL,
    args: [sampleProjectDir, { iconRefs: 1, omitIcons: true }],
  });
  assert.equal(omitIconsComposerList.ok, true, JSON.stringify(omitIconsComposerList));
  assert.equal(omitIconsComposerList.result[0].iconRef, iconTag);
  assert.equal(omitIconsComposerList.result[0].iconDataUrl, undefined, 'omitIcons must skip inline icon');
  assert.equal(omitIconsComposerList.result[0].manifest.tools?.length, 1);

  const badComposer = await controller.invoke('host', {
    channel: GHOST_COMPOSER_LIST_CHANNEL,
    args: [sampleProjectDir, { iconRefs: 99 }],
  });
  assert.equal(badComposer.ok, false);
  assert.match(badComposer.error.message, /\[INVALID_PARAMS\]/);

  const pluginList = await controller.invoke('host', {
    channel: MAKER_INVOKE.PLUGINS_LIST,
    args: [sampleProjectDir, true, { botId: 'bot-1', agentKind: 'claude-code' }],
  });
  assert.equal(pluginList.ok, true, JSON.stringify(pluginList));
  assert.ok(Array.isArray(pluginList.result) && pluginList.result.length > 0);
  const browserEntry = pluginList.result.find(item => item.id === 'browser');
  assert.ok(browserEntry);
  assert.equal(typeof browserEntry.available, 'boolean');

  const badPluginList = await controller.invoke('host', {
    channel: MAKER_INVOKE.PLUGINS_LIST,
    args: [sampleProjectDir, false, { botId: '' }],
  });
  assert.equal(badPluginList.ok, false);
  assert.match(badPluginList.error.message, /\[INVALID_PARAMS\]/);

  const answerReply = await controller.invoke('host', {
    channel: RICH_ANSWER_CALL_CHANNEL,
    args: ['sess-1', { plugin: 'art', tool: 'draw', args: { color: 'blue' } }],
  });
  assert.equal(answerReply.ok, true, JSON.stringify(answerReply));
  assert.deepEqual(answerReply.result, {
    ok: true,
    result: { echoed: { plugin: 'art', tool: 'draw', args: { color: 'blue' } } },
  });
  assert.equal(answerCalls[0].caller, 'device:desktop');

  const badAnswer = await controller.invoke('host', {
    channel: RICH_ANSWER_CALL_CHANNEL,
    args: [123, { plugin: 'art', tool: 'draw' }],
  });
  assert.equal(badAnswer.ok, false);
  assert.match(badAnswer.error.message, /\[INVALID_PARAMS\]/);
});

test('coexistence plan A: read-only channels stay allowed while held, codex-rate-limits writes zero SQLite, and every write channel is refused', async () => {
  const snapshotRows = () => opened.db.prepare(
    `SELECT agent_kind, snapshot, updated_at FROM account_usage_snapshots WHERE agent_kind IN ('codex', 'sub:openai:default') ORDER BY agent_kind`,
  ).all();
  const readsBeforeHold = codexRateLimitReads.length;
  const fetchesBeforeHold = enterpriseQuotaFetches;
  const rowsBeforeHold = snapshotRows();

  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
  try {
    for (const request of [
      { channel: MAKER_INVOKE.USAGE_TODAY, args: ['claude-code'] },
      { channel: MAKER_INVOKE.USAGE_ACCOUNT, args: ['codex'] },
      { channel: MAKER_INVOKE.USAGE_ACCOUNT, args: ['claude-code', CLAUDE_QUOTA_STATE_READ] },
      { channel: MAKER_INVOKE.USAGE_DEVICE_ROWS, args: [{}] },
      { channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS, args: [] },
      { channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION, args: [] },
      { channel: MAKER_INVOKE.USAGE_XAI_SUBSCRIPTION, args: [] },
      { channel: MAKER_INVOKE.CLAUDE_SESSION_ROUTE_GET, args: ['sess-route'] },
      { channel: MAKER_INVOKE.API_KEY_PRESENT, args: [] },
      { channel: SUBSCRIPTION_ACCOUNTS_CHANNEL, args: [{ action: 'read', providerId: 'anthropic' }] },
      { channel: SUBSCRIPTION_ACCOUNTS_CHANNEL, args: [{ action: 'usage', providerId: 'anthropic' }] },
      { channel: 'maker:subscription-pool:quota', args: ['anthropic'] },
      { channel: CONTROLLED_MODEL_CATALOG_CHANNEL, args: [{ op: 'locations' }] },
      { channel: MODEL_FAVORITES_GET, args: [] },
      { channel: GHOST_COMPOSER_LIST_CHANNEL, args: [sampleProjectDir] },
      { channel: MAKER_INVOKE.PLUGINS_LIST, args: [sampleProjectDir] },
    ]) {
      const reply = await controller.invoke('host', request);
      assert.equal(reply.ok, true, `${request.channel} must remain allowed while held: ${JSON.stringify(reply)}`);
    }

    assert.equal(codexRateLimitReads.length, readsBeforeHold, 'held codex-rate-limits must not issue app-server RPC');
    assert.equal(enterpriseQuotaFetches, fetchesBeforeHold, 'held enterprise quota must not trigger network fetch');
    assert.deepEqual(snapshotRows(), rowsBeforeHold, 'held codex-rate-limits must not write account_usage_snapshots');

    for (const request of [
      { channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET, args: ['00000000-0000-4000-8000-000000000001'] },
      { channel: MAKER_INVOKE.USAGE_CODEX_RESET_AUTO_USE, args: [{ enabled: false }, 'key'] },
      { channel: SUBSCRIPTION_ACCOUNTS_CHANNEL, args: [{ action: 'configure', providerId: 'anthropic', accountId: 'default', paused: true }] },
      { channel: MODEL_FAVORITES_APPLY, args: [{ kind: 'add', item: { providerId: 'xd', modelId: 'claude-sonnet-4-6', agent: 'cc' } }] },
      { channel: RICH_ANSWER_CALL_CHANNEL, args: ['sess-1', { plugin: 'art', tool: 'draw' }] },
    ]) {
      const reply = await controller.invoke('host', request);
      assert.equal(reply.ok, false, `${request.channel} must be refused while held`);
      assert.match(reply.error.message, /Desktop holds this profile/, `${request.channel}: ${JSON.stringify(reply)}`);
    }
  } finally {
    held = null;
  }

  opened.db.prepare(`DELETE FROM account_usage_snapshots WHERE agent_kind IN ('codex', 'sub:openai:default')`).run();
  assert.deepEqual(snapshotRows(), []);
  onBeforeCodexRateLimitReturn = () => {
    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
  };
  try {
    const midFlight = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS, args: [] });
    assert.equal(midFlight.ok, true, JSON.stringify(midFlight));
    assert.deepEqual(snapshotRows(), [], 'mid-flight hold must suppress account_usage_snapshots SQLite write');
  } finally {
    onBeforeCodexRateLimitReturn = null;
    held = null;
  }
});

test('round-2 & round-5 regressions: disconnected scopes to built-in only, pool mutations return UNSUPPORTED_CAPABILITY without mutating state, pooled auth resolves, and enterprise quota throttles after failure', async () => {
  const pooledId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000003`;
  const linkedDir = path.join(root, 'linked-pooled-codex');
  fs.mkdirSync(linkedDir, { recursive: true });
  const fakeJwtPayload = Buffer.from(JSON.stringify({ email: 'pool3@example.com' })).toString('base64url');
  const fakeAuthJson = JSON.stringify({
    tokens: {
      access_token: 'fixture-access-token',
      id_token: `hdr.${fakeJwtPayload}.sig`,
      account_id: 'acct-pool-3',
    },
  });
  fs.writeFileSync(path.join(linkedDir, 'auth.json'), fakeAuthJson, 'utf8');

  await updatePool('openai', pool => ({
    ...pool,
    disconnected: true,
    accounts: [
      ...pool.accounts.filter(a => a.id !== pooledId),
      {
        id: pooledId,
        paused: false,
        weight: 1,
        lastConfirmedIdentity: 'pool3@example.com',
        linkedLogin: { directory: linkedDir, identity: 'pool3@example.com', accountKey: 'a'.repeat(64) },
      },
    ],
  }));
  const createdId = await createSubscriptionProvider('openai', pooledId, 'Isolated Pool', () => 'cafebabe');
  await writeAccountBindings(['task:sess-isolated'], 'openai', pooledId, createdId);
  await writeStoredAccountUsage('openai', pooledId, {
    appServerBuckets: {
      codex: {
        limitId: 'codex',
        limitName: 'Codex',
        updatedAt: Date.now(),
        primary: { usedPercent: 19, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
        secondary: null,
        planType: 'pro',
      },
    },
    updatedAt: Date.now(),
  });

  const pooledState = await resolveHostPooledCodexAuthState(`openai-account:${pooledId}`);
  assert.equal(pooledState.authenticated, true, JSON.stringify(pooledState));
  assert.equal(pooledState.authSource, 'oauth');
  assert.deepEqual(resolveHostPooledCodexAuthEnv(`openai-account:${pooledId}`), { CODEX_HOME: linkedDir });
  const missingState = await resolveHostPooledCodexAuthState(`openai-account:cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000098`);
  assert.equal(missingState.authenticated, false);
  assert.equal(missingState.errorReason, 'not_connected');

  const createdRead = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'read', providerId: createdId }],
  });
  assert.equal(createdRead.ok, true, JSON.stringify(createdRead));
  assert.equal(createdRead.result.configured, true);
  assert.equal(createdRead.result.accounts.length, 1);
  assert.equal(createdRead.result.accounts[0].id, pooledId);

  const createdUsage = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'usage', providerId: createdId }],
  });
  assert.equal(createdUsage.ok, true, JSON.stringify(createdUsage));
  assert.equal(createdUsage.result.accounts.length, 1);
  assert.equal(createdUsage.result.accounts[0].providerId, createdId);

  const createdSession = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'session', providerId: 'openai', routeProviderId: createdId, sessionId: 'sess-isolated' }],
  });
  assert.equal(createdSession.ok, true, JSON.stringify(createdSession));
  assert.equal(createdSession.result.state, 'bound');

  const createdQuota = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: [createdId],
  });
  assert.equal(createdQuota.ok, true, JSON.stringify(createdQuota));
  assert.equal(createdQuota.result.pooled, true);
  assert.equal(createdQuota.result.usage?.codexUsage?.appServerBuckets?.codex?.primary?.usedPercent, 19);

  for (const mutation of [
    { action: 'configure', providerId: createdId, accountId: pooledId, paused: true },
    { action: 'place', providerId: createdId, accountId: pooledId, target: 'openai' },
    { action: 'merge', providerId: createdId, target: 'openai' },
    { action: 'reorder', providerId: 'openai', accountIds: ['default', pooledId] },
    { action: 'remove', providerId: createdId, accountId: pooledId },
    { action: 'remove-provider', providerId: createdId },
    { action: 'add', providerId: 'openai', loginKey: 'login-key-1' },
    { action: 'login', providerId: createdId, accountId: pooledId, loginKey: 'login-key-2' },
  ]) {
    const reply = await controller.invoke('host', {
      channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
      args: [mutation],
    });
    assert.equal(reply.ok, false, `${mutation.action} must reject with UNSUPPORTED_CAPABILITY`);
    assert.match(reply.error.message, /\[UNSUPPORTED_CAPABILITY\]/, `${mutation.action}: ${JSON.stringify(reply)}`);
  }
  assert.equal(readPool('openai')?.accounts.find(a => a.id === pooledId)?.paused, false);
  assert.equal(fs.existsSync(path.join(linkedDir, 'auth.json')), true, 'native login directory must be preserved');

  let clock = 1_000_000;
  let failingAttempts = 0;
  const failingQuota = createHostEnterpriseQuotaReader({
    isOrgAccount: () => true,
    modelAccessApiBaseUrl: () => 'https://model-access.fail.test',
    isProfileHeld: () => false,
    fetchQuota: async () => {
      failingAttempts += 1;
      throw new Error('HTTP 503');
    },
    now: () => clock,
  });
  await failingQuota.triggerRefresh(true);
  await failingQuota.triggerRefresh(true);
  assert.equal(failingAttempts, 1, 'failed initial fetch must honor 10s cooldown even with force=true');
  clock += 10_001;
  await failingQuota.triggerRefresh(true);
  assert.equal(failingAttempts, 2, 'retry should proceed once 10s cooldown elapses');
});

test('round-3 regressions: legacy quota & subscriptionSessionId routing and pooled reset bucket persistence + push', async () => {
  const prefix = accountOwnerPrefix();
  const secondaryId = `cindy-${prefix}-00000000-0000-4000-8000-000000000010`;
  const otherProviderAcctId = `cindy-${prefix}-00000000-0000-4000-8000-000000000011`;

  bindNativeProviderAuth('openai');
  await updatePool('openai', () => ({
    strategy: 'order',
    disconnected: false,
    accounts: [
      { id: 'default', paused: false, weight: 1 },
      { id: secondaryId, paused: false, weight: 1, lastConfirmedIdentity: 'secondary@example.com' },
      { id: otherProviderAcctId, paused: false, weight: 1, lastConfirmedIdentity: 'other@example.com' },
    ],
  }));
  await createSubscriptionProvider('openai', otherProviderAcctId, 'Other Pool', () => '11223344');

  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 3600;
  await writeStoredAccountUsage('openai', 'default', {
    appServerBuckets: {
      codex: { limitId: 'codex', limitName: 'Codex', updatedAt: now, primary: { usedPercent: 100, windowMinutes: 300, resetsAt }, secondary: null, planType: 'plus' },
    },
    updatedAt: now,
  });
  await writeStoredAccountUsage('openai', secondaryId, {
    appServerBuckets: {
      codex: { limitId: 'codex', limitName: 'Codex', updatedAt: now, primary: { usedPercent: 14, windowMinutes: 300, resetsAt }, secondary: null, planType: 'pro' },
    },
    updatedAt: now,
  });
  await recordCodexAccountUsageSnapshot({
    source: 'codex-app-server',
    updatedAt: now,
    accountId: 'acct-default',
    primary: { usedPercent: 95, windowMinutes: 300, resetsAt },
    secondary: null,
  });
  await writeAccountBindings(['native:sdk-secondary-1'], 'openai', secondaryId);

  const legacyPoolCodex = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['codex'],
  });
  assert.equal(legacyPoolCodex.ok, true, JSON.stringify(legacyPoolCodex));
  assert.equal(legacyPoolCodex.result.primary?.usedPercent, 14);

  const explicitDefault = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['codex', 'openai', DEFAULT_ACCOUNT_USAGE_SCOPE],
  });
  assert.equal(explicitDefault.ok, true, JSON.stringify(explicitDefault));
  assert.equal(explicitDefault.result.primary?.usedPercent, 95);

  const sessionScoped = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['codex', 'openai', { subscriptionSessionId: 'sdk-secondary-1' }],
  });
  assert.equal(sessionScoped.ok, true, JSON.stringify(sessionScoped));
  assert.equal(sessionScoped.result.primary?.usedPercent, 14);
  assert.equal(sessionScoped.result.nativeAccountPool, true);

  const readPooledLimits = () => controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
    args: [`openai-account:${secondaryId}`],
  });
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
  try {
    const unverified = await readPooledLimits();
    assert.equal(unverified.ok, true, JSON.stringify(unverified));
    assert.equal(unverified.result.rateLimits.primary, null, 'a legacy row without a fingerprint does not prove account identity');
  } finally {
    held = null;
  }

  const pooledLimits = await readPooledLimits();
  assert.equal(pooledLimits.ok, true, JSON.stringify(pooledLimits));
  assert.ok(pooledLimits.result.resetOffer?.idempotencyKey);
  const pooledStorageKey = accountUsageStorageKey('openai', secondaryId);
  const pooledRow = () => opened.db.prepare(
    'SELECT snapshot, updated_at FROM account_usage_snapshots WHERE agent_kind = ?',
  ).get(pooledStorageKey);
  const rowAfterLiveRead = pooledRow();
  const readsAfterLiveRead = codexRateLimitReads.length;
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
  try {
    const heldLimits = await readPooledLimits();
    assert.equal(heldLimits.ok, true, JSON.stringify(heldLimits));
    assert.equal(heldLimits.result.rateLimits.primary?.usedPercent, 42);
    assert.equal(heldLimits.result.resetOffer, null);
    for (const identity of [
      { email: null, accountId: 'acct-pooled999999' },
      { email: 'pooled@example.com', accountId: null },
      { email: 'pooled@example.com', accountId: 'acct-replacement' },
    ]) {
      onReadCodexAccountIdentity = () => identity;
      const unverified = await readPooledLimits();
      assert.equal(unverified.ok, true, JSON.stringify(unverified));
      assert.equal(unverified.result.rateLimits.primary, null);
      assert.equal(unverified.result.rateLimitsByLimitId, null);
    }
    assert.equal(codexRateLimitReads.length, readsAfterLiveRead);
    assert.deepEqual(pooledRow(), rowAfterLiveRead);
  } finally {
    onReadCodexAccountIdentity = null;
    held = null;
  }
  pushes.length = 0;
  const pooledReset = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET,
    args: [pooledLimits.result.resetOffer.idempotencyKey, `openai-account:${secondaryId}`],
  });
  assert.equal(pooledReset.ok, true, JSON.stringify(pooledReset));
  assert.equal(pooledReset.result.outcome, 'reset');
  const persistedAfterReset = await readStoredAccountUsage('openai', secondaryId);
  assert.equal(persistedAfterReset?.appServerBuckets?.codex?.primary?.usedPercent, 42);
  assert.equal(
    persistedAfterReset?.accountFingerprint,
    codexAccountDisplayKey('pooled@example.com', 'acct-pooled999999'),
    'post-redemption pooled snapshot must preserve verified accountFingerprint',
  );
  await waitFor(() => pushes.some(
    p => p.channel === SUBSCRIPTION_ACCOUNTS_CHANGED
      && p.payload?.providerId === 'openai'
      && p.payload?.resetAccountId === secondaryId,
  ));

  await updatePool('openai', pool => ({
    ...pool,
    accounts: pool.accounts.filter(a => a.id !== secondaryId),
  }));
  const removedSessionScoped = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_ACCOUNT,
    args: ['codex', 'openai', { subscriptionSessionId: 'sdk-secondary-1' }],
  });
  assert.equal(removedSessionScoped.ok, true, JSON.stringify(removedSessionScoped));
  assert.equal(removedSessionScoped.result, null);
});

test('issue #14821 profileHold regressions: held Claude account switch never leaks old snapshot, and mid-write hold aborts writeStoredAccountUsage', async () => {
  let claudeLoggedIn = true;
  let claudeFp = 'fp-claude-a';
  let syncCalls = 0;
  const snapshotA = {
    fiveHour: { utilization: 31, resetsAt: 1_900_000_000 },
    sevenDay: { utilization: 12, resetsAt: 1_900_100_000 },
    source: 'oauth-endpoint',
    updatedAt: Date.now(),
    accountFingerprint: 'fp-claude-a',
  };
  const snapshotB = {
    fiveHour: { utilization: 77, resetsAt: 1_900_200_000 },
    sevenDay: { utilization: 44, resetsAt: 1_900_300_000 },
    source: 'oauth-endpoint',
    updatedAt: Date.now(),
    accountFingerprint: 'fp-claude-b',
  };
  await recordClaudeSubscriptionUsageSnapshot(snapshotA);
  const claudePort = createHostDefaultClaudeSubscriptionUsagePort({
    activeOwnerScopeKey,
    isProfileHeld: () => Boolean(held),
    hasClaudeNativeLogin: () => claudeLoggedIn,
    currentAccountFingerprint: () => claudeFp,
    readCachedSnapshot: () => readClaudeSubscriptionUsageSnapshot(),
    readLive: async () => (claudeFp === 'fp-claude-b' ? snapshotB : snapshotA),
    syncForCredentialChange: async () => {
      syncCalls += 1;
      await recordClaudeSubscriptionUsageSnapshot(snapshotB);
    },
    markActivity: () => {},
    triggerRefresh: () => {},
  });
  claudePort.noteRecorded();
  claudeSubscriptionReaderOverride = (providerId, options) => claudePort.readSnapshot(providerId, options);
  try {
    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
    const sameAccountHeld = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION,
      args: [],
    });
    assert.equal(sameAccountHeld.ok, true, JSON.stringify(sameAccountHeld));
    assert.equal(sameAccountHeld.result?.fiveHour?.utilization, 31);

    claudeFp = 'fp-claude-b';
    const switchedHeld = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION,
      args: [],
    });
    assert.equal(switchedHeld.ok, true, JSON.stringify(switchedHeld));
    assert.equal(switchedHeld.result, null, 'must never return Account A snapshot after switching to B while held');
    assert.equal(syncCalls, 0, 'must not sync/write while held');

    held = null;
    const afterRelease = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION,
      args: [],
    });
    assert.equal(afterRelease.ok, true, JSON.stringify(afterRelease));
    assert.equal(syncCalls, 1, 'deferred syncForCredentialChange must run after hold lifts');
    assert.equal(afterRelease.result?.fiveHour?.utilization, 77);
    assert.equal(afterRelease.result?.accountFingerprint, 'fp-claude-b');

    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
    claudeLoggedIn = false;
    const loggedOutHeld = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CLAUDE_SUBSCRIPTION,
      args: [],
    });
    assert.equal(loggedOutHeld.ok, true);
    assert.equal(loggedOutHeld.result, null);
  } finally {
    claudeSubscriptionReaderOverride = null;
    held = null;
  }

  let cacheOnlyFp = 'fp-claude-a';
  let cacheOnlySyncs = 0;
  const cacheOnlyLiveOptions = [];
  const cacheOnlyPort = createHostDefaultClaudeSubscriptionUsagePort({
    activeOwnerScopeKey,
    isProfileHeld: () => false,
    hasClaudeNativeLogin: () => true,
    currentAccountFingerprint: () => cacheOnlyFp,
    readCachedSnapshot: () => readClaudeSubscriptionUsageSnapshot(),
    readLive: async (options) => {
      cacheOnlyLiveOptions.push(options);
      return snapshotA;
    },
    syncForCredentialChange: async () => {
      cacheOnlySyncs += 1;
    },
    markActivity: () => {},
    triggerRefresh: () => {},
  });
  cacheOnlyPort.noteRecorded();
  const cacheOnlySame = await cacheOnlyPort.readSnapshot('anthropic', { cacheOnly: true });
  assert.equal(cacheOnlySame?.accountFingerprint, 'fp-claude-a');
  assert.deepEqual(cacheOnlyLiveOptions, [{ cacheOnly: true }]);
  assert.equal(cacheOnlySyncs, 0);
  cacheOnlyFp = 'fp-claude-b';
  const cacheOnlyChanged = await cacheOnlyPort.readSnapshot('anthropic', { cacheOnly: true });
  assert.equal(cacheOnlyChanged, null, 'cacheOnly must return null on switched account without triggering sync');
  assert.equal(cacheOnlySyncs, 0);
  assert.equal(cacheOnlyLiveOptions.length, 1);

  const midWriteAcctId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000033`;
  await updatePool('openai', pool => ({
    ...pool,
    disconnected: false,
    accounts: [
      ...pool.accounts.filter(a => a.id !== midWriteAcctId),
      { id: midWriteAcctId, paused: false, weight: 1, lastConfirmedIdentity: 'pooled@example.com' },
    ],
  }));
  const initialSnapshot = {
    appServerBuckets: {
      codex: {
        limitId: 'codex',
        limitName: 'Codex',
        updatedAt: 1_700_000_000_000,
        primary: { usedPercent: 14, windowMinutes: 300, resetsAt: 1_900_000_000 },
        secondary: null,
        planType: 'pro',
      },
    },
    accountFingerprint: codexAccountDisplayKey('pooled@example.com', 'acct-pooled999999'),
    updatedAt: 1_700_000_000_000,
  };
  await writeStoredAccountUsage('openai', midWriteAcctId, initialSnapshot);

  const limitsBefore = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
    args: [`openai-account:${midWriteAcctId}`],
  });
  assert.equal(limitsBefore.ok, true, JSON.stringify(limitsBefore));
  assert.ok(limitsBefore.result.resetOffer?.idempotencyKey);

  pushes.length = 0;
  let interceptedSelect = false;
  const expectedStorageKey = accountUsageStorageKey('openai', midWriteAcctId);
  const pooledRow = () => opened.db.prepare(
    'SELECT snapshot, updated_at FROM account_usage_snapshots WHERE agent_kind = ?',
  ).get(expectedStorageKey);
  const rowBefore = pooledRow();
  onBeforeAccountUsageQueryOneReturn = (_sql, params) => {
    if (Array.isArray(params) && params[0] === expectedStorageKey) {
      interceptedSelect = true;
      held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop acquired profile mid-write';
    }
  };
  try {
    const liveResult = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
      args: [`openai-account:${midWriteAcctId}`],
    });
    assert.equal(liveResult.ok, true, JSON.stringify(liveResult));
    assert.equal(interceptedSelect, true, 'must intercept live read cache persistence');
    assert.deepEqual(pooledRow(), rowBefore, 'a hold during live read persistence forbids the write');
    held = null;
    interceptedSelect = false;
    const resetRes = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET,
      args: [limitsBefore.result.resetOffer.idempotencyKey, `openai-account:${midWriteAcctId}`],
    });
    assert.equal(resetRes.ok, true, JSON.stringify(resetRes));
    assert.equal(interceptedSelect, true, 'must intercept SELECT inside writeStoredAccountUsage');
    assert.deepEqual(pooledRow(), rowBefore, 'a hold during post-reset persistence forbids the write');
    assert.equal(
      pushes.some(p => p.channel === SUBSCRIPTION_ACCOUNTS_CHANGED && p.payload?.resetAccountId === midWriteAcctId),
      false,
      'must not emit SUBSCRIPTION_ACCOUNTS_CHANGED after profileHold',
    );
  } finally {
    onBeforeAccountUsageQueryOneReturn = null;
    held = null;
  }
});

test('round-4 regressions: codexResetProviderId preserves legacy connection IDs, and mid-flight profileHold or controller revocation aborts before consumeResetCredit', async () => {
  const prefix = accountOwnerPrefix();
  const legacyAcctId = `cindy-${prefix}-00000000-0000-4000-8000-000000000020`;
  const nativeAcctId = `cindy-${prefix}-00000000-0000-4000-8000-000000000021`;

  await updatePool('openai', () => ({
    strategy: 'order',
    disconnected: false,
    legacyCodexAccounts: { 'openai-legacy-1': legacyAcctId },
    accounts: [
      { id: 'default', paused: false, weight: 1 },
      { id: legacyAcctId, paused: false, weight: 1 },
      { id: nativeAcctId, paused: false, weight: 1 },
    ],
  }));
  const openaiView = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'read', providerId: 'openai' }],
  });
  assert.equal(openaiView.ok, true, JSON.stringify(openaiView));
  const resetIds = Object.fromEntries(openaiView.result.accounts.map(a => [a.id, a.codexResetProviderId]));
  assert.equal(resetIds.default, 'openai');
  assert.equal(resetIds[legacyAcctId], 'openai-legacy-1');
  assert.equal(resetIds[nativeAcctId], `openai-account:${nativeAcctId}`);

  const offerForHold = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
    args: ['openai-legacy-1'],
  });
  assert.equal(offerForHold.ok, true, JSON.stringify(offerForHold));
  assert.ok(offerForHold.result.resetOffer?.idempotencyKey);
  const consumesBeforeHold = consumedResets.length;
  let identityCalls = 0;
  onReadCodexAccountIdentity = async () => {
    identityCalls += 1;
    if (identityCalls === 2) {
      held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
    }
  };
  try {
    const midHoldReset = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET,
      args: [offerForHold.result.resetOffer.idempotencyKey, 'openai-legacy-1'],
    });
    assert.equal(midHoldReset.ok, false, 'mid-flight profileHold must reject reset');
    assert.match(midHoldReset.error.message, /Desktop holds this profile/);
    assert.equal(consumedResets.length, consumesBeforeHold, 'consumeResetCredit must NOT run after mid-flight profileHold');
  } finally {
    onReadCodexAccountIdentity = null;
    held = null;
  }

  const offerForRevoke = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS,
    args: ['openai-legacy-1'],
  });
  assert.equal(offerForRevoke.ok, true, JSON.stringify(offerForRevoke));
  assert.ok(offerForRevoke.result.resetOffer?.idempotencyKey);
  const consumesBeforeRevoke = consumedResets.length;
  identityCalls = 0;
  onReadCodexAccountIdentity = async () => {
    identityCalls += 1;
    if (identityCalls === 2) {
      await host.revoke('desktop');
    }
  };
  try {
    const midRevokeReset = await controller.invoke('host', {
      channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMIT_RESET,
      args: [offerForRevoke.result.resetOffer.idempotencyKey, 'openai-legacy-1'],
    });
    assert.equal(midRevokeReset.ok, false, 'mid-flight controller revocation must reject reset');
    assert.equal(consumedResets.length, consumesBeforeRevoke, 'consumeResetCredit must NOT run after mid-flight revocation');
  } finally {
    onReadCodexAccountIdentity = null;
  }
});
