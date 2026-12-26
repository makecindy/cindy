import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Maker, createConsoleLogger } from '@cindy/maker-core';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint, checkHostIpcValue } from '@cindy/maker-shared/host-ipc-registry';
import { isAppSessionBoundaryPending, onAppSessionInvalidated, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { dbSlimmingResultPath } from '../../../desktop/src/main/localDb/maintenanceStore.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { getClaudeSessionBackgroundActivity, noteClaudeSessionTurnState, observePluginEngineEvent, resetClaudeBackgroundActivityForTests } from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createDesktopScanner } from '../agent/profile-coexistence.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { createMaintenanceServices } from './maintenance-services.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { batchThreeSources, createSessionControlAdmission } from './wiring/services.js';
import { wireWave4Maintenance } from './wiring/wave4-maintenance.js';

const cleanup = 'worktree:cleanup-idle';
const last = 'local-db:maintenance:last-result';
const family = 'wave4-maintenance';
const lifetime = 'internal:document-lifetime';
const entries = HOST_IPC_FAMILIES[family];

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'maintenance-ipc-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const state = {
    held: false, generation: 0, device: false, duringRead: undefined as undefined | (() => void),
    after: undefined as undefined | (() => void | Promise<void>),
    mapResult: undefined as undefined | ((result: unknown) => unknown),
  };
  const changeHold = () => { state.held = !state.held; state.generation++; };
  const cutover = new AbortController();
  t.after(() => cutover.abort());
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent: () => cutover.signal.throwIfAborted(),
    async verifyRetirement(profilePath) {
      return {
        profile: profilePath, inventory: 'complete', writerPids: await createDesktopScanner(profilePath)(),
        telegram: 'unused', discord: 'unused', feishu: 'unused',
      };
    },
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner' });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  const events = createEventHub();
  const holdGeneration = () => state.generation;
  const createMaker = () => new Maker({
    agents: {}, storage: new OwnerSessionStorage({ db: () => client }),
    logger: createConsoleLogger('maintenance'),
  });
  const maker = createMaker();
  const sessionControlAdmission = createSessionControlAdmission(
    lease, () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated,
  );
  assert.ok(sessionControlAdmission);
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, hub: events,
    statDirectory: fs.stat, readSession: getSessionRowSnapshotStrict, sessionControlAdmission,
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent,
  };
  const heldReason = () => state.held ? 'held' : null;

  const deny = (): never => assert.fail('Unexpected unrelated service');
  const graph = { maker };
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, instanceId: 'host', profileDir: profile, admission: () => lease,
    heldReason, maker: () => graph.maker, orca: deny,
    captureDocument: (req, check) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, check),
  });
  const registered = new Map<string, AbortSignal>();
  const controllers = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
      registered.set(reg.document, reg.signal);
    },
  }));
  const scheduler = createHostScheduler({ profileHold: heldReason } as Parameters<typeof createHostScheduler>[0]);
  const maintenance = createMaintenanceServices({
    current: sessionControlAdmission.current, holdGeneration, assertWritable: lease.assertCurrent,
    scheduler, receiver: () => null, provisioning: () => null,
  });
  t.after(async () => {
    controllers.close();
    state.held = false;
    await owners.retire();
    await maintenance.retire();
    await queue.dispose();
    sessionControlAdmission.dispose();
    resetClaudeBackgroundActivityForTests();
    clearCurrentDbClient(client);
    opened.db.close();
  });
  const services = {
    profileDir: profile, admission: lease, eventHub: events, runtime: { owner: 'owner' },
    inputQueue: queue, agentGraph: graph, layout, account: { realm: 'global' }, sessionControlAdmission,
    hostLog: console, hostWriteRefusal: heldReason, captureMaintenance: maintenance.capture,
    assertHostIpcWritable: lease.assertCurrent, taskWriteAdmission, captureWave4: owners.capture,
  };
  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current, layout, idleMaintenance: () => null, plugins: deny, groupEntry: deny, market: { catalog: deny },
    refresh: deny, invalidate: deny, sessionCreated: deny, codexAuthInjection: deny,
    background(id) { state.duringRead?.(); return getClaudeSessionBackgroundActivity(id); },
    getScheduler: scheduler.getSchedulerIfInitialized,
  });
  (await owners.beginStartup())({ current, third, rotate: deny, im: { official: deny } });
  const wired = wireWave4Maintenance(services);
  const calls: string[] = [];
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === family);
  const ctx = createHostAssemblyContext({
    ...services, ...wired, assertWritable: lease.assertCurrent, localDbAdmission: taskWriteAdmission,
    profileHoldGeneration: holdGeneration,
  } as unknown as Parameters<typeof createHostAssemblyContext>[0], families);
  const bindings = assembleHostFamilies(families, ctx)[family];
  const owner = getActiveDataOwnerPushStamp(), instance = 'host', token = randomUUID();
  const ipcRoute = createHostIpcRoute({
    entries, instanceId: instance, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable,
    bindings: Object.fromEntries(Object.entries(bindings).map(([channel, invoke]) => {
      const dispatch = async (...args: Parameters<typeof invoke>) => {
        const result = await (state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel },
          () => invoke(...args)) : invoke(...args));
        calls.push(channel);
        await state.after?.();
        return state.mapResult ? state.mapResult(result) : result;
      };
      return [channel, dispatch];
    })),
  });
  assert.equal(nativeWindowPublicKey.asymmetricKeyType, 'ed25519');
  const server = createHostServer({
    instanceId: instance, token, ipcRoute, events, nativeWindowPublicKey,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, deliver: () => boolean) => attach(id, owner, deliver) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window(role: 'main' | 'secondary') {
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const frame = {
      parent: null, isDestroyed: () => false,
      url: 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : ''),
    };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => role === 'main' ? win : null, fromSender: () => win,
      secondary: () => role === 'secondary', trusted: candidate => candidate === win, shell: address => address === 'file:///index.html',
    });
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream, onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: value => context.diagnostic(role + ' ' + value.status),
      onEvent: event => assert.notEqual(event.type, 'host_wallpaper_progress'),
      onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    });
    t.after(() => sse.stop());
    await ready.promise;
    const born = Date.now(), ts = born.toString(16).padStart(12, '0');
    const doc = { id: ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15), abort: new AbortController() };
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
    const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
    assert.ok(proof);
    const post = async (channel: string, body: object, mode?: string) => {
      const request = new Headers({ ...headers, 'x-cindy-ipc-document': doc.id, 'content-type': 'application/json' });
      const entry = entries.find(e => e.channel === channel);
      if (entry) request.set('x-cindy-ipc-contract', hostIpcFingerprint(entry));
      if (mode === 'no-stream') request.delete('x-cindy-model-connection');
      if (mode === 'web') request.set('origin', 'https://example.invalid');
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: request, body: JSON.stringify({ ...body, owner }),
      });
      const payload = await response.json();
      if (entry && response.ok) assert.equal(checkHostIpcValue(entry.result, payload.result), null);
      return { status: response.status, body: payload };
    };
    const open = await post(lifetime, { operation: 'open', born, windowBinding: proof.metadata });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const ticket = open.body.result;
    return {
      ticket,
      invoke: (channel: string, args: unknown[], mode?: string, documentTicket = ticket) =>
        post(channel, { args, documentTicket }, mode),
      async close() {
        const signal = registered.get(doc.id);
        assert.ok(signal && !signal.aborted);
        const closed = once(signal, 'abort', { signal: AbortSignal.timeout(5000) });
        sse.stop();
        await closed;
      },
    };
  }
  const [a, b] = await Promise.all([window('main'), window('secondary')]);
  return { root, profile, createMaker, db: opened.db, a, b, calls, graph, maker, state, changeHold, queue, release: occupancy.release };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function checkouts(f: Fixture, names: string[]) {
  const repo = path.join(f.root, 'repo');
  await fs.mkdir(repo);
  await fs.mkdir(path.join(f.profile, '.dev-instances'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid',
    '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'start');
  const insert = f.db.prepare(`INSERT INTO sessions(id,title,source,status,workspace_kind,working_dir,project_dir,created_at,updated_at)
    VALUES (?, 'tree', 'desktop', 'archived', 'project', ?, ?, 1, 1)`);
  const paths = names.map(id => {
    const tree = path.join(repo, '.cindy-worktrees', id);
    git('worktree', 'add', '--detach', tree);
    insert.run(id, tree, repo);
    return tree;
  });
  const input = { baseRepo: repo, paths, force: true, allowUnpushed: true, deleteMergedBranches: false };
  const exists = async () => Promise.all(paths.map(p => fs.stat(p).then(s => s.isDirectory(), e => {
    assert.equal(e.code, 'ENOENT');
    return false;
  })));
  return { input, exists };
}

test('local maintenance requires an authenticated connection and a ticket from the requesting window', async t => {
  const f = await fixture(t);
  const { input, exists } = await checkouts(f, ['idle']);
  for (const [channel, args] of [[cleanup, [input]], [last, []]] as const) {
    const entry = entries.find(e => e.channel === channel)!;
    assert.deepEqual(entry.audience, ['local']);
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.access, channel === last ? 'read' : 'write');
    if (channel === cleanup) assert.equal(entry.awaitsAcceptedWork, true);
    for (const mode of ['web', 'no-stream']) {
      const response = await f.a.invoke(channel, [...args], mode);
      assert.equal(response.status, 403, JSON.stringify(response));
    }
    assert.notEqual((await f.b.invoke(channel, [...args], undefined, f.a.ticket)).status, 200);
    f.state.device = true;
    assert.notEqual((await f.b.invoke(channel, [...args])).status, 200);
    f.state.device = false;
  }
  assert.notEqual((await f.b.invoke(cleanup, [{ ...input, force: 'true' }])).status, 200);
  assert.notEqual((await f.a.invoke(last, ['foreign'])).status, 200);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await exists(), [true]);
});

test('last maintenance report is cold, owner scoped and checked again before delivery', async t => {
  const f = await fixture(t);
  const file = dbSlimmingResultPath(f.profile);
  const read = () => f.a.invoke(last, []);
  const failed = {
    id: randomUUID(), status: 'failed', finishedAt: 5, archiveAgeMonths: '7-days',
    reason: 'backup-failed', originalDatabaseRestored: true,
  };
  const result = {
    id: randomUUID(), status: 'completed', finishedAt: 10, archiveAgeMonths: 3, deletedTaskCount: 1,
    archivedTaskCount: 2, messageCount: 3, beforeBytes: 30, afterBytes: 20, reclaimedBytes: 10, backupCreated: true,
  };
  assert.equal((await read()).body.result, null);
  await fs.writeFile(file, JSON.stringify({ ...failed, ownerId: 'foreign' }));
  assert.equal((await read()).body.result, null);
  await fs.writeFile(file, JSON.stringify({ ...failed, ownerId: 'owner' }));
  assert.deepEqual((await read()).body.result, failed);
  await fs.writeFile(file, JSON.stringify({ ...result, ownerId: 'owner' }));
  const before = await fs.readFile(file);
  assert.deepEqual((await f.b.invoke(last, [])).body.result, result);
  f.state.after = () => { commitVolatileAppSession('cloud', 'owner', true); };
  const stale = await read();
  assert.notEqual(stale.status, 200);
  assert.equal(stale.body.result, undefined);
  assert.deepEqual(await fs.readFile(file), before);
  assert.deepEqual(f.calls, Array(5).fill(last));
});

test('cleanup keeps foreign, busy and stale checkouts and returns the committed removal across hold', async t => {
  const f = await fixture(t);
  const { input, exists } = await checkouts(f, ['idle', 'background']);
  const run = () => f.b.invoke(cleanup, [input]);
  const foreign = path.join(f.root, 'unowned');
  await fs.mkdir(foreign);
  assert.notEqual((await f.a.invoke(cleanup, [{ ...input, paths: [foreign] }])).status, 200);
  assert.ok((await fs.stat(foreign)).isDirectory());
  f.state.duringRead = () => { f.graph.maker = f.createMaker(); };
  assert.notEqual((await run()).status, 200);
  assert.notEqual(f.graph.maker, f.maker);
  f.graph.maker = f.maker;
  f.state.duringRead = () => { f.state.duringRead = undefined; f.changeHold(); };
  assert.notEqual((await run()).status, 200);
  assert.ok(f.state.held);
  assert.deepEqual(await exists(), [true, true]);
  f.changeHold();
  noteClaudeSessionTurnState('background', true);
  noteClaudeSessionTurnState('background', false);
  observePluginEngineEvent('background', { type: 'text', data: 'working', turnScope: 'background' });
  assert.ok(getClaudeSessionBackgroundActivity('background'));
  f.state.after = () => {
    f.changeHold();
    f.queue.holdForDesktop('held');
  };
  const response = await run();
  assert.equal(response.status, 200, JSON.stringify(response));
  assert.ok(f.state.held);
  assert.equal(response.body.result.removedCount, 1);
  assert.equal(response.body.result.results.find((r: { path: string }) => r.path === input.paths[1]).ok, false);
  assert.deepEqual(await exists(), [false, true]);
  assert.deepEqual(f.calls, [cleanup]);
});

for (const fault of ['owner', 'lease', 'stream']) {
  test('cleanup withholds the committed receipt after loss of ' + fault, async t => {
    const f = await fixture(t);
    const { input, exists } = await checkouts(f, ['idle']);
    let revoked = false;
    f.state.after = async () => {
      if (fault === 'owner') commitVolatileAppSession('cloud', 'other', true);
      if (fault === 'lease') f.release();
      if (fault === 'stream') await f.a.close();
      revoked = true;
    };
    const response = await f.a.invoke(cleanup, [input]);
    assert.ok(revoked);
    assert.deepEqual(f.calls, [cleanup]);
    assert.deepEqual(await exists(), [false]);
    assert.notEqual(response.status, 200);
    assert.equal(response.body.result, undefined);
  });
}

test('cleanup contract accepts nullable reclaimedBytes at total and item levels', async t => {
  const entry = entries.find(e => e.channel === cleanup)!;
  assert.equal(checkHostIpcValue(entry.result, {
    removedCount: 1,
    reclaimedBytes: null,
    results: [{ path: '/tmp/wt-a', name: 'wt-a', ok: true, reclaimedBytes: null }],
  }), null);
  assert.equal(checkHostIpcValue(entry.result, {
    removedCount: 2,
    reclaimedBytes: null,
    results: [
      { path: '/tmp/wt-a', name: 'wt-a', ok: true, reclaimedBytes: 128 },
      { path: '/tmp/wt-b', name: 'wt-b', ok: true, reclaimedBytes: null },
    ],
  }), null);
  assert.notEqual(checkHostIpcValue(entry.result, {
    removedCount: 1,
    reclaimedBytes: '128',
    results: [],
  }), null);
  assert.notEqual(checkHostIpcValue(entry.result, {
    removedCount: 1,
    reclaimedBytes: 0,
    results: [{ path: '/tmp/wt-a', name: 'wt-a', ok: true, reclaimedBytes: '0' }],
  }), null);
  const f = await fixture(t);
  const { input, exists } = await checkouts(f, ['unmeasured']);
  f.state.mapResult = raw => {
    const cleaned = raw as { removedCount: number; results: Array<{ path: string; name: string; ok: boolean; branchDeleted?: boolean }> };
    return {
      ...cleaned,
      reclaimedBytes: null,
      results: cleaned.results.map(item => ({ ...item, reclaimedBytes: null })),
    };
  };
  const response = await f.a.invoke(cleanup, [input]);
  assert.equal(response.status, 200, JSON.stringify(response));
  assert.equal(response.body.result.removedCount, 1);
  assert.equal(response.body.result.reclaimedBytes, null);
  assert.equal(response.body.result.results[0].reclaimedBytes, null);
  assert.deepEqual(await exists(), [false]);
});
