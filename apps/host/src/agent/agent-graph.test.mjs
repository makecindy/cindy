import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostAgentGraph, createHostMakerLifecycleHooks } from './runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  isNativeSessionCleanOfAccountIndex,
  noteSharedChannelSession,
} from '../../../desktop/src/main/im/shared/channelSessionLanes.ts';

const TEST_TIMEOUT_MS = 120_000;

test('Host records an empty shared session only after a successful start in the same profile', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-shared-session-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const ownerId = 'shared-session-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  let holdGeneration = 0;
  let startFailures = 0;
  const hooks = createHostMakerLifecycleHooks({
    prepareStartOptions: async () => {},
    onStartFailed: async () => { startFailures += 1; },
  }, {
    makerMemory: { isEnabled: () => true },
    profileHoldGeneration: () => holdGeneration,
  });
  const prepare = async (sessionId, extra = {}) => {
    await noteSharedChannelSession(sessionId);
    const opts = {
      workingDir: profile,
      makerMemorySwitchOwned: true,
      makerMemoryEnabled: false,
      makerMemoryIndexSnapshot: '',
      ...extra,
    };
    await hooks.prepareStartOptions(sessionId, opts);
    return opts;
  };

  const safe = await prepare('shared-fresh');
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-fresh'), false);
  await hooks.onStartSucceeded('shared-fresh', safe);
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-fresh'), true);
  const resume = await prepare('shared-fresh', { resumeSessionId: 'runtime-1' });
  await hooks.onStartSucceeded('shared-fresh', resume);
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-fresh'), true);
  const unsafe = await prepare('shared-fresh', { resumeSessionId: 'runtime-2', makerMemoryIndexSnapshot: 'unverified' });
  await hooks.onStartSucceeded('shared-fresh', unsafe);
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-fresh'), false);

  const failed = await prepare('shared-failed');
  await hooks.onStartFailed({ sessionId: 'shared-failed', options: failed, stage: 'start', error: new Error('fixture'), runtimeMayBeAlive: false });
  assert.equal(startFailures, 1);
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-failed'), false);

  const held = await prepare('shared-held');
  holdGeneration += 1;
  await hooks.onStartSucceeded('shared-held', held);
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-held'), false);

  const stale = await prepare('shared-stale');
  configureHostOwner({ userDataDir: profile, ownerId: 'other-owner' });
  await hooks.onStartSucceeded('shared-stale', stale);
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-stale'), false);
  configureHostOwner({ userDataDir: profile, ownerId });
  assert.equal(isNativeSessionCleanOfAccountIndex('shared-stale'), false);
});

function fixtureHarnessRoot(profile) {
  const root = path.join(profile, 'harnesses');
  const dir = path.join(root, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  return root;
}

test('the PiAgent the Host assembles gets the MCP bridge under the key it reads, with the session context intact', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agent-graph-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-graph-owner' });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const graph = createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    gateway: null,
    piBinaryPath: path.join(profile, 'pi'),
    mcpRuntime: mcp,
    mcpProviders: [],
    storage: {},
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [],
      readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {} },
    },
  });
  assert.ok(graph.pi, 'Pi agent assembled');
  assert.equal(graph.pi.deps.prepareMcpBridge, undefined);
  assert.equal(graph.pi.deps.preparePiExtraSpawnConfig, mcp.piDeps.preparePiExtraSpawnConfig);

  for (const key of ['resolvePiManagedPackageResources', 'resolvePiNativePackagePaths', 'mutatePiManagedPackage', 'onPiManagedPackageMutationSettled']) {
    assert.equal(graph.pi.deps[key], graph.piPackages.deps[key], key);
  }
  graph.piPackages.close();

  const ctx = { sessionId: 'pi-task', sessionInstanceId: 'pi-instance', workingDir: profile };
  await graph.pi.deps.preparePiExtraSpawnConfig([], ctx);
  assert.deepEqual(ctx.vendorOptions, { cindyRuntimeMcpServerNames: [] });
});

test('every engine the Host assembles resolves per-model context the way the desktop does', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { getActiveCatalog } = await import('../../../desktop/src/main/maker-host/active-catalog.ts');
  const { filterLegacyGptContextProfiles } = await import('../../../desktop/src/main/maker-host/legacy-context-profiles.ts');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agent-graph-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-graph-resolvers' });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  let installedPlugins = [];
  const graph = createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    gateway: null,
    readInstalledPlugins: () => installedPlugins,
    binaryPath: path.join(profile, 'claude'),
    codexBinaryPath: path.join(profile, 'codex'),
    piBinaryPath: path.join(profile, 'pi'),
    mcpRuntime: mcp,
    mcpProviders: [],
    storage: {},
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [],
      readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false },
    },
  });
  const catalog = filterLegacyGptContextProfiles(getActiveCatalog());
  const routed = (agent) => {
    for (const provider of catalog.providers) {
      if (provider.routing[agent]?.disabled === true) continue;
      const model = (provider.models[agent] ?? []).find(entry => Number.isSafeInteger(entry.contextWindow) && entry.contextWindow > 0);
      if (model) return { providerId: provider.id, model };
    }
    return null;
  };
  for (const [kind, agent] of [['claude-code', graph.agent], ['codex', graph.codex]]) {
    const deps = agent.deps;
    for (const key of ['resolveModelContextLimit', 'resolveModelCompactionPct', 'resolveVerifiedContextWindow']) {
      assert.equal(typeof deps[key], 'function', `${kind} ${key}`);
    }
    const target = routed(kind);
    assert.ok(target, `the catalog routes a ${kind} model`);
    if (kind === 'claude-code') {
      assert.equal(deps.resolveModelContextLimit(target.providerId, target.model.id), target.model.contextWindow);
      assert.equal(typeof deps.resolveModelMaxOutputTokens, 'function');
      assert.equal(typeof deps.resolveModelEfforts, 'function');
    } else {
      assert.equal(deps.resolveModelContextLimit(target.providerId, target.model.id), null);
      assert.equal(deps.resolveCodexThreadContextWindow(target.providerId, target.model.id), target.model.contextWindow);
      assert.equal(typeof deps.resolveCodexContextWindowInfo, 'function');
    }
  }
  assert.equal(typeof graph.pi.deps.resolveModelContextLimit, 'function');
  assert.equal(typeof graph.pi.deps.resolveModelCompactionPct, 'function');
  assert.equal(typeof graph.maker.lifecycleHooks?.prepareStartOptions, 'function');
  assert.equal(typeof graph.maker.lifecycleHooks?.onBeforeStart, 'function');
  const flush = graph.gatewayRestart.flushBeforeLocalCodexSessionStart;
  let flushed = 0;
  graph.gatewayRestart.flushBeforeLocalCodexSessionStart = async () => { flushed += 1; };
  try {
    await graph.maker.lifecycleHooks.onBeforeStart({ agentKind: 'codex' });
    await graph.maker.lifecycleHooks.onBeforeStart({ agentKind: 'codex', remoteHostId: 'remote-1' });
    assert.equal(flushed, 1);
  } finally { graph.gatewayRestart.flushBeforeLocalCodexSessionStart = flush; }

  const { deriveAvailableModels } = await import('../../../desktop/src/main/maker-host/catalog-to-descriptors.ts');
  const { DESKTOP_CAPABILITY_ROUTING_POLICY } = await import('../../../desktop/src/main/maker-host/capability-routing.ts');
  for (const [kind, agent] of [['claude-code', graph.agent], ['codex', graph.codex], ['pi', graph.pi]]) {
    const expected = deriveAvailableModels(catalog, kind).map(model => model.id);
    assert.ok(expected.length > 0, `the catalog has ${kind} models`);
    assert.deepEqual(agent.capabilities.availableModels.map(model => model.id), expected, `${kind} model list`);
  }
  assert.equal(graph.agent.deps.capabilityRouting, DESKTOP_CAPABILITY_ROUTING_POLICY);
  const feishuReplacements = () => [...new Set(graph.agent.deps.capabilityRouting.overrides
    .filter(route => route.capabilityId === 'feishu').map(route => route.replacement.id))];
  installedPlugins = [{ id: 'xd-feishu', enabled: true }];
  assert.equal(graph.agent.deps.capabilityRouting, DESKTOP_CAPABILITY_ROUTING_POLICY, 'xd-feishu alone keeps the existing policy');
  installedPlugins = [{ id: 'feishu', enabled: true }];
  assert.deepEqual(feishuReplacements(), ['feishu'], 'the public Feishu plugin alone is the replacement');
  installedPlugins = [{ id: 'xd-feishu', enabled: true }, { id: 'feishu', enabled: true }];
  assert.deepEqual(feishuReplacements(), ['feishu'], 'the public Feishu plugin wins when both are installed');
  installedPlugins = [];
  assert.deepEqual(feishuReplacements(), ['xd-feishu'], 'no Feishu plugin keeps the existing replacement');
  assert.equal(typeof Object.getOwnPropertyDescriptor(graph.codex.deps, 'capabilityRouting')?.get, 'function',
    'Codex routing stays a getter, evaluated after the MCP bridge is prepared');
  assert.equal(typeof graph.codex.deps.resolveCapabilityRouting, 'function');

  const { captureKnownFileBefore, noteOpaqueTurnChange } = await import('../../../desktop/src/main/turn-change-set/store.ts');
  for (const [kind, agent] of [['claude-code', graph.agent], ['pi', graph.pi]]) {
    assert.equal(agent.deps.turnChangeCapture?.beforeKnownFileWrite, captureKnownFileBefore, `${kind} turn changes`);
    assert.equal(agent.deps.turnChangeCapture?.noteOpaqueWrite, noteOpaqueTurnChange, `${kind} opaque writes`);
  }
  assert.equal(typeof graph.maker.lifecycleHooks?.getCodexHistoryHasProductPrompt, 'function');
  assert.equal(typeof graph.maker.lifecycleHooks?.onCodexProductPromptDelivery, 'function');
});

test('every engine the Host assembles skips the Skills the user disabled and gets the plugin roster and managed Skills', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { setCindySkillEnabled, skillActivationKey } = await import('../../../desktop/src/main/skillhub/activationPreferences.ts');
  const { configureAppDataDir } = await import('../../../desktop/src/main/userDataPath.ts');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agent-graph-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-graph-skills' });
  configureAppDataDir(path.join(profile, 'app-data'));
  const skill = path.join(profile, 'skills', 'fixture-skill');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: fixture-skill\n---\n');
  await setCindySkillEnabled(skill, false);
  const fakeCuaHome = path.join(profile, 'cua-home');
  const cuaSkill = path.join(fakeCuaHome, 'skills', 'cua-driver');
  fs.mkdirSync(cuaSkill, { recursive: true });
  fs.writeFileSync(path.join(cuaSkill, 'SKILL.md'), '---\nname: cua-driver\n---\n');
  const prevCuaHome = process.env.CUA_DRIVER_RS_HOME;
  process.env.CUA_DRIVER_RS_HOME = fakeCuaHome;
  t.after(() => {
    if (prevCuaHome === undefined) delete process.env.CUA_DRIVER_RS_HOME;
    else process.env.CUA_DRIVER_RS_HOME = prevCuaHome;
  });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const rosterPrompt = ({ workingDir }) => `roster for ${workingDir}`;
  const managedSkills = async () => [];
  const graph = createHostAgentGraph({
    userDataDir: profile, harnessRoot: fixtureHarnessRoot(profile), gateway: null, getGhostRosterPrompt: rosterPrompt,
    getManagedSkills: managedSkills,
    binaryPath: path.join(profile, 'claude'), codexBinaryPath: path.join(profile, 'codex'), piBinaryPath: path.join(profile, 'pi'),
    mcpRuntime: mcp, mcpProviders: [], storage: {},
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [], readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false, codexAccountState: () => ({ authenticated: false }) },
    },
  });
  const disabled = skillActivationKey(skill);
  for (const [kind, agent] of [['claude-code', graph.agent], ['codex', graph.codex], ['pi', graph.pi]]) {
    assert.equal(typeof agent.deps.getDisabledSkillPaths, 'function', kind);
    const disabledList = await agent.deps.getDisabledSkillPaths();
    assert.ok(disabledList.includes(disabled), `${kind} sees the disabled Skill`);
    assert.equal(disabledList.includes(cuaSkill), kind !== 'pi', `${kind} driver Skill routing`);
    assert.equal(agent.deps.getGhostRosterPrompt, rosterPrompt, `${kind} plugin roster`);
    assert.equal(agent.deps.getManagedSkills, managedSkills, `${kind} managed Skills`);
  }
});

test('every engine the Host assembles gets the desktop runtime config: product prompt, answer delivery, flags and live memory settings', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT } = await import('@cindy/maker-shared/rich-answer-guide');
  const { DEFAULT_MODEL_COMPACTION_PCT } = await import('../../../desktop/src/shared/modelContextLimit.ts');
  const { writeMemorySetting } = await import('../../../desktop/src/main/maker-host/memory-settings-store.ts');
  const { commitHostMemorySettings } = await import('./memory-settings.ts');
  const { ownerScopedPath } = await import('../../../desktop/src/main/dataOwnerPath.ts');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agent-graph-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-graph-runtime-config' });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const harnessRoot = fixtureHarnessRoot(profile);
  const ripgrepDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  const providerConfig = {
    grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
    list: async () => [], readKey: () => null,
    oauth: { readCachedGenericOAuthAccessToken: () => null },
    codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false, codexAccountState: () => ({ authenticated: false }) },
  };
  const engines = { binaryPath: path.join(profile, 'claude'), codexBinaryPath: path.join(profile, 'codex'), piBinaryPath: path.join(profile, 'pi') };
  const graph = createHostAgentGraph({
    userDataDir: profile, harnessRoot, gateway: { endpoint: 'https://gateway.test/v1', credential: 'fixture-key' },
    ...engines, mcpRuntime: mcp, mcpProviders: [], storage: {}, providerConfig,
  });

  const prompts = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/src/main/maker-host');
  const read = name => fs.readFileSync(path.join(prompts, name), 'utf8');
  const hostPrompt = (agentSpecific) => [read('host-system-prompt.md'), read('business-ownership-prompt.md'),
    read('skill-source-precedence-prompt.md'), agentSpecific].map(s => s.trim()).filter(Boolean).join('\n\n');
  const claude = graph.agent.deps.runtimeConfig;
  const codex = graph.codex.deps.runtimeConfig;
  const pi = graph.pi.deps.runtimeConfig;

  assert.equal(claude.systemPrompt, hostPrompt(read('claude-system-prompt.md')));
  assert.equal(codex.systemPrompt, hostPrompt(read('codex-system-prompt.md')));
  assert.equal(pi.systemPrompt, [`${read('host-system-prompt.md').trim()}\n\n${read('business-ownership-prompt.md').trim()}`,
    read('pi-system-prompt.md')].map(s => s.trim()).filter(Boolean).join('\n\n'));
  assert.ok(claude.systemPrompt.startsWith('You are Cindy'));
  assert.equal(claude.answerDeliveryPrompt, ANSWER_DELIVERY_PROMPT);
  assert.equal(codex.answerDeliveryPrompt, ANSWER_DELIVERY_PROMPT);
  assert.equal(pi.answerDeliveryPrompt, PI_ANSWER_DELIVERY_PROMPT);

  for (const [kind, config] of [['claude-code', claude], ['codex', codex], ['pi', pi]]) {
    assert.equal(config.userDataPath, profile, `${kind} userDataPath`);
    assert.equal(typeof config.behaviorFlags, 'function', `${kind} behavior flags`);
    assert.deepEqual(config.taskShellEnv({ sessionId: 'fixture-task' }), {}, `${kind} task shell env`);
  }
  const claudeFlags = claude.behaviorFlags({ credentialMode: 'gateway-key', sessionProviderId: 'xd', spawnMode: 'local' });
  assert.equal(claudeFlags.CLAUDE_CODE_ATTRIBUTION_HEADER, '0');
  assert.ok('ENABLE_TOOL_SEARCH' in claudeFlags);
  assert.equal(claudeFlags.CLAUDE_CODE_ENABLE_TODO_TOOLS, '1');
  assert.equal(claude.autoCompactThresholdPct, DEFAULT_MODEL_COMPACTION_PCT);
  assert.equal(pi.piAutoCompactThresholdPct, DEFAULT_MODEL_COMPACTION_PCT);
  assert.equal(typeof claude.shouldHandoffAfterContextAssessment, 'function');
  assert.equal(claude.endpoint, 'https://gateway.test/v1');
  assert.equal(pi.endpoint, 'https://gateway.test/v1');
  assert.equal(codex.pathPrepends[0], ripgrepDir);
  assert.equal(pi.managedExecutablePaths.ripgrep, path.join(ripgrepDir, process.platform === 'win32' ? 'rg.exe' : 'rg'));

  assert.equal(claude.makerMemoryEnabled, false);
  await commitHostMemorySettings({
    ownerRoot: ownerScopedPath(profile, 'agent-graph-runtime-config'), ownerId: 'agent-graph-runtime-config',
    change: { kind: 'migrate', legacyValue: true }, assertWritable() {},
    stillCurrent: () => true, canApplyRuntime: () => true,
    captureCodexRuntimeAdmission: () => () => true, getRuntime: () => null,
  });
  assert.equal(claude.makerMemoryEnabled, true);
  assert.equal(codex.makerMemoryEnabled, true);
  assert.equal(pi.makerMemoryEnabled, true);
  writeMemorySetting('codex', false);
  assert.equal(codex.memoryEnabled, false);

  const offline = createHostAgentGraph({
    userDataDir: profile, harnessRoot, gateway: null, ...engines, mcpRuntime: mcp, mcpProviders: [], storage: {}, providerConfig,
  });
  assert.equal(offline.agent.deps.runtimeConfig.endpoint, undefined);
  assert.equal(offline.pi.deps.runtimeConfig.endpoint, undefined);
});

test('without the bundled ripgrep the Host fails the way the desktop does', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agent-graph-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-graph-no-ripgrep' });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const missing = path.join(profile, 'no-harnesses');
  const message = `Bundled ripgrep not found for ${process.platform}-${process.arch}. Run "pnpm install:ripgrep" before starting desktop dev or packaging.`;
  const providerConfig = {
    grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
    list: async () => [], readKey: () => null,
    oauth: { readCachedGenericOAuthAccessToken: () => null },
    codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false, codexAccountState: () => ({ authenticated: false }) },
  };
  const base = { userDataDir: profile, harnessRoot: missing, gateway: null, mcpRuntime: mcp, mcpProviders: [], storage: {}, providerConfig };
  assert.throws(() => createHostAgentGraph({ ...base, piBinaryPath: path.join(profile, 'pi') }), { message });
  const graph = createHostAgentGraph({ ...base, codexBinaryPath: path.join(profile, 'codex') });
  assert.throws(() => graph.codex.deps.runtimeConfig.pathPrepends, { message });
});

test('with the loopback proxy, Claude and Pi use its endpoint and Pi registers its session tokens', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agent-graph-proxy-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-graph-proxy' });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  let endpoint = 'https://gateway.test/v1';
  const registerPiProxySession = () => () => {};
  const claudeProxy = { endpoint: () => endpoint, isReady: () => true, inboundSecret: () => 'secret', gatewayInboundSecret: () => 'gateway-secret', registerPiProxySession, closeSession() {} };
  const graph = createHostAgentGraph({
    userDataDir: profile, harnessRoot: fixtureHarnessRoot(profile), claudeProxy,
    gateway: { endpoint: 'https://gateway.test/v1', credential: 'fixture-key' },
    binaryPath: path.join(profile, 'claude'), piBinaryPath: path.join(profile, 'pi'),
    mcpRuntime: mcp, mcpProviders: [], storage: {},
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [], readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false, codexAccountState: () => ({ authenticated: false }) },
    },
  });
  endpoint = 'http://127.0.0.1:43210';
  assert.equal(graph.agent.deps.runtimeConfig.endpoint, endpoint);
  assert.equal(graph.pi.deps.runtimeConfig.endpoint, endpoint);
  assert.equal(graph.pi.deps.registerPiProxySession, registerPiProxySession);
});
