import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentDeps, Session } from '@cindy/maker-core';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostCodexRuntime } from './codex-runtime.js';
import { createHostMcpRuntime } from './mcp-runtime.js';
import { createHostModelAccess } from './model-access.js';
import { createHostProviderConfig } from './provider-config.js';
import { createHostAgentGraph } from './runtime.js';
import { createHostGroupStorage } from '../assembly/provider-group-storage.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';

const OWNER = 'owner-pi-google-ai-ultra';
const ULTRA = 'google-ai-ultra';
const MODEL = 'gemini-4-neon';
const LIMIT = { timeout: 120_000 };
const POSIX = { ...LIMIT, skip: process.platform === 'win32' ? 'Fixture uses a POSIX executable script' : false };

const fakePi = (log: string) => `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (args.includes('--version')) { console.log('1.9.0'); process.exit(0); }
if (args.includes('--list-models')) { console.log('provider model\\nxai grok-fixture'); process.exit(0); }
if (!args.includes('rpc')) process.exit(0);
let login = null;
try { login = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), 'utf8'))['${ULTRA}'].access; } catch {}
const provider = args[args.indexOf('--provider') + 1], id = args[args.indexOf('--model') + 1];
const models = ['${MODEL}', 'gemini-5-new'].map(id => ({ provider: '${ULTRA}', api: 'google-interactions', id, name: id,
  reasoning: false, input: ['text'], contextWindow: 1048576, maxTokens: 65536 }))
  .concat({ provider: 'xai', api: 'openai-responses', id: 'grok-fixture', name: 'Grok', input: ['text'], contextWindow: 1000, maxTokens: 100 });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const data = request.type === 'get_state' ? { sessionFile: path.join(process.cwd(), 'pi-session.jsonl'), model: { provider, id, contextWindow: 1048576 } }
    : request.type === 'get_available_models' ? { models } : { commands: [], entries: [], messages: [] };
  send({ type: 'response', command: request.type, id: request.id, success: true, data });
  if (request.type !== 'prompt' || String(request.message).startsWith('/')) return;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ login, provider, model: id }) + '\\n');
  send({ type: 'agent_start' });
  send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 } } });
  send({ type: 'agent_settled' });
}).on('close', () => process.exit(0));
`;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context) as TestContext;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-ultra-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const home = path.join(root, 'home'), profile = path.join(root, 'profile'), project = path.join(root, 'project');
  for (const dir of [home, profile, project]) fs.mkdirSync(dir, { recursive: true });
  for (const [key, value] of Object.entries({ HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: undefined, HTTPS_PROXY: 'http://127.0.0.1:9' })) {
    const saved = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  configureAppDataDir(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });

  const log = path.join(root, 'pi-messages.jsonl'), piBinary = path.join(root, 'pi');
  fs.writeFileSync(`${piBinary}.cjs`, fakePi(log));
  fs.writeFileSync(piBinary, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o755 });
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  const published: unknown[] = [];
  let onPublish = () => {};
  const state = { held: false, binaryReads: 0 };
  const config = createHostProviderConfig({ profileDir: profile, ownerId: OWNER, credentials, isProfileHeld: () => state.held,
    openExternal: async () => assert.fail('no browser'), getPiBinary: () => { state.binaryReads++; return piBinary; }, publish: (channel, payload) => { published.push({ channel, payload }); onPublish(); } });
  t.after(() => config.close());

  const signIn = (account: string, directory: string) => {
    const store = ownerScopedUserDataPath('credentials', 'pi-google-ai-ultra');
    fs.mkdirSync(path.join(store, directory), { recursive: true });
    fs.writeFileSync(path.join(store, directory, 'auth.json'), JSON.stringify({ [ULTRA]: credential(account) }), { mode: 0o600 });
    fs.writeFileSync(path.join(store, 'current'), directory);
  };
  const messages = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
  return { t, root, profile, project, client, piBinary, config, published, state, signIn, messages,
    onPublish(listener: () => void) { onPublish = listener; } };
}

const credential = (account: string) => ({ type: 'oauth', access: `access-${account}`, refresh: `refresh-${account}`, expires: Date.now() + 3_600_000,
  dpopKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' } });

async function withGraph(f: Awaited<ReturnType<typeof fixture>>) {
  const harnessRoot = path.join(f.profile, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });
  const mcpRuntime = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  f.t.after(() => mcpRuntime.close());
  const graph = createHostAgentGraph({ userDataDir: f.profile, harnessRoot, gateway: null, getManagedSkills: () => [],
    piBinaryPath: f.piBinary, mcpRuntime, mcpProviders: [], storage: new OwnerSessionStorage({ db: () => f.client }),
    isProfileHeld: () => f.state.held, providerConfig: f.config } as unknown as Parameters<typeof createHostAgentGraph>[0]);
  f.t.after(async () => { await graph.maker.shutdown?.(); graph.piPackages.close(); });
  const open = async (id: string) => {
    setSessionProvider(id, ULTRA);
    f.t.after(() => clearSessionProvider(id));
    return graph.maker.createSession({ id, agentKind: 'pi', model: MODEL, workingDir: f.project, providerId: ULTRA });
  };
  const send = async (session: Session) => {
    const finished = Promise.withResolvers<void>();
    const stop = session.onEvent(event => {
      if (event.type === 'done') finished.resolve();
      else if (event.type === 'error') finished.reject(new Error(JSON.stringify(event.data)));
    });
    try {
      await session.send('continue');
      await finished.promise;
    } finally { stop(); }
  };
  return { graph, open, send };
}

test('a task that used Google AI Ultra on the desktop app keeps sending on the Host', POSIX, async t => {
  const f = await fixture(t);
  f.signIn('desktop', 'login-aaaaaa');
  const { open, send } = await withGraph(f);
  await send(await open('old-task'));
  assert.deepEqual(f.messages(), [{ login: 'access-desktop', provider: ULTRA, model: MODEL }]);
});

test('signing out or in again stops a running task from sending on the old Google AI Ultra sign-in', POSIX, async t => {
  const f = await fixture(t);
  f.signIn('first', 'login-aaaaaa');
  const { open, send } = await withGraph(f);
  const task = await open('task');
  await send(task);
  f.config.piGoogleAiUltra.logout();
  await assert.rejects(task.send('after signing out'), { code: 'MODEL_SELECTION_UNAVAILABLE' });
  await assert.rejects(open('new-task'));
  f.signIn('second', 'login-bbbbbb');
  await assert.rejects(task.send('after signing in again'), { code: 'SESSION_CLOSING' });
  assert.equal(task.hasStartedClosing(), true);
  assert.deepEqual(f.messages().map(message => message.login), ['access-first']);
  const reopened = await open('task');
  assert.notEqual(reopened.instanceId, task.instanceId);
  await send(reopened);
  await send(reopened);
  assert.deepEqual(f.messages().map(message => message.login), ['access-first', 'access-second', 'access-second']);
});

test('the model list shows Google AI Ultra as connected and picks up new Pi models', POSIX, async t => {
  const f = await fixture(t);
  const view = async (readOnly = false) => (await (readOnly ? f.config.publicViewsReadOnly() : f.config.publicViews())).find(row => row.id === ULTRA)!;
  const ids = (row: Awaited<ReturnType<typeof view>>) => row.models.pi!.map(model => model.id);
  assert.equal((await view()).connected, false);
  f.signIn('desktop', 'login-aaaaaa');
  const reads = f.state.binaryReads;
  assert.equal(f.config.piGoogleAiUltra.connected(true), true);
  assert.equal(f.state.binaryReads, reads);
  const before = await view(true);
  assert.equal(before.connected, true);
  assert.ok(ids(before).includes(MODEL) && !ids(before).includes('gemini-5-new'));
  const changed = Promise.withResolvers<void>();
  f.onPublish(() => changed.resolve());
  await view();
  await changed.promise;
  assert.deepEqual(f.published, [{ channel: 'maker:provider:changed', payload: { providerId: ULTRA } }]);
  assert.ok(ids(await view(true)).includes('gemini-5-new'));
  const { graph } = await withGraph(f);
  graph.refreshModels();
  assert.ok(graph.modelContext.getSelectableCatalog().providers.find(provider => provider.id === ULTRA)?.models.pi?.some(model => model.id === 'gemini-5-new'));
  assert.ok(graph.capabilitiesByAgent.pi!.availableModels.some(model => model.id === 'gemini-5-new'));
  const { deps } = graph.pi as unknown as { deps: AgentDeps };
  assert.equal(deps.resolveModelContextLimit!(ULTRA, 'gemini-5-new'), 1_048_576);
});

test('the Codex runtime shares the Google AI Ultra models with the rest of the Host', LIMIT, async t => {
  const f = await fixture(t);
  const modelAccess = createHostModelAccess({ ownerId: OWNER, region: 'global', readKey: () => null, writeKey: () => true,
    request: async () => assert.fail('no request'), onKeyChanged: () => {}, publish: () => {},
    isProfileHeld: () => false, profileHoldGeneration: () => 0 });
  f.t.after(() => modelAccess.close());
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  f.t.after(() => mcp.close());
  const runtime = createHostCodexRuntime({ profileDir: f.profile, binaryPath: () => path.join(f.root, 'no-codex'), config: f.config, modelAccess, mcp,
    groupStorage: createHostGroupStorage(() => null), publish: () => {} });
  f.t.after(() => runtime.close());
  assert.ok(runtime.modelContext.getSelectableCatalog().providers.some(provider => provider.id === ULTRA));
});

test('only a local Pi task on Google AI Ultra is held to its sign-in', LIMIT, async t => {
  const f = await fixture(t);
  const ultra = f.config.piGoogleAiUltra;
  const closed: string[] = [];
  const checked: string[] = [];
  const check = ultra.guardTurn(async session => { checked.push(session.id); },
    () => ({ closeSessionIfCurrent: async (session, reason, options) => { closed.push(`${session.id}:${reason}:${options?.afterCurrentTurn}`); } }));
  const resolve = ultra.wrapProviders(async () => ({ providers: [], env: {} }));
  const start = (sessionId: string, extra = {}) => resolve({ sessionId, workingDir: f.project, providerId: ULTRA, model: MODEL, ...extra });
  const task = (id: string, extra = {}, provider = ULTRA) => {
    setSessionProvider(id, provider);
    f.t.after(() => clearSessionProvider(id));
    return { id, agentKind: 'pi', model: MODEL, agentDeviceId: null, remoteHostId: null, ...extra } as unknown as Session;
  };
  await check(task('other-provider', {}, 'xai'));
  await check(task('other-agent', { agentKind: 'codex' }));
  await check(task('other-device', { agentDeviceId: 'device' }));
  await check(task('ssh', { remoteHostId: 'host' }));
  await assert.rejects(check(task('signed-out')), { code: 'MODEL_SELECTION_UNAVAILABLE' });

  f.signIn('first', 'login-aaaaaa');
  await start('mine');
  await check(task('mine'));
  await start('mine', { purpose: 'preview', providerId: 'xai' });
  await check(task('mine'));
  f.signIn('second', 'login-bbbbbb');
  await assert.rejects(check(task('mine')), { code: 'SESSION_CLOSING' });
  assert.deepEqual(closed, ['mine:runtime-refresh:true']);
  await start('mine');
  await check(task('mine'));
  await start('mine', { providerId: 'xai' });
  await assert.rejects(check(task('mine')), { code: 'SESSION_CLOSING' });
  assert.equal(checked.length, 10);

  configureHostOwner({ userDataDir: f.profile, ownerId: 'someone-else' });
  f.signIn('theirs', 'login-cccccc');
  await assert.rejects(check(task('mine')), { code: 'MODEL_SELECTION_UNAVAILABLE' });
  assert.deepEqual((await start('theirs'))?.providers, []);
});

test('a sign-in refreshed by a Windows task is saved only while the Host owns the profile', LIMIT, async t => {
  const f = await fixture(t);
  f.signIn('desktop', 'login-aaaaaa');
  const platform = t.mock.method(os, 'platform', () => 'win32');
  const result = await f.config.piGoogleAiUltra.wrapProviders(async () => null)(
    { sessionId: 'windows', workingDir: f.project, providerId: ULTRA, model: MODEL });
  platform.mock.restore();
  const auth = result!.providers[0]!.nativeAuth!;
  const access = () => JSON.parse(fs.readFileSync(auth.file, 'utf8'))[ULTRA].access;
  const session = path.join(f.root, 'session-auth.json');
  const { [ULTRA]: current } = JSON.parse(fs.readFileSync(auth.file, 'utf8'));
  fs.writeFileSync(session, JSON.stringify({ [ULTRA]: { ...current, access: 'access-refreshed', expires: current.expires + 1 } }));
  f.state.held = true;
  auth.persistSessionAuth!(session);
  assert.equal(access(), 'access-desktop');
  f.state.held = false;
  auth.persistSessionAuth!(session);
  assert.equal(access(), 'access-refreshed');
});
