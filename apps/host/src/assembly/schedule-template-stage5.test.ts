import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostOrca } from '../agent/orca.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { randomUUID } from 'node:crypto';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { bindMaintenanceScheduleMount, withScheduleTemplate } from './maintenance-schedule-mount.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { BUILTIN_TEMPLATES, Scheduler } from '@cindy/maker-scheduler';
import { schedules, sessions, scheduleRuns, scheduleSessionLatestRuns, botSessionLinks, messages, recentWorkdirs, projectAutomationConsents } from '../../../desktop/src/main/localDb/schema.ts';
import { getCurrentDbClientSnapshot, clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { captureTemplatePeer, templateCreateChannel } from '../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.ts';
import { createFromScheduleTemplate } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.ts';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostScheduler } from '../agent/scheduler.ts';
import { createScheduleTemplateTarget } from '../agent/maintenance/scheduleTemplateCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { createMaintenanceServices } from './maintenance-services.js';
import { assembleScheduleTemplate } from './schedule-template-stage5.ts';

async function fixture(t: test.TestContext, admitted?: string) {
  const profile = admitted ?? await realpath(await mkdtemp(path.join(os.tmpdir(), 'schedule-template-')));
  const filename = path.join(profile, 'fixture.sqlite');
  const db = new Database(filename);
  for (const table of [schedules, sessions, scheduleRuns, scheduleSessionLatestRuns, botSessionLinks, messages, recentWorkdirs, projectAutomationConsents]) {
    const columns = Object.values(getTableColumns(table)).map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE ' + getTableName(table) + '(' + columns.join(',') + ')');
  }
  const reader = new Database(filename, { readonly: true });
  t.after(async () => { clearCurrentDbClient(); reader.close(); db.close(); if (!admitted) await rm(profile, { recursive: true, force: true }); });
  const target = drizzle(db);
  configureHostOwner({ userDataDir: profile, ownerId: 'a' });
  setCurrentDbClient({ drizzle: target, withMemberDatabase: (op: (db: Database.Database) => unknown) => { const result = op(db); state.after(); return result; } } as never, 'a');
  const state = { lease: 1, connection: 1, document: true, published: 0, timers: 0,
    after: () => {}, before: async () => {}, committed: async () => {} };
  const storage = new DrizzleScheduleStorage(() => target as never, () => {}, undefined, undefined, {
    prepare: async () => { await state.before(); return state.committed; },
  });
  const scheduler = new Scheduler({ storage, runner: { fire: () => assert.fail('unexpected dispatch') },
    createBackgroundInterval: () => { state.timers++; return assert.fail('unexpected scheduler loop'); } });
  scheduler.on('changed', () => { state.published++; });
  const assembly = assembleScheduleTemplate({
    profileDir: profile, admission() {
      const lease = state.lease;
      return { profile, assertCurrent() { assert.equal(state.lease, lease, 'lease retired'); } };
    },
    nativeDocument: (handle: string) => handle === 'local-main' ? () => state.document : null,
    scheduler: { createFromTemplate(raw, auth) {
      return createFromScheduleTemplate(raw, auth, {
        projects: async () => reader.prepare('SELECT path FROM recent_workdirs').pluck().all() as string[],
        session: async id => reader.prepare('SELECT id FROM sessions WHERE id = ?').get(id),
      },
        fn => fn({ scheduler, storage }));
    } },
  });
  const raw = { templateId: 'pr-gatekeeper' };
  let delivery: (() => boolean) | undefined;
  const reply = (check: () => boolean) => { delivery = check; };
  const signal = new AbortController().signal;
  const device = (shared = false) => {
    const link = captureTemplatePeer('phone', () => true, () => true, () => String(state.connection));
    return link.run(() => runDeviceLinkInvokeContext({ channel: templateCreateChannel, controllerDeviceId: 'phone',
      ...(shared ? { sharedTask: {} as never } : {}) }, () => assembly.device(raw, signal, reply)));
  };
  const native = (handle = 'local-main', input: unknown = raw) => assembly.native(handle, input, signal, reply);
  return { profile, target, db, state, device, native, assembly, delivered: () => delivery?.(),
    count: () => reader.prepare('SELECT count(*) FROM schedules').pluck().get() };
}

test('one native document and one paired controller can create user schedules while external and shared callers write nothing', async t => {
  const f = await fixture(t);
  const fingerprint = async () => {
    const entries = await readdir(f.profile, { withFileTypes: true, recursive: true });
    return Promise.all(entries.sort((a, b) => a.name.localeCompare(b.name)).map(async entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(f.profile, file), entry.isFile() ? createHash('sha256').update(await readFile(file)).digest('hex') : null];
    }));
  };
  const before = await fingerprint();
  await assert.rejects(f.native('external-frame'), /PERMISSION_DENIED/);
  await assert.rejects(async () => f.device(true), /PERMISSION_DENIED/);
  for (const template of BUILTIN_TEMPLATES) {
    const raw = { templateId: template.id, paramValues: Object.fromEntries((template.parameters ?? []).map(p => [p.key, 'fixture'])) };
    await assert.rejects(f.native('local-main', { ...raw, overrides: { preRunHook: { command: 'fixture' } } }), /INVALID_PARAMS/);
  }
  for (const raw of [{ templateId: 'unknown' }, { templateId: 'pr-gatekeeper', extra: true },
    { templateId: 'domain-radar', paramValues: { topic: 'a'.repeat(1025) } },
    JSON.parse('{"templateId":"pr-gatekeeper","overrides":{"__proto__":null}}')])
    await assert.rejects(f.native('local-main', raw), /INVALID_PARAMS/);
  await assert.rejects(f.native('local-main', { templateId: 'pr-gatekeeper', overrides: { targetSessionId: 'foreign' } }), /PERMISSION_DENIED/);
  assert.deepEqual(await fingerprint(), before);
  assert.deepEqual([f.count(), f.state.published, f.state.timers], [0, 0, 0]);
  await f.native();
  await f.device();
  assert.deepEqual([f.count(), f.state.published, f.state.timers], [2, 2, 0]);
});

test('original lease, document and controller survive the reply-origin barrier only while current', async t => {
  const f = await fixture(t);
  for (const change of ['lease', 'reconnect', 'document', 'none'] as const) {
    const paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.state.before = () => { paused.resolve(); return release.promise; };
    const request = change === 'reconnect' ? f.device() : f.native();
    await Promise.race([paused.promise, request.then(() => assert.fail('barrier skipped'))]);
    if (change === 'lease') f.state.lease++;
    if (change === 'reconnect') f.state.connection++;
    if (change === 'document') f.state.document = false;
    release.resolve();
    if (change === 'none') {
      await request;
      assert.deepEqual([f.count(), f.state.published, f.state.timers], [1, 1, 0]);
    } else {
      await assert.rejects(request);
      assert.deepEqual([f.count(), f.state.published, f.state.timers], [0, 0, 0]);
    }
    f.state.document = true;
  }
});

test('a committed row survives a later hold while an account change prevents delivery', async t => {
  const f = await fixture(t);
  f.state.committed = async () => { f.state.lease++; };
  await f.native();
  assert.equal(f.delivered(), true);
  f.state.committed = async () => { configureHostOwner({ userDataDir: f.profile, ownerId: 'b' }); };
  await assert.rejects(f.native(), /PERMISSION_DENIED/);
  assert.equal(f.count(), 2);
  assert.equal(f.delivered(), false);
  assert.equal(f.state.published, 1);
  await f.assembly.drain();
});

function schedulerFixture(f: Awaited<ReturnType<typeof fixture>>, localProjects = false) {
  const changes: unknown[] = [];
  const recoveredDirs = new Map<string, string>();
  const host = createHostScheduler({ profileHold: () => null, profileHoldGeneration: () => f.state.lease,
    logger: {}, publish: (event: { type: string }) => { if (event.type === 'changed') changes.push(event); },
    teammateProjects: localProjects ? { captureHome: async () => null, readModelChain: () => assert.fail() } : undefined,
    agents: () => ['claude-code'], listProviders: async () => [],
    workingDirectory: { resolveRecoveredWorkingDir: (id: string, dir: string) => recoveredDirs.get(id) ?? dir },
    quietArchive: {}, schedulerQueue: () => ({}), scriptBroker: {}, modelGroupStart: {},
    agentHandoffPending: {}, onSilentStopSettled: () => () => {},
  } as never);
  return { host, changes, recoveredDirs };
}

test('offline companion cleanup removes schedules by effective workspace and clears only its consent', async t => {
  const f = await fixture(t);
  const { host, recoveredDirs } = schedulerFixture(f, true);
  const lease = { assertCurrent() {} };
  const services = createMaintenanceServices({
    current: () => lease, scheduler: host, holdGeneration: () => f.state.lease,
    receiver: () => null, provisioning: () => null, assertWritable() {},
  });
  assert.throws(() => services.capture()!.companionSchedules(), /Scheduler retired/);
  const dir = path.join(f.profile, 'companion'), other = path.join(f.profile, 'other');
  await mkdir(dir);
  await mkdir(other);
  await host.start({ maker: {} as never, getDb: () => f.target as never });
  try {
    const add = f.db.prepare("INSERT INTO schedules (id, name, status, source, working_dir) VALUES (?, ?, 'paused', ?, ?)");
    add.run('own', 'companion', 'project', dir);
    add.run('manual', 'manual', 'user', dir);
    add.run('peer', 'other', 'project', other);
    const session = f.db.prepare("INSERT INTO sessions (id, status, working_dir, remote_host_id) VALUES (?, 'active', ?, ?)");
    session.run('outside', other, null);
    session.run('inside', path.join(dir, 'nested'), null);
    session.run('remote', dir, 'ssh-host');
    session.run('recovered', dir, null);
    const inactive = f.db.prepare('INSERT INTO sessions (id, status, working_dir, source) VALUES (?, ?, ?, ?)');
    inactive.run('deleted-inside', 'deleted', dir, 'desktop');
    inactive.run('deleted-outside', 'deleted', other, 'desktop');
    inactive.run('restorable', 'archived', other, 'desktop');
    inactive.run('managed', 'archived', dir, 'bot');
    recoveredDirs.set('recovered', other);
    const bound = f.db.prepare("INSERT INTO schedules (id, name, status, source, working_dir, target_session_id) VALUES (?, 'bound', 'paused', 'user', ?, ?)");
    bound.run('moved-out', dir, 'outside');
    bound.run('moved-in', other, 'inside');
    bound.run('no-old-dir', null, 'inside');
    bound.run('recovered', dir, 'recovered');
    bound.run('remote', dir, 'remote');
    bound.run('unknown', dir, 'missing');
    const persistent = f.db.prepare("INSERT INTO schedules (id, name, status, source, working_dir, target_session_id, persistent_session) VALUES (?, 'persistent', 'paused', 'user', ?, ?, 1)");
    persistent.run('fallback-outside', other, 'deleted-inside');
    persistent.run('fallback-inside', dir, 'deleted-outside');
    persistent.run('fallback-missing', dir, 'missing');
    persistent.run('fallback-managed', other, 'managed');
    persistent.run('restorable', dir, 'restorable');
    persistent.run('persistent-remote', dir, 'remote');
    persistent.run('dialogue', dir, 'deleted-inside');
    f.db.prepare("UPDATE schedules SET workspace_kind = 'dialogue' WHERE id = 'dialogue'").run();
    persistent.run('remote-primary', dir, 'deleted-outside');
    f.db.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'deleted-outside'").run();
    f.db.prepare("UPDATE schedules SET primary_host_key = 'local' WHERE id = 'remote-primary'").run();
    bound.run('script-inside', dir, 'outside');
    bound.run('script-outside', other, 'inside');
    f.db.prepare("UPDATE schedules SET execution_mode = 'script' WHERE id IN ('script-inside', 'script-outside')").run();
    const consent = f.db.prepare("INSERT INTO project_automation_consents (working_dir, consented_at, config_hash) VALUES (?, 1, 'hash')");
    consent.run(dir.replaceAll('\\', '/'));
    consent.run(other.replaceAll('\\', '/'));
    const remaining = () => f.db.prepare('SELECT id FROM schedules ORDER BY id').pluck().all();
    const expected = [
      'dialogue', 'fallback-managed', 'fallback-outside', 'moved-out', 'peer', 'persistent-remote',
      'recovered', 'remote', 'remote-primary', 'restorable', 'script-outside', 'unknown',
    ];
    const schedules = services.capture()!.companionSchedules();
    let finishes = 0;
    await schedules.remove(dir, {
      assertCurrent: lease.assertCurrent,
      async finish(check) {
        check();
        assert.deepEqual(remaining(), expected);
        assert.deepEqual(f.db.prepare('SELECT working_dir FROM project_automation_consents').pluck().all(), [other.replaceAll('\\', '/')]);
        finishes++;
      },
    });
    assert.equal(finishes, 1);
    assert.deepEqual(remaining(), expected);
    host.beginStop();
    await assert.rejects(schedules.remove(other, { assertCurrent() {}, finish: async () => assert.fail() }), /Scheduler retired/);
    assert.deepEqual(remaining(), expected);
  } finally { await services.retire(); await host.stop(); }
});

test('the started Host scheduler creates a user template from its own assembly and publishes once', async t => {
  const f = await fixture(t);
  const { host, changes } = schedulerFixture(f);
  const assembly = assembleScheduleTemplate({ scheduler: host, profileDir: f.profile,
    nativeDocument: (handle: string) => () => handle === 'main',
    admission: () => ({ profile: f.profile, assertCurrent() {} }) });
  const invoke = () => assembly.native('main', { templateId: 'pr-gatekeeper' }, new AbortController().signal, () => {});
  await assert.rejects(invoke(), /not ready|authority changed/i);
  await host.start({ maker: {} as never, getDb: () => f.target as never });
  try {
    const running = host.getSchedulerIfInitialized();
    const retired = invoke();
    f.state.lease++;
    await assert.rejects(retired, /authority changed/i);
    assert.deepEqual([f.count(), changes.length], [0, 0]);
    const result = await invoke();
    assert.equal(host.getSchedulerIfInitialized(), running);
    assert.equal(result.notify.desktop, false);
    assert.equal(f.count(), 1);
    assert.equal(changes.length, 1);
    assert.equal(result.source ?? 'user', 'user');
  } finally { await assembly.drain(); await host.stop(); }
});

test('project registration and target session must still exist when the template is inserted', async t => {
  const f = await fixture(t);
  const project = await mkdtemp(path.join(f.profile, 'project-'));
  const addProject = () => f.db.prepare('INSERT INTO recent_workdirs (path) VALUES (?)').run(project);
  const addSession = () => f.db.prepare('INSERT INTO sessions (id) VALUES (?)').run('bound');
  const raw = { templateId: 'pr-gatekeeper', overrides: {
    workingDir: project, targetSessionId: 'bound', model: 'fixture-model', fastMode: 'ultrafast',
  } };
  addProject();
  addSession();
  f.state.before = async () => { f.db.prepare('DELETE FROM recent_workdirs WHERE path = ?').run(project); };
  await assert.rejects(f.native('local-main', raw), /project registration changed/);
  addProject();
  f.state.before = async () => { f.db.prepare('DELETE FROM sessions WHERE id = ?').run('bound'); };
  await assert.rejects(f.native('local-main', raw), /target session changed/);
  assert.deepEqual([f.count(), f.state.published, f.state.timers], [0, 0, 0]);
  addSession();
  f.state.before = async () => {};
  const created = await f.native('local-main', raw);
  assert.deepEqual([created.workingDir, created.targetSessionId, created.model, created.fastMode],
    [project, 'bound', 'fixture-model', 'ultrafast']);
  assert.deepEqual([f.count(), f.state.published, f.state.timers], [1, 1, 0]);
});

async function targetFixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'template-target-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, live: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  const lease = occupancy.admission!;
  const f = await fixture(t, profile);
  const { host, changes } = schedulerFixture(f);
  const services = createMaintenanceServices({
    scheduler: host, current: () => lease, holdGeneration: () => f.state.lease,
    assertWritable: () => lease.assertCurrent(), receiver: () => null, provisioning: () => null,
  });
  const start = () => host.start({ maker: {} as never, getDb: () => f.target as never });
  await start();
  t.after(async () => {
    await services.retire();
    await host.stop();
    await occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  return { ...f, host, services, changes, start, admission: state, lease, release: occupancy.release };
}

test('maintenance returns the committed template once during hold without starting a new writer', async t => {
  const f = await targetFixture(t);
  const writer = f.services.capture()!;
  const original = f.host.getSchedulerIfInitialized();
  f.state.after = () => { if (f.count()) { f.admission.held = true; f.state.lease++; } };
  const result = await writer.createFromTemplate!({ templateId: 'pr-gatekeeper' }, {
    check: writer.assertCurrent, deliver: writer.deliver,
  });
  assert.ok(result.id);
  assert.equal(f.host.getSchedulerIfInitialized(), original);
  assert.equal(f.services.capture(), null);
  assert.deepEqual([f.count(), f.changes.length], [1, 1]);
});

const phoneDraft = { templateId: 'pr-gatekeeper', paramValues: {}, overrides: { preRunHook: null, fastMode: 'ultrafast' } };

function paired(f: Awaited<ReturnType<typeof targetFixture>>) {
  const target = createScheduleTemplateTarget(f.services.capture);
  const origin = { channel: templateCreateChannel, controllerDeviceId: 'phone' };
  const peer = captureTemplatePeer('phone', () => true, () => true, () => String(f.state.connection));
  return {
    target, origin,
    call: (...args: unknown[]) => peer.run(() => runDeviceLinkInvokeContext(origin, () => target.device(...args))),
  };
}

test('a controller requires the original target authorization and cannot smuggle a hook or native context', async t => {
  const f = await targetFixture(t);
  const { target, origin, call } = paired(f);
  await assert.rejects(target.device(phoneDraft), /PERMISSION_DENIED/);
  await assert.rejects(runDeviceLinkInvokeContext(origin, () => target.device(phoneDraft)), /PERMISSION_DENIED/);
  await assert.rejects(call(phoneDraft, { document: 'window' }), /INVALID_PARAMS/);
  await assert.rejects(call({ ...phoneDraft, overrides: { preRunHook: { command: 'invalid' } } }), /INVALID_PARAMS/);
  const pending = call(phoneDraft);
  f.state.connection++;
  await assert.rejects(pending, /PERMISSION_DENIED/);
  assert.equal(f.count(), 0);
  await assert.rejects(call(phoneDraft), /PERMISSION_DENIED/);
  const result = await paired(f).call(phoneDraft);
  assert.ok(result.id);
  assert.equal(result.fastMode, 'ultrafast');
  assert.deepEqual([f.count(), f.changes.length], [1, 1]);
});

test('a replacement scheduler never inherits an accepted creation', async t => {
  const f = await targetFixture(t);
  const first = f.host.getSchedulerIfInitialized();
  const captured = f.services.capture()!;
  const pending = assert.rejects(paired(f).call(phoneDraft));
  await f.host.stop();
  await pending;
  await f.start();
  assert.ok(f.host.getSchedulerIfInitialized());
  assert.notEqual(f.host.getSchedulerIfInitialized(), first);
  assert.throws(() => captured.createFromTemplate!(phoneDraft, { check: captured.assertCurrent, deliver: captured.deliver }), /Scheduler retired/);
  assert.deepEqual([f.count(), f.changes.length], [0, 0]);
});

test('retirement drains an outstanding template and a transient hold invalidates its write generation', async t => {
  const f = await targetFixture(t);
  const { call } = paired(f);
  const held = call(phoneDraft);
  f.state.lease++;
  await assert.rejects(held);
  const pending = call(phoneDraft);
  const rejected = assert.rejects(pending, /retired/);
  await f.services.retire();
  await rejected;
  assert.deepEqual([f.count(), f.changes.length], [0, 0]);
});

test('the original database is required even for a committed device reply', async t => {
  const f = await targetFixture(t);
  f.state.after = () => { if (f.count()) clearCurrentDbClient(); };
  await assert.rejects(paired(f).call(phoneDraft), /PERMISSION_DENIED/);
  assert.deepEqual([f.count(), f.changes.length], [1, 0]);
});

test('only the connected native document creates a template and its committed reply survives hold', async t => {
  const f = await targetFixture(t);
  const instanceId = randomUUID();
  const token = randomUUID();
  const entry = findHostIpcEntry(templateCreateChannel)!;
  const current = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const confirmations = createHostConfirmations({ current: () => !!current() });
  const bindings = bindMaintenanceScheduleMount(() => ({ capture: f.services.capture, getMaker: () => null }));
  const route = createHostIpcRoute({
    instanceId, entries: [entry], bindings: { [entry.channel]: bindings[entry.channel] },
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => f.lease.assertCurrent(), log() {},
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), readSessionOwnerStamp: current, isOwnerReady: () => !!current(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => {
        const owner = current();
        return owner && register(doc, owner, deliver);
      } });
    },
    ipcRoute: route,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const streams: ReturnType<typeof startHostEventStream>[] = [];
  t.after(async () => {
    for (const stream of streams) stream.stop();
    confirmations.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function open() {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = async (name: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
        'x-cindy-ipc-contract': hostIpcFingerprint(entry) }, body: JSON.stringify({ ...body, owner }),
    });
    assert.equal((await post(entry.channel, { args: [phoneDraft] })).status, 403);
    const ready = Promise.withResolvers<void>();
    streams.push(startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {},
    }));
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      ticket, call: (input: unknown, documentTicket = ticket) => post(entry.channel, { args: [input], documentTicket }),
      retire: () => post('internal:document-lifetime', { operation: 'retire', ticket }),
    };
  }
  const first = await open(), second = await open();
  assert.equal((await second.call(phoneDraft, first.ticket)).status, 403);
  assert.equal((await first.call({ ...phoneDraft, overrides: { preRunHook: { command: 'invalid' } } })).status, 400);
  assert.equal((await first.call({ ...phoneDraft, controllerDeviceId: 'phone' })).status, 400);
  assert.equal((await first.retire()).status, 200);
  assert.equal((await first.call(phoneDraft)).status, 403);
  assert.equal(f.count(), 0);
  f.state.after = () => { if (f.count()) { f.admission.held = true; f.state.lease++; } };
  const reply = await second.call(phoneDraft);
  const body = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(body));
  assert.ok(body.result.id);
  assert.equal(body.result.fastMode, 'ultrafast');
  assert.notEqual((await second.call(phoneDraft)).status, 200);
  assert.deepEqual([f.count(), f.changes.length], [1, 1]);
});

test('paired mobile requests go to the admitted Host scheduler over Device Link', async t => {
  const f = await targetFixture(t);
  configureAppDataDir(f.profile);
  f.db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const hub = createEventHub();
  const ownerDir = ownerScopedUserDataPath();
  await mkdir(ownerDir, { recursive: true });
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const orca = createHostOrca({
    profileDir: f.profile, ownerDir, input, current: () => getActiveDataOwnerPushStamp().dataOwnerId === 'a',
    getMaker: () => undefined, selection: { pendingSwitches: new Map() },
    selfDeviceId: () => 'host', publish: hub.publish, t: (key: string) => key,
  } as never);
  const devices = ['host', 'ios', 'android'];
  const relay = await startClassicDeviceLinkRelay({ devices } as never);
  const link = createHostDeviceLink({
    profileDir: f.profile, worktree: createHostWorktreeLifecycle(f.profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: 'unexpected ' + route } }),
    subscribe: hub.subscribe, getOrca: () => orca, schedules: withScheduleTemplate(f.host.operations, f.services.capture),
    profileHold: () => f.admission.held ? 'held' : null, profileHoldGeneration: () => f.state.lease,
    deviceDirectory: async () => devices,
  } as never);
  async function online(check: () => boolean) {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, 'loopback connection timed out');
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  try {
    await orca.initialize();
    await link.setEnabled(true);
    await online(() => link.state().status === 'online');
    for (const platform of ['ios', 'android']) {
      const phone = new DeviceLinkClient({
        getWsUrl: () => relay.url, getToken: async () => 'synthetic-' + platform,
        getHello: () => ({ deviceName: platform, platform, appVersion: 'test', remoteControlEnabled: false }),
        createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
      } as never);
      try {
        phone.start();
        await online(() => phone.getStatus() === 'online');
        await phone.openLink('host', { controllerName: platform, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
        const call = (...args: unknown[]) => phone.invoke('host', { channel: templateCreateChannel, args });
        const count = Number(f.count());
        assert.equal((await call(phoneDraft, {})).ok, false);
        assert.equal((await call({ ...phoneDraft, overrides: { preRunHook: { command: 'invalid' } } })).ok, false);
        assert.equal(f.count(), count);
        const draft = platform === 'ios' ? phoneDraft : {
          templateId: 'pr-gatekeeper', overrides: { fastMode: 'ultrafast', model: 'fixture', intervalMs: null },
        };
        f.state.after = () => { if (Number(f.count()) > count) { f.admission.held = true; f.state.lease++; } };
        const reply = await call(draft);
        assert.ok(reply.ok, JSON.stringify(reply));
        assert.equal((reply.result as { fastMode: string }).fastMode, 'ultrafast');
        assert.equal((await call(draft)).ok, false);
        assert.deepEqual([f.count(), f.changes.length], [count + 1, count + 1]);
        f.admission.held = false;
      } finally { phone.stop(); }
    }
  } finally { await link.stop(); await relay.close(); await orca.close(); }
});
