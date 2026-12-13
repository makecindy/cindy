import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { BUILTIN_TEMPLATES, Scheduler } from '@cindy/maker-scheduler';
import { schedules, sessions, scheduleRuns, scheduleSessionLatestRuns, botSessionLinks, messages, recentWorkdirs } from '../../../desktop/src/main/localDb/schema.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { captureTemplatePeer, templateCreateChannel } from '../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.ts';
import { createFromScheduleTemplate } from '../../../desktop/src/main/maker-ipc/scheduleOperationsCore.ts';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostScheduler } from '../agent/scheduler.ts';
import { assembleScheduleTemplate } from './schedule-template-stage5.ts';

async function fixture(t: test.TestContext) {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'schedule-template-')));
  const filename = path.join(profile, 'fixture.sqlite');
  const db = new Database(filename);
  for (const table of [schedules, sessions, scheduleRuns, scheduleSessionLatestRuns, botSessionLinks, messages, recentWorkdirs]) {
    const columns = Object.values(getTableColumns(table)).map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE ' + getTableName(table) + '(' + columns.join(',') + ')');
  }
  const reader = new Database(filename, { readonly: true });
  t.after(async () => { clearCurrentDbClient(); reader.close(); db.close(); await rm(profile, { recursive: true, force: true }); });
  const target = drizzle(db);
  configureHostOwner({ userDataDir: profile, ownerId: 'a' });
  setCurrentDbClient({ drizzle: target, withMemberDatabase: (op: (db: Database.Database) => unknown) => op(db) } as never, 'a');
  const state = { lease: 1, connection: 1, document: true, published: 0, timers: 0,
    before: async () => {}, committed: async () => {} };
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

test('the started Host scheduler creates a user template from its own assembly and publishes once', async t => {
  const f = await fixture(t);
  const changes: unknown[] = [];
  const host = createHostScheduler({ profileHold: () => null, profileHoldGeneration: () => f.state.lease,
    logger: {}, publish: (event: { type: string }) => { if (event.type === 'changed') changes.push(event); },
    agents: () => ['claude-code'], listProviders: async () => [], workingDirectory: {},
    quietArchive: {}, schedulerQueue: () => ({}), scriptBroker: {}, modelGroupStart: {},
    agentHandoffPending: {}, onSilentStopSettled: () => () => {},
  } as never);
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
