import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { companionEnvironmentKey, createCompanionEnvironmentStore } from '../../../desktop/src/main/bot-import/environment.js';
import { setCompanionImportPorts } from '../../../desktop/src/main/bot-import/companionImportCore.js';
import type { CompanionImportPorts } from '../../../desktop/src/main/bot-import/companionImportPorts.js';
import { addBotImConnectionRecord, listBotImConnections } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { provisionDecoupledWorkspace, requestWorkspaceMove } from '../../../desktop/src/main/workspace-migration/service.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createCompanionImCleanup } from '../agent/companionImCleanupCore.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createWave4RuntimeOwners, type BatchTwoPorts } from '../agent/wave4/runtimeOwners.js';
import { createSessionSharedClosure } from '../agent/wave4/sessionRecordFinalizationCore.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { createMaintenanceServices } from './maintenance-services.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { completeProductionOwnerStartup } from './production-owner-startup.js';
import { wave4BotRecordsFamily } from './wave4-bot-records.js';
import { wireWave4BotRecords, type Wave4BotRecordsServices } from './wiring/wave4-bot-records.js';

const ACTION = 'maker:bot-lifecycle:action';

interface Profile { root: string; t: { after(step: () => unknown): void } }

async function lifecycle(context: TestContext, reopened?: Profile) {
  const steps: Array<() => unknown> = [];
  const close = async () => {
    let failure: unknown;
    while (steps.length) try { await steps.pop()!(); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  };
  const t = { after(step: () => unknown) { steps.push(step); } };
  const root = reopened?.root ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-lifecycle-')));
  if (reopened) reopened.t.after(close);
  else context.after(async () => { try { await close(); } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source, { recursive: true });
  const state = { held: false, generation: 0, onStop: undefined as undefined | (() => void),
    onRebuild: undefined as undefined | (() => unknown) };
  const busy = { running: false, recovering: false, pending: false, rebuild: 'rebuilt' };
  const occupancy = await admitHostProfile(profile, hostRuntimeLayout().drizzleDir, { target: profile, importSource: source,
    assertCurrent() {}, verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ admission: lease, userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const { db } = opened;
  if (!reopened) {
  db.prepare(`INSERT INTO sessions(id,title,working_dir,agent_kind,source,status,created_at,updated_at)
    VALUES ('canonical','Example','/','pi','bot','active',1,1)`).run();
  db.prepare(`INSERT INTO bot_profiles(id,display_name,status,current_version,canonical_session_id,created_at,updated_at)
    VALUES ('example','Example','active',1,'canonical',1,1)`).run();
  db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES ('v1','example',1,'{}',1)").run();
  db.prepare(`INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,created_at)
    VALUES ('example:canonical','example','canonical',1,'canonical',1)`).run();
  }
  const workspace = path.join(botProfileDir(ownerScopedUserDataPath(), 'example'), 'workspace');
  if (!reopened) fs.mkdirSync(workspace, { recursive: true });
  const readOwner = () => getActiveDataOwnerPushStamp();
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => lease.assertCurrent(), profileHoldGeneration: () => state.generation };
  const queue: string[] = [];
  let rebuilding = 0, peak = 0;
  const published: Array<Record<string, unknown>> = [];
  const inputQueue = {
    refreshCompanionResources() {},
    async stopCompanion(id: string, check: () => void) { check(); queue.push('stop:' + id); state.onStop?.(); },
    async closeRuntime(id: string) { queue.push('close:' + id); },
    withTaskInputSuspended: <T>(ids: string[], work: () => Promise<T>) => { queue.push('suspend:' + ids.join()); return work(); },
    isTurnRunning: () => busy.running,
    isTurnRecovering: () => busy.recovering,
    hasPendingQueuedWork: () => busy.pending,
    async rebuildCompanionContext(id: string, check: () => void) {
      check();
      if (busy.rebuild !== 'rebuilt') return busy.rebuild;
      queue.push('rebuild:' + id);
      peak = Math.max(peak, ++rebuilding);
      try {
        await state.onRebuild?.();
        check();
        queue.push('rebuilt:' + id);
        return 'rebuilt';
      } finally { rebuilding -= 1; }
    },
  };
  assert.ok(HOST_FAMILY_ASSEMBLY.includes(wave4BotRecordsFamily));
  const eventHub = { ...createEventHub(), publish(event: Record<string, unknown>) { published.push(event); return null; } };
  const services: Wave4BotRecordsServices = { captureMaintenance: () => null, admission: lease, agentGraph: null, inputQueue,
    hostLog: createLogger('bot-lifecycle-test'), captureWave4: () => null, eventHub, servicePath: Promise.resolve(), companionAssembly: null,
    hostCompanionImCleanup: { assertCleanable: () => assert.fail('no bot connections in this case'), cleanupForBot: () => assert.fail('no bot connections in this case') } };
  const assembly = testAssemblyContext({ profileDir: profile, admission: lease, localDbAdmission: authority, eventHub,
    ...wireWave4BotRecords(services) });
  const entries = HOST_IPC_FAMILIES['wave4-bot-records']!;
  const instanceId = randomUUID(), token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ instanceId, entries, bindings: wave4BotRecordsFamily.bind(assembly), readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: () => lease.assertCurrent(),
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); } });
  const owners = createWave4RuntimeOwners({ ...authority, profileDir: profile, instanceId, admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, check) => confirmations.captureDocument(req, readOwner, check) });
  t.after(owners.retire);
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current: () => true }));
  t.after(confirmations.close);
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true, readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, readOwner(), deliver) });
    },
    ipcRoute: route,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const owner = readOwner(), connection = randomUUID(), document = randomUUID();
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const send = async (channel: string, body: object) => {
    const entry = entries.find(item => item.channel === channel);
    const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
        ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) }, body: JSON.stringify({ ...body, owner }),
    });
    return { status: response.status, body: await response.json() };
  };
  const act = (request: object, documentTicket?: string) => send(ACTION, { args: [request], ...(documentTicket ? { documentTicket } : {}) });
  assert.equal((await act({ botId: 'example', action: 'pause' })).status, 403);
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    onState(next) { if (next.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  const lifetime = await send('internal:document-lifetime', { operation: 'open', born: Date.now() });
  assert.equal(lifetime.status, 200);
  const ticket: string = lifetime.body.result;
  const status = () => db.prepare("SELECT status FROM bot_profiles WHERE id='example'").pluck().get();
  const events = () => db.prepare("SELECT event_type FROM bot_lifecycle_events WHERE bot_id='example' ORDER BY created_at, rowid").pluck().all();
  const setStatus = (value: string) => db.prepare("UPDATE bot_profiles SET status=? WHERE id='example'").run(value);
  return { t, close, root, profile, db, client, lease, authority, services, owners,
    state, busy, queue, published, owner, workspace, status, setStatus, events, release: occupancy.release, peak: () => peak,
    act: (request: object) => act(request, ticket),
    retire: async () => assert.equal((await send('internal:document-lifetime', { operation: 'retire', ticket })).status, 200) };
}

async function deletable(context: TestContext, reopened?: Profile, secrets = new Map<string, string>()) {
  const f = await lifecycle(context, reopened);
  const { t, db, lease, state, authority, services, owners, profile, workspace } = f;
  const home = path.dirname(workspace), done: string[] = [];
  const keychain = { unlocked: true };
  const cloud = { retire: async (_id: string, _options: { keepLocalProject: boolean }): Promise<void> => {} };
  const scheduler = createHostScheduler({ profileHold: () => null, profileHoldGeneration: () => state.generation,
    logger: {}, publish: () => {}, teammateProjects: { captureHome: async () => null, readModelChain: () => assert.fail() },
    agents: () => ['claude-code'], listProviders: async () => [],
    workingDirectory: { resolveRecoveredWorkingDir: (_id: string, dir: string) => dir },
    quietArchive: {}, schedulerQueue: () => ({}),
    scriptBroker: {}, modelGroupStart: {}, agentHandoffPending: {}, onSilentStopSettled: () => () => {} } as never);
  const maintenance = createMaintenanceServices({ current: () => lease, scheduler, holdGeneration: () => state.generation,
    receiver: () => null, provisioning: () => null, assertWritable: () => lease.assertCurrent() });
  await scheduler.start({ maker: {} as never, getDb: () => f.client.drizzle as never });
  t.after(async () => { await maintenance.retire(); await scheduler.stop(); });
  const database = getCurrentDbClientSnapshot()!;
  const generation = { owner: f.owner, database, originalLease: lease, realm: 'global', graph: {}, queue: { profileHoldGeneration: () => state.generation } };
  completeProductionOwnerStartup(await owners.beginStartup(), { current: () => true, rotate: () => assert.fail('no key rotation'),
    im: { official: () => null }, batch: { realm: () => 'global' },
    second: { records: { busy: () => false }, publish(event: Record<string, unknown>) { f.published.push(event); },
      captureDeviceAuthority: () => null } as Partial<BatchTwoPorts> as BatchTwoPorts }, {
    ...generation, current: () => generation, registerWave4OwnerPorts: owners.registerOwnerPorts, captureWave4: owners.capture,
    worktrees: createHostWorktreeLifecycle(profile), onCompensationError: () => assert.fail('no compensation'),
    assertWritable: () => lease.assertCurrent(), sharedTasks: createSessionSharedClosure(database, () => null),
    finalization: { orca: { async endTeam() { return { ok: true as const }; } }, closeRuntime: async () => {}, markManuallyRenamed() {}, pinned() {}, async drainHistories() {},
      async clearAttention(id: string) { done.push('attention:' + id); }, async softDelete(id: string) { done.push('files:' + id); } },
  });
  const environment = createCompanionEnvironmentStore({ read: key => secrets.get(key) ?? null, remove: key => { secrets.delete(key); return true; },
    write(key, value) { secrets.set(key, value); return true; } });
  setCompanionImportPorts({ captureWrite: () => () => lease.assertCurrent(), environment } as Partial<CompanionImportPorts> as CompanionImportPorts);
  Object.assign(services, {
    captureMaintenance: maintenance.capture,
    captureWave4(request: Parameters<typeof owners.capture>[0]) {
      const page = owners.capture(request);
      return page && { ...page, operation: (area: string, name: string) => area === 'wallpaper'
        ? async ([id]: string[]) => { done.push('wallpaper:' + id); } : page.operation(area as 'records', name) };
    },
    agentGraph: { maker: { makerMemory: { closeStoresUnder(directory: string) {
      assert.equal(directory, home);
      done.push('memory:' + (fs.existsSync(home) ? fs.existsSync(workspace) ? 'in place' : 'project moved' : 'too late'));
    } } } },
    companionAssembly: { runtime: () => ({ retire(id: string, options: { keepLocalProject: boolean }) {
      done.push('cloud:' + id + ':' + options.keepLocalProject);
      return cloud.retire(id, options);
    } }) },
    hostCompanionImCleanup: createCompanionImCleanup({ profileDir: profile, ownerId: () => 'fixture', ownerRoot: () => ownerScopedUserDataPath(),
      credentials: { isAvailable: () => keychain.unlocked, encrypt: value => value, decrypt: value => value }, archiveLanes: async () => [], purgeSecrets(record) { done.push('bot:' + record.channel); },
      log: { warn() {} } }),
  });
  const addSchedule = (id: string, source: string, workingDir = workspace) => db.prepare(`INSERT INTO schedules (id, name, prompt, status, source, working_dir, cron_expr, timezone,
    agent_kind, notify_desktop, created_at, updated_at) VALUES (?, ?, 'check', 'paused', ?, ?, '0 9 * * *', 'UTC', 'claude-code', 0, 1, 1)`).run(id, id, source, workingDir);
  const schedules = () => db.prepare('SELECT id, working_dir AS dir FROM schedules ORDER BY id').all() as Array<{ id: string; dir: string }>;
  const remove = (options: object = {}) => f.act({ botId: 'example', action: 'delete', confirmName: 'Example', ...options });
  const task = (id = 'canonical') => db.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(id);
  return { ...f, home, done, cloud, keychain, secrets, environment, scheduler, addSchedule, schedules, remove, task };
}

async function neverRuns(f: Awaited<ReturnType<typeof deletable>>, id: string) {
  assert.deepEqual(f.schedules().map(row => row.id), [id]);
  const engine = f.scheduler.mcp.getScheduler();
  const { runId } = await engine.runNow(id);
  const run = (await engine.listRuns(id)).find(row => row.id === runId);
  assert.equal(run?.status, 'skipped', run?.errorMsg);
  assert.match(run?.resultText ?? '', /this buddy was deleted/);
}

test('deleting a companion on the Host removes its files, bots, schedules and tasks, and tells the owner windows', { timeout: 30_000 }, async t => {
  const f = await deletable(t);
  f.addSchedule('own', 'project');
  f.addSchedule('user', 'user');
  f.addSchedule('user-sub', 'user', path.join(f.workspace, 'nested'));
  const otherWorkspace = path.join(path.dirname(f.home), 'other', 'workspace');
  f.addSchedule('other', 'user', otherWorkspace);
  await addBotImConnectionRecord({ botId: 'example', channel: 'telegram' });
  const other = await addBotImConnectionRecord({ botId: 'other', channel: 'telegram' });
  assert.equal(await upsertRecentWorkdir(f.workspace, 1, process.platform, f.client), true);
  const removed = await f.remove({ keepLocalProject: false });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.result.status, 'deleted');
  assert.equal(removed.body.result.warnings, undefined);
  assert.equal(f.status(), undefined);
  assert.equal(f.task(), 'deleted');
  assert.equal(fs.existsSync(f.home), false);
  assert.deepEqual(f.schedules(), [{ id: 'other', dir: otherWorkspace }]);
  assert.deepEqual(listBotImConnections().map(row => row.id), [other.id]);
  assert.equal(f.db.prepare('SELECT count(*) FROM recent_workdirs').pluck().get(), 0);
  assert.deepEqual(f.done, ['bot:telegram', 'memory:in place', 'attention:canonical', 'files:canonical', 'cloud:example:false',
    'memory:in place', 'wallpaper:example']);
  const changed = f.published.slice(f.published.findIndex(event => event.type === 'session_changed')).filter(event => event.type !== 'subagent_runs_changed');
  const push = { type: 'plugin_push', ownerStamp: f.owner };
  assert.deepEqual(changed, [
    { type: 'session_changed', action: 'update', sessionId: 'canonical', status: 'deleted', patch: { status: 'deleted', source: 'desktop' } },
    { ...push, channel: 'local-db:recent-workdirs:changed', payload: { path: f.workspace } },
    { ...push, channel: 'maker:bot-lifecycle:changed', payload: { botId: 'example', action: 'delete' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner },
  ]);
});

test('companion deletion removes bindings to tasks deleted in this operation only', { timeout: 30_000 }, async t => {
  const f = await deletable(t);
  const other = path.join(f.root, 'outside');
  f.db.prepare("UPDATE sessions SET working_dir=? WHERE id='canonical'").run(f.workspace);
  const task = f.db.prepare("INSERT INTO sessions(id,title,working_dir,agent_kind,source,status,created_at,updated_at) VALUES (?, 'Task', ?, 'pi', 'desktop', ?, 1, 1)");
  task.run('project', path.join(f.workspace, 'nested'), 'active');
  task.run('previous', f.workspace, 'deleted');
  task.run('outside', other, 'active');
  for (const id of ['canonical', 'project', 'previous', 'outside']) {
    f.addSchedule(id, 'user', id === 'outside' ? f.workspace : other);
    f.db.prepare('UPDATE schedules SET target_session_id=? WHERE id=?').run(id, id);
  }

  const removed = await f.remove({ keepLocalProject: false });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.result.warnings, undefined);
  assert.equal(f.task('project'), 'deleted');
  assert.equal(f.task('canonical'), 'deleted');
  assert.deepEqual(f.schedules().map(row => row.id), ['outside', 'previous']);
});

test('keeping the project moves the files, their schedules and other tasks, and keeps the conversations as archived tasks', { timeout: 30_000 }, async t => {
  const f = await deletable(t);
  f.addSchedule('own', 'project');
  f.addSchedule('user', 'user');
  f.db.prepare("UPDATE sessions SET user_send_at=1 WHERE id='canonical'").run();
  f.db.prepare("INSERT INTO sessions(id,title,working_dir,agent_kind,source,status,created_at,updated_at) VALUES ('other','Other',?,'pi','desktop','active',1,1)").run(f.workspace);
  fs.writeFileSync(path.join(f.workspace, 'notes.md'), 'kept');
  const removed = await f.remove({ keepLocalProject: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.result.warnings, undefined);
  const dir = f.db.prepare("SELECT working_dir FROM sessions WHERE id='other'").pluck().get() as string;
  assert.equal(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8'), 'kept');
  assert.equal(fs.existsSync(f.home), false);
  assert.equal(f.status(), undefined);
  assert.equal(f.task(), 'archived');
  assert.equal(f.task('other'), 'active');
  assert.deepEqual(f.schedules(), [{ id: 'own', dir }, { id: 'user', dir }]);
  assert.deepEqual(f.done, ['memory:in place', 'cloud:example:true', 'memory:project moved', 'wallpaper:example']);
});

test('a companion whose bot secrets are locked away is not touched until they can be removed', { timeout: 30_000 }, async t => {
  const f = await deletable(t);
  f.addSchedule('own', 'project');
  const bot = await addBotImConnectionRecord({ botId: 'example', channel: 'telegram' });
  const secret = { version: 1 as const, env: { TOKEN: 'fixture-secret' }, mcp: [], credentials: [] };
  await f.environment.write(ownerScopedUserDataPath(), 'example', secret, () => {});
  f.keychain.unlocked = false;
  const refused = await f.remove({ keepLocalProject: true });
  assert.notEqual(refused.status, 200);
  assert.equal(f.status(), 'active');
  assert.equal(f.task(), 'active');
  assert.ok(fs.existsSync(f.workspace));
  assert.deepEqual(f.schedules(), [{ id: 'own', dir: f.workspace }]);
  assert.deepEqual(listBotImConnections().map(row => row.id), [bot.id]);
  assert.deepEqual(await f.environment.read(ownerScopedUserDataPath(), 'example', () => {}), secret);
  assert.deepEqual(f.done, []);
  f.keychain.unlocked = true;
  const removed = await f.remove({ keepLocalProject: false });
  assert.equal(removed.body.result?.status, 'deleted', JSON.stringify(removed.body));
  assert.deepEqual(listBotImConnections(), []);
  assert.equal(f.secrets.size, 0);
});

for (const reply of ['fails', 'never answers']) {
  test('a cloud copy whose removal ' + reply + ' does not hold up or undo the delete', { timeout: 60_000 }, async t => {
    const f = await deletable(t);
    f.cloud.retire = () => reply === 'fails' ? Promise.reject(new Error('offline')) : new Promise(() => {});
    const removed = await f.remove();
    assert.equal(removed.body.result?.status, 'deleted', JSON.stringify(removed.body));
    assert.equal(removed.body.result.warnings, undefined);
    assert.equal(fs.existsSync(f.home), false);
  });
}

for (const keepLocalProject of [true, false]) {
  test('a companion whose folder on another disk is gone can still be deleted, keeping the project: ' + keepLocalProject, { timeout: 30_000 }, async t => {
    const f = await deletable(t);
    const disk = path.join(f.root, 'disk');
    fs.mkdirSync(disk);
    fs.rmSync(f.workspace, { recursive: true });
    await provisionDecoupledWorkspace(ownerScopedUserDataPath(), 'example', disk);
    f.addSchedule('own', 'project');
    await addBotImConnectionRecord({ botId: 'example', channel: 'telegram' });
    fs.rmSync(fs.realpathSync(f.workspace), { recursive: true });
    const removed = await f.remove({ keepLocalProject });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.result.status, 'deleted');
    assert.equal(removed.body.result.warnings, undefined);
    assert.equal(f.status(), undefined);
    assert.equal(fs.existsSync(f.home), false);
    assert.deepEqual(fs.readdirSync(disk), []);
    assert.deepEqual(listBotImConnections(), []);
    if (keepLocalProject) await neverRuns(f, 'own');
    else assert.deepEqual(f.schedules(), []);
  });
}

for (const [again, history] of [[true, ''], [false, ''], [true, ' after an earlier move failed'], [false, ' after an earlier move failed']] as const) {
  test('losing power after the project moved but before the delete is saved: deleting again after a restart finishes, keeping the project: ' + again + history, { timeout: 30_000 }, async t => {
    const f = await deletable(t);
    if (history) {
      const owner = ownerScopedUserDataPath();
      await requestWorkspaceMove(owner, 'example', path.join(f.root, 'destination'), () => f.lease.assertCurrent());
      const moves = path.join(owner, 'workspace-migrations');
      const [journal, ...others] = fs.readdirSync(moves).filter(name => name.endsWith('.json')).map(name => path.join(moves, name));
      assert.deepEqual(others, []);
      fs.writeFileSync(journal!, JSON.stringify({ ...JSON.parse(fs.readFileSync(journal!, 'utf8')), phase: 'failed' }));
    }
    f.addSchedule('own', 'project');
    await addBotImConnectionRecord({ botId: 'example', channel: 'telegram' });
    fs.writeFileSync(path.join(f.workspace, 'notes.md'), 'kept');
    f.db.exec("CREATE TRIGGER power_loss BEFORE DELETE ON bot_profiles BEGIN SELECT RAISE(ABORT, 'power lost'); END");
    const cut = await f.remove({ keepLocalProject: true });
    assert.notEqual(cut.status, 200);
    assert.equal(f.status(), 'archived');
    assert.equal(fs.existsSync(f.workspace), false, 'the project had already moved');
    assert.ok(fs.existsSync(f.home));
    const kept = fs.readFileSync(path.join(f.home, '.cindy-retained-project'), 'utf8');
    f.db.exec('DROP TRIGGER power_loss');
    await f.close();
    const g = await deletable(t, f);
    const removed = await g.remove({ keepLocalProject: again });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.result.status, 'deleted');
    assert.equal(removed.body.result.warnings, undefined);
    assert.equal(g.status(), undefined);
    assert.equal(fs.existsSync(g.home), false);
    assert.deepEqual(listBotImConnections(), []);
    assert.equal(fs.readFileSync(path.join(kept, 'notes.md'), 'utf8'), 'kept', 'files already handed over are never deleted');
    assert.deepEqual(g.schedules().map(row => row.dir), [normalizeWorkingDirForStorage(kept)]);
  });
}

test('losing power while the project moves to another drive never costs the originals, even when an unrelated folder took its place', { timeout: 30_000 }, async t => {
  const f = await deletable(t);
  fs.writeFileSync(path.join(f.workspace, 'notes.md'), 'kept');
  const original = f.workspace + '.cindy-moved', rename = fs.promises.rename;
  let powered = false;
  t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (from === f.workspace && to !== original) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    if (!powered && path.basename(String(from)).startsWith('.cindy-moving-')) throw new Error('power lost');
    return rename(from, to);
  });
  assert.notEqual((await f.remove({ keepLocalProject: true })).status, 200);
  const { target } = JSON.parse(fs.readFileSync(path.join(f.home, '.cindy-retained-project'), 'utf8')) as { target: string };
  await f.close();
  powered = true;
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'mine.md'), 'someone else');
  const g = await deletable(t, f);
  assert.notEqual((await g.remove({ keepLocalProject: true })).status, 200);
  assert.equal(g.status(), 'archived');
  assert.equal(fs.readFileSync(path.join(original, 'notes.md'), 'utf8'), 'kept');
  assert.deepEqual(fs.readdirSync(target), ['mine.md']);
  fs.rmSync(target, { recursive: true });
  const removed = await g.remove({ keepLocalProject: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(fs.readdirSync(target), ['notes.md']);
  assert.equal(fs.existsSync(g.home), false);
  assert.equal(g.status(), undefined);
});

test('losing power right after the delete is saved leaves nothing that runs and no import secret another companion can read', { timeout: 30_000 }, async t => {
  const f = await deletable(t);
  f.addSchedule('own', 'project');
  const secret = { version: 1 as const, env: { TOKEN: 'fixture-secret' }, mcp: [], credentials: [] };
  const root = ownerScopedUserDataPath(), check = () => {};
  await f.environment.write(root, 'example', secret, check);
  f.services.eventHub.publish = event => { if (event.type === 'session_changed') f.state.generation++; };
  await f.remove({ keepLocalProject: false });
  assert.equal(f.status(), undefined);
  assert.ok(fs.existsSync(f.workspace));
  assert.ok(f.secrets.has(companionEnvironmentKey('example')));
  await f.close();
  const g = await deletable(t, f, f.secrets);
  await neverRuns(g, 'own');
  for (const other of ['other', 'example-2']) assert.equal(await g.environment.read(root, other, check), undefined);
  await g.environment.recoverRemovals(root, check, async id => !!g.db.prepare('SELECT 1 FROM bot_profiles WHERE id=?').get(id));
  assert.equal(g.secrets.size, 0, 'the next start removes the leftover secret');
});

test('pausing and resuming a companion on the Host stops its task and tells only the owner windows', async t => {
  const f = await lifecycle(t);
  const paused = await f.act({ botId: 'example', action: 'pause' });
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.deepEqual(paused.body.result, { botId: 'example', action: 'pause', status: 'paused',
    affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 } });
  assert.equal(f.status(), 'paused');
  assert.deepEqual(f.events(), ['pause-requested', 'paused']);
  assert.deepEqual(f.queue, ['stop:canonical', 'close:canonical']);
  const changed = { type: 'plugin_push', channel: 'maker:bot-lifecycle:changed', ownerStamp: f.owner };
  assert.deepEqual(f.published, [{ ...changed, payload: { botId: 'example', action: 'pause' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner }]);
  assert.equal(requiresNativeOwnerEvent(f.published[0]!), true, 'only the producing owner generation receives the notice');
  assert.equal(requiresNativeOwnerEvent({ ...changed, ownerStamp: undefined }), false);
  const resumed = await f.act({ botId: 'example', action: 'resume' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.result.status, 'active');
  assert.equal(f.status(), 'active');
  assert.deepEqual(f.events(), ['pause-requested', 'paused', 'resumed']);
  assert.deepEqual(f.queue, ['stop:canonical', 'close:canonical']);
  assert.deepEqual(f.published.slice(2), [{ ...changed, payload: { botId: 'example', action: 'resume' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner }]);
});

test('delete is refused before touching the companion while its schedules cannot be changed', async t => {
  const f = await lifecycle(t);
  const refused = await f.act({ botId: 'example', action: 'delete', confirmName: 'Example' });
  assert.notEqual(refused.status, 200);
  assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(refused.body));
  assert.equal(f.status(), 'active');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.queue, []);
  assert.deepEqual(f.published, []);
  assert.ok(fs.existsSync(f.workspace));
});

test('a pause without the original window or writer changes nothing it has not already committed', async t => {
  const f = await lifecycle(t);
  f.state.held = true;
  assert.notEqual((await f.act({ botId: 'example', action: 'pause' })).status, 200);
  f.state.held = false;
  f.state.generation++;
  f.state.onStop = () => { f.state.generation++; };
  const handed = await f.act({ botId: 'example', action: 'pause' });
  assert.notEqual(handed.status, 200);
  assert.equal(f.status(), 'paused');
  assert.deepEqual(f.events(), ['pause-requested']);
  assert.deepEqual(f.published, []);
  f.state.onStop = undefined;
  await f.retire();
  assert.notEqual((await f.act({ botId: 'example', action: 'resume' })).status, 200);
  f.release();
  assert.notEqual((await f.act({ botId: 'example', action: 'resume' })).status, 200);
  assert.equal(f.status(), 'paused');
  assert.deepEqual(f.events(), ['pause-requested']);
  assert.deepEqual(f.published, []);
});

const restart = { botId: 'example', action: 'restart' };

test('restarting a companion rebuilds only its original session once and tells only the owner windows', async t => {
  const f = await lifecycle(t);
  f.setStatus('error');
  const restarted = await f.act(restart);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.deepEqual(restarted.body.result, { botId: 'example', action: 'restart', status: 'active',
    affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 } });
  assert.equal(f.status(), 'active');
  assert.deepEqual(f.queue, ['rebuild:canonical', 'rebuilt:canonical'], 'the queue is never stopped, cleared or closed');
  const changed = { type: 'plugin_push', channel: 'maker:bot-lifecycle:changed', ownerStamp: f.owner };
  assert.deepEqual(f.published, [{ ...changed, payload: { botId: 'example', action: 'restart' } },
    { type: 'companion_roster_changed', ownerStamp: f.owner }]);
  assert.equal(requiresNativeOwnerEvent(f.published[0]!), true);
});

test('a busy companion keeps its work and queued messages and is never reported as restarted', async t => {
  const f = await lifecycle(t);
  f.setStatus('error');
  for (const flag of ['running', 'recovering', 'pending'] as const) {
    f.busy[flag] = true;
    const refused = await f.act(restart);
    assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED', flag + ': ' + JSON.stringify(refused.body));
    f.busy[flag] = false;
  }
  f.busy.rebuild = 'busy';
  const raced = await f.act(restart);
  assert.equal(raced.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(raced.body));
  assert.equal(f.status(), 'error');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.queue, []);
  assert.deepEqual(f.published, []);
});

test('a restart that loses its writer, Host generation or window while rebuilding never reports success', async t => {
  const f = await lifecycle(t);
  f.setStatus('error');
  const losses: Array<[string, () => unknown]> = [
    ['hold', () => { f.state.held = true; }],
    ['generation', () => { f.state.generation++; }],
    ['window', () => f.retire()],
  ];
  for (const [label, lose] of losses) {
    f.state.onRebuild = lose;
    const result = await f.act(restart);
    assert.notEqual(result.status, 200, label + ': ' + JSON.stringify(result.body));
    f.state.onRebuild = undefined;
    f.state.held = false;
  }
  assert.deepEqual(f.queue, ['rebuild:canonical', 'rebuild:canonical', 'rebuild:canonical'], 'no rebuild commits after the loss');
  assert.equal(f.status(), 'error');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.published, []);
});

test('two restarts at once never rebuild together and each rebuilds the original session once', async t => {
  const f = await lifecycle(t);
  const gate = Promise.withResolvers<void>();
  f.state.onRebuild = () => { f.state.onRebuild = undefined; return gate.promise; };
  const first = f.act(restart);
  const second = f.act(restart);
  // real-wait: give a second restart that skipped the companion lock time to start its own rebuild
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(f.queue, ['rebuild:canonical']);
  gate.resolve();
  const results = await Promise.all([first, second]);
  for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(f.queue, ['rebuild:canonical', 'rebuilt:canonical', 'rebuild:canonical', 'rebuilt:canonical']);
  assert.equal(f.peak(), 1);
  assert.equal(f.status(), 'active');
});
