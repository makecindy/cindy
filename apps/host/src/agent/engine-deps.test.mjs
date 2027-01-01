import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { configureHostOwner } from './claude-auth.mjs';
import { companionConnectionsProvider, resolveCompanionRuntimeEnvironment } from './companion-connections.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostAgentGraph } from './runtime.ts';
import { getDesktopClaudeReadOnlyAllowedTools } from '../../../desktop/src/main/maker-host/mcp-tool-approval-policy.ts';
import { claudeSubagentUsageBridge } from '../../../desktop/src/main/maker-host/claude-subagent-usage-bridge.ts';
import { CodexCredentialModeSwitchBusyError } from '../../../desktop/src/main/maker-host/codex-credential-switch.ts';
import { writeCodexServerCompaction } from '../../../desktop/src/main/maker-host/compaction-settings-store.ts';
import { readPiGlobalContext } from '../../../../packages/maker-core/src/agents/pi/global-context.ts';
import { createMainI18n } from '../../../desktop/src/main/i18n.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostHarnessBinaries, resolveHarnessBinaryPath } from './harness-binary.ts';
import { createHostHarnessVersionReader } from './harness-version.ts';
import { AGENT_BINARY_LAYOUT } from '../../../desktop/src/main/agent-binaries/binaryStatus.ts';
import { closeCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.ts';
import { useHostChromiumProxySession } from '../outbound-proxy.ts';

const TEST_TIMEOUT_MS = 120_000;


function fixtureHarnessRoot(profile) {
  const root = path.join(profile, 'harnesses');
  const dir = path.join(root, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  return root;
}

const graphProfiles = new WeakMap();

function buildGraph(t, ownerId, extra = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-engine-deps-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const graph = createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    gateway: null,
    binaryPath: () => path.join(profile, 'claude'),
    codexBinaryPath: () => path.join(profile, 'codex'),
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
    ...extra,
  });
  graphProfiles.set(graph, profile);
  return graph;
}

test('Claude gets the desktop read-only allowed tools', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-allowed');
  assert.deepEqual(graph.agent.deps.claudeAllowedTools, getDesktopClaudeReadOnlyAllowedTools());
  assert.ok(graph.agent.deps.claudeAllowedTools.length > 0);
});

test('every engine gets the companion environment and connections, and asks before each of their calls', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-companion', {
    mcpProviders: [companionConnectionsProvider], resolveSessionEnvironment: resolveCompanionRuntimeEnvironment,
  });
  for (const { deps } of [graph.agent, graph.codex, graph.pi]) {
    assert.equal(deps.resolveSessionEnvironment, resolveCompanionRuntimeEnvironment);
    assert.ok(deps.mcpProviders.includes(companionConnectionsProvider));
    for (const toolName of ['run_command', 'import_setup', 'c_0123456789ab_lookup_01234567'])
      assert.equal(deps.getMcpToolApprovalPolicy({ serverName: companionConnectionsProvider.name, toolName, toolParams: {} }), 'prompt-each-time');
  }
});

test('building the engines does not wait for the login shell PATH, starting any of them does', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  let ready;
  const graph = buildGraph(t, 'engine-deps-service-path', { servicePath: new Promise(resolve => { ready = resolve; }) });
  let answered = 0;
  const states = [graph.agent, graph.codex, graph.pi].map(({ deps }) =>
    deps.auth.getState({ credentialMode: 'gateway-key' }).finally(() => { answered += 1; }));
  const plain = buildGraph(t, 'engine-deps-service-path');
  await Promise.all([plain.agent, plain.codex, plain.pi].map(({ deps }) => deps.auth.getState({ credentialMode: 'gateway-key' })));
  assert.equal(answered, 0);
  ready();
  await Promise.all(states);
  assert.equal(answered, 3);
});

test('Host Pi preserves explicit proxy settings and uses Host system routing for HTTPS tunnels', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-pi-proxy');
  const proxyKeys = Object.keys(process.env).filter(key => /^(?:https?|all|no)_proxy$/i.test(key));
  const savedProxyEnv = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
  for (const key of proxyKeys) delete process.env[key];
  t.after(() => Object.assign(process.env, savedProxyEnv));
  const authorities = [];
  const upstream = createServer().on('connect', (req, socket) => {
    authorities.push(req.url);
    socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  upstream.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  await once(upstream, 'listening');
  const targets = [];
  useHostChromiumProxySession({ resolveProxy: async url => {
    targets.push(url);
    return `PROXY 127.0.0.1:${upstream.address().port}`;
  } });
  t.after(() => useHostChromiumProxySession(null));
  t.after(closeCliProxyBridge);

  const getProxy = graph.pi.deps.getLocalPiHttpsProxy;
  assert.equal(await getProxy({ HTTPS_PROXY: 'http://proxy.example.test:8080' }), undefined);
  assert.equal(await getProxy({ all_proxy: 'socks5://proxy.example.test:1080' }), undefined);
  const bridge = new URL(await getProxy({}));
  assert.equal(bridge.hostname, '127.0.0.1');
  const connect = request(bridge, { method: 'CONNECT', path: 'pi-host-routing.example.test:443',
    signal: AbortSignal.timeout(2000) });
  const connected = once(connect, 'connect');
  connect.end();
  const [response, socket] = await connected;
  socket.destroy();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(targets, ['https://pi-host-routing.example.test/']);
  assert.deepEqual(authorities, ['pi-host-routing.example.test:443']);
});

test('Claude subagent usage goes through the process-wide bridge the loopback proxy fills', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-usage');
  t.after(() => claudeSubagentUsageBridge.clear());
  const prompt = 'Summarize the fixture repository layout';
  graph.agent.deps.registerClaudeSubagentTask({ taskId: 'task-1', parentToolUseId: 'tool-1', prompt, model: 'fixture-model' });
  const reqId = 4242;
  assert.equal(claudeSubagentUsageBridge.reserveRequest(reqId, {
    model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  }), 'task-1');
  assert.equal(claudeSubagentUsageBridge.activateReservedTask(reqId), 'task-1');
  claudeSubagentUsageBridge.recordResponseUsage('task-1', { input_tokens: 30, cache_read_input_tokens: 10, output_tokens: 7 });
  claudeSubagentUsageBridge.releaseActiveTask('task-1');
  assert.deepEqual(graph.agent.deps.getClaudeSubagentTaskUsage('task-1'), { totalTokens: 47 });
  assert.equal(graph.agent.deps.getClaudeSubagentTaskUsage('unknown-task'), undefined);
});

function fakeSession(id, { agentKind = 'codex', hostKey = 'local', remoteHostId, running = false } = {}) {
  return { id, agentKind, codexHostKey: hostKey, remoteHostId, isTurnRunning: () => running };
}

test('a Codex credential-mode switch closes the idle local sessions of that host only', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-switch-idle', { isSessionInTurn: () => false });
  const closed = [];
  graph.maker.listActiveSessions = () => [
    fakeSession('idle-local'),
    fakeSession('other-host', { hostKey: 'account-a' }),
    fakeSession('remote', { remoteHostId: 'other-device' }),
    fakeSession('claude', { agentKind: 'claude-code' }),
  ];
  graph.maker.closeSession = async (id, reason) => { closed.push([id, reason]); };
  const result = await graph.codex.deps.prepareCodexLocalCredentialModeSwitch({
    hostKey: 'local', fromMode: 'oauth-bearer', fromModeEffective: 'oauth-bearer', toMode: 'gateway-key',
  });
  assert.equal(result, undefined);
  assert.deepEqual(closed, [['idle-local', 'runtime-refresh']]);
});

test('a Codex credential-mode switch is refused while a session is busy, by its own turn or the Host tracker', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const inTurn = new Set(['tracked']);
  const graph = buildGraph(t, 'engine-deps-switch-busy', { isSessionInTurn: id => inTurn.has(id) });
  const closed = [];
  graph.maker.closeSession = async (id) => { closed.push(id); };
  for (const sessions of [[fakeSession('running', { running: true }), fakeSession('idle')], [fakeSession('tracked'), fakeSession('idle')]]) {
    graph.maker.listActiveSessions = () => sessions;
    await assert.rejects(graph.codex.deps.prepareCodexLocalCredentialModeSwitch({ hostKey: 'local', toMode: 'gateway-key' }),
      error => error instanceof CodexCredentialModeSwitchBusyError);
  }
  assert.deepEqual(closed, []);
});


test('Codex reads the user\'s server-compaction choice from the owner file the desktop writes', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-codex-compaction');
  const read = graph.codex.deps.getCodexServerCompactionPreference;
  assert.equal(read(), null, 'no choice keeps the native policy');
  t.after(() => writeCodexServerCompaction(null));
  writeCodexServerCompaction(false);
  assert.equal(read(), false);
  writeCodexServerCompaction(true);
  assert.equal(read(), true);
});

test('Claude gets the MCP duplicate choices main.ts builds from the plugin gateway reads', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const resolveLocalMcpDuplicateChoices = async () => ({ skipHostServers: [], denyNativeServers: [] });
  const graph = buildGraph(t, 'engine-deps-mcp-duplicates', { resolveLocalMcpDuplicateChoices });
  assert.equal(graph.agent.deps.resolveLocalMcpDuplicateChoices, resolveLocalMcpDuplicateChoices);
  assert.equal(buildGraph(t, 'engine-deps-mcp-duplicates-absent').agent.deps.resolveLocalMcpDuplicateChoices, undefined);
});

test('Claude checks explicit subagent models with the Host gateway key and provider views', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-subagent-access');
  const resolve = graph.agent.deps.resolveClaudeSubagentModelAccess;
  assert.equal(typeof resolve, 'function');
  assert.deepEqual(await resolve({ providerId: 'xd', parentModel: 'fixture-model', model: 'claude-haiku-4-5' }), { status: 'unknown' });
});

test('Pi reads the user\'s own global context from the home the desktop uses', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-pi-context');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  t.after(() => {
    for (const key of ['HOME', 'USERPROFILE']) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
  });
  process.env.HOME = process.env.USERPROFILE = home;
  t.mock.method(os, 'homedir', () => home);
  delete process.env.PI_CODING_AGENT_DIR;
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'AGENTS.md'), 'fixture global context');
  const resolve = graph.pi.deps.resolvePiGlobalContextHome;
  assert.equal(resolve(), path.join(home, '.pi', 'agent'));
  assert.deepEqual(await readPiGlobalContext(resolve()), [{ name: 'AGENTS.md', content: 'fixture global context' }]);
  process.env.PI_CODING_AGENT_DIR = '~/custom-pi';
  assert.equal(resolve(), path.join(home, 'custom-pi'));
  assert.equal(resolve('other-device'), '$HOME/.pi/agent');
  for (const value of [resolve(), path.join(home, '.pi', 'agent')]) assert.ok(value.startsWith(`${home}${path.sep}`));
});

test('Pi resolves its live models and descriptors from the Host selectable catalog', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-pi-models');
  const deps = graph.pi.deps;
  const models = deps.resolvePiRuntimeModels();
  assert.deepEqual(models, graph.pi.capabilities.availableModels);
  const sample = models.find(model => model.providerId && model.providerId !== 'xd') ?? models[0];
  if (sample) {
    assert.ok(deps.resolvePiRuntimeModelDescriptor(sample.providerId, sample.id), 'a listed model has a descriptor');
  }
});

test('Pi learns cache compatibility in the profile file the desktop uses and reads it back', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'engine-deps-pi-compat');
  const profile = graphProfiles.get(graph);
  const deps = graph.pi.deps;
  const file = path.join(profile, 'pi-native-compat-overrides.json');
  assert.equal(deps.resolvePiNativeCompatStorePath(), file);
  assert.equal(deps.resolvePiNativeCompatStorePath(null), file);
  assert.equal(deps.resolvePiNativeCompatStorePath('other-device'), '$HOME/.xdt-server/v1/pi-agent-home/pi-native-compat-overrides.json');
  const routeKey = 'a'.repeat(64);
  const now = Date.now();
  const write = routes => fs.writeFileSync(file, JSON.stringify({ routes }));
  write({
    [JSON.stringify(['openai', 'gpt-x', routeKey])]: { supportsLongCacheRetention: false, learnedAt: now - 1000, expiresAt: now + 86_400_000, evidence: 'explicit' },
    [JSON.stringify(['openai', 'gpt-old', routeKey])]: { supportsLongCacheRetention: false, learnedAt: now - 3 * 86_400_000, expiresAt: now - 1000, evidence: 'opaque' },
  });
  assert.deepEqual(deps.resolvePiNativeCompatOverride('openai', 'gpt-x', routeKey), { supportsLongCacheRetention: false });
  assert.equal(deps.resolvePiNativeCompatOverride('openai', 'gpt-old', routeKey), undefined);
  assert.equal(deps.resolvePiNativeCompatOverride('openai', 'gpt-x', 'not-a-digest'), undefined);
  assert.equal(deps.resolvePiNativeCompatOverride('other', 'gpt-x', routeKey), undefined);
  write({});
  assert.equal(deps.resolvePiNativeCompatOverride('openai', 'gpt-x', routeKey), undefined);
});

test('Pi gets the desktop startup hint and extension dialog strings in the system language', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const deps = buildGraph(t, 'engine-deps-pi-strings').pi.deps;
  const desktop = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const file = '~/Documents/$&$1/AGENTS.md';
  const hint = deps.formatPiStartupCloudFileHint(file);
  assert.equal(hint, desktop.t('logic.errors.piStartupCloudFile').split('{{path}}').join(file));
  assert.ok(hint.includes(file) && !hint.includes('{{path}}'), 'the path is inserted literally');
  const strings = deps.getPiExtensionUiStrings();
  const key = name => `settings.piPackages.${name}`;
  assert.deepEqual(strings, {
    confirm: desktop.t(key('extensionDialogConfirm')),
    cancel: desktop.t(key('cancel')),
    mutationFailed: desktop.t(key('operationFailed')),
    mutationFailure: {
      'source-unavailable': desktop.t(key('failure.sourceUnavailable')),
      'package-not-found': desktop.t(key('failure.packageNotFound')),
      'version-not-found': desktop.t(key('failure.versionNotFound')),
      'state-unavailable': desktop.t(key('failure.stateUnavailable')),
      'native-command-failed': desktop.t(key('failure.nativeCommandFailed')),
    },
    mutationSuccess: {
      install: desktop.t(key('success.install')),
      installEnabled: desktop.t(key('success.installEnabled')),
      update: desktop.t(key('success.update')),
      remove: desktop.t(key('success.remove')),
    },
  });
  const values = [strings.confirm, strings.cancel, strings.mutationFailed, ...Object.values(strings.mutationFailure), ...Object.values(strings.mutationSuccess)];
  for (const value of values) assert.ok(value.trim() && !value.startsWith('settings.piPackages.'), value);
});

const binarySkip = process.platform === 'win32' && 'the fake engines are shell scripts';
const PI_A = '0.70.0-11111111-1111-1111-1111-111111111111';
const PI_B = '0.72.0-22222222-2222-2222-2222-222222222222';
function binaryProfile(t) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-harness-binary-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  return profile;
}
function installEngine(profile, kind, directory, version, { verified = true } = {}) {
  const layout = AGENT_BINARY_LAYOUT[kind];
  const binary = path.join(profile, layout.installSubdir, directory, layout.binaryName);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  if (verified) fs.writeFileSync(path.join(profile, layout.installSubdir, directory, '.verified'), '');
  return binary;
}
const selectPi = (profile, value) => fs.writeFileSync(path.join(profile, 'pi', 'selected.json'),
  typeof value === 'string' ? value : JSON.stringify(value));
const piSelection = directory => ({ schema: 1, source: 'official', version: directory.split('-')[0], directory });

test('Pi starts with its selected version, ahead of a higher install and the bundled binary', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  const profile = binaryProfile(t);
  const lower = installEngine(profile, 'pi', PI_A, '0.70.0');
  installEngine(profile, 'pi', PI_B, '0.72.0');
  const bundled = installEngine(profile, 'pi', 'bundled', '0.73.0');
  selectPi(profile, piSelection(PI_A));
  assert.deepEqual(await resolveHarnessBinaryPath('pi', { userDataDir: profile, bundledCandidates: [bundled] }),
    { binaryPath: lower });
});

test('Pi is unavailable with an unusable selection and does not take a higher install', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  const unusable = { binaryPath: null, error: 'pi_selection_invalid' };
  const malformed = binaryProfile(t);
  installEngine(malformed, 'pi', PI_B, '0.72.0');
  selectPi(malformed, '{"schema":1,');
  assert.deepEqual(await resolveHarnessBinaryPath('pi', { userDataDir: malformed, bundledCandidates: [] }), unusable);
  const unverified = binaryProfile(t);
  installEngine(unverified, 'pi', PI_A, '0.70.0', { verified: false });
  installEngine(unverified, 'pi', PI_B, '0.72.0');
  selectPi(unverified, piSelection(PI_A));
  assert.deepEqual(await resolveHarnessBinaryPath('pi', { userDataDir: unverified, bundledCandidates: [] }), unusable);
});

test('with no selection, Pi takes the install that reports the highest version', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  for (const order of [['a-9.9.9', 'b-0.0.1'], ['b-0.0.1', 'a-9.9.9']]) {
    const profile = binaryProfile(t);
    const reported = { 'a-9.9.9': '0.70.0', 'b-0.0.1': '0.72.0' };
    const binaries = Object.fromEntries(order.map(directory => [directory, installEngine(profile, 'pi', directory, reported[directory])]));
    assert.deepEqual(await resolveHarnessBinaryPath('pi', { userDataDir: profile, bundledCandidates: [] }),
      { binaryPath: binaries['b-0.0.1'] }, `created in the order ${order.join(', ')}`);
  }
});

test('Claude Code and Codex take the install that reports the highest version, after the bundled binary', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  for (const kind of ['claude-code', 'codex']) {
    const profile = binaryProfile(t);
    installEngine(profile, kind, 'a-9.9.9', '1.0.0');
    const highest = installEngine(profile, kind, 'b-0.0.1', '2.0.0');
    assert.deepEqual(await resolveHarnessBinaryPath(kind, { userDataDir: profile, bundledCandidates: [] }), { binaryPath: highest }, kind);
    const bundled = installEngine(profile, kind, 'bundled', '0.1.0', { verified: false });
    assert.deepEqual(await resolveHarnessBinaryPath(kind, { userDataDir: profile, bundledCandidates: [bundled] }), { binaryPath: bundled }, kind);
  }
});

test('once the engines are chosen, an invalid Pi selection is not reported ready', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  const profile = binaryProfile(t);
  installEngine(profile, 'pi', PI_B, '0.72.0');
  selectPi(profile, '{"schema":1,');
  const claude = installEngine(profile, 'claude-code', 'a', '2.0.0');
  const unavailable = [];
  const binaries = createHostHarnessBinaries({ userDataDir: () => profile, harnessRoot: () => path.join(profile, 'no-bundled'),
    onUnavailable: (kind, error) => unavailable.push([kind, error]) });
  assert.equal(binaries.isPiSelectionInvalid(), false);
  assert.deepEqual(binaries.status(), { 'claude-code': true, codex: false, pi: true });
  assert.deepEqual(await binaries.readStatus(), { 'claude-code': true, codex: false, pi: true });
  assert.deepEqual(await binaries.resolve(), { 'claude-code': true, codex: false, pi: null });
  assert.equal(binaries.launchPath('claude-code'), claude);
  assert.deepEqual(binaries.status(), { 'claude-code': true, codex: false, pi: false });
  assert.deepEqual(await binaries.readStatus(), { 'claude-code': true, codex: false, pi: false });
  assert.deepEqual(unavailable, [['pi', 'pi_selection_invalid']]);
  assert.equal(binaries.isPiSelectionInvalid(), true);
});

test('readStatus probes harness readiness asynchronously and shares concurrent scans before resolve', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profile = binaryProfile(t);
  installEngine(profile, 'claude-code', '1.0.0', '1.0.0');
  installEngine(profile, 'codex', '1.0.0', '1.0.0', { verified: false });
  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(profile, 'no-bundled'),
    onUnavailable: () => {},
  });
  const syncAccess = t.mock.method(fs, 'accessSync');
  const syncReaddir = t.mock.method(fs, 'readdirSync');
  const asyncReaddir = t.mock.method(fs.promises, 'readdir');
  const [first, second] = await Promise.all([binaries.readStatus(), binaries.readStatus()]);
  assert.deepEqual(first, { 'claude-code': true, codex: false, pi: false });
  assert.deepEqual(second, first);
  assert.equal(syncAccess.mock.callCount(), 0);
  assert.equal(syncReaddir.mock.callCount(), 0);
  assert.equal(asyncReaddir.mock.callCount(), 3);
  installEngine(profile, 'pi', PI_A, '0.70.0');
  assert.deepEqual(await binaries.readStatus(), { 'claude-code': true, codex: false, pi: true });
});

test('readStatus re-reads against the latest selection when resolve finishes mid-scan', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  const profile = binaryProfile(t);
  installEngine(profile, 'claude-code', '1.0.0', '1.0.0');
  installEngine(profile, 'pi', PI_B, '0.72.0');
  selectPi(profile, '{"schema":1,');
  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(profile, 'no-bundled'),
    onUnavailable: () => {},
  });

  const piInstallRoot = path.join(profile, AGENT_BINARY_LAYOUT.pi.installSubdir);
  const origReaddir = fs.promises.readdir;
  let paused = false;
  let markPaused;
  let releaseReaddir;
  const enteredPause = new Promise(resolve => { markPaused = resolve; });
  const gate = new Promise(resolve => { releaseReaddir = resolve; });
  const readdirMock = t.mock.method(fs.promises, 'readdir', async (target, options) => {
    if (!paused && path.resolve(String(target)) === path.resolve(piInstallRoot)) {
      paused = true;
      markPaused();
      await gate;
    }
    return origReaddir.call(fs.promises, target, options);
  });

  const pendingRead = binaries.readStatus();
  await enteredPause;
  await binaries.resolve();
  releaseReaddir();
  readdirMock.mock.restore();
  assert.deepEqual(await pendingRead, { 'claude-code': true, codex: false, pi: false });

  const claudePath = binaries.launchPath('claude-code');
  assert.ok(claudePath);
  assert.equal(binaries.selectedPath('claude-code'), null);
  const origAccess = fs.promises.access;
  let accessPaused = false;
  let markAccessPaused;
  let releaseAccess;
  const enteredAccessPause = new Promise(resolve => { markAccessPaused = resolve; });
  const accessGate = new Promise(resolve => { releaseAccess = resolve; });
  const accessMock = t.mock.method(fs.promises, 'access', async (target, mode) => {
    if (!accessPaused && path.resolve(String(target)) === path.resolve(claudePath)) {
      accessPaused = true;
      markAccessPaused();
      await accessGate;
    }
    return origAccess.call(fs.promises, target, mode);
  });

  const pendingChosenRead = binaries.readStatus();
  await enteredAccessPause;
  fs.rmSync(path.join(profile, AGENT_BINARY_LAYOUT['claude-code'].installSubdir), { recursive: true, force: true });
  await binaries.resolve();
  releaseAccess();
  accessMock.mock.restore();
  assert.deepEqual(await pendingChosenRead, { 'claude-code': false, codex: false, pi: false });
});

test('Host resolves managed-engine-root.json for claude-code/codex while keeping pi in userDataDir and failing closed without marker', { timeout: TEST_TIMEOUT_MS, skip: binarySkip }, async t => {
  const profile = binaryProfile(t);
  const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-custom-engine-root-'));
  t.after(() => fs.rmSync(customRoot, { recursive: true, force: true }));

  fs.writeFileSync(path.join(customRoot, '.cindy-managed-engines'), '');
  fs.writeFileSync(path.join(profile, 'managed-engine-root.json'), JSON.stringify({ root: customRoot }));
  const customClaude = installEngine(customRoot, 'claude-code', '2.1.0', '2.1.0');
  const customCodex = installEngine(customRoot, 'codex', '0.180.0', '0.180.0');
  const profilePi = installEngine(profile, 'pi', PI_A, '0.70.0');
  const profileClaude = installEngine(profile, 'claude-code', '1.0.0', '1.0.0');

  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(profile, 'no-bundled'),
    onUnavailable: () => {},
  });
  const syncReadFile = t.mock.method(fs, 'readFileSync');
  const syncLstat = t.mock.method(fs, 'lstatSync');
  const syncStat = t.mock.method(fs, 'statSync');
  assert.deepEqual(await binaries.readStatus(), { 'claude-code': true, codex: true, pi: true });
  assert.equal(syncReadFile.mock.callCount(), 0);
  assert.equal(syncLstat.mock.callCount(), 0);
  assert.equal(syncStat.mock.callCount(), 0);
  syncReadFile.mock.restore();
  syncLstat.mock.restore();
  syncStat.mock.restore();

  assert.deepEqual(binaries.status(), { 'claude-code': true, codex: true, pi: true });
  assert.deepEqual(await binaries.resolve(), { 'claude-code': true, codex: true, pi: profilePi });
  assert.equal(binaries.launchPath('claude-code'), customClaude);
  assert.equal(binaries.launchPath('codex'), customCodex);

  fs.rmSync(path.join(customRoot, '.cindy-managed-engines'));
  assert.deepEqual(binaries.status(), { 'claude-code': false, codex: false, pi: true });
  assert.deepEqual(await binaries.readStatus(), { 'claude-code': false, codex: false, pi: true });
  assert.throws(() => binaries.launchPath('claude-code'), /custom engine directory/);
  assert.throws(() => binaries.launchPath('codex'), /custom engine directory/);

  fs.writeFileSync(path.join(customRoot, '.cindy-managed-engines'), '');
  const bundledRoot = path.join(profile, 'with-bundled');
  const bundledClaude = path.join(bundledRoot, 'claude-code-bin', `${process.platform}-${process.arch}`, AGENT_BINARY_LAYOUT['claude-code'].binaryName);
  fs.mkdirSync(path.dirname(bundledClaude), { recursive: true });
  fs.writeFileSync(bundledClaude, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  const mixed = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => bundledRoot,
    onUnavailable: () => {},
  });
  assert.deepEqual(await mixed.resolve(), { 'claude-code': true, codex: true, pi: profilePi });
  assert.equal(mixed.launchPath('claude-code'), bundledClaude);
  assert.equal(mixed.launchPath('codex'), customCodex);
  fs.rmSync(path.join(customRoot, '.cindy-managed-engines'));
  assert.deepEqual(mixed.status(), { 'claude-code': true, codex: false, pi: true });
  assert.deepEqual(await mixed.readStatus(), { 'claude-code': true, codex: false, pi: true });
  assert.equal(mixed.launchPath('claude-code'), bundledClaude);
  assert.throws(() => mixed.launchPath('codex'), /custom engine directory/);

  const broken = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(profile, 'no-bundled'),
    onUnavailable: () => {},
  });
  assert.deepEqual(broken.status(), { 'claude-code': false, codex: false, pi: true });
  assert.deepEqual(await broken.readStatus(), { 'claude-code': false, codex: false, pi: true });
  assert.deepEqual(await broken.resolve(), { 'claude-code': false, codex: false, pi: profilePi });

  fs.mkdirSync(path.join(customRoot, '.cindy-managed-engines'));
  assert.deepEqual(await broken.resolve(), { 'claude-code': false, codex: false, pi: profilePi });
  fs.rmdirSync(path.join(customRoot, '.cindy-managed-engines'));

  fs.writeFileSync(path.join(customRoot, '.cindy-managed-engines'), '');
  fs.writeFileSync(path.join(customRoot, 'agent-runtime'), 'not-a-directory');
  assert.deepEqual(await broken.resolve(), { 'claude-code': false, codex: false, pi: profilePi });
  fs.rmSync(path.join(customRoot, 'agent-runtime'));

  fs.writeFileSync(path.join(profile, 'managed-engine-root.json'), '{invalid-json');
  assert.deepEqual(await broken.resolve(), { 'claude-code': true, codex: false, pi: profilePi });
  assert.equal(broken.launchPath('claude-code'), profileClaude);
});

test('Host honors Windows local-claude-code.json and local-codex.json and fails closed on invalid or changed binary', { timeout: TEST_TIMEOUT_MS }, async t => {
  const profile = binaryProfile(t);
  const fakeExe = path.join(profile, 'fixture-bin');
  fs.writeFileSync(fakeExe, 'original-exe', { mode: 0o755 });
  const winClaude = 'D:\\Tools\\claude.exe';
  const winCodex = 'E:\\Tools\\codex.exe';
  const origStatSync = fs.statSync;
  const origAccessSync = fs.accessSync;
  const origStatAsync = fs.promises.stat;
  const origAccessAsync = fs.promises.access;
  const mapTarget = target => (String(target) === winClaude || String(target) === winCodex ? fakeExe : target);
  t.mock.method(fs, 'statSync', (target, opts) => origStatSync.call(fs, mapTarget(target), opts));
  t.mock.method(fs, 'accessSync', (target, mode) => origAccessSync.call(fs, mapTarget(target), mode));
  t.mock.method(fs.promises, 'stat', (target, opts) => origStatAsync.call(fs.promises, mapTarget(target), opts));
  t.mock.method(fs.promises, 'access', (target, mode) => origAccessAsync.call(fs.promises, mapTarget(target), mode));

  const fileStat = origStatSync.call(fs, fakeExe, { bigint: true });
  const identity = [fileStat.dev, fileStat.ino, fileStat.size, fileStat.mtimeNs, fileStat.ctimeNs].join(':');
  fs.writeFileSync(
    path.join(profile, 'local-claude-code.json'),
    JSON.stringify({ binary: winClaude, identity, version: '99.0.0 (Claude Code)' }),
  );
  fs.writeFileSync(
    path.join(profile, 'local-codex.json'),
    JSON.stringify({ binary: winCodex, identity, version: 'codex-cli 99.0.0' }),
  );

  const bundled = path.join(profile, 'bundled-claude');
  fs.writeFileSync(bundled, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  const winBinaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(profile, 'no-bundled'),
    onUnavailable: () => {},
    platform: 'win32',
  });
  assert.deepEqual(winBinaries.status(), { 'claude-code': true, codex: true, pi: false });
  assert.deepEqual(await winBinaries.readStatus(), { 'claude-code': true, codex: true, pi: false });
  assert.deepEqual(await winBinaries.resolve(), { 'claude-code': true, codex: true, pi: null });
  assert.equal(winBinaries.launchPath('claude-code'), winClaude);
  assert.equal(winBinaries.launchPath('codex'), winCodex);

  const altExe = path.join(profile, 'fixture-bin-alt');
  fs.writeFileSync(altExe, 'other-exe', { mode: 0o755 });
  const winAlt = 'F:\\Tools\\claude-alt.exe';
  const mapTargetWithAlt = target => (
    String(target) === winClaude || String(target) === winCodex ? fakeExe
      : String(target) === winAlt ? altExe
        : target
  );
  t.mock.method(fs, 'statSync', (target, opts) => origStatSync.call(fs, mapTargetWithAlt(target), opts));
  t.mock.method(fs, 'accessSync', (target, mode) => origAccessSync.call(fs, mapTargetWithAlt(target), mode));
  t.mock.method(fs.promises, 'stat', (target, opts) => origStatAsync.call(fs.promises, mapTargetWithAlt(target), opts));
  t.mock.method(fs.promises, 'access', (target, mode) => origAccessAsync.call(fs.promises, mapTargetWithAlt(target), mode));
  const altStat = origStatSync.call(fs, altExe, { bigint: true });
  const altIdentity = [altStat.dev, altStat.ino, altStat.size, altStat.mtimeNs, altStat.ctimeNs].join(':');
  fs.writeFileSync(
    path.join(profile, 'local-claude-code.json'),
    JSON.stringify({ binary: winAlt, identity: altIdentity, version: '99.0.0 (Claude Code)' }),
  );
  assert.deepEqual(winBinaries.status(), { 'claude-code': false, codex: true, pi: false });
  assert.deepEqual(await winBinaries.readStatus(), { 'claude-code': false, codex: true, pi: false });
  assert.throws(() => winBinaries.launchPath('claude-code'), /local executable changed/);
  fs.writeFileSync(
    path.join(profile, 'local-claude-code.json'),
    JSON.stringify({ binary: winClaude, identity, version: '99.0.0 (Claude Code)' }),
  );

  assert.deepEqual(
    await resolveHarnessBinaryPath('claude-code', { userDataDir: profile, bundledCandidates: [bundled], platform: 'win32' }),
    { binaryPath: winClaude },
  );
  assert.deepEqual(
    await resolveHarnessBinaryPath('claude-code', { userDataDir: profile, bundledCandidates: [bundled], platform: 'darwin' }),
    { binaryPath: bundled },
  );

  for (const bad of [
    '{broken-json',
    JSON.stringify({ binary: winClaude, identity, version: '99.0.0-rc.1 (Claude Code)' }),
    JSON.stringify({ binary: winClaude, identity, version: '0.0.1 (Claude Code)' }),
    JSON.stringify({ binary: 'D:\\Tools\\claude.exe:stream', identity, version: '99.0.0 (Claude Code)' }),
  ]) {
    fs.writeFileSync(path.join(profile, 'local-claude-code.json'), bad);
    assert.deepEqual(
      await resolveHarnessBinaryPath('claude-code', { userDataDir: profile, bundledCandidates: [bundled], platform: 'win32' }),
      { binaryPath: null },
    );
  }

  fs.writeFileSync(
    path.join(profile, 'local-claude-code.json'),
    JSON.stringify({ binary: winClaude, identity, version: '99.0.0 (Claude Code)' }),
  );
  fs.appendFileSync(fakeExe, '-tampered');
  assert.deepEqual(winBinaries.status(), { 'claude-code': false, codex: false, pi: false });
  assert.deepEqual(await winBinaries.readStatus(), { 'claude-code': false, codex: false, pi: false });
  assert.throws(() => winBinaries.launchPath('claude-code'), /local executable changed/);
  assert.throws(() => winBinaries.launchPath('codex'), /local executable changed/);
  const readWinVersion = createHostHarnessVersionReader({
    binaries: winBinaries,
    isRuntimeReady: () => true,
    profileDir: profile,
    manifestBaseUrl: () => undefined,
  });
  for (const kind of ['claude-code', 'codex']) {
    const res = await readWinVersion(kind, false, new AbortController().signal);
    assert.equal(res.binaryPath, null);
    assert.equal(res.version, null);
    assert.equal(res.error, 'binary_not_ready');
  }
  assert.deepEqual(
    await resolveHarnessBinaryPath('claude-code', { userDataDir: profile, bundledCandidates: [bundled], platform: 'win32' }),
    { binaryPath: null },
  );
});

test('harness version probe re-validates claude-code/codex via launchPath without executing swapped binary while keeping pi on selectedPath', {
  skip: process.platform === 'win32' ? 'Fixture uses POSIX executable scripts' : false,
  timeout: 20_000,
}, async context => {
  const t = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-version-launchpath-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const customRoot = path.join(root, 'custom-engine-root');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(customRoot, { recursive: true });
  fs.writeFileSync(path.join(customRoot, '.cindy-managed-engines'), '');
  fs.writeFileSync(path.join(profile, 'managed-engine-root.json'), JSON.stringify({ root: customRoot }));

  const executedMarker = path.join(root, 'codex-executed');
  const codexLayout = AGENT_BINARY_LAYOUT.codex;
  const codexDir = path.join(customRoot, codexLayout.installSubdir, '2.1.0');
  const codexBin = path.join(codexDir, codexLayout.binaryName);
  fs.mkdirSync(path.dirname(codexBin), { recursive: true });
  fs.writeFileSync(path.join(codexDir, '.verified'), '');
  fs.writeFileSync(
    codexBin,
    `#!/bin/sh\nprintf ran >> "${executedMarker}"\nprintf 'codex-cli 2.1.0\\n'\n`,
    { mode: 0o700 },
  );

  const piLayout = AGENT_BINARY_LAYOUT.pi;
  const piDir = path.join(profile, piLayout.installSubdir, '3.4.0');
  const piBin = path.join(piDir, piLayout.binaryName);
  fs.mkdirSync(path.dirname(piBin), { recursive: true });
  fs.writeFileSync(path.join(piDir, '.verified'), '');
  fs.writeFileSync(piBin, "#!/bin/sh\nprintf '3.4.0\\n'\n", { mode: 0o700 });

  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(root, 'no-bundled'),
    onUnavailable: assert.fail,
  });
  await binaries.resolve();

  const readVersion = createHostHarnessVersionReader({
    binaries,
    isRuntimeReady: () => true,
    profileDir: profile,
    manifestBaseUrl: () => undefined,
  });

  const before = await readVersion('codex', false, new AbortController().signal);
  assert.equal(before.binaryPath, codexBin);
  assert.equal(before.version, 'codex-cli 2.1.0');
  assert.equal(before.error, undefined);
  assert.equal(fs.existsSync(executedMarker), true);

  fs.unlinkSync(executedMarker);
  fs.unlinkSync(path.join(customRoot, '.cindy-managed-engines'));

  const after = await readVersion('codex', false, new AbortController().signal);
  assert.equal(after.binaryPath, null);
  assert.equal(after.version, null);
  assert.equal(after.error, 'binary_not_ready');
  assert.equal(fs.existsSync(executedMarker), false);

  const piAfter = await readVersion('pi', false, new AbortController().signal);
  assert.equal(piAfter.binaryPath, piBin);
  assert.equal(piAfter.version, '3.4.0');
  assert.equal(piAfter.error, undefined);
});
