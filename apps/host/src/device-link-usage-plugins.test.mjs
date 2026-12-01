/*
 * Test value (engineering-conventions §3.2)
 * - Production entry and observable result: createHostDeviceLink + registerHostUsageAndPluginChannels
 *   over the loopback classic relay and real owner SQLite database; real DeviceLinkClient invokes
 *   usage, subscription-accounts, model-catalog, model-favorites, composer-list, plugins:list,
 *   and answer-plugin-call channels and observes wire payloads, pushes, validation errors, and
 *   coexistence plan A profile-hold refusals.
 * - Bug / rule basis: PR D (feat/host-usage-and-plugins), architecture-invariants §5,
 *   coexistence plan A (profileHold refuses writes while keeping read-only operations allowed),
 *   and lifting Phase 1 usage push filtering.
 * - Coverage gap: device-link.test.mjs previously verified only core session/worktree/pricing
 *   channels and asserted subscription-accounts/api-key:present returned CHANNEL_NOT_ALLOWED.
 * - Minimal failing input: invoking any PR D channel without registration returns CHANNEL_NOT_ALLOWED;
 *   omitting refuseWhileHeld lets a write succeed while a desktop holds the profile.
 * - Tier: Host unit (node:test), single file-level fixture with loopback listen(0) relay and temp profile.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import WebSocket from 'ws';
import {
  DeviceLinkClient,
  MODEL_FAVORITES_APPLY,
  MODEL_FAVORITES_CHANGED,
  MODEL_FAVORITES_GET,
  PROTOCOL_VERSION,
} from '@cindy/device-link';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import { CONTROLLED_MODEL_CATALOG_CHANNEL } from '../../desktop/src/shared/controlledModelCatalog.ts';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../../desktop/src/shared/ghostComposer.ts';
import { SUBSCRIPTION_ACCOUNTS_CHANGED, SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../desktop/src/shared/subscriptionAccounts.ts';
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
import { updatePool, writeAccountBindings } from '../../desktop/src/main/subscription-accounts/store.ts';
import { decodeUsageDeviceRowsResponse } from '../../desktop/src/main/usage/usageDeviceRows.ts';
import {
  recordClaudeSubscriptionUsageSnapshot,
  recordCodexAccountUsageSnapshot,
  recordCodexTurnUsage,
  recordTurnSpend,
  recordXaiSubscriptionUsageSnapshot,
} from '../../desktop/src/main/usageBroadcasterCore.ts';
import { bindUsageBroadcastPorts } from '../../desktop/src/main/usageBroadcastPorts.ts';
import { setActiveLedgerCurrency } from '../../desktop/src/main/usage/ledgerCurrency.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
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
const dbClient = createDbClientForHandle({
  db: opened.db,
  drizzle: opened.drizzle,
  dispose: async () => opened.db.close(),
});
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
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
};

let held = null;
let apiKeyPresent = true;
const answerCalls = [];
const consumedResets = [];
const catalogInvokes = [];
let relay;
let host;
let controller;
const pushes = [];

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
  relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] });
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
      codexRateLimits: {
        readRateLimits: async () => ({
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
        }),
        consumeResetCredit: async (params, providerId) => {
          consumedResets.push({ params, providerId });
          return { outcome: 'reset' };
        },
        readAccountIdentity: async () => ({
          email: 'owner@example.com',
          accountId: 'acct-1234567890',
        }),
      },
    },
    modelCatalog: {
      invoke: async (deviceId, channel, invokeArgs) => {
        catalogInvokes.push({ deviceId, channel, invokeArgs });
        return { ok: true, result: [{ id: 'xd', name: 'Cindy AI', models: {} }] };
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

  const xaiSub = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_XAI_SUBSCRIPTION, args: [] });
  assert.equal(xaiSub.ok, true, JSON.stringify(xaiSub));
  assert.equal(xaiSub.result.planLabel, 'SuperGrok');

  const limits = await controller.invoke('host', { channel: MAKER_INVOKE.USAGE_CODEX_RATE_LIMITS, args: [] });
  assert.equal(limits.ok, true, JSON.stringify(limits));
  assert.equal(limits.result.account.email, 'ow***@example.com');
  assert.ok(limits.result.resetOffer?.idempotencyKey);
  assert.ok(limits.result.autoUse?.accountKey);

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
    args: [{ badKey: true }, limits.result.autoUse.accountKey],
  });
  assert.equal(badAutoUse.ok, false);
  assert.match(badAutoUse.error.message, /\[INVALID_PARAMS\]/);

  const autoUse = await controller.invoke('host', {
    channel: MAKER_INVOKE.USAGE_CODEX_RESET_AUTO_USE,
    args: [{ enabled: true }, limits.result.autoUse.accountKey],
  });
  assert.equal(autoUse.ok, true, JSON.stringify(autoUse));
  assert.equal(autoUse.result.autoUse.settings.enabled, true);

  // Claude session route read + change push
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

test('subscription-accounts and subscription-pool:quota support reads, mutations, validation and secret refusal', async () => {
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

  pushes.length = 0;
  const configured = await controller.invoke('host', {
    channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'configure', providerId: 'anthropic', accountId: 'default', label: 'Primary' }],
  });
  assert.equal(configured.ok, true, JSON.stringify(configured));
  assert.equal(configured.result.accounts[0].label, 'Primary');
  await waitFor(() => pushes.some(p => p.channel === SUBSCRIPTION_ACCOUNTS_CHANGED && p.payload?.providerId === 'anthropic'));

  // Remote plugin engine login secrets are forbidden over device-link.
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

  const poolQuota = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: ['anthropic'],
  });
  assert.equal(poolQuota.ok, true, JSON.stringify(poolQuota));
  assert.equal(poolQuota.result.pooled, true);
  assert.equal(poolQuota.result.schedulingVersion, 1);

  const poolAvail = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: ['anthropic', 'claude-sonnet-4-6'],
  });
  assert.equal(poolAvail.ok, true);
  assert.equal(poolAvail.result.available, true);

  const poolSched = await controller.invoke('host', {
    channel: 'maker:subscription-pool:quota',
    args: ['anthropic', 'claude-sonnet-4-6', { scheduling: 1, ownComputer: true }],
  });
  assert.equal(poolSched.ok, true, JSON.stringify(poolSched));
  assert.equal(poolSched.result.scheduling.version, 1);
  assert.equal(poolSched.result.scheduling.accounts, 1);
});

test('model-catalog:read and model-favorites get/apply/CAS/push work end-to-end', async () => {
  const locations = await controller.invoke('host', {
    channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
    args: [{ op: 'locations' }],
  });
  assert.equal(locations.ok, true, JSON.stringify(locations));
  assert.deepEqual(locations.result, {
    status: 'complete',
    locations: [{ agentDeviceId: 'peer-mac', name: 'Peer Mac' }],
  });

  const catalog = await controller.invoke('host', {
    channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
    args: [{ op: 'read', agentDeviceId: 'peer-mac', channel: 'maker:provider:list', args: [] }],
  });
  assert.equal(catalog.ok, true, JSON.stringify(catalog));
  assert.equal(catalog.result[0].id, 'xd');
  assert.equal(catalogInvokes.length, 1);

  const badCatalog = await controller.invoke('host', {
    channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
    args: [{ op: 'read', agentDeviceId: 'peer-mac', channel: 'maker:not-allowed', args: [] }],
  });
  assert.equal(badCatalog.ok, false);
  assert.match(badCatalog.error.message, /\[INVALID_PARAMS\]/);

  // Model favorites CRUD + CAS + push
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

  // Stale expected must fail CAS with PRECONDITION_FAILED.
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

test('coexistence plan A: read-only channels stay allowed while held and every write channel is refused', async () => {
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: Desktop holds this profile';
  try {
    // Read-only channels stay allowed while held.
    for (const request of [
      { channel: MAKER_INVOKE.USAGE_TODAY, args: ['claude-code'] },
      { channel: MAKER_INVOKE.USAGE_ACCOUNT, args: ['codex'] },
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

    // Write channels must be refused while held.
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
});
