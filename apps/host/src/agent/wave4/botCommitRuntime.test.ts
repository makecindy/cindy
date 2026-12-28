import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { createBotCommitRuntime } from './botCommitRuntime.js';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { listBotProjectOptions } from '../../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { setBotLinkedProject } from '../../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { createHostCompanionAssembly } from '../companion-assembly.js';

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  await fs.promises.mkdir(source);
  let held = false, generation = 0;
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: source,
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const unused = (): never => assert.fail('Unexpected credential or network operation');

  const documents = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  const admission = gate.admission;
  const state = { realm: 'global', hold() { held = true; generation++; }, resume() { held = false; },
    generation: () => generation, held: () => held, owner, client, profile, db: opened.db };
  const ports = { documents, realm: () => state.realm, admission: () => admission,
    authority: { readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: state.generation, assertWritable: () => admission.assertCurrent() } };
  function request(document = 'a', bound = document) {
    const checks: Array<() => boolean> = [];
    const life = new AbortController();
    const caller: HostIpcHandlerContext = {
      caller: 'local', callerDocument: document, owner: { ...owner }, signal: new AbortController().signal,
      assertCallerAuthorized() { life.signal.throwIfAborted(); }, registerReplyCheck: check => checks.push(check),
      onReplyFinished: release => context.after(release),
    };
    documents.bindAuthenticatedRequest(caller, { document: bound, signal: life.signal, owner: { ...owner }, connection: Symbol() });
    return { caller, close: () => life.abort(), valid: () => checks.length > 0 && checks.every(check => check()) };
  }
  const botId = 'example';
  const folder = path.join(root, 'project');
  await fs.promises.mkdir(folder);
  const file = path.join(botProfileDir(ownerScopedUserDataPath(), botId), 'workbench.json');
  const { db } = opened;
  db.prepare('INSERT INTO recent_workdirs(path,last_used_at) VALUES (?,1)').run(folder);
  db.prepare('INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES (?,?,1,1,1)').run(botId, botId);
  db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES (?,?,1,'{}',1)").run('v1', botId);
  const version = () => db.prepare('SELECT current_version FROM bot_profiles WHERE id=?').pluck().get(botId);
  const [project] = await listBotProjectOptions([], [{ path: folder, exists: true }], [], () => [], () => {});
  const events: string[] = [];
  const facts = { owner: activeOwnerScopeKey(), realm: 'global', device: 'self', endpoint: 'https://example.invalid',
    snapshot: getCurrentDbClientSnapshot(), remoteIdentityReady: true, authenticated: true, authClosed: false,
    graphReady: true, runtimeReady: true, boundaryPending: false };
  const assembly = createHostCompanionAssembly({
    facts: () => facts,
    input: { profileHoldGeneration: state.generation, isHeldForDesktop: state.held, hasPendingQueuedWork: () => false },
    entry: { async readRegistry() {
      return { enabled: true, humanActorId: 'member', directRoomClaim: false, companionStore: false,
        actors: new Map(), registeredActors: [], assertCurrent() {}, ageMs: () => 0, isFresh: () => true };
    }, invalidate() {}, setIdentityBlocked() {} },
    async request(route: string, _url: string, _signal: AbortSignal, method = 'GET') {
      assert.equal(method, 'GET');
      return [];
    },
    openSocket: unused, token: () => null, refreshToken: unused,
    local: () => ({ profileDir: profile, readEffectiveBotModelChain: async () => [], validateTaskModel: async () => true,
      listMcpServers: async () => [], projectIo: {}, memory: () => null, remoteControlEnabled: () => false }),
    coordination: { listDevices: async () => [], receiveVersion: () => 0, uploadAvatar: unused },
    supportsProjectAutomation: () => false, changed() {}, accountPreferenceChanged() {}, peerInboxChanged() {}, accountChangesResumed() {},
    media: () => ({}), log: { warn() {}, info() {} },
  } as unknown as Parameters<typeof createHostCompanionAssembly>[0]);
  t.after(() => assembly.stop());
  const runtime = createBotCommitRuntime({ ...ports, companion: () => assembly,
    publish(channel, payload) { events.push(channel + '/' + payload.botId); }, invalidateBot: id => events.push(id) });
  t.after(runtime.dispose);
  const link = async (doc = request()) => {
    const access = await runtime.forDocument(doc.caller).projectAccess(botId);
    return access.set(project.id, true, () => admission.assertCurrent());
  };
  async function start() {
    assembly.refresh();
    await assembly.runtime()!.refresh();
    assert.ok(assembly.runtime()!.ready());
  }
  return { state, facts, events, file, botId, folder, request, link, start, version, assembly, runtime };
}

test('project hold before rename leaves no bytes or notification and strict legacy callers refuse delivery', async t => {
  const f = await fixture(t);
  const write = fs.promises.writeFile;
  const spy = t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (String(args[0]).startsWith(f.file + '.')) f.state.hold();
  });
  await assert.rejects(f.link());
  spy.mock.restore();
  assert.deepEqual(f.events, []);
  assert.deepEqual(await fs.promises.readdir(path.dirname(f.file)), []);
  f.state.resume();
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === f.file) f.state.hold();
  });
  await assert.rejects(setBotLinkedProject(ownerScopedUserDataPath(), f.botId, { path: f.folder }, true,
    () => assert.equal(f.state.held(), false)));
  assert.ok(fs.existsSync(f.file));
});

test('project receipt and both notifications survive hold after rename but never outlive the original window', async t => {
  const f = await fixture(t);
  const doc = f.request();
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === f.file) f.state.hold();
  });
  const result = await f.link(doc);
  assert.equal(result.find(item => item.path === f.folder)?.linked, true);
  assert.deepEqual(f.events, ['maker:bot-workbench:changed/example', 'example']);
  assert.ok(doc.valid());
  doc.close();
  assert.equal(doc.valid(), false);
});

test('cloud command fences the original SQLite transaction and rejects an uncommitted pause', async t => {
  const f = await fixture(t);
  await f.start();
  const tx = f.state.client.tx;
  t.mock.method(f.state.client, 'tx', async (...args: Parameters<typeof tx>) => {
    if (args[0] === 'bots.updateProfile') f.state.hold();
    return tx(...args);
  });
  await assert.rejects(f.runtime.forDocument(f.request().caller).setSync(f.botId, false));
  assert.ok(f.state.held());
  assert.equal(f.version(), 1);
});

test('cloud receipt survives a hold after reconciling a lagging profile from version 1 to 4', async t => {
  const f = await fixture(t);
  await f.start();
  f.state.db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES (?,?,3,'{}',3)").run('v3', f.botId);
  const tx = f.state.client.tx;
  t.mock.method(f.state.client, 'tx', async (...args: Parameters<typeof tx>) => {
    const result = await tx(...args);
    if (args[0] === 'bots.updateProfile') { f.state.hold(); f.assembly.hold(); }
    return result;
  });
  const doc = f.request();
  const result = await f.runtime.forDocument(doc.caller).setSync(f.botId, false);
  assert.equal(f.version(), 4);
  assert.deepEqual(result, { ok: true });
  assert.ok(doc.valid());
});

test('a committed cloud setting survives a pause at SQL return, but never a replacement binding', async t => {
  const f = await fixture(t);
  await f.start();
  const tx = f.state.client.tx;
  t.mock.method(f.state.client, 'tx', async (...args: Parameters<typeof tx>) => {
    const result = await tx(...args);
    if (args[0] === 'bots.updateProfile') { f.state.hold(); f.assembly.hold(); }
    return result;
  });
  const doc = f.request();
  const result = await f.runtime.forDocument(doc.caller).setSync(f.botId, false);
  assert.equal(f.version(), 2);
  assert.deepEqual(result, { ok: true });
  assert.ok(doc.valid());
  f.assembly.stop();
  assert.equal(doc.valid(), false);
});

test('cloud receipts pin the device, endpoint, database, account and exact companion instance', async t => {
  const f = await fixture(t);
  await f.start();
  const doc = f.request();
  assert.deepEqual(await f.runtime.forDocument(doc.caller).setSync(f.botId, false), { ok: true });
  assert.equal(f.version(), 2);
  assert.ok(doc.valid());
  for (const key of ['device', 'endpoint', 'owner', 'realm'] as const) {
    const previous = f.facts[key];
    f.facts[key] += '-other';
    assert.equal(doc.valid(), false, key);
    f.facts[key] = previous;
  }
  f.facts.snapshot = { ...f.facts.snapshot! };
  assert.equal(doc.valid(), false);
  f.facts.snapshot = getCurrentDbClientSnapshot();
  f.state.hold();
  f.assembly.hold();
  assert.ok(doc.valid());
  const device = f.facts.device;
  f.facts.device = 'replacement';
  assert.equal(doc.valid(), false);
  f.facts.device = device;
  f.state.resume();
  await f.start();
  assert.equal(doc.valid(), false);
  const original = f.assembly.captureSyncBinding();
  original.assertDeliveryCurrent();
  f.facts.runtimeReady = false;
  f.assembly.refresh();
  f.facts.runtimeReady = true;
  assert.equal(f.assembly.runtime(), null);
  assert.throws(original.assertDeliveryCurrent, /Companion binding retired/);
});

test('a cloud commit cannot follow the next account after SQLite changes', async t => {
  const f = await fixture(t);
  await f.start();
  const tx = f.state.client.tx;
  t.mock.method(f.state.client, 'tx', async (...args: Parameters<typeof tx>) => {
    const result = await tx(...args);
    if (args[0] === 'bots.updateProfile') f.state.owner = { ...f.state.owner, dataOwnerId: 'other' };
    return result;
  });
  const doc = f.request();
  await assert.rejects(f.runtime.forDocument(doc.caller).setSync(f.botId, false));
  assert.equal(f.version(), 2);
  assert.equal(doc.valid(), false);
});
