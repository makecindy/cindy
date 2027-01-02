import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostAgentGraph } from './runtime.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { subscriptionAccountTasks } from '../test-support/subscription-account-tasks.ts';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses, type PluginHarnessRegistryDeps } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { autoRouteIdForProviderReserve } from '../../../desktop/src/main/device-link/providerShareReserveCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { readModelGroupsConfig, writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.ts';
import { pluginEngineAccountRoot } from '../../../desktop/src/main/plugin-engine-accounts/paths.ts';
import { resetPluginEngineAccountsRuntimeForTests } from '../../../desktop/src/main/plugin-engine-accounts/runtime.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { validateGhostManifest } from '../../../desktop/src/shared/ghost.ts';

const OWNER = 'owner-plugin-engine-reserve';
const MODEL = 'acme-pro';
const ENGINE = 'acme:engine';
const PROVIDER = `acp-plugin:${ENGINE}`;
const MINUTE = 60_000;

function fakeEngine(prompts: string[], held: () => Promise<void> | undefined) {
  const proc = new EventEmitter();
  const stdout = new EventEmitter();
  const send = (message: object) => stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const write = (encoded: string) => queueMicrotask(() => {
    const { id, method, params } = JSON.parse(Buffer.from(encoded, 'base64').toString()) as {
      id?: number; method: string; params: { sessionId?: string; prompt: { text?: string }[] };
    };
    if (id === undefined) return;
    if (method === 'session/prompt') {
      prompts.push(params.prompt.map(block => block.text ?? '').join(''));
      void Promise.resolve(held()).then(() => send({ id, result: { stopReason: 'end_turn' } }));
      return;
    }
    send({ id, result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } : {
      sessionId: params.sessionId ?? 'native',
      configOptions: [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: MODEL, options: [{ value: MODEL, name: 'Acme Pro' }] }] } });
  });
  const exit = () => { proc.emit('exit', 0, null); return true; };
  return Object.assign(proc, { stdin: { write, destroyed: false }, stdout, stderr: new EventEmitter(), kill: exit, sendControl: exit });
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context) as TestContext;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-plugin-reserve-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [profile, project] = ['profile', 'project'].map(name => path.join(root, name)) as [string, string];
  for (const dir of [profile, project]) fs.mkdirSync(dir, { recursive: true });
  const clock = Date.now.bind(Date);
  let offset = -240 * MINUTE;
  t.mock.method(Date, 'now', () => clock() + offset);
  configureUserDataDir(profile);
  const previous = getActiveAppSession();
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => {
    commitVolatileAppSession(previous.mode, previous.dataOwnerId, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose().catch(() => undefined); });

  const prompts: string[] = [];
  let starts = 0;
  let hold: Promise<void> | undefined;
  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'acme', name: 'Acme', version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [{ id: 'engine', name: 'Acme', protocol: 'acp', entry: 'engine.js' }],
  });
  assert.ok(parsed.ok);
  const ghost = { manifest: parsed.manifest, dir: root, enabled: true, approvedHarnesses: ['engine'],
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' } };
  let ghosts = [ghost];
  let left = 90;
  let engineStarted = () => {};
  configurePluginHarnessRegistry({
    listGhosts: () => ghosts, isAvailable: () => true, uiLocale: () => 'en', ownerScopeKey: activeOwnerScopeKey, accountRoot: pluginEngineAccountRoot,
    readAvailability: () => ({ harnesses: [{ id: 'engine', available: true, reportsUsage: true,
      accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } }] }),
    callAccount: async () => ({ state: 'signed-in', identity: { email: 'plugin@example.test' } }),
    readUsage: async () => ({ updatedAt: Date.now(), windows: [{ label: '5h', remainingPercent: left, windowMinutes: 300, resetsAt: Date.now() + 86_400_000 }] }),
    spawn: async () => { starts += 1; engineStarted(); return fakeEngine(prompts, () => hold); },
  } as unknown as PluginHarnessRegistryDeps);
  reconcilePluginHarnesses();
  resetPluginEngineAccountsRuntimeForTests();
  t.after(() => { ghosts = []; reconcilePluginHarnesses([]); });
  writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: { [autoRouteIdForProviderReserve(PROVIDER)!]: 20 } });

  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  const config = createHostProviderConfig({ profileDir: profile, ownerId: OWNER, credentials, openExternal: async () => assert.fail('no browser'),
    isProfileHeld: () => false, profileHoldGeneration: () => 0, getClaudeBinary: () => path.join(root, 'unused'), publish() {} });
  t.after(async () => { await config.close().catch(() => undefined); });
  const harnessRoot = path.join(profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '', { mode: 0o755 });
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcpRuntime.close());
  const graph = createHostAgentGraph({ userDataDir: profile, harnessRoot, gateway: null, getManagedSkills: () => [], binaryPath: () => path.join(root, 'unused'),
    mcpRuntime, mcpProviders: [], storage: new OwnerSessionStorage({ db: () => client }), isProfileHeld: () => false, providerConfig: config } as never);
  t.after(() => graph.maker.shutdown?.());
  const tasks = subscriptionAccountTasks({ client, graph, config, project, agentKind: 'acp', model: MODEL, held: () => false, after: t.after });
  return { ...tasks, live: (id: string) => graph.maker.getSession(id), prompts: () => prompts, starts: () => starts,
    setLeft(value: number) { left = value; offset += 31 * MINUTE; }, onEngineStart(step: () => void) { engineStarted = step; },
    holdReplies() { const reply = Promise.withResolvers<void>(); hold = reply.promise; return () => { hold = undefined; reply.resolve(); }; } };
}

const HELD = '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}';

for (const phase of ['first message', 'running task'] as const) {
  test(`a ${phase} held by the plugin engine reserve keeps the Host task open`, { timeout: 60_000 }, async t => {
    const f = await fixture(t);
    const chat = await f.chat('task', PROVIDER);
    if (phase === 'running task') {
      assert.equal(await chat.say('first'), null);
      f.setLeft(5);
    } else f.onEngineStart(() => { f.onEngineStart(() => {}); f.setLeft(5); });
    const before = f.prompts().length;
    assert.equal(await chat.say('held'), HELD);
    const session = f.live('task');
    // real-wait: 越过会话 250 毫秒的真实关闭定时器，才能断言会话没有被关
    await delay(600);
    assert.equal(f.prompts().length, before);
    assert.equal(session?.getStatus(), 'active');
    f.setLeft(90);
    assert.equal(await chat.retry(), null);
    assert.equal(f.prompts().length, before + 1);
    assert.match(f.prompts().at(-1)!, /held$/);
    assert.equal(f.live('task'), session);
    assert.equal(f.starts(), 1);
  });
}

async function until(done: () => boolean) {
  // real-wait: Host 输入队列只提供投影快照，没有可等待的完成事件
  for (let tries = 0; !done() && tries < 1_000; tries += 1) await delay(5);
  assert.ok(done(), 'the Host task did not settle in time');
}

test('combined peer messages held by the plugin engine reserve can be resent on Host', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const chat = await f.chat('task', PROVIDER, { isOrcaPeerCollabEnabled: () => true });
  const release = f.holdReplies();
  await chat.queue.enqueue('task', { clientId: 'first', text: 'first' });
  await until(() => f.prompts().length > 0);
  for (const text of ['one', 'two']) {
    await chat.queue.enqueueOrca('task', { clientId: text, text, persistedContent: JSON.stringify({ orcaSource: 'peer', content: text }),
      chatMessage: { clientId: text, role: 'user', content: text }, createOpts: {},
      origin: { kind: 'orca', senderSessionId: 'peer', displayText: text }, orcaPeerDelivery: { peerRole: 'peer' } }, () => {}, () => {});
  }
  f.setLeft(5);
  release();
  await until(() => !!chat.queue.projection('task').error);
  // real-wait: 越过会话 250 毫秒的真实关闭定时器，才能断言会话没有被关
  await delay(600);
  assert.equal(chat.queue.projection('task').error, HELD);
  assert.deepEqual(await chat.said(), ['first', 'one', 'two']);
  assert.equal(f.live('task')?.getStatus(), 'active');
  assert.equal(chat.queue.projection('task').recovery?.kind, 'active-turn');
  f.setLeft(90);
  await chat.queue.retryLastError('task');
  const sent = () => f.prompts().slice(1).join('\n').match(/\b(?:one|two)\b/g) ?? [];
  await until(() => sent().length >= 2 && !chat.queue.projection('task').turnInProgress && !chat.queue.projection('task').pendingQueue.length);
  assert.deepEqual(sent(), ['one', 'two']);
  assert.equal(chat.queue.projection('task').error, null);
  assert.equal(f.starts(), 1);
});
