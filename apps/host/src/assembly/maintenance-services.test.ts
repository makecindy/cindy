import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Scheduler } from '@cindy/maker-scheduler';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import type { HandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.js';
import { createMaintenanceServices, type ReceiverPorts } from './maintenance-services.js';
import { createModelOperationScope } from './wiring/services.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('one SQLite scheduler and receiver per owner, including an owner change during startup', { timeout: 10000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'receiver-owner-'));
  const db = new Database(path.join(root, 'account.sqlite'));
  for (const table of [schema.schedules, schema.sessions]) {
    const { name, columns } = getTableConfig(table);
    db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  db.prepare('INSERT INTO schedules (id, name, status, webhook_trigger) VALUES (?, ?, ?, ?)').run(
    'task', 'local', 'active', JSON.stringify({ endpointId: 'fixture' }));
  const sql = drizzle(db, { schema });
  const scheduler = new Scheduler({ storage: new DrizzleScheduleStorage(() => sql, () => {}),
    runner: { fire: () => assert.fail('unexpected fire') } });
  const resources: ReceiverPorts = { ownerRoot: root, logger: {}, credentials: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  }, options: { local: true, remote: {
    isSignedIn: () => false, baseUrl: () => '', getAccessToken: async () => null, refreshAccessToken: async () => false,
    fetch: async () => assert.fail('unexpected remote request'), socketOptions: async () => ({}), logger: {},
  } } };
  let lease = { assertCurrent() {} };
  let source: ReceiverPorts | null = null;
  let activeScheduler: Scheduler | null = scheduler;
  const templateEntered = deferred();
  const publishTemplate = deferred();
  let published = false;
  const manager = createMaintenanceServices({
    current: () => lease, holdGeneration: () => 1, assertWritable() {}, provisioning: () => null, receiver: () => source,
    scheduler: { getSchedulerIfInitialized: () => activeScheduler, async createFromTemplate(_raw, authority) {
      templateEntered.resolve();
      await publishTemplate.promise;
      authority.check();
      published = true;
      return assert.fail('unexpected template commit');
    } },
  });
  t.after(async () => { await manager.retire(); db.close(); await fs.rm(root, { recursive: true, force: true }); });
  assert.equal(manager.capture()?.webhookReceiver(), null);
  source = { ...resources, credentials: null };
  assert.equal(manager.capture()?.webhookReceiver(), null);
  source = { ...resources, options: { local: true } };
  assert.equal(manager.capture()?.webhookReceiver(), null);
  source = resources;
  const capture = manager.capture()!;
  assert.equal(capture.getSchedulerIfInitialized(), scheduler);
  const creating = capture.createFromTemplate!({}, { check() {}, deliver() {} });
  await templateEntered.promise;
  activeScheduler = null;
  publishTemplate.resolve();
  await assert.rejects(creating, /Scheduler retired/);
  assert.equal(published, false);
  assert.equal(capture.getSchedulerIfInitialized(), null);
  activeScheduler = scheduler;
  const a = capture.webhookReceiver()!;
  assert.equal(manager.capture()!.webhookReceiver(), a);
  const entered = deferred();
  const release = deferred();
  const list = scheduler.list.bind(scheduler);
  let calls = 0;
  t.mock.method(scheduler, 'list', async (...args: Parameters<typeof list>) => {
    if (++calls === 1) { entered.resolve(); await release.promise; }
    return list(...args);
  });
  const pending = a.start();
  await entered.promise;
  const retiring = manager.retire();
  lease = { assertCurrent() {} };
  const b = manager.capture()!.webhookReceiver()!;
  const next = b.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  release.resolve();
  await assert.rejects(pending, /retired/);
  await retiring;
  await Promise.all([next, b.start()]);
  await assert.rejects(a.operations['maker:schedule:webhook-receiver'](), /retired/);
  const status = await b.operations['maker:schedule:webhook-status']('task');
  assert.ok(status?.url);
  assert.equal(new URL(status.url).hostname, '127.0.0.1');
  await b.stop();
  await b.stop();
  await assert.rejects(b.start(), /retired/);
});

test('provisioning rechecks the captured hold generation before publication', async () => {
  const lease = { assertCurrent() {} };
  let current: typeof lease | null = null;
  let generation = 1;
  const resume = deferred();
  let writes = 0;
  const provisioning = { async retryProvisioning(_id: string, check?: () => void) {
    await resume.promise; check?.(); writes++; return { ok: true as const };
  }, async recordFailure(_input: unknown, check?: () => void) {
    await resume.promise; check?.(); writes++; return { ok: true as const };
  }, async dismissFailure(_id: string, check?: () => void) {
    await resume.promise; check?.(); writes++; return { ok: true as const };
  } } as unknown as HandoffProvisioningService;
  const manager = createMaintenanceServices({
    current: () => current, holdGeneration: () => generation, assertWritable() {}, receiver: () => null,
    provisioning: () => provisioning, scheduler: { createFromTemplate: () => assert.fail(), getSchedulerIfInitialized: () => null },
  });
  assert.equal(manager.capture(), null);
  current = lease;
  const captured = manager.capture()!;
  assert.equal(captured.createFromTemplate, null);
  const jobs = [captured.retryProvisioning!('old'), captured.dismissProvisioning!('old'),
    captured.recordProvisioningFailure!({ sessionId: 'old', baseRepo: '/repo', sourceBranch: 'main', error: 'failed' })];
  generation++;
  resume.resolve();
  for (const job of jobs) await assert.rejects(job, /retired/);
  assert.equal(writes, 0);
});

test('model rotation checks its captured authority at dispatch and at protected credential commit', async () => {
  for (const breakpoint of ['dispatch', 'commit']) {
    const scope = createModelOperationScope();
    let valid = true;
    let sent = 0;
    let written = 0;
    const rotate = scope.capture({ async rotate() {
      if (breakpoint === 'dispatch') valid = false;
      scope.current()!(); sent++;
      await Promise.resolve();
      if (breakpoint === 'commit') valid = false;
      scope.current()!(); written++;
      return assert.fail();
    } }, () => { if (!valid) throw new Error('retired'); });
    await assert.rejects(rotate.rotate(), /retired/);
    assert.equal(sent, breakpoint === 'dispatch' ? 0 : 1);
    assert.equal(written, 0);
    assert.equal(scope.current(), undefined);
  }
});

function localScheduler() {
  return new Scheduler({
    storage: new DrizzleScheduleStorage(() => assert.fail('unexpected storage read'), () => {}),
    runner: { fire: () => assert.fail('unexpected fire') },
  });
}

test('companion schedule cleanup uses the local scheduler without a cloud receiver and stays inside the project lock', async () => {
  const lease = { assertCurrent() {} };
  let current: typeof lease | null = null;
  const running = localScheduler();
  let active: Scheduler | null = null;
  let ready = false;
  let generation = 1;
  const calls: string[] = [];
  const manager = createMaintenanceServices({
    current: () => current, holdGeneration: () => generation, assertWritable() {}, provisioning: () => null, receiver: () => null,
    scheduler: {
      getSchedulerIfInitialized: () => active, createFromTemplate: () => assert.fail(),
      supportsProjectAutomation: () => ready,
      async deleteCompanionProjectSchedules(dir, cleanup) {
        assert.ok(cleanup);
        cleanup.assertCurrent();
        calls.push('lock ' + dir);
        await cleanup.finish();
        calls.push('unlock');
        return 1;
      },
      async migrateCompanionProjectSchedules(from, to, check) {
        assert.ok(check);
        check();
        calls.push(from + ' -> ' + to);
        return 2;
      },
    },
  });
  assert.equal(manager.capture(), null);
  current = lease;
  const beforeStart = manager.capture()!;
  assert.throws(() => beforeStart.companionSchedules(), /Scheduler retired/);
  active = running;
  assert.throws(() => beforeStart.companionSchedules(), /Scheduler retired/);
  assert.throws(() => manager.capture()!.companionSchedules(), /unavailable/);
  assert.equal(calls.length, 0);
  ready = true;
  const schedules = manager.capture()!.companionSchedules();
  await schedules.remove('original', { assertCurrent() {}, async finish(check) { check(); calls.push('finish'); } });
  assert.equal(await schedules.migrate('kept', 'project', () => {}), 2);
  assert.deepEqual(calls, ['lock original', 'finish', 'unlock', 'kept -> project']);
  await assert.rejects(schedules.migrate('old', 'other', () => { throw new Error('window changed'); }), /window changed/);
  active = localScheduler();
  assert.throws(schedules.assertCurrent, /Scheduler retired/);
  const replacement = manager.capture()!.companionSchedules();
  generation++;
  await assert.rejects(replacement.migrate('old', 'other', () => {}), /writer retired/);
  const last = manager.capture()!.companionSchedules();
  current = { assertCurrent() {} };
  assert.throws(last.assertCurrent, /writer retired/);
  assert.equal(calls.length, 4);
});

test('retiring maintenance waits for pending companion schedule cleanup and fences its finalizer', async () => {
  const lease = { assertCurrent() {} };
  const active = localScheduler();
  const entered = deferred(), release = deferred();
  let finalized = false;
  const manager = createMaintenanceServices({
    current: () => lease, holdGeneration: () => 1, assertWritable() {}, provisioning: () => null, receiver: () => null,
    scheduler: {
      getSchedulerIfInitialized: () => active, createFromTemplate: () => assert.fail(),
      supportsProjectAutomation: () => true,
      async deleteCompanionProjectSchedules(_dir, cleanup) {
        assert.ok(cleanup);
        cleanup.assertCurrent();
        entered.resolve();
        await release.promise;
        await cleanup.finish();
        return 1;
      },
      migrateCompanionProjectSchedules: () => assert.fail(),
    },
  });
  const schedules = manager.capture()!.companionSchedules();
  await assert.rejects(schedules.assertMovable('project'), /Companion schedules unavailable/);
  const removal = schedules.remove('project', { assertCurrent() {}, async finish() { finalized = true; } });
  await entered.promise;
  let drained = false;
  const retiring = manager.retire().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = drained;
  release.resolve();
  await assert.rejects(removal, /writer retired/);
  await retiring;
  assert.equal(early, false);
  assert.equal(finalized, false);
});
