import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import sync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildAttachmentOssRef, TASK_MIGRATION_CHANNEL, TASK_MIGRATION_LOCAL_CHANNEL } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { createTaskMigrationService, type TaskMigrationPorts, type TaskMoveHost } from '../../../desktop/src/main/task-migration/serviceCore.js';
import { createTaskSourceInspection, estimateTaskSource } from '../../../desktop/src/main/task-migration/sourceInspectionCore.js';
import { createTaskMigrationWindowHandler } from '../../../desktop/src/main/task-migration/windowCore.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createTaskMigrationBridge } from '../../../desktop/src/preload/taskMigration.js';

function unexpected(): never { throw new Error('unexpected external action'); }

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'move-core-')));
  const dir = path.join(root, 'project');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'one'), 'task');
  configureHostOwner({ userDataDir: root, ownerId: 'owner' });
  const db = new Database(path.join(root, 'local.sqlite'));
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, project_dir TEXT, workspace_kind TEXT,
      remote_host_id TEXT, agent_device_id TEXT, orca_remote_lead TEXT, status TEXT, source TEXT,
      orca_role TEXT, agent_kind TEXT, provider_id TEXT, updated_at INTEGER);
    CREATE TABLE agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT);
    CREATE TABLE recent_workdirs(path TEXT, last_used_at INTEGER);
  `);
  db.prepare("INSERT INTO sessions VALUES ('task', ?, ?, 'project', NULL, NULL, NULL, 'active', 'desktop', NULL, 'cc', NULL, 1)").run(dir, dir);
  db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(dir);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner');
  setSessionRouteLockImplementation(withSendToSessionLock);
  t.after(async () => {
    setSessionRouteLockImplementation(null);
    clearCurrentDbClient(client);
    await client.dispose();
    db.close();
    commitVolatileAppSession('signed-out');
    await fs.rm(root, { recursive: true, force: true });
  });
  const journal = migrationScope();
  const state = { held: false, revoked: false, retired: false, busy: false };
  const created: string[] = [];
  const ports: TaskMigrationPorts = {
    fs, getPath: () => root, getSelfDeviceId: () => 'here',
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: state.revoked ? ['peer'] : [] }),
    upsertRecentWorkdir: unexpected, emitSessionCreated(id) { created.push(id); },
    async remoteInvoke(peer, channel, args, options) {
      assert.equal(peer, 'peer');
      assert.equal(channel, TASK_MIGRATION_CHANNEL);
      assert.deepEqual(args, [{ action: 'caps' }]);
      options!.preSend!();
      return { ok: true, result: { supported: true, deviceId: 'peer', taskMove: true, agents: ['cc'] } };
    },
    tryUploadPeerAttachment: unexpected, uploadLocalFile: unexpected, removeRemote: unexpected,
    materializeRemoteAttachment: unexpected, parseRemoteAttachmentRef: unexpected,
    maxMediaBytes: 1024, captureMediaRefCompensationScope: unexpected, exportSessionShare: unexpected,
    commitShareImport: unexpected, inspectShareFile: unexpected, cancelShareDraft: unexpected,
    getMakerIfReady: () => null, getProviderService: unexpected, deviceOffersModel: unexpected,
    createWorktree: unexpected,
    getWorktreeForSession: unexpected, removeWorktreeForSession: unexpected,
  };
  const service = createTaskMigrationService(ports);
  service.configure(unexpected, { isBusy: () => state.busy, drain: async () => {} });
  const request = (raw: unknown, peer = 'peer') => runDeviceLinkInvokeContext(
    { controllerDeviceId: peer, channel: TASK_MIGRATION_CHANNEL },
    () => service.requestTaskMigration(raw, undefined, {
      assertWritable() { if (state.held) throw new Error('hold'); },
      assertDelivery() { if (state.retired) throw new Error('retired'); },
    }),
  );
  const record = () => {
    const id = randomUUID();
    return { kind: 'outgoing' as const, sessionId: 'task', id, targetSessionId: id, workingDir: dir,
      stage: 'preparing' as const, sourceDeviceId: 'here', targetDeviceId: 'peer', targetProject: null,
      move: true as const, autoContinue: false, waitingForTurn: Date.now() };
  };
  function listen(hasInputSince: TaskMoveHost['hasInputSince'], patched: TaskMoveHost['patched']) {
    let idle!: (id: string) => void;
    service.setTaskMoveHost({
      onIdle(callback) { idle = callback; return () => {}; },
      stopTurn: unexpected, hasInputSince, continueTask: unexpected, patched,
      bindings: { list: unexpected, pack: unexpected, restore: unexpected, settle: unexpected, resumeGoals: unexpected },
      writeDivider: unexpected, closeRuntime: unexpected, deviceName: id => id, selfName: () => 'here',
    });
    return () => idle('task');
  }
  return { created, dir, db, client, state, ports, journal, request, record, listen, service };
}

function bridge(service: ReturnType<typeof createTaskMigrationService>) {
  let trusted = true;
  const event = { senderFrame: {} };
  const handle: Parameters<Electron.IpcMain['handle']>[1] = createTaskMigrationWindowHandler(actual => {
    assert.equal(actual, event);
    if (!trusted) throw new Error('untrusted');
  }, service);
  const invoke = createTaskMigrationBridge({
    async invoke(channel, ...args) {
      assert.equal(channel, TASK_MIGRATION_LOCAL_CHANNEL);
      return handle(event as Electron.IpcMainInvokeEvent, ...structuredClone(args));
    },
  });
  return { invoke, changeFrame() { event.senderFrame = {}; }, retire() { trusted = false; } };
}

const status = { action: 'status', sessionId: 'task' } as const;
const estimate = { ...status, action: 'estimate' } as const;

test('the preload bridge estimates a local SQLite task but never admits receiver commands', async t => {
  const { service, db, journal } = await fixture(t);
  const window = bridge(service);
  const result = await window.invoke(null, estimate);
  assert.deepEqual(result.estimate, { bytes: 4, fileCount: 1 });
  db.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run('task', '[{"text":"waiting"}]');
  assert.deepEqual((await window.invoke('here', estimate)).estimate, result.estimate);
  const id = randomUUID();
  const integrity = { size: 2, sha256: createHash('sha256').update('{}').digest('hex') };
  const file = { ...integrity, ref: buildAttachmentOssRef({ ...integrity, ossKey: 'manifest' }) };
  const origin = { id, sourceSessionId: 'other' };
  for (const request of [
    { ...origin, action: 'receipt' },
    { ...origin, action: 'cancel-receive' },
    { ...origin, action: 'receive', targetProject: null, files: { manifest: file, workspace: file, session: file } },
  ] as const) {
    for (const device of ['peer', null]) {
      await assert.rejects(window.invoke(device, request), /MIGRATION_ACCESS_REVOKED/);
    }
    assert.equal(journal.readIncoming(request.id), null);
  }
  window.retire();
  await assert.rejects(window.invoke(null, status), /untrusted/);
});

test('window delegation rechecks the actual frame on either side of the remote send', async t => {
  const { ports } = await fixture(t);
  for (const point of ['before', 'after', 'none']) {
    const calls: unknown[] = [];
    const window = bridge(createTaskMigrationService({ ...ports, async remoteInvoke(peer, channel, args, options) {
      assert.equal(peer, 'peer');
      assert.equal(channel, TASK_MIGRATION_CHANNEL);
      assert.deepEqual(args, [status]);
      if (point === 'before') window.changeFrame();
      options!.preSend!();
      calls.push(args);
      if (point === 'after') window.changeFrame();
      return { ok: true, result: { supported: true, deviceId: 'peer', stage: 'complete' } };
    } }));
    if (point === 'none') assert.equal((await window.invoke('peer', status)).stage, 'complete');
    else await assert.rejects(window.invoke('peer', status), /MIGRATION_ACCESS_REVOKED/);
    assert.equal(calls.length, Number(point !== 'before'));
  }
});

test('preflight uses the recorded directory and cancellation stays with the original sender', async t => {
  const { request, dir, state, journal } = await fixture(t);
  const resources = { unpackedBytes: 8, repositoryBytes: 0, transferBytes: 4, entries: 1, contextBytes: 1, manifestBytes: 1 };
  const preflight = { action: 'preflight', resources, targetProject: dir };
  await assert.rejects(request({ ...preflight, targetProject: path.dirname(dir) }), /MIGRATION_TARGET_UNKNOWN/);
  assert.equal((await request(preflight)).deviceId, 'here');
  const cancel = { action: 'cancel-receive', id: randomUUID(), sourceSessionId: 'source' };
  assert.equal((await request(cancel)).stage, 'cancelled');
  const receipt = { ...cancel, action: 'receipt' };
  assert.equal((await request(receipt)).stage, 'cancelled');
  await assert.rejects(request(receipt, 'other'), /MIGRATION_ID_CONFLICT/);
  await assert.rejects(request({ ...cancel, sourceSessionId: 'other' }), /MIGRATION_ID_CONFLICT/);
  state.revoked = true;
  await assert.rejects(request(receipt), /MIGRATION_ACCESS_REVOKED/);
  assert.equal(journal.readIncoming(cancel.id)?.sourceDeviceId, 'peer');
});

function measureCancellation(t: TestContext, root: string) {
  const record = path.join(root, 'records', 'task.json');
  const rename = sync.renameSync;
  const writes: number[] = [];
  t.mock.method(sync, 'renameSync', (...args: Parameters<typeof rename>) => {
    const start = performance.now();
    rename(...args);
    const elapsed = performance.now() - start;
    if (args[1] !== record || JSON.parse(sync.readFileSync(record, 'utf8')).stage !== 'cancelled') return;
    writes.push(elapsed);
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const mark = Symbol.for('cindy.testSlowFs');
      const seed = Reflect.get(globalThis, mark)?.seed;
      assert.equal(seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
      assert.ok(Reflect.has(rename, mark) && new Error().stack?.includes('journal.ts') && elapsed > 0);
      t.diagnostic('journal-write ' + JSON.stringify({ pid: process.pid, seed, ms: elapsed, file: path.relative(root, record) }));
    }
  });
  return writes;
}

test('a waiting cancellation stays visible through disk and route unlock, then admits a fresh move', async t => {
  const f = await fixture(t);
  const original = f.record();
  f.journal.save(original);
  const writes = measureCancellation(t, f.journal.root);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  let parked = false;
  const file = path.join(f.journal.root, 'source-task.lock');
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (from === file && to.startsWith(file + '.release-') && !parked) {
      parked = true;
      entered.resolve();
      await release.promise;
    }
    await rename(from, to);
  });
  setSessionRouteLockImplementation((id, task) => {
    const waiting = withSendToSessionLock(id, task);
    if (parked) queued.resolve();
    return waiting;
  });
  const seen: string[] = [];
  const window = bridge(f.service);
  const idle = f.listen(async () => !parked, id => seen.push(id));
  assert.equal((await window.invoke(null, status)).waitingForTurn, true);
  try {
    await entered.promise;
    idle();
    assert.ok(sync.existsSync(file));
    const view = await window.invoke(null, status);
    assert.equal(view.stage, 'cancelled');
    assert.equal(view.running, true);
    assert.equal(view.cancellable, undefined);
    assert.equal(view.targetSessionId, original.id);
    f.state.busy = true;
    const start = window.invoke(null, {
      action: 'start', sessionId: 'task', targetDeviceId: 'peer', move: { autoContinue: false },
    });
    await Promise.race([queued.promise, start.then(() => assert.fail('started without waiting for the route'))]);
    assert.equal(f.journal.read('task')?.id, original.id);
    assert.deepEqual(seen, ['task']);
    release.resolve();
    const next = await start;
    assert.equal(next.waitingForTurn, true);
    assert.notEqual(next.targetSessionId, original.id);
    assert.equal(sync.existsSync(file), false);
    assert.equal((await window.invoke(null, status)).running, false);
    assert.equal(writes.length, 1);
    assert.equal((await window.invoke(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
    assert.equal(f.journal.read('task')?.id, next.targetSessionId);
    assert.equal(writes.length, 2);
  } finally {
    release.resolve();
    await withSendToSessionLock('task', tick);
  }
});

for (const action of ['cancel', 'retry'] as const) {
  test('a queued ' + action + ' cannot take over a successor on the same session', async t => {
    const f = await fixture(t);
    f.journal.save(f.record());
    const successor = f.record();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const active = withSendToSessionLock('task', async () => {
      entered.resolve();
      await release.promise;
      f.journal.save(successor);
    });
    await entered.promise;
    const queued = Promise.withResolvers<void>();
    setSessionRouteLockImplementation((id, task) => {
      const waiting = withSendToSessionLock(id, task);
      queued.resolve();
      return waiting;
    });
    const response = bridge(f.service).invoke(null, { action, sessionId: 'task' });
    try {
      await Promise.race([queued.promise, response.then(() => assert.fail('unexpected early success'))]);
    } finally {
      release.resolve();
      await active;
    }
    await assert.rejects(response, /MIGRATION_TASK_BUSY/);
    assert.deepEqual(f.journal.read('task'), successor);
  });
}

test('a busy source file lock leaves the idle listener eligible to settle on the next signal', async t => {
  const f = await fixture(t);
  const original = f.record();
  f.journal.save(original);
  const committed = Promise.withResolvers<void>();
  const idle = f.listen(async () => true, () => committed.resolve());
  const released = Promise.withResolvers<void>();
  setSessionRouteLockImplementation(async (id, task) => {
    const result = await withSendToSessionLock(id, task);
    released.resolve();
    return result;
  });
  await withCrossProcessLock(path.join(f.journal.root, 'source-task.lock'), { label: 'task-copy', waitMs: 0 }, async lock => {
    assert.ok(lock.held);
    await f.service.requestTaskMigration(status);
    await released.promise;
    await tick();
    assert.deepEqual(f.journal.read('task'), original);
  });
  idle();
  await committed.promise;
  await withSendToSessionLock('task', tick);
  assert.equal(f.journal.read('task')?.stage, 'cancelled');
});

for (const loss of ['hold', 'account', 'device', 'cancel'] as const) {
  test('a late input lookup cannot settle after ' + loss, async t => {
    const f = await fixture(t);
    const old = f.record();
    f.journal.save(old);
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<boolean>();
    const notifications: string[] = [];
    f.listen(() => { entered.resolve(); return answer.promise; }, id => notifications.push(id));
    await f.request(status);
    await entered.promise;
    if (loss === 'hold') f.state.held = true;
    if (loss === 'device') f.state.revoked = true;
    if (loss === 'account') commitVolatileAppSession('cloud', 'other');
    if (loss === 'cancel') {
      const reply = await f.request({ action: 'cancel', sessionId: 'task' });
      assert.equal(reply.stage, 'cancelled');
      f.journal.save(f.record());
    }
    const file = path.join(f.journal.root, 'records', 'task.json');
    const before = await fs.readFile(file);
    answer.resolve(true);
    await tick();
    await withSendToSessionLock('task', tick);
    assert.deepEqual(await fs.readFile(file), before);
    assert.deepEqual(notifications, loss === 'cancel' ? ['task'] : []);
  });
}

test('a legacy receiving record needs all committed team paths before cancellation can acknowledge it', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  const worker = randomUUID();
  const original = {
    kind: 'incoming' as const, stage: 'receiving' as const, id, sessionId: id,
    sourceDeviceId: 'peer', sourceSessionId: 'source', workingDir: f.dir,
    workers: [{ sessionId: worker, sourceSessionId: 'child', workingDir: f.dir }],
  };
  f.journal.save(original);
  const cancel = { action: 'cancel-receive', id, sourceSessionId: 'source' };
  const receipt = { ...cancel, action: 'receipt' };
  await assert.rejects(f.request(cancel), /MIGRATION_CANNOT_CANCEL/);
  const insert = f.db.prepare('INSERT INTO sessions(id, working_dir) VALUES (?, ?)');
  insert.run(id, f.dir);
  await assert.rejects(f.request(cancel), /MIGRATION_ID_CONFLICT/);
  insert.run(worker, path.dirname(f.dir));
  await assert.rejects(f.request(cancel), /MIGRATION_ID_CONFLICT/);
  assert.equal((await f.request(receipt)).stage, 'receiving');
  assert.deepEqual(f.journal.readIncoming(id), original);
  assert.equal(f.created.length, 0);
  f.db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(f.dir, worker);
  await assert.rejects(f.request(cancel, 'other'), /MIGRATION_ID_CONFLICT/);
  assert.equal((await f.request(cancel)).stage, 'active');
  assert.equal((await f.request(receipt)).stage, 'active');
  assert.equal((await f.request(cancel)).stage, 'active');
  assert.deepEqual(f.created, [id, worker]);
  assert.deepEqual(f.journal.readIncoming(id), { ...original, stage: 'active' });
});

test('a team estimate validates the archived worker and counts a shared directory just once', async t => {
  const f = await fixture(t);
  f.db.exec(`
    CREATE TABLE orca_worker_creation_reservations(team_id TEXT, expires_at INTEGER);
    CREATE TABLE orca_workers(team_id TEXT, session_id TEXT, created_at INTEGER, id TEXT);
    UPDATE sessions SET orca_role = 'lead' WHERE id = 'task';
    INSERT INTO sessions(id, working_dir, status, source, orca_role)
      SELECT 'child', working_dir, 'archived', source, 'worker' FROM sessions WHERE id = 'task';
    INSERT INTO orca_workers VALUES ('team', 'child', 0, 'one');
  `);
  const scope = { ...f.journal, db: f.client };
  const inspect = createTaskSourceInspection(() => {}, async (id, check) => {
    check();
    assert.equal(id, 'task');
    return { id: 'team' };
  });
  const members = await inspect(scope, 'task');
  assert.deepEqual(members.map(member => member.id), ['task', 'child']);
  assert.deepEqual(await estimateTaskSource(scope, members), { bytes: 4, fileCount: 1 });
  const sibling = path.join(f.dir, '..', 'other');
  await fs.mkdir(sibling);
  await fs.writeFile(path.join(sibling, 'two'), 'other');
  f.db.prepare("UPDATE sessions SET working_dir = ? WHERE id = 'child'").run(sibling);
  const distinct = await inspect(scope, 'task');
  assert.deepEqual(await estimateTaskSource(scope, distinct, unexpected), { bytes: 9, fileCount: 2 });
  await assert.rejects(inspect(scope, 'child'), /MIGRATION_TASK_UNSUPPORTED/);
  f.db.exec("INSERT INTO agent_input_queue_snapshots VALUES ('child','{')");
  await assert.rejects(inspect(scope, 'task'), /MIGRATION_TASK_QUEUED/);
  f.db.exec("UPDATE sessions SET agent_device_id = 'elsewhere' WHERE id = 'child'");
  await assert.rejects(inspect(scope, 'task'), /MIGRATION_REMOTE_AGENT_UNSUPPORTED/);
  f.db.prepare("INSERT INTO orca_worker_creation_reservations VALUES ('team', ?)").run(Date.now() + 60_000);
  await assert.rejects(inspect(scope, 'task'), /MIGRATION_TASK_BUSY/);
  const stale = createTaskSourceInspection(() => {}, async (_id, check) => {
    commitVolatileAppSession('cloud', 'other');
    check();
    assert.fail('team cleanup under the wrong account');
  });
  await assert.rejects(stale(scope, 'task'), /MIGRATION_OWNER_CHANGED/);
});

test('a changed wait with the same id is not overwritten after the final input check', async t => {
  const f = await fixture(t);
  const original = f.record();
  f.journal.save(original);
  const checking = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  let reads = 0;
  const notifications: string[] = [];
  f.listen(async () => {
    if (++reads === 1) return false;
    checking.resolve();
    return answer.promise;
  }, id => notifications.push(id));
  await f.request(status);
  await checking.promise;
  const changed = { ...original, waitingForTurn: original.waitingForTurn + 1 };
  f.journal.save(changed);
  answer.resolve(true);
  await withSendToSessionLock('task', tick);
  assert.equal(reads, 2);
  assert.deepEqual(f.journal.read('task'), changed);
  assert.deepEqual(notifications, []);
});

test('explicit cancellation is busy only during publication, even if its notification fails', async t => {
  const f = await fixture(t);
  const window = bridge(f.service);
  for (const throws of [false, true]) {
    const original = f.record();
    f.journal.save(original);
    let observed: ReturnType<typeof window.invoke> | undefined;
    f.listen(unexpected, () => {
      observed = window.invoke(null, status);
      if (throws) throw new Error('notification unavailable');
    });
    const response = window.invoke(null, { ...status, action: 'cancel' });
    if (throws) {
      await assert.rejects(response, /MIGRATION_FAILED/);
    } else {
      const result = await response;
      assert.equal(result.stage, 'cancelled');
      assert.equal(result.running, false);
    }
    const during = await observed;
    assert.equal(during?.targetSessionId, original.id);
    assert.equal(during.running, true);
    assert.equal(during.cancellable, undefined);
    assert.equal((await window.invoke(null, status)).running, false);
    assert.equal(f.journal.read('task')?.stage, 'cancelled');
  }
});
