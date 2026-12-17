import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources, createLiveRuntimePorts, createSessionControlAdmission } from './wiring/services.js';

import { getCurrentDbClientSnapshot, clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { Maker } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { Scheduler } from '@cindy/maker-scheduler';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { recordProjectRoot } from '../../../desktop/src/main/projectDirectoryStore.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.js';
import { getSharedGhCliTokenSource } from '../../../desktop/src/main/git-context/ghCliTokenSource.js';
import { assertScheduleWriteAdmitted, guardDrizzleWriteSession, noteScheduleMutationAccepted } from '../agent/scheduler-call-context.js';
import { createHostAutoReview } from '../agent/auto-review.js';
import { createHostProviderConfig } from '../agent/provider-config.js';
import { createHostMemoryManager } from '../agent/memory.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const family = 'wave4-session-tools';
const entries = HOST_IPC_FAMILIES[family];
const entry = entries[0];
const feedback = 'maker:help:feedback:create';
const reset = 'maker:maker-memory:reset';
const ask = 'maker:help:ask';
const issues = 'maker:issues:list-mine';
const pending = 'maker:project-automation:pending-imports';
const reconcile = 'maker:project-automation:reconcile';
const upsert = 'maker:project-automation:upsert-schedule';
const remove = 'maker:project-automation:remove-schedule';
const input = { question: 'Q', answer: 'A', title: 'Feedback', body: 'Detail', locale: 'en' };
const question = { messages: [{ role: 'user', content: 'How can I change the theme?' }], locale: 'en' };
const config = { id: 'daily', name: 'Daily', prompt: 'Test', manual: true, cronExpr: '0 1 * * *' };

let migratedDatabase: Buffer | undefined;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-tools-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const state = { held: false, generation: 0, live: true, device: false, active: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  const instanceId = randomUUID();
  const original = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(original.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable,
    heldReason: writable.reason, profileHoldGeneration: () => state.generation, orca: () => null, maker: () => null,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const unused = (): never => assert.fail('Unexpected operation outside session tools');
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  if (migratedDatabase) fs.writeFileSync(ownerDatabasePath(profile, 'owner-a'), migratedDatabase, { flag: 'wx' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = opened.db;
  migratedDatabase ??= db.serialize();
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-a');
  const owner = getCurrentDbClientSnapshot()!;
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  const ownerRoot = ownerScopedUserDataPath();
  const isCurrent = () => state.active && readSessionOwnerStamp()?.dataOwnerId === 'owner-a' && getCurrentDbClientSnapshot() === owner;
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const memory = createHostMemoryManager({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => memory.dispose());
  const holdGeneration = () => state.generation;
  const live = createLiveRuntimePorts({
    lease: () => admission, holdGeneration, assertWritable: writable.assertWritable, memory: () => memory,
    device: unused, gateway: unused, pluginRevision: unused, protection: unused,
  });
  live.beginStartup()({ current: isCurrent, credentials });
  t.after(live.retire);
  const received: unknown[] = [];
  const storage = new DrizzleScheduleStorage(() => guardDrizzleWriteSession(client.drizzle, assertScheduleWriteAdmitted),
    () => received.push('schedule'), undefined, assertScheduleWriteAdmitted);
  const scheduler = new Scheduler({ storage, runner: { fire: unused },
    assertMutationAdmitted: assertScheduleWriteAdmitted, noteMutationCommitted: noteScheduleMutationAccepted });
  await scheduler.start();
  t.after(() => scheduler.stop());
  const requests: string[] = [];
  const local = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      requests.push(req.url!);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.method === 'GET' ? { issues: [], total: 0 }
        : { choices: [{ message: { role: 'assistant', content: payload?.max_tokens === 30 ? 'appearance' : 'Answer' } }] }));
    });
  });
  await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(() => { local.closeAllConnections(); return new Promise<void>(resolve => local.close(() => resolve())); });
  const endpoint = 'http://127.0.0.1:' + (local.address() as import('node:net').AddressInfo).port;
  fs.mkdirSync(ownerRoot, { recursive: true });
  setXdGatewayModels([{ id: 'deepseek/deepseek-v4-flash', agents: ['claude-code', 'codex', 'pi'] }]);
  t.after(() => setXdGatewayModels([]));
  fs.writeFileSync(ownerScopedUserDataPath('auxiliary-model-settings.json'), JSON.stringify({ models: ['litellm-deepseek-v4-flash'] }));
  getModelAccessCredentialsStore().setServerCredentials(endpoint);
  const serverApi = createHostServerApi({ token: () => 'fixture', locale: () => 'en', refresh: unused, invalidate: unused });
  context.mock.method(getSharedGhCliTokenSource(), 'readToken', async () => null);
  context.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, check?: () => void) => {
    const target = new URL(url);
    assert.ok([endpoint, 'https://issues.invalid'].includes(target.origin), target.origin);
    check?.();
    return fetch(endpoint + target.pathname + target.search, { ...init, redirect: 'error' });
  });
  for (const file of ['endpoint.json', 'endpoint.global.json']) {
    fs.writeFileSync(path.join(root, file), JSON.stringify({ schemaVersion: 1, authApiBaseUrl: 'https://auth.invalid',
      pluginApiBaseUrl: 'https://plugins.invalid', githubApiBaseUrl: 'https://issues.invalid' }));
  }
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'owner-a', trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());
  const record = (message: string) => { received.push(message); };
  const log = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child() { return log; } };
  const plugins = await createHostPluginRuntime({
    profileDir: profile, ownerId: 'owner-a', manager, log, credentials,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() { received.push('closed'); } },
    getLoginEmail: unused, getUser: unused, getSession: unused, invalidateFileConfirmations: () => received.push('clear'),
    requestFileConfirmation: unused, modelRouteSources: unused, appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish: event => received.push(event),
  });
  t.after(() => plugins.close());
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: () => client }), logger: log });
  const providerConfig = createHostProviderConfig({ profileDir: profile, ownerId: 'owner-a', credentials, openExternal: unused });
  t.after(providerConfig.close);
  const autoReview = createHostAutoReview({ userDataDir: profile, providerConfig, logger: log,
    getMaker: () => maker,
    gateway: { endpoint, credential: 'synthetic' } as Parameters<typeof createHostAutoReview>[0]['gateway'] });
  const services = {
    ...live.ports, profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp, serverApi,
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable, profileHoldGeneration: holdGeneration },
    captureWave4: owners.capture, eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue: { profileHoldGeneration: holdGeneration, profileHoldReason: writable.reason },
    profileHolds: createProfileHoldNotifier(), hostLog: log, ownerBoundary: { onStop: unused },
    generatedImages: { retry: unused }, interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused }, agentGraph: { maker, autoReview }, currentGateway: () => null,
    account: { realm: 'global' }, currentSessionToken: 'fixture',
  };
  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current: isCurrent, layout: { ...layout, configDir: root }, plugins: () => plugins,
    groupEntry: () => null, market: { catalog: unused }, refresh: unused, invalidate: unused, sessionCreated: unused,
    background: unused, getScheduler: () => scheduler, codexAuthInjection: unused, idleMaintenance: () => null,
  });
  (await owners.beginStartup())({ current: isCurrent, im: { official: unused }, rotate: unused, third });
  t.after(owners.retire);
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.equal(entries.length, 13);
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries, bindings, instanceId, assertWritable: writable.assertWritable, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  let beforeSend: (() => void | Promise<void>) | undefined;
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({
    instanceId, token, events: eventHub, readSessionOwnerStamp, isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => {
        const owner = readSessionOwnerStamp();
        return owner && register(doc, owner, deliver);
      } });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const handle = () => route.handle(requestSignal
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      const response = await (state.device ? runDeviceLinkInvokeContext({
        controllerDeviceId: 'phone', channel: request.channel,
      }, handle) : handle());
      if (!entries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => {
        const perturb = beforeSend;
        beforeSend = undefined;
        await perturb?.();
        return finalize;
      } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function openWindow() {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = async (name: string, body: object, doc = document, extra = {}) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === name) ?? entry), ...extra }, body: JSON.stringify({ ...body, owner }),
    });
    for (const item of entries) {
      assert.equal(item.documentScope, 'connection');
      assert.equal(item.nativeOnly, true);
      assert.deepEqual(item.audience, ['local']);
      assert.equal((await post(item.channel, { args: [] })).status, 403, item.channel);
    }
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent(event) { received.push(event); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      document, ticket,
      call: (suffix: string, args: unknown[] = [], documentTicket = ticket) =>
        post(suffix, { args, documentTicket }),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    state, openWindow, release: occupancy.release, switchOwner, profile, root, db, client, memory, requests, ownerRoot,
    hold() { state.held = true; state.generation++; },
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abort() { const controller = new AbortController(); requestSignal = controller.signal; return () => controller.abort(); },
  };
}

async function read(response: Response) {
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data.error));
  assert.equal(data.ok, true);
  return data.result;
}

async function denied(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.equal((await response.json()).result, undefined);
}

test('help queries reach only the original account through the local gateway', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  const response = await read(await page.call(ask, [question]));
  assert.deepEqual(response, { kind: 'ai', answer: 'Answer' }, JSON.stringify(f.requests));
  assert.equal(f.requests.length, 2);
});

test('original account issues use the authenticated loopback', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  const list = await read(await page.call(issues, [{ force: true }]));
  assert.equal(list.success, true);
  assert.deepEqual(list.items, []);
  assert.equal(list.degraded, null, JSON.stringify(list));
  assert.equal(f.requests.length, 1);
  assert.ok(fs.existsSync(path.join(f.ownerRoot, 'my-issues-snapshot.json')));
});

test('registered workspace separates pending imports and edits a teammate schedule through the original scheduler', async t => {
  const f = await fixture(t);
  const first = await f.openWindow(), second = await f.openWindow();
  const bot = randomUUID();
  const workingDir = teammateWorkspaceDir(f.ownerRoot, bot);
  const dir = path.join(workingDir, '.cindy', 'automations');
  fs.mkdirSync(dir, { recursive: true });
  await recordProjectRoot(await captureProjectRoot(workingDir), () => assert.ok(!f.state.held));
  f.db.prepare("INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES (?, 'Test',1,1,1)").run(bot);
  f.db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES (?,?,1,?,1)")
    .run(randomUUID(), bot, JSON.stringify({ projectMode: true }));
  f.db.prepare("INSERT INTO sessions(id,status,source,workspace_kind,working_dir,project_dir,created_at,updated_at) VALUES ('task','active','desktop','project',?,?,1,1)")
    .run(workingDir, workingDir);
  const file = path.join(dir, 'schedules.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: [config] }));
  const approved = await read(await second.call(reconcile, [{ workingDir }]));
  assert.equal(approved.inserted, 1, JSON.stringify(approved));
  const other = path.join(f.root, 'outside');
  const pendingDir = path.join(other, '.cindy', 'automations');
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.copyFileSync(file, path.join(pendingDir, 'schedules.json'));
  await recordProjectRoot(await captureProjectRoot(other), () => assert.ok(!f.state.held));
  f.db.prepare("INSERT INTO sessions(id,status,source,workspace_kind,working_dir,project_dir,created_at,updated_at) VALUES ('other','active','desktop','project',?,?,1,1)")
    .run(other, other);
  const listed = await read(await first.call(pending));
  assert.equal(listed.length, 1, JSON.stringify(listed));
  assert.equal(listed[0].workingDir, other);
  assert.deepEqual((await read(await second.call(reconcile, [{ workingDir: other }]))).pendingImport, listed[0]);
  await denied(await second.call(reconcile, [{ workingDir: other, approvedHash: listed[0].configHash }]));
  await denied(await first.call(upsert, [{ workingDir: other, config }]));
  assert.equal(f.db.prepare('SELECT count(*) FROM schedules WHERE working_dir = ?').pluck().get(other), 0);
  const edit = { workingDir, config: { ...config, name: 'Edited' } };
  const updated = await read(await first.call(upsert, [edit]));
  assert.equal(updated.updated, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schedules[0].name, 'Edited');
  assert.equal(f.db.prepare('SELECT count(*) FROM schedules').pluck().get(), 1);
  f.beforeReply(f.hold);
  const deleted = await read(await second.call(remove, [{ workingDir, id: config.id }]));
  assert.equal(deleted.deleted, 1);
  assert.equal(f.db.prepare('SELECT count(*) FROM schedules').pluck().get(), 0);
});

test('checkout uses a registered repository and sync reports missing upstream without an external remote', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  const baseRepo = path.join(f.root, 'repo');
  fs.mkdirSync(baseRepo);
  const git = (...args: string[]) => execFileSync('git', ['-C', baseRepo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
  git('branch', 'feature');
  await recordProjectRoot(await captureProjectRoot(baseRepo), () => assert.ok(!f.state.held));
  const { status } = await read(await page.call('worktree:checkout', [{ baseRepo, branch: 'feature', action: 'status' }]));
  assert.equal(status.current, 'main');
  const reply = await read(await page.call('worktree:sync-branch', [{ baseRepo, branch: 'main', waitForResult: true }]));
  assert.equal(reply.status.blocked, 'no-remote');
  const operationId = randomUUID();
  let result = await read(await page.call('worktree:checkout', [{ baseRepo, action: 'switch', branch: 'feature',
    expected: status.current, fingerprint: status.fingerprint, strategy: 'carry', operationId }]));
  const lookup = [{ baseRepo, action: 'result', operationId }];
  const deadline = Date.now() + 60_000;
  while (result.pending) {
    assert.ok(Date.now() < deadline, 'checkout did not settle');
    result = await read(await page.call('worktree:checkout', lookup));
  }
  assert.equal(result.receipt?.to, 'feature', JSON.stringify(result));
  assert.equal(git('branch', '--show-current'), 'feature');
  const second = await f.openWindow();
  await denied(await second.call('worktree:checkout', lookup));
  assert.deepEqual(await read(await page.call('worktree:checkout', lookup)), result);
});

test('two windows reject borrowed tickets, Device Link and held requests before any work', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const note = ownerScopedUserDataPath('user-memory', 'note.md');
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, 'remember');
  const workingDir = f.root;
  const requests: Record<string, unknown[]> = {
    'maker:apply-new-maker-worktree-branch-pref': [{ baseRepo: workingDir, sourceBranch: 'main' }],
    [reset]: [], [feedback]: [input], [ask]: [question], [issues]: [{ force: true }], [pending]: [],
    [reconcile]: [{ workingDir }], [upsert]: [{ workingDir, config }], [remove]: [{ workingDir, id: config.id }],
    'worktree:checkout': [{ baseRepo: workingDir, action: 'status' }],
    'worktree:sync-branch': [{ baseRepo: workingDir, branch: 'main' }],
  };
  for (const { channel } of entries) await denied(await a.call(channel, requests[channel], b.ticket));
  f.state.device = true;
  for (const { channel } of entries) await denied(await b.call(channel, requests[channel]));
  f.state.device = false;
  f.hold();
  for (const { channel } of entries) await denied(await a.call(channel, requests[channel]));
  assert.equal(fs.readFileSync(note, 'utf8'), 'remember');
  assert.equal(fs.existsSync(path.join(f.profile, 'help-feedback-drafts.json')), false);
  assert.equal(f.db.prepare('SELECT count(*) FROM schedules').pluck().get(), 0);
  assert.deepEqual(f.requests, []);
  f.state.held = false;
  const resetAll = f.memory.resetAll.bind(f.memory);
  const paused = t.mock.method(f.memory, 'resetAll', (check?: () => void) => resetAll(() => {
    f.hold();
    check!();
  }));
  await denied(await b.call(reset));
  paused.mock.restore();
  assert.ok(f.state.held);
  assert.equal(fs.readFileSync(note, 'utf8'), 'remember');
  f.state.held = false;
  f.beforeReply(f.hold);
  assert.deepEqual(await read(await b.call(reset)), { removedCount: 1 });
  assert.equal(fs.existsSync(note), false);
});

test('draft staging checks hold and navigation while committed feedback survives hold', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const file = path.join(f.profile, 'help-feedback-drafts.json');
  const write = fs.promises.writeFile.bind(fs.promises);
  let staged = 0;
  t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (!String(args[0]).startsWith(file + '.')) return;
    if (++staged === 1) { f.hold(); f.state.held = false; }
    else if (staged === 2) await a.retire();
  });
  await denied(await a.call(feedback, [input]));
  await denied(await a.call(feedback, [input]));
  assert.equal(staged, 2);
  assert.deepEqual(fs.readdirSync(f.profile).filter(p => p.startsWith('help-feedback-drafts')), []);
  const rename = fs.promises.rename.bind(fs.promises);
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === file) f.hold();
  });
  const result = await read(await b.call(feedback, [input]));
  assert.ok(f.state.held);
  assert.equal(result.title, input.title);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [result]);
});

for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return', 'epoch'] as const) {
  test('losing ' + mode + ' at delivery suppresses the receipt without replay', async t => {
    const f = await fixture(t);
    const page = await f.openWindow();
    const abort = f.abort();
    let reached = false;
    f.beforeReply(async () => {
      reached = true;
      if (mode === 'abort') abort();
      if (mode === 'release') f.release();
      if (mode === 'cutover') f.state.live = false;
      if (mode === 'retire') await page.retire();
      if (mode === 'switch' || mode === 'return') f.switchOwner('owner-b');
      if (mode === 'return') f.switchOwner('owner-a');
      if (mode === 'epoch') { clearCurrentDbClient(f.client); setCurrentDbClient(f.client, 'owner-a'); }
    });
    await denied(await page.call(feedback, [input]));
    assert.ok(reached);
    const drafts = JSON.parse(fs.readFileSync(path.join(f.profile, 'help-feedback-drafts.json'), 'utf8'));
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].question, input.question);
  });
}
