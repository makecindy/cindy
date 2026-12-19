import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TASK_SYSTEM_PROMPT, assembleSystemPromptSections } from '@cindy/maker-core';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelContext } from './model-context.ts';
import { createHostStartOptions } from './start-options.ts';
import { storedSessionOptions } from './input-queue.mjs';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { getSessionFastMode, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.ts';
import { setThinkingEnabledInMemory } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.ts';
import { captureUsagePricing } from '../../../desktop/src/main/maker-host/model-usage-pricing.ts';
import { writeSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.ts';
import { createSessionContextBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.ts';
import { readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../../../desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { createPersonalizationService } from '../../../desktop/src/main/host-settings/personalization-service.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';

const TEST_TIMEOUT_MS = 120_000;

function temporaryProfile(t, prefix = 'cindy-host-start-options-') {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  return profile;
}

function setup(t, ownerId, ensureProviderCatalog, refreshModels) {
  const profile = temporaryProfile(t);
  configureHostOwner({ userDataDir: profile, ownerId });
  const modelContext = createHostModelContext({ readGatewayKey: () => null, hasCodexOAuthLogin: () => false,
    codexAccountState: () => ({ authenticated: false }) });
  const policies = [];
  const fastPolicies = {
    createSubscriptionFastPolicy: (sessionId, resolveProvider) => {
      const policy = { sessionId, resolveProvider };
      policies.push(policy);
      return policy;
    },
  };
  const warnings = [];
  const start = createHostStartOptions({ modelContext, fastPolicies, ensureProviderCatalog, refreshModels,
    logger: { warn: (message) => warnings.push(message) } });
  return { start, modelContext, policies, warnings, profile };
}

function promptService(profile) {
  return createPersonalizationService({ userDataDir: () => profile, assertOwner() {}, changed() {} });
}

test('first provisional initialization publishes an owner-scoped change once', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { modelContext } = setup(t, 'prompt-notification-owner');
  const notifications = [];
  const start = createHostStartOptions({ modelContext, logger: { warn() {} },
    personalizationChanged: owner => notifications.push(owner) });
  const stamp = getActiveDataOwnerPushStamp();
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  await start.preparePersonalization(opts);
  assert.equal(opts.userPrompt, '');
  assert.deepEqual(notifications, [stamp]);
  await start.preparePersonalization({ agentKind: 'codex', providerId: 'openai', model: 'fixture-model' });
  assert.deepEqual(notifications, [stamp]);
});

test('explicit non-consumers skip personalization capture and keep their own prompt', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, profile } = setup(t, 'prompt-optout-owner');
  const service = promptService(profile);
  await service.migrate(getActiveDataOwnerPushStamp(), 'host prompt', () => {});
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model',
    userPrompt: 'tidy maintenance prompt', consumesStartupUserPrompt: false };
  await start.prepareStartOptions('global-tidy-task', opts);
  assert.equal(opts.userPrompt, 'tidy maintenance prompt');
  assert.equal(opts.hostStartupPreferences, undefined);
});

test('review starts never read the personalization preference, even when it is unreadable', { timeout: TEST_TIMEOUT_MS }, async t => {
  const ownerId = 'prompt-review-owner';
  const { start, profile } = setup(t, ownerId);
  await start.preparePersonalization({ agentKind: 'codex', providerId: 'openai', model: 'fixture-model' });
  fs.writeFileSync(ownerScopedPath(profile, ownerId, 'personalization.json'), '{ not json');
  const ordinary = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  await assert.rejects(start.preparePersonalization(ordinary), /PERSONALIZATION_UNREADABLE/);
  const review = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model', reviewMode: true };
  await start.prepareStartOptions('review-task', review);
  assert.equal(review.userPrompt, undefined);
  assert.equal(review.hostStartupPreferences, undefined);
  assert.equal(review.startupUserPromptRevision, undefined);
});

test('local new starts read the Host prompt and ignore a stale client prompt', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, profile } = setup(t, 'prompt-owner');
  const service = promptService(profile);
  const owner = getActiveDataOwnerPushStamp();
  await service.migrate(owner, 'host prompt', () => {});
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model', userPrompt: 'stale client prompt' };
  await start.prepareStartOptions('prompt-task', opts);
  assert.equal(opts.userPrompt, 'host prompt');
  assert.equal(opts.hostStartupPreferences.userPrompt, 'host prompt');
});

test('existing startup snapshots remain stable across changes to the Host prompt', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, profile } = setup(t, 'prompt-snapshot-owner');
  const service = promptService(profile);
  const owner = getActiveDataOwnerPushStamp();
  await service.migrate(owner, 'new host prompt', () => {});
  const snapshot = { userPrompt: 'original task prompt', makerMemoryEnabled: true };
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model', hostStartupPreferences: snapshot };
  await start.prepareStartOptions('resumed-prompt-task', opts);
  assert.deepEqual(opts.hostStartupPreferences, snapshot);
});

test('Orca additions after prompt capture survive the rest of start preparation', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, profile } = setup(t, 'prompt-orca-owner');
  const service = promptService(profile);
  await service.migrate(getActiveDataOwnerPushStamp(), 'host prompt', () => {});
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  await start.preparePersonalization(opts);
  assert.equal(opts.userPrompt, 'host prompt');
  opts.userPrompt += '\nOrca collaboration instructions';
  await start.prepareStartOptions('orca-prompt-task', opts);
  assert.equal(opts.userPrompt, 'host prompt\nOrca collaboration instructions');
  assert.equal(opts.hostStartupPreferences.userPrompt, 'host prompt');
});

for (const agentKind of ['codex', 'claude-code']) {
  test(`${agentKind} retains its plugin task prompt after replacing stale client preferences`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const { start, profile } = setup(t, `prompt-task-plugin-${agentKind}`);
    const service = promptService(profile);
    await service.migrate(getActiveDataOwnerPushStamp(), 'host prompt', () => {});
    const opts = { agentKind, providerId: 'fixture-provider', model: 'fixture-model',
      userPrompt: 'stale client prompt', [TASK_SYSTEM_PROMPT]: 'plugin task instructions' };
    await start.prepareStartOptions(`plugin-prompt-${agentKind}`, opts);
    assert.equal(opts.userPrompt, assembleSystemPromptSections('host prompt',
      [{ name: 'task', order: 0, text: 'plugin task instructions' }]));
    assert.equal(opts.hostStartupPreferences.userPrompt, 'host prompt');
    assert.doesNotMatch(opts.userPrompt, /stale client prompt/);
  });
}

test('a start waiting to initialize the prompt fails if its owner changes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const ownerId = 'prompt-lock-owner';
  const { start, profile } = setup(t, ownerId);
  const lockPath = `${ownerScopedPath(profile, ownerId, 'personalization.json')}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let release;
  let acquired;
  const locked = new Promise(resolve => { acquired = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const holding = withCrossProcessLock(lockPath, { label: 'test', waitMs: 5000 }, async lock => {
    assert.equal(lock.held, true);
    acquired();
    await wait;
  });
  await locked;
  const options = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  const starting = start.prepareStartOptions('switch-during-prompt-task', options);
  configureHostOwner({ userDataDir: temporaryProfile(t), ownerId: 'different-owner' });
  release();
  await holding;
  await assert.rejects(starting, /PERSONALIZATION_OWNER_CHANGED|ACCOUNT_PROVIDER_NOT_READY/);
  assert.equal(options.hostStartupPreferences, undefined);
  assert.equal(getSessionProvider('switch-during-prompt-task'), null);
});

test('the final start check refuses a new generation of the same account', { timeout: TEST_TIMEOUT_MS }, async t => {
  const ownerId = 'prompt-final-owner';
  const { start, profile } = setup(t, ownerId);
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  await start.prepareStartOptions('prompt-final-task', opts);
  assert.doesNotThrow(() => start.assertStartCurrent('prompt-final-task', opts));
  configureHostOwner({ userDataDir: profile, ownerId });
  assert.throws(() => start.assertStartCurrent('prompt-final-task', opts), /OWNER_CHANGED|ACCOUNT_PROVIDER_NOT_READY/);
});

test('only a local Codex start runs the pending Codex runtime restart, once per start', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { modelContext } = setup(t, 'owner-restart');
  const restarts = [];
  let failure = null;
  const start = createHostStartOptions({ modelContext, logger: { warn() {} },
    beforeLocalCodexSessionStart: async () => { restarts.push('restart'); if (failure) throw failure; } });
  await start.onBeforeStart({ agentKind: 'codex' });
  assert.deepEqual(restarts, ['restart']);
  await start.onBeforeStart({ agentKind: 'codex' });
  assert.equal(restarts.length, 2, 'each start runs it once');
  await start.onBeforeStart({ agentKind: 'codex', remoteHostId: 'remote-1' });
  await start.onBeforeStart({ agentKind: 'claude-code' });
  await start.onBeforeStart({ agentKind: 'pi' });
  assert.equal(restarts.length, 2, 'remote Codex, Claude and Pi starts do not');
  failure = new Error('restart failed');
  await assert.rejects(start.onBeforeStart({ agentKind: 'codex' }), /restart failed/);
});

test('a Codex start freezes its provider, gets the Fast policy and a price-tier reader', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, policies } = setup(t, 'start-options-codex');
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model', fastMode: true };
  await start.prepareStartOptions('codex-task', opts);
  assert.equal(getSessionProvider('codex-task'), 'openai');
  assert.equal(policies.length, 1);
  assert.equal(opts.fastModePolicy, policies[0]);
  assert.equal(policies[0].resolveProvider(), 'openai');
  assert.equal(getSessionFastMode('codex-task'), true);
  assert.equal(typeof opts.resolveUsagePriceVariant, 'function');
  assert.equal(opts.getPriceVariant, undefined);
  captureUsagePricing('codex-task', 'priority', 'thread-1')({ type: 'response.completed',
    response: { model: 'gpt-5.4', usage: { input_tokens: 10, output_tokens: 2 } } });
  assert.deepEqual(opts.resolveUsagePriceVariant({ threadId: 'thread-1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }),
    { priceVariant: 'priority', model: 'gpt-5.4' });
  start.onClose('codex-task');
  captureUsagePricing('codex-task', 'priority', 'thread-1')({ type: 'response.completed',
    response: { model: 'gpt-5.4', usage: { input_tokens: 10, output_tokens: 2 } } });
  assert.equal(opts.resolveUsagePriceVariant({ threadId: 'thread-1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }), undefined);
});

test('a Pi start follows the session Fast axis for its price tier and restores the remembered thinking switch', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start } = setup(t, 'start-options-pi');
  setThinkingEnabledInMemory('pi', 'fixture-provider', 'fixture-model', false);
  const opts = { agentKind: 'pi', providerId: 'fixture-provider', model: 'fixture-model', fastMode: true };
  await start.prepareStartOptions('pi-task', opts);
  assert.equal(opts.thinkingEnabled, false);
  assert.equal(opts.getPriceVariant(), 'priority');
  setSessionFastMode('pi-task', false);
  assert.equal(opts.getPriceVariant(), 'standard');

  const explicit = { agentKind: 'pi', providerId: 'fixture-provider', model: 'fixture-model', thinkingEnabled: true };
  await start.prepareStartOptions('pi-task-2', explicit);
  assert.equal(explicit.thinkingEnabled, true);
});

test('the saved task budget is settled against the catalog with the Host route resolver', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start, modelContext } = setup(t, 'start-options-budget');
  const catalog = getActiveCatalog();
  const route = catalog.providers.flatMap(provider => (provider.models['claude-code'] ?? [])
    .filter(model => provider.routing['claude-code']?.disabled !== true && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 100_000)
    .map(model => ({ providerId: provider.id, model })))[0];
  assert.ok(route, 'the catalog routes a Claude model with a large window');
  writeSessionContextWindowBudget('budget-task', 60_000);
  const opts = { agentKind: 'claude-code', providerId: route.providerId, model: route.model.id };
  await start.prepareStartOptions('budget-task', opts);
  const expected = createSessionContextBudget({
    resolveContextProviderId: modelContext.resolveContextProviderId, readSessionContextWindowBudget, logger: { warn() {} },
  }).resolveConfiguredContextWindow(catalog, 'claude-code', route.providerId, route.model.id, 60_000);
  assert.equal(opts.contextWindowBudget, expected ?? undefined);

  const plain = { agentKind: 'claude-code', providerId: route.providerId, model: route.model.id, contextWindowBudget: undefined };
  await start.prepareStartOptions('no-budget-task', plain);
  assert.equal(Object.hasOwn(plain, 'contextWindowBudget'), false);
});

test('a start after the account changed is refused with the desktop marker', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start } = setup(t, 'start-options-owner-a');
  configureHostOwner({ userDataDir: temporaryProfile(t, 'cindy-host-start-options-b-'), ownerId: 'start-options-owner-b' });
  await assert.rejects(
    start.prepareStartOptions('stale-task', { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' }),
    error => error.code === 'ACCOUNT_PROVIDER_NOT_READY' && /^ACCOUNT_PROVIDER_NOT_READY: /.test(error.message),
  );
  assert.equal(getSessionProvider('stale-task'), null);
});

test('a start waits for the account provider catalog before it freezes the provider', { timeout: TEST_TIMEOUT_MS }, async t => {
  const order = [];
  const { start } = setup(t, 'start-options-catalog', async () => { order.push('catalog'); });
  const opts = { agentKind: 'codex', providerId: 'openai', model: 'fixture-model' };
  await start.prepareStartOptions('catalog-task', opts);
  order.push(getSessionProvider('catalog-task'));
  assert.deepEqual(order, ['catalog', 'openai']);
});

test('a start whose catalog refresh fails, or whose owner changes during it, is refused with the desktop marker', { timeout: TEST_TIMEOUT_MS }, async t => {
  const failing = setup(t, 'start-options-catalog-fail', async () => { throw new Error('PROVIDER_OWNER_CHANGED'); });
  await assert.rejects(failing.start.prepareStartOptions('fail-task', { agentKind: 'codex', providerId: 'openai', model: 'm' }),
    error => error.code === 'ACCOUNT_PROVIDER_NOT_READY');
  assert.equal(getSessionProvider('fail-task'), null);

  const switching = setup(t, 'start-options-catalog-switch', async () => {
    configureHostOwner({ userDataDir: temporaryProfile(t, 'cindy-host-start-options-c-'), ownerId: 'start-options-other-owner' });
  });
  await assert.rejects(switching.start.prepareStartOptions('switch-task', { agentKind: 'codex', providerId: 'openai', model: 'm' }),
    error => error.code === 'ACCOUNT_PROVIDER_NOT_READY');
  assert.equal(getSessionProvider('switch-task'), null);
});

test('a start refreshes the model lists after the catalog wait and passes the disabled plugins', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const order = [];
  const { start } = setup(t, 'start-options-plugins', async () => { order.push('catalog'); }, () => { order.push('models'); });
  const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-start-options-work-'));
  t.after(() => fs.rmSync(workingDir, { recursive: true, force: true }));
  const opts = { agentKind: 'claude-code', providerId: 'xd', model: 'fixture-model', workingDir, vendorOptions: { kept: true } };
  await start.prepareStartOptions('plugins-task', opts);
  assert.deepEqual(order, ['catalog', 'models']);
  assert.equal(opts.vendorOptions.kept, true);
  assert.deepEqual(opts.vendorOptions[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY], []);
});

test('a task restored with Fast saved on its row starts on the priority price tier', { timeout: TEST_TIMEOUT_MS }, async t => {
  const { start } = setup(t, 'start-options-restore-fast');
  const opts = storedSessionOptions({ agentKind: 'pi', model: 'fixture-model', providerId: 'fixture-provider', fastMode: true });
  assert.equal(opts.fastMode, true);
  await start.prepareStartOptions('restored-pi-task', opts);
  assert.equal(opts.getPriceVariant(), 'priority');
});

test('a plugin engine (acp) start freezes its provider, keeps workdir prep, and skips built-in catalog/fast/budget/pricing hooks', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { start, policies } = setup(t, 'start-options-acp');
  const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-start-options-acp-work-'));
  t.after(() => fs.rmSync(workingDir, { recursive: true, force: true }));
  writeSessionContextWindowBudget('acp-task', 60_000);
  const opts = {
    agentKind: 'acp',
    providerId: 'acp-plugin:_ns__local__demo:engine',
    model: 'default',
    workingDir,
    contextWindowBudget: 60_000,
    vendorOptions: { existing: true },
  };
  await start.prepareStartOptions('acp-task', opts);
  assert.equal(getSessionProvider('acp-task'), 'acp-plugin:_ns__local__demo:engine');
  assert.equal(policies.length, 0, 'acp does not attach a built-in subscription Fast policy');
  assert.equal(opts.fastModePolicy, undefined);
  assert.equal(Object.hasOwn(opts, 'contextWindowBudget'), false, 'acp drops Cindy working-context budget');
  assert.equal(opts.resolveUsagePriceVariant, undefined);
  assert.equal(opts.getPriceVariant, undefined);
  assert.equal(opts.vendorOptions.existing, true);
  assert.deepEqual(opts.vendorOptions[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY], []);
});
