import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';

import { DeviceLinkClient, PLUGIN_ENGINES_CHANGED_CHANNEL, PROTOCOL_VERSION, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostAgentGraph } from '../agent/runtime.ts';
import { createHostMcpRuntime } from '../agent/mcp-runtime.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createHostService } from '../service.mjs';
import { createHostNodeRuntimeBroker, createNodePluginProcessFactory } from './node-process.ts';
import { createHostPluginEngines } from './plugin-engines.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createGhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.ts';
import {
  cleanupPluginProcessCwd,
  resolvePluginProcessCwd,
} from '../../../desktop/src/main/cindy-brain/nodeRuntimeProcessAdapter.ts';
import { obtainGhostInstallConsent } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.ts';
import { createGhostPageHandler } from '../../../desktop/src/main/cindy-brain/runtime/ghostPageHandler.ts';
import { handleGhostHarnessesRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostHarnessesEndpoint.ts';
import {
  configurePluginHarnessRegistry,
  getPluginHarnessRegistry,
  reconcilePluginHarnesses,
} from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { setRemoteBotSessionLookup } from '../../../desktop/src/main/device-link/remoteBotSessionBoundary.ts';
import { createAcpProcessTransport } from '../../../desktop/src/main/maker-host/acp-transport.ts';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.ts';
import { computeToolchainThreadCapEnv } from '../../../desktop/src/main/maker-host/toolchain-thread-cap.ts';
import { admitPluginEngineSession } from '../../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.ts';
import { pluginEngineModelsOf, pluginEngineSettingsOf } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.ts';
import { newPluginEngineAccountId, pluginEngineAccountRoot } from '../../../desktop/src/main/plugin-engine-accounts/paths.ts';
import {
  resetPluginEngineAccountsRuntimeForTests,
  runPluginEngineAccountCommand,
} from '../../../desktop/src/main/plugin-engine-accounts/runtime.ts';
import { updatePluginEnginePool } from '../../../desktop/src/main/plugin-engine-accounts/store.ts';
import { setCindySkillEnabled } from '../../../desktop/src/main/skillhub/activationPreferences.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { validateGhostManifest } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { PLUGIN_ENGINES_INVOKE, PLUGIN_ENGINES_PUSH } from '../../../desktop/src/shared/pluginEngines.ts';

const TEST_TIMEOUT_MS = 120_000;

function fixtureHarnessRoot(profile) {
  const root = path.join(profile, 'harnesses');
  const dir = path.join(root, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  return root;
}

function makeHarnessGhost(dir, extra = {}) {
  const parsed = validateGhostManifest({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'demo-acp',
    name: 'Demo ACP Plugin',
    version: '1.0.0',
    entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
    harnesses: [{ id: 'engine', name: 'Demo Engine', protocol: 'acp', entry: 'acp.js' }],
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return {
    manifest: parsed.manifest,
    dir,
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    approvedHarnesses: ['engine'],
    approvedNode: true,
    ...extra,
  };
}

function createMemoryRelay() {
  const sockets = new Map();
  const platforms = new Map();
  const onlineWaiters = new Map();
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (socket, request) => {
    const match = /^Bearer synthetic-(host|desktop)$/.exec(request.headers.authorization ?? '');
    if (!match) { socket.close(1008); return; }
    const id = match[1];
    sockets.set(id, socket);
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        platforms.set(id, frame.payload.platform);
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-user',
            capabilities: [],
          },
        }));
        for (const [peer, target] of sockets) {
          for (const [deviceId, platform] of platforms) {
            if (peer !== deviceId && target.readyState === WebSocket.OPEN) {
              target.send(JSON.stringify({
                v: PROTOCOL_VERSION,
                kind: 'presence-changed',
                payload: { deviceId, platform, online: true, remoteControlEnabled: true },
              }));
            }
          }
        }
        onlineWaiters.get(id)?.forEach((resolve) => resolve());
        onlineWaiters.delete(id);
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
    socket.once('close', () => {
      if (sockets.get(id) === socket) sockets.delete(id);
    });
  });
  return {
    async url() {
      if (!wss.address()) await once(wss, 'listening');
      return `ws://127.0.0.1:${wss.address().port}`;
    },
    waitOnline(id) {
      if (platforms.has(id)) return Promise.resolve();
      return new Promise((resolve) => {
        const list = onlineWaiters.get(id) ?? [];
        list.push(resolve);
        onlineWaiters.set(id, list);
      });
    },
    async close() {
      for (const socket of wss.clients) socket.terminate();
      await new Promise((resolve) => wss.close(() => resolve()));
    },
  };
}

test('Host /harnesses endpoint, plugin harness registry, and raw-stdio spawnHarness work end-to-end', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-harnesses-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-harnesses' });
  configureAppDataDir(path.join(profile, 'app-data'));
  const previousForks = process.env.VITEST_MAX_FORKS;
  process.env.VITEST_MAX_FORKS = '12';
  t.after(() => {
    if (previousForks === undefined) delete process.env.VITEST_MAX_FORKS;
    else process.env.VITEST_MAX_FORKS = previousForks;
  });

  const pluginDir = path.join(profile, 'plugin-demo-acp');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'main.js'), '// logic');
  fs.writeFileSync(path.join(pluginDir, 'worker.js'), '// worker');
  fs.writeFileSync(path.join(pluginDir, 'acp.js'), `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        process.stdout.write(JSON.stringify({ id: msg.id, args: process.argv.slice(2), echo: msg.method, cap: process.env.VITEST_MAX_FORKS ?? null }) + '\\n');
      }
    });
  `);

  const ghost = makeHarnessGhost(pluginDir);
  const ghostKey = installedGhostStoragePart(ghost);
  const harnessKey = `${ghostKey}:engine`;
  const harnessesStore = createGhostKvStore({ getRootDir: () => path.join(profile, 'ghost-published-harnesses') });

  const broker = createHostNodeRuntimeBroker(path.join(pluginDir, 'worker.js'), {
    getGhost: (id) => (id === ghostKey ? ghost : null),
    ownerScope: { capture: () => 'owner-harnesses', isCurrent: (v) => v === 'owner-harnesses', isStable: (v) => v === 'owner-harnesses' },
    readSecret: () => null,
    secretSaved: () => false,
    sendToGhost: () => {},
    resolveLocalHarnessExtraEnv: (baseEnv = process.env) =>
      computeToolchainThreadCapEnv({ capToolchainThreads: true, processPriority: 'low' }, baseEnv, 6),
    log: { info() {}, warn() {}, error() {} },
  });
  t.after(() => broker.destroyAll());

  configurePluginHarnessRegistry({
    listGhosts: () => [ghost],
    isAvailable: (id) => id === ghostKey,
    readAvailability: (id) => harnessesStore.read(id),
    uiLocale: () => 'en',
    spawn: (id, hId, opts) => broker.spawnHarness(id, hId, opts),
  });
  reconcilePluginHarnesses([ghost]);
  t.after(() => reconcilePluginHarnesses([]));

  const pageHandler = createGhostPageHandler({
    ghost,
    origin: 'https://demo.cindy-ghost.invalid',
    isCurrent: () => true,
    ghostHarnessesHandler: (input) => handleGhostHarnessesRequest({
      ...input,
      declared: () => ghost.manifest.harnesses,
      store: harnessesStore,
      onChanged: () => reconcilePluginHarnesses([ghost]),
    }),
    log: { info() {}, warn() {}, error() {} },
  });

  const putRes = await pageHandler(new Request('https://demo.cindy-ghost.invalid/harnesses', {
    method: 'PUT',
    body: JSON.stringify({
      harnesses: [{
        id: 'engine',
        available: true,
        version: '1.2.3',
        remoteWorkspace: true,
        models: [{ id: 'demo-pro', name: 'Demo Pro', efforts: ['low', 'high'], defaultEffort: 'high' }],
      }],
    }),
  }));
  assert.equal(putRes.status, 200);
  const getRes = await pageHandler(new Request('https://demo.cindy-ghost.invalid/harnesses', { method: 'GET' }));
  assert.equal(getRes.status, 200);
  assert.equal((await getRes.json()).harnesses[0].version, '1.2.3');

  const listed = getPluginHarnessRegistry().list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].key, harnessKey);
  assert.equal(listed[0].availability.state, 'available');
  assert.equal(listed[0].remoteWorkspace, true);

  const proc = await getPluginHarnessRegistry().spawn(harnessKey, { remoteWorkspace: true });
  const transport = createAcpProcessTransport(proc, { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
  const received = [];
  const gotLine = new Promise(resolve => {
    transport.onLine((line) => {
      received.push(JSON.parse(line));
      resolve();
    });
  });
  transport.write(JSON.stringify({ id: 1, method: 'initialize' }));
  await gotLine;
  assert.deepEqual(received, [{ id: 1, args: ['--cindy-remote-workspace'], echo: 'initialize', cap: null }]);
  await transport.close();

  const localProc = await getPluginHarnessRegistry().spawn(harnessKey);
  const localTransport = createAcpProcessTransport(localProc, { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
  const localReceived = [];
  const gotLocalLine = new Promise(resolve => {
    localTransport.onLine((line) => {
      localReceived.push(JSON.parse(line));
      resolve();
    });
  });
  localTransport.write(JSON.stringify({ id: 2, method: 'initialize' }));
  await gotLocalLine;
  assert.deepEqual(localReceived, [{ id: 2, args: [], echo: 'initialize', cap: '3' }]);
  await localTransport.close();
});

test('createHostAgentGraph registers AcpAgent with Skills/roster/MCP bridge and cleans up on dispose', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-acp-graph-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-acp-graph' });
  configureAppDataDir(path.join(profile, 'app-data'));

  let listedGhosts = [];
  configurePluginHarnessRegistry({
    listGhosts: () => listedGhosts,
    isAvailable: () => true,
    readAvailability: () => ({}),
    uiLocale: () => 'en',
    spawn: async () => { throw new Error('unused'); },
  });
  reconcilePluginHarnesses([]);
  t.after(() => {
    listedGhosts = [];
    reconcilePluginHarnesses([]);
  });

  const keptSkill = path.join(profile, 'skills', 'kept-skill', 'SKILL.md');
  const disabledSkill = path.join(profile, 'skills', 'off-skill', 'SKILL.md');
  for (const file of [keptSkill, disabledSkill]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '---\nname: test\n---\n');
  }
  await setCindySkillEnabled(disabledSkill, false);

  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const rosterPrompt = ({ workingDir }) => `host-roster:${workingDir}`;
  const graph = createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    appVersion: '0.9.9-test',
    gateway: null,
    mcpRuntime: mcp,
    mcpProviders: [],
    storage: {},
    getGhostRosterPrompt: rosterPrompt,
    getManagedSkills: async () => [
      { name: 'cindy:kept', description: 'kept', path: keptSkill },
      { name: 'cindy:off', description: 'off', path: disabledSkill },
    ],
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [],
      readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false },
    },
  });
  t.after(() => {
    graph.disposePluginEngines();
    graph.piPackages.close();
  });

  assert.equal(graph.hasEngine('acp'), false);
  assert.deepEqual(graph.maker.listAvailableAgents(), []);

  listedGhosts = [makeHarnessGhost(profile)];
  reconcilePluginHarnesses(listedGhosts);
  assert.equal(graph.hasEngine('acp'), true);
  assert.deepEqual(graph.maker.listAvailableAgents(), []);

  const skillsRes = await graph.maker.listAgentSkills('acp', { workingDir: profile });
  const names = skillsRes.skills.map(s => s.name);
  assert.ok(names.includes('cindy:kept'), `expected cindy:kept in ${JSON.stringify(names)}`);
  assert.ok(!names.includes('cindy:off'), `disabled skill must be filtered out: ${JSON.stringify(names)}`);

  const graph2 = createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    gateway: null,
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
  listedGhosts = [];
  reconcilePluginHarnesses([]);
  graph2.disposePluginEngines();
  t.after(() => graph2.piPackages.close());
  const graph3 = createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    gateway: null,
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
  graph3.disposePluginEngines();
  t.after(() => graph3.piPackages.close());
  listedGhosts = [makeHarnessGhost(profile)];
  reconcilePluginHarnesses(listedGhosts);
  assert.equal(graph3.hasEngine('acp'), false, 'disposed graph must not register ACP on later reconcile');
});

test('Host PLUGIN_ENGINES_INVOKE, admission, Device Link projection, and remote-agent host pluginEngines work', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-plugin-ipc-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-plugin-ipc' });
  configureAppDataDir(path.join(profile, 'app-data'));

  const ghost = makeHarnessGhost(profile);
  const ghostKey = installedGhostStoragePart(ghost);
  const engineKey = `${ghostKey}:engine`;
  const providerId = `acp-plugin:${engineKey}`;
  let refreshCount = 0;
  let usageCount = 0;

  configurePluginHarnessRegistry({
    listGhosts: () => [ghost],
    isAvailable: () => true,
    readAvailability: () => ({
      harnesses: [{
        id: 'engine',
        available: true,
        version: '2.0.0',
        remoteWorkspace: true,
        reportsUsage: true,
        models: [
          { id: 'demo-pro', name: 'Demo Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
          { id: 'demo-mini', name: 'Demo Mini' },
        ],
      }],
    }),
    uiLocale: () => 'en',
    spawn: async () => { throw new Error('unused'); },
    requestRefresh: () => { refreshCount += 1; return true; },
    readUsage: async () => { usageCount += 1; return { updatedAt: 100, balances: [{ currency: 'USD', amount: '5.00' }] }; },
  });
  reconcilePluginHarnesses([ghost]);
  t.after(() => reconcilePluginHarnesses([]));

  const pushed = [];
  const availabilityPolicy = createAvailabilityPolicy(async () => {});
  const pluginEngines = createHostPluginEngines({
    availabilityPolicy,
    publish: (channel, payload, ownerStamp) => pushed.push({ channel, payload, ownerStamp }),
  });
  t.after(() => pluginEngines.dispose());

  await pluginEngines.setPrefs({ key: engineKey, name: 'Host DeepSeek', models: { ids: ['demo-mini'], disabled: true } });
  await pluginEngines.setRemoteUse({ key: engineKey, enabled: true });
  const enginePushes = pushed.filter(p => p.channel === PLUGIN_ENGINES_PUSH.CHANGED);
  assert.ok(enginePushes.length > 0);
  for (const push of enginePushes) assert.deepEqual(push.ownerStamp, getActiveDataOwnerPushStamp());
  assert.ok(pushed.some(p => p.channel === PLUGIN_ENGINES_CHANGED_CHANNEL && JSON.stringify(p.payload) === '{}'));

  const localList = pluginEngines.list();
  assert.equal(localList.length, 1);
  assert.equal(localList[0].name, 'Host DeepSeek');
  assert.equal(localList[0].declaredName, 'Demo Engine');
  assert.deepEqual(localList[0].models.map(m => m.id), ['demo-pro']);
  assert.deepEqual(localList[0].disabledModels?.map(m => m.id), ['demo-mini']);
  assert.equal(localList[0].remoteUse.enabled, true);

  const admitted = admitPluginEngineSession(
    { agentKind: 'acp', providerId, model: 'demo-pro', effort: 'low' },
    getPluginHarnessRegistry().list(),
    pluginEngineModelsOf,
    pluginEngineSettingsOf,
  );
  assert.equal(admitted.model, 'demo-pro');
  assert.equal(admitted.effort, 'low');
  assert.throws(() => admitPluginEngineSession(
    { agentKind: 'acp', providerId, model: 'demo-mini' },
    getPluginHarnessRegistry().list(),
    pluginEngineModelsOf,
    pluginEngineSettingsOf,
  ), /已.*关闭/);

  const service = createHostService({ pluginEngines });
  const relay = createMemoryRelay();
  t.after(() => relay.close());
  const wsUrl = await relay.url();

  const hostedStarts = [];
  let resolveHostedStart;
  let hostedStarted;
  const hostLink = createHostDeviceLink({
    profileDir: profile,
    worktree: {},
    version: '0.9.9-test',
    getWsUrl: () => wsUrl,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: (pathname, body, context) => service(pathname, body, context),
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({}),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    subscribe: () => () => {},
    availabilityPolicy,
    disableShareAvailability: async () => {},
    remoteAgentPluginEngines: {
      checkHostedReserve: async () => 'ok',
      getMaker: () => ({
        startHostedAgentSession: async (kind, opts) => {
          hostedStarts.push({ kind, opts });
          resolveHostedStart();
          return {
            id: 'hosted-acp-1',
            agentKind: kind,
            model: opts.model,
            getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
            send: async () => {},
            abort: async () => {},
            close: async () => {},
            async *events() {},
          };
        },
      }),
      isOffered: (pid, model) =>
        !pluginEngines.remoteUse.isPluginEngineModelTurnedOff(pid, model)
        && pluginEngines.remoteUse.isPluginEngineOfferedRemotely(pid)
        && (model === undefined || pluginEngines.remoteModelAccess.allows(pid, model)),
      onAccessChanged: (listener) => pluginEngines.onAccessChanged(listener),
    },
  });
  t.after(async () => {
    setRemoteBotSessionLookup(null);
    await hostLink.stop();
    commitVolatileAppSession('signed-out', null, true);
  });
  setRemoteBotSessionLookup(async () => 'ordinary');
  await hostLink.setEnabled(true);

  const controller = new DeviceLinkClient({
    getWsUrl: () => wsUrl,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({
      deviceName: 'Controller',
      platform: 'darwin',
      appVersion: '0.9.9',
      remoteControlEnabled: false,
    }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  t.after(() => controller.stop());
  const controllerReady = new Promise((resolve) => {
    const off = controller.onStatusChange((status) => {
      if (status === 'online') { off(); resolve(); }
    });
  });
  controller.start();
  await Promise.all([relay.waitOnline('host'), relay.waitOnline('desktop'), controllerReady]);

  const hostDeviceId = 'host';
  await controller.openLink(hostDeviceId, { controllerName: 'Controller', protocolVersion: PROTOCOL_VERSION, appVersion: '0.9.9' });

  const listReply = await controller.invoke(hostDeviceId, { channel: PLUGIN_ENGINES_INVOKE.LIST, args: [] });
  assert.equal(listReply.ok, true, JSON.stringify(listReply));
  assert.equal(listReply.result.length, 1);
  assert.equal(listReply.result[0].name, 'Host DeepSeek');
  assert.equal(listReply.result[0].declaredName, undefined, 'remote view must not expose declaredName');
  assert.equal(listReply.result[0].disabledModels, undefined, 'remote view must not expose disabledModels');
  assert.equal(listReply.result[0].remoteUse.enabled, true);

  const refreshReply = await controller.invoke(hostDeviceId, { channel: PLUGIN_ENGINES_INVOKE.REFRESH, args: [] });
  assert.equal(refreshReply.ok, true, JSON.stringify(refreshReply));
  assert.equal(refreshCount, 1);

  const usageReply = await controller.invoke(hostDeviceId, { channel: PLUGIN_ENGINES_INVOKE.USAGE, args: [engineKey] });
  assert.equal(usageReply.ok, true, JSON.stringify(usageReply));
  assert.equal(usageCount, 1);
  assert.equal(usageReply.result.balances[0].amount, '5.00');

  for (const forbidden of [PLUGIN_ENGINES_INVOKE.SET_PREFS, PLUGIN_ENGINES_INVOKE.SET_REMOTE_USE]) {
    const res = await controller.invoke(hostDeviceId, { channel: forbidden, args: [{ key: engineKey, enabled: false }] });
    assert.equal(res.ok, false, forbidden);
    assert.equal(res.error.code, 'CHANNEL_NOT_ALLOWED', forbidden);
  }

  const capsReply = await controller.invoke(hostDeviceId, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(capsReply.ok, true, JSON.stringify(capsReply));
  assert.equal(capsReply.result.pluginEngines, true);
  assert.equal(capsReply.result.pluginEngineGroupAssigned, true);
  assert.equal(
    capsReply.result.agents.every((a) => a.available === false),
    true,
    `built-in remote agent hosting stays disabled on Node Host: ${JSON.stringify(capsReply.result.agents)}`,
  );

  for (const groupAssigned of [false, true]) {
    const openDenied = await controller.invoke(hostDeviceId, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{
        op: 'open',
        runId: groupAssigned ? '00000000-0000-4000-8000-000000000013' : '00000000-0000-4000-8000-000000000011',
        agentKind: 'acp',
        payload: {
          json: {
            sessionId: groupAssigned ? 'remote-task-group-denied' : 'remote-task-1',
            virtualWorkspace: true,
            ...(groupAssigned ? { groupAssigned: true } : {}),
            options: { model: 'demo-mini', providerId },
            workspace: { workingDir: '/remote/repo', platform: 'darwin', extraDirs: [], writableDirs: [], shell: 'bash', isGitRepo: false },
            projectFiles: [],
            ancestorFiles: [],
            personal: { files: [] },
            mcpServers: [],
          },
        },
      }],
    });
    assert.equal(openDenied.ok, false, 'disabled model must be refused over remote-agent');
    assert.match(openDenied.error?.message ?? '', /REMOTE_AGENT_PROVIDER_NOT_ALLOWED|not allowed|disabled|unavailable/i);

    const allowedRunId = groupAssigned ? '00000000-0000-4000-8000-000000000014' : '00000000-0000-4000-8000-000000000012';
    hostedStarted = new Promise(resolve => { resolveHostedStart = resolve; });
    const openAllowed = await controller.invoke(hostDeviceId, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{
        op: 'open',
        runId: allowedRunId,
        agentKind: 'acp',
        payload: {
          json: {
            sessionId: groupAssigned ? 'remote-task-group-allowed' : 'remote-task-2',
            virtualWorkspace: true,
            ...(groupAssigned ? { groupAssigned: true } : {}),
            options: { model: 'demo-pro', providerId },
            workspace: { workingDir: '/remote/repo', platform: 'darwin', extraDirs: [], writableDirs: [], shell: 'bash', isGitRepo: false },
            projectFiles: [],
            ancestorFiles: [],
            personal: { files: [] },
            mcpServers: [],
          },
        },
      }],
    });
    assert.equal(openAllowed.ok, true, JSON.stringify(openAllowed));
    let prewarmRequestId;
    for (let cursor = 0; !prewarmRequestId;) {
      const polled = await controller.invoke(hostDeviceId, {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'poll', runs: [{ runId: allowedRunId, cursor }], waitMs: 5000 }],
      });
      assert.equal(polled.ok, true, JSON.stringify(polled));
      const run = polled.result.runs[0];
      cursor = run.cursor;
      for (const line of Buffer.from(run.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)) {
        const item = JSON.parse(line);
        if (item.t === 'request' && item.request?.path === '/cindy/mcp-prewarm') prewarmRequestId = item.requestId;
      }
    }
    const prewarmReply = await controller.invoke(hostDeviceId, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'reply', runId: allowedRunId, requestId: prewarmRequestId,
        payload: { json: { type: 'http', status: 404, headers: [] } } }],
    });
    assert.equal(prewarmReply.ok, true, JSON.stringify(prewarmReply));
    await hostedStarted;
    assert.equal(hostedStarts.length, groupAssigned ? 2 : 1);
    assert.equal(hostedStarts.at(-1).kind, 'acp');
    assert.equal(hostedStarts.at(-1).opts.providerId, providerId);
    assert.equal(hostedStarts.at(-1).opts.model, 'demo-pro');
    const pollReply = await controller.invoke(hostDeviceId, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'poll', runs: [{ runId: allowedRunId, cursor: 0 }], waitMs: 5000 }],
    });
    assert.equal(pollReply.ok, true, JSON.stringify(pollReply));
    await controller.invoke(hostDeviceId, {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'close', runId: allowedRunId, mode: 'close', reason: 'controller-closed' }],
    });
  }
});

test('on-demand ACP plugin harnesses can spawn again after disable/re-enable and desktop pause/resume', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ondemand-acp-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const ownerId = 'owner-ondemand-acp';
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(profile, 'app-data'));

  const pluginDir = path.join(profile, 'plugin-ondemand-acp');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'main.js'), '// on-demand logic');
  fs.writeFileSync(path.join(pluginDir, 'worker.js'), '// unused worker');
  fs.writeFileSync(path.join(pluginDir, 'acp.js'), `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        process.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\\n');
      }
    });
  `);

  let ghost = makeHarnessGhost(pluginDir, { namespace: 'local' });
  const ghostKey = installedGhostStoragePart(ghost);
  const harnessKey = `${ghostKey}:engine`;
  let desktopHeld = false;
  const packageSha256 = 'a'.repeat(64);
  const trust = { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false };
  const manager = {
    list: () => [ghost],
    listAsync: async () => [ghost],
    listNotificationCandidatesAsync: async () => [],
    findInstalledInstance: (id) => (id === ghostKey ? ghost : null),
    hasPendingMutationRecovery: () => false,
    startupUninstallRejection: () => null,
    readApprovedInstallReceipt: () => ({ id: ghost.manifest.id, namespace: 'local', packageSha256, trust }),
    update: async () => ({ ghost }),
    setEnabled: async (_relId, next, _token, check) => {
      check?.();
      ghost = { ...ghost, enabled: next };
      return { ghost };
    },
  };

  const secrets = new Map();
  const pluginRuntime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    isProfileHeld: () => desktopHeld,
    credentials: {
      read: (key) => secrets.get(key) ?? null,
      write: (key, value) => { secrets.set(key, value); },
      remove: (key) => { secrets.delete(key); },
    },
    getLoginEmail: () => null,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { uiLocale: 'en' } }),
    getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    publish() {},
    assets: {
      nodeWorker: path.join(profile, 'unused-node-worker.cjs'),
      libraryWorker: path.join(profile, 'unused-library-worker.mjs'),
      bridgeSource: '',
      executablePath: null,
      close: async () => {},
    },
  });
  t.after(() => pluginRuntime.close());
  await pluginRuntime.reconcile();

  const pingHarness = async () => {
    const proc = await getPluginHarnessRegistry().spawn(harnessKey);
    const transport = createAcpProcessTransport(proc, { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    try {
      const reply = new Promise((resolve) => {
        transport.onLine((line) => resolve(JSON.parse(line)));
      });
      transport.write(JSON.stringify({ id: 1, method: 'ping' }));
      return await reply;
    } finally {
      await transport.close();
    }
  };

  assert.deepEqual(await pingHarness(), { id: 1, ok: true });

  const observeStop = async (stop) => {
    const proc = await getPluginHarnessRegistry().spawn(harnessKey);
    const transport = createAcpProcessTransport(proc, { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    try {
      const ready = new Promise(resolve => transport.onLine(resolve));
      transport.write(JSON.stringify({ id: 1, method: 'ping' }));
      await ready;
      const closed = new Promise(resolve => transport.onClose(resolve));
      await stop();
      return await closed;
    } finally {
      await transport.close();
    }
  };
  const inspected = { manifest: ghost.manifest, canonicalManifest: ghost.manifest, packageSha256, trust };
  const consent = await obtainGhostInstallConsent({
    mode: 'prompt', initiator: 'user', origin: 'local-file', force: true,
    prompt: async () => true,
  }, ghost, inspected.manifest, packageSha256);
  assert.equal(consent.mode, 'confirmed');
  const updateClose = await observeStop(() => pluginRuntime.updateLocalPackage(
    path.join(profile, 'synthetic.cindy'), ghost, inspected, consent, () => {},
  ));
  assert.equal(updateClose.hostStopReason, 'plugin-update');
  assert.equal(updateClose.reason, 'peer-exited');
  assert.deepEqual(await pingHarness(), { id: 1, ok: true });

  const disableClose = await observeStop(() => pluginRuntime.setEnabled(ghostKey, false));
  assert.equal(disableClose.hostStopReason, undefined);
  assert.equal(getPluginHarnessRegistry().list().length, 0);
  await assert.rejects(getPluginHarnessRegistry().spawn(harnessKey), /not available|stopping/i);

  await pluginRuntime.setEnabled(ghostKey, true);
  assert.equal(getPluginHarnessRegistry().list().length, 1);
  assert.deepEqual(await pingHarness(), { id: 1, ok: true });

  desktopHeld = true;
  pluginRuntime.pauseForDesktop('Desktop is using the profile');
  await assert.rejects(getPluginHarnessRegistry().spawn(harnessKey), /Desktop is using the profile|stopping/i);

  desktopHeld = false;
  assert.equal(await pluginRuntime.resumeAfterDesktop(), true);
  assert.equal(getPluginHarnessRegistry().list().length, 1);
  assert.deepEqual(await pingHarness(), { id: 1, ok: true });
});

test('Host plugin runtime reports lifecycle admission rejections with fixed stage and reason through its log', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-lifecycle-log-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const ownerId = 'owner-lifecycle-log';
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(profile, 'app-data'));

  const pluginDir = path.join(profile, 'plugin-lifecycle-log');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'main.js'), '// logic');
  fs.writeFileSync(path.join(pluginDir, 'worker.js'), '// unused worker');
  fs.writeFileSync(path.join(pluginDir, 'acp.js'), '');

  const ghost = makeHarnessGhost(pluginDir, { namespace: 'local' });
  const ghostKey = installedGhostStoragePart(ghost);
  const harnessKey = `${ghostKey}:engine`;
  const packageSha256 = 'a'.repeat(64);
  const trust = { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false };
  const manager = {
    list: () => [ghost],
    listAsync: async () => [ghost],
    listNotificationCandidatesAsync: async () => [],
    findInstalledInstance: (id) => (id === ghostKey ? ghost : null),
    hasPendingMutationRecovery: () => false,
    startupUninstallRejection: () => null,
    readApprovedInstallReceipt: () => ({ id: ghost.manifest.id, namespace: 'local', packageSha256, trust }),
    update: async () => ({ ghost }),
    setEnabled: async (_relId, next) => ({ ghost: { ...ghost, enabled: next } }),
  };

  const warnings = [];
  const log = { trace() {}, debug() {}, info() {}, warn: (message, fields) => warnings.push({ message, fields }), error() {}, fatal() {}, child() { return log; } };
  const pluginRuntime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    log,
    credentials: { read: () => null, write: () => {}, remove: () => true },
    getLoginEmail: () => null,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { uiLocale: 'en' } }),
    getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    publish() {},
    assets: {
      nodeWorker: path.join(profile, 'unused-node-worker.cjs'),
      libraryWorker: path.join(profile, 'unused-library-worker.mjs'),
      bridgeSource: '',
      executablePath: null,
      close: async () => {},
    },
  });
  t.after(() => pluginRuntime.close());
  await pluginRuntime.reconcile();
  warnings.length = 0;

  const releaseHold = pluginRuntime.builtinChanges.hold(ghostKey);
  try {
    await assert.rejects(getPluginHarnessRegistry().spawn(harnessKey), /PLUGIN_LIFECYCLE_INVALIDATED/);
  } finally {
    releaseHold();
  }
  const admissionWarnings = warnings.filter(entry => entry.message === 'plugin lifecycle admission rejected');
  assert.deepEqual(admissionWarnings, [{
    message: 'plugin lifecycle admission rejected',
    fields: { stage: 'plugin-admission', reason: 'admission-held' },
  }]);
  assert.deepEqual(Object.keys(admissionWarnings[0].fields).sort(), ['reason', 'stage']);
});

test('Host spawnHarness uses validated workingDir only for local harnesses and keeps invalid, plugin-root, remote, and ordinary workers on isolated plugin cwd', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-harness-cwd-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-project-cwd-'));
  const regularFile = path.join(projectDir, 'file.txt');
  fs.writeFileSync(regularFile, 'not a dir');
  const missingDir = path.join(projectDir, 'missing');
  t.after(() => {
    cleanupPluginProcessCwd();
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-harness-cwd' });
  configureAppDataDir(path.join(profile, 'app-data'));

  const pluginDir = path.join(profile, 'plugin-cwd-acp');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'main.js'), 'export {};');
  fs.writeFileSync(path.join(pluginDir, 'worker.js'), 'process.stdout.write(process.cwd() + "\\n");');
  fs.writeFileSync(path.join(pluginDir, 'acp.js'), `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.writeFixture && process.cwd() === msg.writeFixture) {
          process.getBuiltinModule('node:fs').writeFileSync('legacy-output.txt', 'sample', { flag: 'wx' });
        }
        process.stdout.write(JSON.stringify({ id: msg.id, cwd: process.cwd() }) + '\\n');
      }
    });
  `);

  const ghost = makeHarnessGhost(pluginDir);
  const ghostKey = installedGhostStoragePart(ghost);
  const broker = createHostNodeRuntimeBroker(path.join(pluginDir, 'worker.js'), {
    getGhost: (id) => (id === ghostKey ? ghost : null),
    ownerScope: { capture: () => 'owner-harness-cwd', isCurrent: (v) => v === 'owner-harness-cwd', isStable: (v) => v === 'owner-harness-cwd' },
    readSecret: () => null,
    secretSaved: () => false,
    sendToGhost: () => {},
    log: { info() {}, warn() {}, error() {} },
  });
  t.after(() => broker.destroyAll());

  const readHarnessCwd = async (options, writeFixture) => {
    const proc = await broker.spawnHarness(ghostKey, 'engine', options);
    const transport = createAcpProcessTransport(proc, { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    try {
      const reply = new Promise((resolve) => transport.onLine((line) => resolve(JSON.parse(line))));
      transport.write(JSON.stringify({ id: 1, method: 'cwd', writeFixture }));
      return fs.realpathSync((await reply).cwd);
    } finally {
      await transport.close();
    }
  };

  const realTmp = fs.realpathSync(os.tmpdir());
  const realProject = fs.realpathSync(projectDir);
  const realPluginDir = fs.realpathSync(pluginDir);
  const realIsolated = fs.realpathSync(resolvePluginProcessCwd());
  assert.notEqual(realIsolated, realTmp);
  assert.notEqual(realIsolated, realPluginDir);
  assert.equal(await readHarnessCwd({ workingDir: projectDir }, realProject), realProject);
  assert.equal(fs.readFileSync(path.join(projectDir, 'legacy-output.txt'), 'utf8'), 'sample');
  assert.equal(fs.existsSync(path.join(pluginDir, 'legacy-output.txt')), false);
  assert.equal(await readHarnessCwd({ workingDir: projectDir, guestWorkspace: true }), realIsolated);
  assert.equal(await readHarnessCwd({ workingDir: projectDir, hostToolsOnly: true }), realIsolated);
  assert.equal(await readHarnessCwd({ workingDir: pluginDir }), realIsolated);
  assert.equal(await readHarnessCwd({ workingDir: missingDir }), realIsolated);
  assert.equal(await readHarnessCwd({ workingDir: regularFile }), realIsolated);
  assert.equal(await readHarnessCwd(undefined), realIsolated);
  assert.equal(await readHarnessCwd({ remoteWorkspace: true, workingDir: projectDir }), realIsolated);
  assert.equal(await readHarnessCwd({ remoteWorkspace: true, guestWorkspace: true, workingDir: projectDir }), realIsolated);
  assert.equal(await readHarnessCwd({ remoteWorkspace: true, hostToolsOnly: true, workingDir: projectDir }), realIsolated);

  const factory = createNodePluginProcessFactory(path.join(pluginDir, 'worker.js'));
  const workerProc = factory(path.join(pluginDir, 'worker.js'), projectDir, ghostKey);
  workerProc.on('error', () => {});
  const workerExited = new Promise((resolve) => workerProc.once('exit', resolve));
  try {
    const workerCwd = await new Promise((resolve, reject) => {
      let out = '';
      workerProc.stdout.setEncoding('utf8');
      workerProc.stdout.on('data', (chunk) => {
        out += chunk;
        const nl = out.indexOf('\n');
        if (nl >= 0) resolve(out.slice(0, nl).trim());
      });
      workerProc.once('exit', () => reject(new Error('worker exited before reporting cwd')));
    });
    assert.equal(fs.realpathSync(workerCwd), realIsolated);
  } finally {
    workerProc.kill();
    await workerExited;
  }
});

test('Host plugin engines keep separate providers default-off, toggle independently, revoke only allowed entries, and notify on structural account changes', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-plugin-sep-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-plugin-sep' });
  configureAppDataDir(path.join(profile, 'app-data'));
  resetPluginEngineAccountsRuntimeForTests();
  t.after(() => resetPluginEngineAccountsRuntimeForTests());

  const ghost = makeHarnessGhost(profile);
  const ghostKey = installedGhostStoragePart(ghost);
  const engineKey = `${ghostKey}:engine`;
  const sepKeyA = `${engineKey}~aaaa1111`;
  const sepKeyB = `${engineKey}~bbbb2222`;
  const baseId = `acp-plugin:${engineKey}`;
  const sepIdA = `acp-plugin:${sepKeyA}`;
  const sepIdB = `acp-plugin:${sepKeyB}`;

  configurePluginHarnessRegistry({
    listGhosts: () => [ghost],
    isAvailable: () => true,
    readAvailability: () => ({
      harnesses: [{
        id: 'engine',
        available: true,
        version: '2.0.0',
        remoteWorkspace: true,
        guestWorkspace: true,
        accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] },
        models: [{ id: 'demo-pro', name: 'Demo Pro' }],
      }],
    }),
    uiLocale: () => 'en',
    spawn: async () => { throw new Error('unused'); },
    requestRefresh: () => true,
    readUsage: async () => null,
    accountRoot: pluginEngineAccountRoot,
    callAccount: async (_ghostId, method) => (method === 'accountStatus'
      ? { state: 'signed-in', identity: { email: 'user@example.com' } }
      : { ok: false, error: 'unsupported' }),
  });
  reconcilePluginHarnesses([ghost]);
  t.after(() => reconcilePluginHarnesses([]));

  const accA = newPluginEngineAccountId();
  const accB = newPluginEngineAccountId();
  await updatePluginEnginePool(engineKey, () => ({
    strategy: 'rotate',
    accounts: [
      { id: 'default', paused: false, weight: 1 },
      { id: accA, paused: false, weight: 1, lastConfirmedIdentity: 'a@example.com' },
      { id: accB, paused: false, weight: 1, lastConfirmedIdentity: 'b@example.com' },
    ],
    providers: {
      aaaa1111: { strategy: 'rotate' },
      bbbb2222: { strategy: 'rotate' },
    },
    placement: { [accA]: 'aaaa1111', [accB]: 'bbbb2222' },
  }));

  const availabilityPolicy = createAvailabilityPolicy(async () => {});
  const remoteAccessStore = createRemoteProviderAccessStore({
    withAvailabilityPolicyMutation: (providerId, work) =>
      availabilityPolicy.withAvailabilityPolicyMutation(providerId, work),
  });
  const setCalls = [];
  const origSet = remoteAccessStore.setRemoteProviderInvocationEnabled.bind(remoteAccessStore);
  remoteAccessStore.setRemoteProviderInvocationEnabled = async (providerId, enabled, options) => {
    setCalls.push([providerId, enabled, options]);
    return origSet(providerId, enabled, options);
  };

  const pluginEngines = createHostPluginEngines({
    availabilityPolicy,
    remoteAccessStore,
    publish: () => {},
  });
  t.after(() => pluginEngines.dispose());

  let accessChanges = 0;
  const off = pluginEngines.onAccessChanged(() => { accessChanges += 1; });
  t.after(off);

  await pluginEngines.setRemoteUse({ key: engineKey, enabled: true });
  const views = pluginEngines.list();
  const baseView = views.find((view) => view.key === engineKey);
  const viewA = views.find((view) => view.key === sepKeyA);
  const viewB = views.find((view) => view.key === sepKeyB);
  assert.deepEqual(baseView?.remoteUse, { supported: true, enabled: true, shareSupported: false });
  assert.deepEqual(viewA?.remoteUse, { supported: true, enabled: false, shareSupported: false });
  assert.deepEqual(viewB?.remoteUse, { supported: true, enabled: false, shareSupported: false });

  await pluginEngines.setRemoteUse({ key: sepKeyA, enabled: true });
  assert.equal(pluginEngines.remoteUse.isPluginEngineOfferedRemotely(baseId), true);
  assert.equal(pluginEngines.remoteUse.isPluginEngineOfferedRemotely(sepIdA), true);
  assert.equal(pluginEngines.remoteUse.isPluginEngineOfferedToGuests(sepIdA), false);
  assert.equal(pluginEngines.remoteUse.isPluginEngineOfferedRemotely(sepIdB), false);

  setCalls.length = 0;
  await pluginEngines.revokeRemoteAccess(sepIdB);
  assert.deepEqual(setCalls, [[sepIdB, false, { onlyIfAllowed: true }]]);
  const prefsPath = path.join(profile, 'app-data', 'owners', 'owner-plugin-sep', 'remote-provider-access-prefs.json');
  const readPrefs = () => {
    const candidates = [prefsPath, path.join(profile, 'remote-provider-access-prefs.json')];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8'));
    }
    return {};
  };
  assert.equal(readPrefs().disabledProviders?.[sepIdB], undefined);
  await pluginEngines.revokeRemoteAccess(sepIdA);
  assert.deepEqual(setCalls[1], [sepIdA, false, { onlyIfAllowed: true }]);
  assert.equal(pluginEngines.remoteUse.isPluginEngineOfferedRemotely(sepIdA), false);

  await runPluginEngineAccountCommand({ action: 'read', providerId: sepIdA });
  const beforeSteadyRead = accessChanges;
  await runPluginEngineAccountCommand({ action: 'read', providerId: sepIdA });
  assert.equal(accessChanges, beforeSteadyRead);

  await runPluginEngineAccountCommand({ action: 'remove-provider', providerId: sepIdA });
  assert.ok(accessChanges > beforeSteadyRead);

  let markEntered;
  const entered = new Promise((resolve) => { markEntered = resolve; });
  let releaseLock;
  const gate = new Promise((resolve) => { releaseLock = resolve; });
  const held = availabilityPolicy.withAvailabilityPolicyLock(async () => {
    markEntered();
    await gate;
  });
  await entered;
  const pendingEnable = pluginEngines.setRemoteUse({ key: sepKeyB, enabled: true });
  const pendingEnableResult = pendingEnable.then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  await runPluginEngineAccountCommand({ action: 'remove-provider', providerId: sepIdB });
  releaseLock();
  await held;
  const enableOutcome = await pendingEnableResult;
  assert.equal(enableOutcome.ok, false);
  assert.match(String(enableOutcome.error), /disabled or removed/);
  assert.equal(remoteAccessStore.isRemoteProviderInvocationAllowed(sepIdB, { fresh: true }), false);
});

test('Host plugin engine usage skips identity writes when profileHold activates mid-status-read', async (t) => {
  const { writePluginEngineBindings } = await import('../../../desktop/src/main/plugin-engine-accounts/store.ts');
  const { hostSessionIdFor } = await import('../../../desktop/src/main/remote-agent/host/sessionIdentity.ts');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-plugin-hold-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-plugin-hold' });
  configureAppDataDir(path.join(profile, 'app-data'));
  resetPluginEngineAccountsRuntimeForTests();
  t.after(() => resetPluginEngineAccountsRuntimeForTests());

  const ghost = makeHarnessGhost(profile);
  const engineKey = `${installedGhostStoragePart(ghost)}:engine`;
  const sepKeyA = `${engineKey}~aaaa1111`;
  const accA = newPluginEngineAccountId();
  let markStatusEntered;
  const statusEntered = new Promise((resolve) => { markStatusEntered = resolve; });
  let releaseStatus;
  const statusGate = new Promise((resolve) => { releaseStatus = resolve; });
  configurePluginHarnessRegistry({
    listGhosts: () => [ghost],
    isAvailable: () => true,
    readAvailability: () => ({
      harnesses: [{
        id: 'engine',
        available: true,
        version: '2.0.0',
        reportsUsage: true,
        remoteWorkspace: true,
        accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] },
      }],
    }),
    uiLocale: () => 'en',
    spawn: async () => { throw new Error('unused'); },
    requestRefresh: () => true,
    readUsage: async () => ({ updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 76 }] }),
    accountRoot: pluginEngineAccountRoot,
    callAccount: async (_ghostId, method) => {
      if (method === 'accountStatus') {
        markStatusEntered();
        await statusGate;
        return { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-hold-new' };
      }
      return { ok: false, error: 'unsupported' };
    },
  });
  reconcilePluginHarnesses([ghost]);
  t.after(() => reconcilePluginHarnesses([]));

  await updatePluginEnginePool(engineKey, () => ({
    strategy: 'rotate',
    accounts: [{ id: accA, paused: false, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [accA]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(engineKey, [`task:${hostSessionIdFor('desk', 's-hold')}`], accA, `acp-plugin:${sepKeyA}`);

  let isHeld = false;
  let holdGen = 1;
  const availabilityPolicy = createAvailabilityPolicy(async () => {});
  const pluginEngines = createHostPluginEngines({
    availabilityPolicy,
    publish: () => {},
    isProfileHeld: () => isHeld,
    profileHoldGeneration: () => holdGen,
  });
  t.after(() => pluginEngines.dispose());

  const pending = pluginEngines.usage(sepKeyA, { sessionId: 's-hold', hosted: true, hostedForDeviceId: 'desk' });
  await statusEntered;
  isHeld = true;
  holdGen += 1;
  releaseStatus();
  const result = await pending;
  assert.equal(result?.windows?.[0]?.remainingPercent, 76);
  const { readPluginEnginePool } = await import('../../../desktop/src/main/plugin-engine-accounts/store.ts');
  const saved = readPluginEnginePool(engineKey)?.accounts.find((entry) => entry.id === accA);
  assert.equal(saved?.lastConfirmedAccountKey, undefined);
});
