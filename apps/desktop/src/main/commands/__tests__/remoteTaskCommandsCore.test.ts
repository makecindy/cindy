import { DatabaseSync } from 'node:sqlite';
import type { CurrentDbClientSnapshot } from '../../localDb/client/current.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { createTaskArchiveEngine } from '../../task-management/engine.js';
import { createTaskManagementStore } from '../../task-management/store.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';
import { createWaitingDeviceMoves, executeArchiveRequest, runDeviceCommand, runLocalRelayCommand, routeTaskCopy } from '../remoteTaskCommandsCore.js';

let scheduleOwner: CurrentDbClientSnapshot | null = null;

function operation() {
  let live = true;
  return { check() { if (!live) throw new Error('retired'); }, revoke() { live = false; } };
}

it.each([true, false])('archive undo checks the original operation at restore.beforeWrite, revoked=%s', async revoke => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE sessions(id TEXT, status TEXT, updatedAt INTEGER); INSERT INTO sessions VALUES('fixture','active',1)");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lease = operation();
    let batch = '';
    const read = () => {
      const stored = db.prepare('SELECT status, updatedAt FROM sessions').get()!;
      return { id: 'fixture', status: String(stored.status), updatedAt: Number(stored.updatedAt),
        lastActivityAt: 1, source: 'desktop', pinnedAt: null, snoozedUntil: null, snoozedAt: null, userSendAt: null,
        hiddenAt: null, remoteHostId: null, agentDeviceId: null,
        worktreePath: null, orcaRole: null, orcaRemoteLead: null, activeTurnStartedAt: null, lastTurnEndedAt: null,
        automation: 0, goal: 0, shared: 0, queued: 0, attached: 0 };
    };
    const engine = createTaskArchiveEngine({
      scope: () => 'fixture:1', ownerId: () => 'fixture', settings: () => ({enabled: true, days: 7}),
      restoredAt: () => ({}), countActive: async () => 1, list: async after => after ? [] : [read()],
      read: async () => read(), protection: () => ({ready: true, viewed: new Set(), drafts: new Set(), remoteUnknown: false}),
      busy: () => false, pending: async () => false, withLock: async (_id, run) => run(),
      archive: async (_id, _cutoff, beforeWrite) => {
        beforeWrite();
        db.exec("UPDATE sessions SET status='archived', updatedAt=2");
        return 2;
      },
      restore: async (_id, beforeWrite) => {
        entered.resolve();
        await release.promise;
        beforeWrite();
        db.exec("UPDATE sessions SET status='active'");
      },
      now: () => 30 * 86400000, notice: notice => { batch = notice.batchId; },
      warn: e => { throw e; }, yieldToUser: async () => {},
      loadBotCreatedIds: async () => new Set(),
      isUserTakenOver: async () => false,
    });
    await engine.check(true);
    expect(batch).toBeTruthy();
    const work = engine.undo(batch, lease.check);
    await entered.promise;
    if (revoke) lease.revoke();
    release.resolve();
    if (revoke) await expect(work).rejects.toThrow('retired');
    else expect(await work).toEqual({restored: 1});
    expect(db.prepare("SELECT count(*) AS n FROM sessions WHERE status='active'").get()?.n).toBe(revoke ? 0 : 1);
  } finally { db.close(); }
});

it.each(['update', 'reset'] as const)('checks %s admission after another settings writer yields the lock', async action => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'device-archive-'));
  try {
    const store = createTaskManagementStore({ filePath: name => path.join(dir, name), scopeKey: () => 'owner' });
    await store.update({enabled: true, days: 12});
    const file = path.join(dir, 'task-management.json');
    const previous = await readFile(file, 'utf8');
    const lease = operation();
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const holding = withCrossProcessLock(file + '.lock', { label: 'fixture' }, async status => {
      expect(status.held).toBe(true);
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const write = () => action === 'reset' ? store.reset(lease.check) : store.update({days: 8}, lease.check);
    const work = write();
    lease.revoke();
    release.resolve();
    await Promise.all([holding, expect(work).rejects.toThrow('retired')]);
    expect(await readFile(file, 'utf8')).toBe(previous);
    const valid = operation();
    const result = action === 'reset' ? await store.reset(valid.check) : await store.update({days: 8}, valid.check);
    expect(result.days).toBe(action === 'reset' ? 7 : 8);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

it('requires the original executor after directory authorization and before local relay dispatch', async () => {
  const run = vi.fn(async () => 42);
  const lease = operation();
  const gate = Promise.withResolvers<{allowed: true; workingDir: string}>();
  const work = runDeviceCommand({cmdLine: 'fixture', cwd: 'requested'}, lease.check, () => gate.promise, run);
  lease.revoke();
  gate.resolve({allowed: true, workingDir: 'authorized'});
  await expect(work).rejects.toThrow('retired');
  expect(run).not.toHaveBeenCalled();
  expect(await runDeviceCommand({cmdLine: 'fixture', cwd: 'requested'}, operation().check, () => gate.promise, run)).toBe(42);
  expect(run).toHaveBeenCalledExactlyOnceWith({cmdLine: 'fixture', cwd: 'authorized'});
  const relay = {remote: () => true, check: operation().check, parse: () => ({type: 'decide'}),
    execute: vi.fn(async () => 1), changed: vi.fn()};
  await expect(runLocalRelayCommand({}, relay)).rejects.toThrow('local only');
  expect(relay.execute).not.toHaveBeenCalled();
  expect(await runLocalRelayCommand({}, {...relay, remote: () => false})).toBe(1);
  expect(relay.changed).toHaveBeenCalledTimes(1);
});

it('rejects receiver-only task requests at the originating document', async () => {
  const local = vi.fn(async () => 1);
  const remote = vi.fn(async () => 2);
  const route = (action: string) => routeTaskCopy({action}, 'peer', () => 'self', () => false, local, remote, operation().check);
  await expect(route('receive')).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  for (const action of ['project-read', 'project-delta', 'project-release', 'project-confirm', 'project-finish']) {
    await expect(route(action)).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
    await expect(routeTaskCopy({ action }, null, () => 'self', () => false, local, remote, operation().check))
      .rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  }
  expect(remote).not.toHaveBeenCalled();
  expect(await route('status')).toBe(2);
  expect(remote).toHaveBeenCalledExactlyOnceWith('peer', {action:'status'});
  expect(local).not.toHaveBeenCalled();
});

it('a queued move retains the source operation across a new request for the same handoff', () => {
  const queue = createWaitingDeviceMoves<{root: string; assertCurrent(): void}>();
  const first = operation();
  const record = {id: 'handoff-a', sessionId: 'fixture'};
  const pending = queue.watch(record, ['fixture','worker'], {root:'owner-a', assertCurrent:first.check});
  first.revoke();
  const newer = {root:'owner-a', assertCurrent:operation().check};
  expect(queue.watch(record, ['fixture'], newer)).toBe(pending);
  expect(() => queue.resume(queue.get('worker')!)).toThrow('retired');
  const replacement = queue.watch({...record, id:'handoff-b'}, ['fixture','worker'], {...newer,root:'owner-b'});
  expect(queue.resume(pending)).toBe(false);
  queue.release('fixture', pending);
  expect(queue.resume(replacement)).toBe(true);
});

it('a retired document cannot replace a protection report or broadcast an undo completion', async () => {
  const lease = operation();
  const value = {ownerId:'a', ownerGeneration:1, viewed:[], drafts:[]};
  const restored = Promise.withResolvers<{restored:number}>();
  const ports = { read: () => ({enabled:true, days:7}), preview: vi.fn(), settings: vi.fn(),
    protect: vi.fn(), changed: vi.fn(), undo: () => restored.promise };
  await executeArchiveRequest({operation:'protect', value}, lease.check, ports);
  const pending = executeArchiveRequest({operation:'undo', owner:value, batchId:'id'}, lease.check, ports);
  lease.revoke();
  restored.resolve({restored:1});
  await expect(pending).rejects.toThrow('retired');
  await expect(executeArchiveRequest({operation:'protect', value}, lease.check, ports)).rejects.toThrow('retired');
  expect(ports.protect).toHaveBeenCalledExactlyOnceWith(value);
  expect(ports.changed).not.toHaveBeenCalled();
});

it('settles a moved schedule only under the originating lease after lookup', async () => {
  const db = new DatabaseSync(':memory:');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const paused = vi.fn();
  const scheduleA = { id: 'schedule-a', name: 'A', targetSessionId: 'task', status: 'active' };
  vi.doMock('../../maker-ipc/schedule', () => ({
    scheduleHostAccess: {
      list: async () => [],
      settleMoved: async (id: string, decide: (current: unknown) => string) => {
        entered.resolve();
        await release.promise;
        const found = db.prepare('SELECT id FROM schedules WHERE id=?').get(id);
        if (found && decide(scheduleA) === 'delete') db.prepare('DELETE FROM schedules WHERE id=?').run(id);
      },
    },
    pauseScheduleClearingUnread: paused,
  }));
  vi.doMock('../../localDb/client/current', () => ({ getDbClient: () => ({ query: async () => [] }), getCurrentDbClientSnapshot: () => scheduleOwner }));
  vi.doMock('../../goal-host', () => ({ getGoalController: () => null }));
  vi.doMock('../../im/binding', () => ({ bindingStore: { findByTarget: () => undefined } }));
  vi.doMock('../../im/shared/orchestrator', () => ({ getImOrchestrator: vi.fn() }));
  vi.doMock('../../im/shared/taskMoveNotice', () => ({ taskMoveImNotice: vi.fn() }));
  vi.doMock('../../hook-control/taskCards', () => ({ hasOfficialBoundTask: () => false }));
  vi.doMock('../../device-link/sharedTaskRuntime', () => ({ closeSharedTaskForTask: vi.fn() }));
  vi.doMock('../../device-link', () => ({ getSelfDeviceId: () => 'self' }));
  try {
    const { withDeviceOperation } = await import('../remoteTaskCommandsCore.js');
    const { settleTaskMoveBindings } = await import('../../task-migration/moveBindings.js');
    const { scheduleDigest } = await import('../../task-migration/moveBindingsBasisCore.js');
    const basis = { schedules: [{ id: 'schedule-a', digest: scheduleDigest(scheduleA as never), status: 'active' as const,
      binding: { kind: 'schedule' as const, name: 'A', moves: true as const } }], goals: [] };
    db.exec("CREATE TABLE schedules(id TEXT PRIMARY KEY); INSERT INTO schedules VALUES('schedule-a')");
    const original = operation();
    const pending = withDeviceOperation(original.check, () =>
      settleTaskMoveBindings(['task'], { schedules: ['schedule-a'], goals: [] }, basis));
    await entered.promise;
    original.revoke();
    release.resolve();
    await expect(pending).rejects.toThrow('retired');
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM schedules').get()?.n;
    expect(count()).toBe(1);
    const result = await withDeviceOperation(operation().check, () =>
      settleTaskMoveBindings(['task'], { schedules: ['schedule-a'], goals: [] }, basis));
    expect(result.moved).toHaveLength(1);
    expect(count()).toBe(0);
    expect(paused).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it.each([false, true])('rechecks the operation at Desktop schedule storage before SQLite delete, revoked=%s', async revoke => {
  vi.doMock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));
  vi.doMock('../../model-groups/store.js', () => ({ hasModelGroup: vi.fn() }));
  vi.doMock('../../localDb/mapper', () => ({}));
  vi.doMock('../../scheduler-host/scheduleUnread.js', () => ({}));
  vi.doMock('../../scheduler-host/replyOrigin.desktop', () => ({ scheduleReplyOrigins: {} }));
  vi.doMock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => scheduleOwner }));
  vi.doMock('../../scheduler-host/feishuDeliveryStore.js', () => ({ inspectScheduleGrant: () => ({readable: true}) }));
  vi.doMock('../../scheduler-host/cindyGroupDeliveryStore.js', () => ({ inspectGroupScheduleGrant: () => ({readable: true}) }));
  vi.doMock('../../localDb/index.js', () => ({}));
  const { withDeviceOperation } = await import('../remoteTaskCommandsCore.js');
  const { DrizzleScheduleStorage } = await import('../../scheduler-host/storage.desktop.js');
  const { createDbClient } = await import('../../localDb/client/DbClient.js');
  const { WorkerThreadTransport } = await import('../../localDb/client/WorkerThreadTransport.js');
  const client = await createDbClient({ useInlineWorker: true, betterSqliteModulePath: require.resolve('better-sqlite3') });
  const storage = new DrizzleScheduleStorage(() => client.drizzle);
  scheduleOwner = {client, userId: 'fixture', clientEpoch: 1};
  try {
    await client.exec('CREATE TABLE schedules(id TEXT PRIMARY KEY)');
    const remaining = async () => (await client.queryOne<{n: number}>('SELECT COUNT(*) AS n FROM schedules'))!.n;
    await client.exec("INSERT INTO schedules VALUES('original')");
    const lease = operation();
    const sent = vi.spyOn(WorkerThreadTransport.prototype, 'send');
    try {
      const pending = withDeviceOperation(lease.check, () => storage.delete('original'));
      if (revoke) lease.revoke();
      if (revoke) await expect(pending).rejects.toThrow('retired');
      else await pending;
      expect(sent.mock.calls.filter(([op]) => op === 'run')).toHaveLength(revoke ? 0 : 1);
    } finally { sent.mockRestore(); }
    expect(await remaining()).toBe(revoke ? 1 : 0);

    if (!revoke) await client.exec("INSERT INTO schedules VALUES('original')");
    const rpcLease = operation();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const send = WorkerThreadTransport.prototype.send;
    const queued = vi.spyOn(WorkerThreadTransport.prototype, 'send').mockImplementation(async function (
      this: InstanceType<typeof WorkerThreadTransport>, ...args: Parameters<typeof send>
    ) {
      if (args[0] === 'run') {
        entered.resolve();
        await release.promise;
      }
      return send.apply(this, args);
    });
    try {
      const deletion = withDeviceOperation(rpcLease.check, () => storage.delete('original'));
      await entered.promise;
      if (revoke) rpcLease.revoke();
      release.resolve();
      if (revoke) await expect(deletion).rejects.toThrow('retired');
      else await deletion;
      expect(await remaining()).toBe(revoke ? 1 : 0);
    } finally { release.resolve(); queued.mockRestore(); }
  } finally { scheduleOwner = null; await client.dispose(); }
}, 30_000);
