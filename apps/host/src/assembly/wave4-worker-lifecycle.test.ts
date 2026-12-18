import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import type { HostIpcHandlerContext, HostIpcBinding } from '../ipc-bindings/index.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { Maker } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostOrca } from '../agent/orca.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostAuxiliaryModels, hostOneshotCredentials } from '../agent/auxiliary-models.js';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.js';
import { resolveReviewScope } from '../../../desktop/src/main/git-review/scopeResolver.js';
import { readStatus } from '../../../desktop/src/main/git-review/statusReader.js';

import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { type Logger } from '@cindy/maker-core';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { DOCUMENT_LIFETIME_MS } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { registerAgentProcess, resolveAgentProcessRegistration } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources } from './wiring/services.js';

configurePreRunWindowsJobAddon(hostRuntimeLayout().windowsProcessJobAddon ?? undefined);
configurePreRunPosixLauncher(hostRuntimeLayout().posixScopeLauncher ?? undefined);

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const family = 'wave4-worker-lifecycle';
const entries = HOST_IPC_FAMILIES[family];
const dirs = 'maker:set-extra-dirs';
const disable = 'maker:session:disable-orca';
const dispatch = 'maker:worker:dispatch-ui-assignment';
const acknowledge = 'maker:worker:acknowledge-done';
const archive = 'maker:worker:archive';
const generate = 'maker:schedule:generate-pre-run-hook';
const generateV2 = 'maker:schedule:generate-pre-run-hook:v2';
const terminate = 'process-monitor:terminate-agent';
const lifetime = 'internal:document-lifetime';
const readOwner = getActiveDataOwnerPushStamp;

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-lifecycle-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0, device: false, current: true, entered() {}, afterCommit() {}, beforeWrite() {},
    request: undefined as HostIpcHandlerContext | undefined };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current, 'cutover'); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);

  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const owner = readOwner();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'A', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = opened.db;
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'A');
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const hold = (value = true) => { state.held = value; state.generation++; };
  const ports = { profileHoldGeneration: () => state.generation, assertWritable: lease.assertCurrent,
    readOwnerStamp: readOwner, isOwnerBoundaryPending: () => false };
  const model = { id: 'local', name: 'Local', displayName: 'Local', efforts: ['medium'], defaultEffort: 'medium' };
  const provider = { id: 'provider', name: 'Local', source: 'user', connected: true, agents: ['codex'],
    routing: { codex: { authStrategy: 'api-key' } }, models: { codex: [model] } };
  const storage = new OwnerSessionStorage({ db: () => client });
  const maker = new Maker({
    storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
    agents: { codex: { async dispose() {}, capabilities: { availableModels: [model] }, async startSession() {
      const stop = Promise.withResolvers<void>();
      return { id: '<pending>', setInteractionResolver() {}, async *events() { await stop.promise; }, async close() { stop.resolve(); } };
    } } },
  } as never);
  const workDir = path.join(root, 'project');
  fs.mkdirSync(workDir);
  await storage.create({ id: 'lead', title: 'lead', workDir, workspaceKind: 'project',
    agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto' });
  const sends: string[] = [];
  let persisted = 0;
  const events = createEventHub();
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, hub: events,
    sessionControlAdmission: { profile, current: () => lease }, loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: saveAgentInputQueueSnapshot, readOwnerStamp: readOwner,
    readSession: async (id: string) => storage.get(id), sent: () => assert.fail(),
  });
  cleanups.push(() => queue.dispose());
  const orca = createHostOrca({
    profileDir: profile, ownerDir, current: () => true, getMaker: () => maker,
    input: { ...queue, profileHoldGeneration: ports.profileHoldGeneration, assertOrcaDispatchAllowed: ports.assertWritable,
      isHeldForDesktop: () => state.held, profileRouteStartupSignal: () => undefined,
      startPorts: () => ({ buildCreateOptsWithStderr: (opts: unknown) => opts, bindSession() {} }),
      closeRuntime: (id: string) => maker.closeSession(id),
      async send(id: string, _msg: unknown, _opts: unknown, options: { assertOrcaAuthority?(): void; persistUserMessage?: boolean }) {
        options?.assertOrcaAuthority?.();
        if (options?.persistUserMessage) sends.push(id);
        return { kind: 'session-dispatch', dispatched: true };
      } },
    selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches: new Map() },
    modelGroups: {}, readProviderViews: async () => [provider], assertProviderExecutionSupported() {},
    selfDeviceId: () => 'local', readClaudeApiKey: () => null, publish() {},
  } as never);
  cleanups.push(async () => {
    await maker.shutdown();
    await orca.close();
  });

  const current = () => state.current;
  const worktree = createHostWorktreeLifecycle(profile);
  const owners = createWave4RuntimeOwners({
    ...ports, profileDir: profile, instanceId: 'host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => maker, orca: () => orca,
    git: { isTurnRunning: () => false, getWorktree: () => worktree },
    captureDocument: (req, guard) => confirmations.captureDocument(req, readOwner, guard),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  let requests = 0;
  const gateway = http.createServer((req, res) => {
    req.resume();
    requests++;
    const content = '```js\nprocess.stdout.write("generated");\n```';
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { gateway.closeAllConnections(); gateway.close(); });
  const endpoint = 'http://127.0.0.1:' + (gateway.address() as import('node:net').AddressInfo).port;
  getModelAccessCredentialsStore().setServerCredentials(endpoint);
  fs.writeFileSync(path.join(ownerDir, 'auxiliary-model-settings.json'), JSON.stringify({ models: ['litellm-deepseek-v4-flash'] }));
  const auxiliary = createHostAuxiliaryModels({
    userDataDir: profile, getCatalog: getActiveCatalog, readModelDisableOverrides, readProviderOrder: () => [],
    expandRouteRef: () => [], refreshModelGroups: () => undefined, isCindyAiPaymentRequired: () => false,
    cindyAiProviderName: () => 'Cindy AI', publish() {}, log: logger, agent: () => null,
    credentials: hostOneshotCredentials({ profileDir: profile, providerConfig: () => null,
      hasCindyAiGateway: () => true, isHeld: () => state.held }),
    owner: { scopeKey: () => 'A', pushStamp: readOwner, boundaryPending: () => false },
    hold: { generation: ports.profileHoldGeneration, reason: () => null },
  });
  const services = {
    admission: lease, profileDir: profile, taskWriteAdmission: ports, eventHub: events, runtime: { owner: 'A' },
    captureWave4: owners.capture, inputQueue: queue,
    agentGraph: { maker }, currentGateway: () => ({ endpoint, credential: 'fixture' }), listProviders: async () => ({ providers: [] }),
    layout, hostLog: logger, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: auxiliary, generatedImages: {},
    interactionBroker: {}, profileHolds: {}, ownerBoundary: {}, assertHostIpcWritable: lease.assertCurrent,
  } as unknown as Parameters<typeof hostAssemblySources>[0] & Parameters<typeof batchTwoSources>[0];
  const second = batchTwoSources(services, {
    current, auxiliary, config: { readKey: () => null, publicViews: () => [] } as never,
    credentials: { read: () => assert.fail(), write: () => assert.fail() } as never,
    appPath: root, plugins: () => null, listCompanionDevices: async () => [],
    members: {
      getOrca: () => orca, getMaker: () => maker, profileHoldReason: () => state.held ? 'held' : null,
      async persistSessionFields(id, patch, beforeDirectoryCommit) {
        state.beforeWrite();
        await persistSessionFieldsWith({ captureOwnerScope: () => null, isOwnerScopeCurrent: current,
          broadcastSessionPatched() {}, applyContextWindowBudget: () => undefined }, id, patch, { beforeDirectoryCommit });
        persisted++;
        await state.afterCommit();
      },
    },
  });
  (await owners.beginStartup())({ current, second, im: { official: () => null }, rotate: () => assert.fail() });
  cleanups.push(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services));
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(f => f.family === family), ctx)[family];
  const traced: Record<string, HostIpcBinding> = {};
  for (const [channel, invoke] of Object.entries(bindings)) {
    traced[channel] = (args, req) => {
      state.request = req;
      state.entered();
      return state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => invoke(args, req)) : invoke(args, req);
    };
  }
  const mismatches: string[] = [];
  const route = createHostIpcRoute({ instanceId: 'host', entries, bindings: traced, readOwnerStamp: readOwner,
    assertWritable: ctx.assertWritable, log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event.channel); } });
  const token = randomUUID();
  const server = createHostServer({ instanceId: 'host', token, events, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, ipcRoute: route, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  cleanups.push(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  async function openWindow({ keepAlive = false } = {}) {
    const connection = randomUUID(), doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(state) { if (state.status === 'connected') ready.resolve(); } });
    cleanups.push(() => stream.stop());
    await ready.promise;
    async function post(channel: string, body: object, extra = {}, signal?: AbortSignal) {
      const entry = findHostIpcEntry(channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
          ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }), ...extra },
        signal, body: JSON.stringify({ ...body, owner }),
      });
      const payload = await response.json() as { result?: unknown; error?: { code: string; message: string } };
      return { status: response.status, ...payload };
    }
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.result;
    const renew = () => post(lifetime, { operation: 'renew', ticket, sent: Date.now() });
    if (keepAlive) {
      let pending: Promise<void> | undefined;
      let failure: unknown;
      const timer = setInterval(() => {
        if (pending) return;
        pending = renew().then(reply => assert.equal(reply.status, 200))
          .catch(error => { clearInterval(timer); failure = error; })
          .finally(() => { pending = undefined; });
      }, DOCUMENT_LIFETIME_MS / 3);
      cleanups.push(async () => { clearInterval(timer); await pending; });
      t.after(() => assert.ifError(failure));
    }
    const send = (channel: string, args: unknown[], extra = {}, signal?: AbortSignal) =>
      post(channel, { args, documentTicket: ticket }, extra, signal);
    return {
      connection, send, renew, retire: () => post(lifetime, { operation: 'retire', ticket }),
      async invoke(channel: string, ...args: unknown[]) {
        const response = await send(channel, args);
        assert.equal(response.status, 200, channel + ' ' + JSON.stringify(response));
        return response.result;
      },
    };
  }
  cleanups.unshift(() => assert.deepEqual(mismatches, []));
  const read = () => db.prepare("SELECT extra_dirs FROM sessions WHERE id='lead'").pluck().get();
  return { root, db, orca, workDir, sends, state, hold, openWindow, read, url, token, owner, release: occupancy.release,
    writes: () => persisted, requests: () => requests, second, queue };
}

test('directory persistence and Orca shutdown use the authenticated writer and allow a committed hold', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const dir = path.join(f.root, 'documents');
  await fs.promises.mkdir(dir);
  f.state.afterCommit = f.hold;
  assert.deepEqual(await a.invoke(dirs, 'lead', [dir]), [dir]);
  assert.equal(f.read(), JSON.stringify([dir]));
  assert.equal(f.writes(), 1);
  assert.ok(f.state.held);
  f.hold(false);
  f.db.exec("UPDATE sessions SET orca_role='lead' WHERE id='lead'");
  assert.deepEqual(await b.invoke(disable, 'lead'), { ok: true });
  assert.equal(f.db.prepare("SELECT orca_role FROM sessions WHERE id='lead'").pluck().get(), null);
  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sample = slow.first.find(ms => ms > 0);
    assert.ok(sample);
    t.diagnostic('seed=' + slow.seed + ' positive_ms=' + sample);
  }
});

test('the original team dispatches once, acknowledges only done and archives the captured worker', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  await f.orca.memberPorts.enableOrca('lead', { workerAgent: 'codex', model: 'local', providerId: 'provider',
    label: 'first', workerPermissionMode: 'auto' });
  const worker = f.db.prepare('SELECT id,session_id FROM orca_workers').get() as { id: string; session_id: string };
  assert.ok(worker);
  await f.queue.ensureQueueRestored(worker.session_id);
  const args = ['lead', worker.session_id, 'assignment', 1, false];
  await Promise.all([a.invoke(dispatch, ...args), b.invoke(dispatch, ...args)]);
  assert.deepEqual(f.sends, [worker.session_id]);
  const payload = { leadSessionId: 'lead', workerId: worker.id };
  const status = () => f.db.prepare('SELECT status FROM orca_workers WHERE id=?').pluck().get(worker.id);
  f.db.prepare("UPDATE orca_workers SET status='working' WHERE id=?").run(worker.id);
  assert.notEqual((await a.send(acknowledge, [payload])).status, 200);
  assert.equal(status(), 'working');
  f.db.prepare("UPDATE orca_workers SET status='done' WHERE id=?").run(worker.id);
  assert.partialDeepStrictEqual(await b.invoke(acknowledge, payload), { ok: true });
  assert.equal(status(), 'idle');
  assert.partialDeepStrictEqual(await a.invoke(archive, payload), { ok: true });
  assert.equal(f.db.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(worker.session_id), 'archived');
});

test('hook generation uses the captured local model endpoint and writes and tests its script once', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const result = await a.invoke(generate, { description: 'check the build', workingDir: f.workDir }) as
    { ok: boolean; filePath: string; test: { status: string } };
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(f.requests(), 1);
  assert.equal(path.dirname(result.filePath), path.join(f.workDir, 'scripts', 'schedule-checks'));
  assert.match(fs.readFileSync(result.filePath, 'utf8'), /generated/);
  assert.equal(result.test.status, 'passed');
});

test('Pi pre-run hook generation reaches the local model and rejects unknown engines before dispatch', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const payload = { description: 'check the build', workingDir: f.workDir };
  const rejected = await a.send(generateV2, [{ ...payload, agentKind: 'unknown-engine' }]);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.error?.code, 'INVALID_PARAMS');
  assert.equal(f.requests(), 0);
  const signal = new AbortController().signal;
  const stream = { id: a.connection, instance: 'host', owner: f.owner, signal };
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
    readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
  });
  const result = await proxy.invoke(findHostIpcEntry(generate)!, [{ ...payload, agentKind: 'pi' }], {
    id: randomUUID(), signal,
  }) as
    { ok: boolean; filePath: string; test: { status: string } };
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(f.requests(), 1);
  assert.equal(path.dirname(result.filePath), path.join(f.workDir, 'scripts', 'schedule-checks'));
  assert.equal(result.test.status, 'passed');
});

test('Git discards selected file, hunk and remainder and refuses push without a destination', async t => {
  const f = await fixture(t);
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-c', 'user.email=fixture@example.invalid',
    '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', ...args], { cwd: f.workDir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'local');
  git('config', '--local', 'core.autocrlf', 'false');
  const guide = path.join(f.workDir, 'guide.md');
  const scratch = path.join(f.workDir, 'scratch.txt');
  fs.writeFileSync(guide, 'one\n' + 'line\n'.repeat(30));
  git('add', '--', 'guide.md');
  git('commit', '-qm', 'fixture');
  fs.writeFileSync(scratch, 'temporary');
  const target = (name: string) => ({ path: name, oldPath: null, source: 'unstaged' });
  const sessionId = 'lead';
  const a = await f.openWindow({ keepAlive: true });
  await a.invoke('git-review:discard-file', { sessionId, targets: [target('scratch.txt')] });
  assert.equal(fs.existsSync(scratch), false);
  fs.writeFileSync(guide, fs.readFileSync(guide, 'utf8').replace('one', 'ONE') + 'appended\n');
  const status = await readStatus(await resolveReviewScope(sessionId));
  const diff = (await readDiffs(status.scope, status, {})).unstaged.find(entry => entry.path === 'guide.md');
  assert.ok(diff && diff.hunks.length === 2);
  await a.invoke('git-review:discard-hunk', { sessionId, diff, hunkIndex: diff.hunks[0].index });
  assert.match(fs.readFileSync(guide, 'utf8'), /^one\n[\s\S]*appended\n$/);
  fs.writeFileSync(scratch, 'temporary');
  await a.invoke('git-review:discard-all', { sessionId, targets: [target('guide.md'), target('scratch.txt')] });
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('remote'), '');
  const refusal = await a.send('git-review:push', [{ sessionId }]);
  assert.equal(refusal.error?.code, 'PUSH_NO_REMOTE', JSON.stringify(refusal));
});

test('termination verifies the registered process identity and only stops the disposable direct child', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)', '--', '--type=utility', 'node.mojom.NodeService'],
    { stdio: 'ignore' });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await once(child, 'spawn');
  const pid = child.pid!;
  const unregister = registerAgentProcess(pid, 'acp', 'task-host', 'lead');
  t.after(unregister);
  const processInstanceId = resolveAgentProcessRegistration(pid)!.instanceId;
  const wrong = await a.send(terminate, [{ pid, processInstanceId: randomUUID() }]);
  assert.equal(wrong.error?.code, 'NOT_FOUND', JSON.stringify(wrong));
  assert.deepEqual(await a.invoke(terminate, { pid, processInstanceId }), { pid, kind: 'acp' });
  await exited;
});

test('all mounted actions reject missing streams, wrong windows, web, device and held callers', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const sessionId = 'lead';
  const worker = { leadSessionId: sessionId, workerId: 'w' };
  const files = { sessionId, targets: [{ path: 'test.txt', source: 'unstaged', oldPath: null }] };
  const commands: [string, unknown[]][] = [
    ['git-review:discard-all', [files]], ['git-review:discard-file', [files]],
    ['git-review:discard-hunk', [{ sessionId, diff: {}, hunkIndex: 1 }]], ['git-review:push', [{ sessionId }]],
    [generate, [{ description: 'forbidden', workingDir: f.workDir }]],
    [generateV2, [{ description: 'forbidden', workingDir: f.workDir, agentKind: 'pi' }]], [disable, [sessionId]],
    [dirs, [sessionId, [f.root]]], [acknowledge, [worker]], [archive, [worker]],
    [dispatch, [sessionId, 'w', 'task', 1, false]], [terminate, [{ pid: process.pid, processInstanceId: 'invalid' }]],
  ];
  assert.deepEqual(entries.map(entry => entry.channel), commands.map(([channel]) => channel));
  for (const entry of entries) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.awaitsAcceptedWork, true);
    assert.deepEqual(entry.audience, ['local']);
  }
  for (const [key, args] of commands) {
    for (const extra of [{ 'x-cindy-model-connection': '' }, { 'x-cindy-model-connection': b.connection }, { cookie: 'web' }])
      assert.equal((await a.send(key, args, extra)).status, 403, key);
    f.state.device = true;
    assert.equal((await a.send(key, args)).error?.code, 'PERMISSION_DENIED', key);
    f.state.device = false;
    f.hold();
    assert.notEqual((await a.send(key, args)).status, 200, key);
    f.hold(false);
  }
  assert.equal(f.requests(), 0);
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.sends, []);
  assert.ok(f.second.engine());
  assert.equal(f.second.engine()?.restoreWorkspace, undefined);
  assert.equal((await a.retire()).status, 200);
  assert.equal((await a.renew()).status, 403);
  assert.equal((await a.send(dirs, ['lead', []])).status, 403);
});

test('a transient hold before the guarded directory update prevents any persistence', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const before = f.read();
  const dir = path.join(f.root, 'forbidden');
  fs.mkdirSync(dir);
  let hit = false;
  f.state.beforeWrite = () => { hit = true; f.hold(); f.hold(false); };
  assert.notEqual((await a.send(dirs, ['lead', [dir]])).status, 200);
  assert.ok(hit);
  assert.equal(f.writes(), 0);
  assert.equal(f.read(), before);
});

test('navigation while queued behind a session lock revokes the pending write', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const before = f.read();
  const dir = path.join(f.root, 'queued');
  fs.mkdirSync(dir);
  const entered = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  const blocking = withSendToSessionLock('lead', async () => { entered.resolve(); await go.promise; });
  await entered.promise;
  const received = Promise.withResolvers<void>();
  f.state.entered = received.resolve;
  const pending = a.send(dirs, ['lead', [dir]]);
  try {
    await Promise.race([received.promise, pending.then(() => assert.fail('Request was not bound'))]);
    assert.equal((await a.retire()).status, 200);
  } finally { go.resolve(); await blocking; }
  assert.notEqual((await pending).status, 200);
  assert.equal(f.writes(), 0);
  assert.equal(f.read(), before);
});

for (const fault of ['account', 'generation', 'lease', 'navigation', 'abort']) {
  test('a committed directory change is neither replayed nor delivered after ' + fault, async t => {
    const f = await fixture(t);
    const a = await f.openWindow();
    const dir = path.join(f.root, 'committed');
    fs.mkdirSync(dir);
    const stop = new AbortController();
    const done = Promise.withResolvers<void>();
    f.state.afterCommit = async () => {
      if (fault === 'account' || fault === 'generation') commitVolatileAppSession('cloud', fault === 'account' ? 'B' : 'A', true);
      if (fault === 'lease') f.release();
      if (fault === 'navigation') assert.equal((await a.retire()).status, 200);
      if (fault === 'abort') {
        const signal = f.state.request!.signal;
        stop.abort();
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      }
      done.resolve();
    };
    const response = a.send(dirs, ['lead', [dir]], {}, stop.signal);
    if (fault === 'abort') await assert.rejects(response, { name: 'AbortError' });
    else assert.notEqual((await response).status, 200);
    await done.promise;
    assert.equal(f.writes(), 1);
    assert.equal(f.read(), JSON.stringify([dir]));
  });
}
