import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sharedTaskGuestPeer } from '@cindy/device-link';
import { Scheduler } from '@cindy/maker-scheduler';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { configureHostOwner } from '../claude-auth.mjs';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { runDeviceCommand, withDeviceOperation } from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { templateCreateChannel } from '../../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.js';
import { createFromScheduleTemplate } from '../../../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { DrizzleScheduleStorage } from '../../../../desktop/src/main/scheduler-host/storage.js';
import { schedules, sessions, scheduleRuns, scheduleSessionLatestRuns, botSessionLinks, messages, recentWorkdirs } from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureWindow, createDeviceOperationOrigin, type OperationAuthority } from './deviceOperationOrigin.js';

const command = 'desktop-cmd:run';

async function setup(t: TestContext) {
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm10-device-')));
  const cwd = path.join(profileDir, 'picked');
  fs.mkdirSync(cwd);
  const cleanup = { close: () => {} };
  t.after(() => { cleanup.close(); fs.rmSync(profileDir, { recursive: true, force: true }); });
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  const state = { lease: true, link: {}, active: true, doc: {}, hold: 1, spawns: 0, delivered: () => false };
  const register = (check: () => boolean) => { state.delivered = check; };
  const signal = new AbortController().signal;
  const request: HostIpcHandlerContext = {
    caller: 'local', callerDocument: 'doc', owner: getActiveDataOwnerPushStamp(), signal,
    pickedProject: await captureProjectRoot(cwd), nativeHostInstance: 'host', registerReplyCheck: register,
  };
  const guest = sharedTaskGuestPeer('share', 'member', 'phone');
  const origin = createDeviceOperationOrigin({
    profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(state.lease); },
    admission: () => ({ profile: profileDir, assertCurrent() { assert.ok(state.lease); } }),
    document: handle => handle === request ? { connection: state.doc, assertCurrent() { assert.ok(state.doc); } } : null,
    controller: id => id === 'phone' || id === guest ? { connection: state.link, assertCurrent() { assert.ok(state.active); } } : null,
  });
  const raw = { cmdLine: 'fixture', cwd };
  function execute(input: typeof raw) {
    assert.deepEqual(input, raw);
    ++state.spawns;
    return execFileSync(process.execPath, ['-p', 'process.cwd()'], { cwd: input.cwd, encoding: 'utf8' }).trim();
  }
  function device<T>(channel: string, run: () => T, shared = false) {
    return runDeviceLinkInvokeContext({ channel, controllerDeviceId: 'phone', ...(shared ? { sharedTask: {} as never } : {}) },
      () => withDeviceOperation(() => assert.ok(state.active), run));
  }
  return { guest, cleanup, profileDir, state, register, signal, origin, request, raw, execute, device };
}

test('only the original controller, command and live device operation may dispatch', async t => {
  const f = await setup(t);
  const capture = () => f.origin.captureController('phone');
  assert.throws(capture);
  assert.throws(() => runDeviceLinkInvokeContext({ channel: command, controllerDeviceId: 'phone' }, capture));
  assert.throws(() => runDeviceLinkInvokeContext({ channel: command, controllerDeviceId: f.guest }, () =>
    withDeviceOperation(() => assert.ok(f.state.active), () => f.origin.captureController(f.guest))));
  assert.throws(() => f.device(templateCreateChannel, capture));
  assert.throws(() => f.device(command, capture, true));
  assert.throws(() => f.device(command, () => f.origin.captureController('other')));
  const check = f.device(command, capture);
  assert.throws(check);
  assert.throws(() => f.device(command, check));
  const run = (change: () => void) => f.device(command, () =>
    runDeviceCommand(f.raw, capture(), async () => { change(); return { allowed: true }; }, async input => f.execute(input)));
  await assert.rejects(run(() => { f.state.link = {}; }));
  await assert.rejects(run(() => { ++f.state.hold; }));
  await assert.rejects(run(() => { f.state.active = false; }));
  assert.equal(f.state.spawns, 0);
  f.state.active = true;
  assert.equal(await run(() => {}), f.raw.cwd);
  assert.equal(f.state.spawns, 1);
});

test('native command takes the picked physical directory and delivers after a hold change', async t => {
  const f = await setup(t);
  const execute = async ({ assertAtSpawn, ...input }: typeof f.raw & { assertAtSpawn(): void }) => {
    assertAtSpawn();
    const output = f.execute(input);
    ++f.state.hold;
    return output;
  };
  await assert.rejects(f.origin.local({ ...f.request }, f.raw, execute));
  await assert.rejects(f.origin.local(f.request, { ...f.raw, cwd: f.profileDir }, execute));
  await assert.rejects(f.device(command, () => f.origin.local(f.request, f.raw, execute)));
  assert.equal(await f.origin.local(f.request, f.raw, execute), f.raw.cwd);
  assert.equal(f.state.spawns, 1);
  assert.equal(f.state.delivered(), true);
  f.state.lease = false;
  assert.equal(f.state.delivered(), false);
});

for (const change of ['navigation', 'lease', 'hold', 'replace', 'symlink']) {
  test('native command interrupted before spawn by ' + change, async t => {
    const f = await setup(t);
    await assert.rejects(f.origin.local(f.request, f.raw, async ({ assertAtSpawn, ...input }) => {
      if (change === 'navigation') f.state.doc = {};
      if (change === 'lease') f.state.lease = false;
      if (change === 'hold') ++f.state.hold;
      if (change === 'replace' || change === 'symlink') {
        fs.renameSync(input.cwd, input.cwd + '-old');
        if (change === 'replace') fs.mkdirSync(input.cwd);
        else fs.symlinkSync(input.cwd + '-old', input.cwd, 'junction');
      }
      assertAtSpawn();
      return f.execute(input);
    }));
    assert.equal(f.state.spawns, 0);
  });
}

test('paired template insert uses the original connection through the SQLite commit', async t => {
  const f = await setup(t);
  const db = new Database(path.join(f.profileDir, 'schedules.sqlite'));
  for (const table of [schedules, sessions, scheduleRuns, scheduleSessionLatestRuns, botSessionLinks, messages, recentWorkdirs]) {
    const columns = Object.values(getTableColumns(table)).map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE ' + getTableName(table) + '(' + columns.join(',') + ')');
  }
  const target = drizzle(db);
  const client = createDbClientForHandle({ db, drizzle: target as never });
  setCurrentDbClient(client, 'A');
  f.cleanup.close = () => { clearCurrentDbClient(client); db.close(); };
  let before = () => {};
  let after = () => {};
  const storage = new DrizzleScheduleStorage(() => target as never, () => {}, undefined, undefined, {
    prepare: async () => { before(); return async () => after(); },
  });
  const scheduler = new Scheduler({ storage, runner: { fire: () => assert.fail('unexpected dispatch') },
    createBackgroundInterval: () => assert.fail('unexpected timer') });
  const invoke = (shared = false, overrides = {}) => f.device(templateCreateChannel, () => f.origin.template({
    createFromTemplate: (raw, auth) => createFromScheduleTemplate(raw, auth, {
      projects: async () => db.prepare('SELECT path FROM recent_workdirs').pluck().all() as string[],
      session: async id => db.prepare('SELECT id FROM sessions WHERE id = ?').get(id),
    }, use => use({ scheduler, storage })),
  }, { templateId: 'pr-gatekeeper', overrides }, f.signal, f.register), shared);
  const count = () => db.prepare('SELECT count(*) FROM schedules').pluck().get();
  await assert.rejects(invoke(true));
  await assert.rejects(invoke(false, { preRunHook: { command: 'fixture' } }));
  before = () => { f.state.link = {}; };
  await assert.rejects(invoke());
  before = () => { ++f.state.hold; };
  await assert.rejects(invoke());
  assert.equal(count(), 0);
  before = () => {};
  after = () => { ++f.state.hold; };
  await invoke();
  assert.equal(count(), 1);
  assert.equal(f.state.delivered(), true);
  f.state.link = {};
  assert.equal(f.state.delivered(), false);
});

for (const port of ['function', 'non-function', 'missing'] as const) {
  test(`a committed reply uses delivery ports only when they are functions (${port})`, async t => {
    const f = await setup(t);
    const state = { source: true, sourceDelivery: true, lease: true, leaseDelivery: true };
    const delivery = (key: 'sourceDelivery' | 'leaseDelivery') => port === 'function'
      ? { assertDeliveryCurrent() { assert.ok(state[key]); } }
      : port === 'non-function' ? { assertDeliveryCurrent: true } : {};
    let reply = () => false;
    const request = { ...f.request, registerReplyCheck(check: () => boolean) { reply = check; } };
    const connection = {};
    const ports = {
      profileDir: f.profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => f.state.hold, assertWritable() {},
      admission: () => ({ profile: f.profileDir, assertCurrent() { assert.ok(state.lease); }, ...delivery('leaseDelivery') }),
      document: (handle: HostIpcHandlerContext) => handle === request
        ? { connection, assertCurrent() { assert.ok(state.source); }, ...delivery('sourceDelivery') } : null,
      controller: () => null,
    } as unknown as OperationAuthority;
    const scope = captureWindow(ports, request);
    assert.equal(reply(), true);
    state.source = false;
    state.lease = false;
    assert.throws(scope.admit);
    assert.throws(scope.check);
    assert.equal(reply(), port === 'function');
    if (port !== 'function') return;
    state.sourceDelivery = false;
    assert.equal(reply(), false);
    state.sourceDelivery = true;
    state.leaseDelivery = false;
    assert.equal(reply(), false);
    state.leaseDelivery = true;
    assert.equal(reply(), true);
    ++f.state.hold;
    assert.throws(scope.check);
    assert.equal(reply(), true);
  });
}
