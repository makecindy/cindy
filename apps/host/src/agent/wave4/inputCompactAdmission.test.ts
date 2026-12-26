import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkHostIpcArgs, findHostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { registerLocalAgentVisibleRuntime } from '../../../../desktop/src/main/local-agent/visibleSessions.js';
import { ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { assertTaskAcceptsInput, resetTaskMoveFenceForTest } from '../../../../desktop/src/main/task-migration/moveFence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { AgentInputProjection } from '../../../../desktop/src/shared/agentInputQueue.js';
import { bindInputQueue } from '../../assembly/wave4-input-queue.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createHostOrca } from '../orca.js';
import { createSessionWriteRuntime, type SessionWriteRuntimePorts } from './sessionWriteRuntime.js';

const opts = { agentKind: 'claude-code' } as const;

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = true;
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    async wait() {
      if (!armed) return;
      armed = false;
      entered.resolve();
      await release.promise;
    },
  };
}

async function setup(t: TestContext) {
  resetTaskMoveFenceForTest();
  const dir = nativeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'compact-admission-')));
  const profile = path.join(dir, 'CindyHost', resolveHostRegion());
  const sourceDir = path.join(dir, 'source');
  await fs.mkdir(sourceDir);
  await fs.mkdir(profile, { recursive: true });
  const originalAppDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const state = { generation: 0 };
  const occupancy = await admitHostProfile(profile, dir, {
    target: profile,
    importSource: sourceDir,
    assertCurrent() {},
    verifyRetirement: async (target) => ({
      profile: target,
      inventory: 'complete',
      writerPids: [],
      telegram: 'unused',
      discord: 'unused',
      feishu: 'unused',
    }),
  }, () => false);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  configureAppDataDir(dir);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'A',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, 'A');
  const hub = createEventHub();
  const maker = createFakeMaker();
  const sessionSources = new Map<string, string>();
  const hooks = { readSession: async (_id: string) => {} };
  let readSessionCalls = 0;
  const loads: Array<[string, boolean | 'default']> = [];
  const persists: string[] = [];
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => {
      readSessionCalls += 1;
      await hooks.readSession(id);
      return {
        agentKind: 'claude-code', providerId: 'xd', model: 'stored-model', status: 'active', permissionMode: 'ask',
        id, workingDir: dir, source: sessionSources.get(id) ?? 'desktop',
      };
    },
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    sent() {},
    admitLocalRoute: async () => {},
    sessionControlAdmission: { profile, current: () => lease },
    loadQueueSnapshot: (id: string, options?: { repair?: boolean }) => {
      loads.push([id, options?.repair ?? 'default']);
      return loadAgentInputQueueSnapshotState(id, options);
    },
    persistQueueSnapshot: (...args: Parameters<typeof saveAgentInputQueueSnapshot>) => {
      persists.push(args[0]);
      return saveAgentInputQueueSnapshot(...args);
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const ownerDir = ownerScopedUserDataPath();
  await fs.mkdir(ownerDir, { recursive: true });
  const orca = createHostOrca({
    profileDir: profile,
    ownerDir,
    input: queue,
    getMaker: () => maker,
    current: () => getCurrentDbClientSnapshot()?.client === db,
    selection: { pendingSwitches: new Map() },
    selfDeviceId: () => 'host',
    publish: hub.publish,
    t: (key: string) => key,
  } as never);
  await orca.initialize();
  const confirmations = createHostConfirmations({ current: () => getCurrentDbClientSnapshot()?.client === db });
  const owner = getActiveDataOwnerPushStamp();
  const connection = confirmations.connect('desktop', () => true);
  const windows = new Map<string, { role: 'main' | 'secondary'; reg: NonNullable<ReturnType<typeof connection.registerDocument>> }>([
    ['one', { role: 'main', reg: connection.registerDocument('one', owner, () => true)! }],
    ['two', { role: 'secondary', reg: connection.registerDocument('two', owner, () => true)! }],
  ]);
  const ports: SessionWriteRuntimePorts = {
    queue: () => queue as unknown as ReturnType<SessionWriteRuntimePorts['queue']>,
    orca: () => orca,
    lease: () => lease,
    assertWritable: () => lease.assertCurrent(),
    holdGeneration: () => state.generation + queue.profileHoldGeneration(),
    documentRole: (id) => windows.get(id)?.role ?? null,
    captureDocument: confirmations.captureDocument,
    publish() {},
  };
  const open = createSessionWriteRuntime(ports);
  const bindings = bindInputQueue((request) => ({
    operation: (area: string, channel: string) => {
      if (area !== 'sessionTools' || channel !== 'maker:input:compact') return null;
      const controls = open(request).queue();
      return (callArgs: unknown) => Reflect.apply(controls.compactInput, controls, callArgs as unknown[]);
    },
  }) as never);
  const entry = findHostIpcEntry('maker:input:compact');
  assert.ok(entry);

  function invokeWindow(winId = 'one') {
    let valid = () => false;
    const ctx: HostIpcHandlerContext = {
      owner,
      signal: new AbortController().signal,
      caller: 'local',
      callerDocument: winId,
      assertCallerAuthorized() {},
      registerReplyCheck(fn) { valid = fn; },
      onReplyFinished() {},
    };
    windows.get(winId)?.reg.bindAuthenticatedRequest(ctx);
    return {
      async compact(...args: unknown[]): Promise<AgentInputProjection> {
        const argErr = checkHostIpcArgs(entry!, args);
        if (argErr) throw Object.assign(new Error(argErr), { code: 'INVALID_PARAMS' });
        return (await bindings['maker:input:compact']!(args, ctx)) as AgentInputProjection;
      },
      valid: () => valid(),
    };
  }

  async function seed(id: string, source = 'desktop') {
    sessionSources.set(id, source);
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,?,'active',1,1)", [id, source]);
  }

  let moveBump = 10;
  async function writeMoveRecord(id: string, stage: 'complete' | 'transferring') {
    const records = path.join(ownerScopedPath('task-copies'), 'records');
    await fs.mkdir(records, { recursive: true });
    await fs.writeFile(path.join(records, `move-${id}-${stage}-${++moveBump}.json`), JSON.stringify({
      kind: 'outgoing', move: true, stage, sessionId: id,
      targetDeviceId: 'dev-target', targetDeviceName: 'Target', targetSessionId: `remote-${id}`,
    }));
    const bumped = new Date(Date.now() + moveBump * 2_000);
    await fs.utimes(records, bumped, bumped);
  }

  function snapshotRow(id: string) {
    return opened.db.prepare('SELECT payload, updated_at AS updatedAt FROM agent_input_queue_snapshots WHERE session_id = ?').get(id);
  }

  function sent(id: string) {
    return maker.getSession(id)?.sent ?? [];
  }

  function retire(id: string) {
    windows.get(id)?.reg.retire();
    windows.delete(id);
  }

  t.after(async () => {
    resetTaskMoveFenceForTest();
    commitVolatileAppSession('cloud', 'A', true);
    connection();
    confirmations.close();
    try {
      await orca.close();
      await queue.dispose();
    } finally {
      clearCurrentDbClient(db);
      opened.db.close();
      occupancy.release();
      if (originalAppDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = originalAppDir;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  return {
    state, db, queue, maker, hooks, entry,
    get readSessionCalls() { return readSessionCalls; },
    resetReadSessionCalls() { readSessionCalls = 0; },
    invokeWindow, seed, writeMoveRecord, snapshotRow, sent, retire,
    loadsFor: (id: string) => loads.filter(([sid]) => sid === id).map(([, repair]) => repair),
    persistsFor: (id: string) => persists.filter((sid) => sid === id).length,
  };
}

test('window compact sends only for an admitted task and refuses moved or moving tasks before reading the session', async (t) => {
  const f = await setup(t);
  assert.deepEqual([f.entry.audience, f.entry.nativeOnly, f.entry.documentScope], [['local'], true, 'connection']);

  await f.seed('compact-ok');
  f.resetReadSessionCalls();
  await f.invokeWindow('one').compact('compact-ok', opts, { userName: 'Dash' });
  assert.deepEqual(f.sent('compact-ok'), ['/compact']);
  assert.ok(f.readSessionCalls > 0);

  for (const stage of ['complete', 'transferring'] as const) {
    const id = `compact-moved-${stage}`;
    await f.seed(id);
    await f.writeMoveRecord(id, stage);
    assert.throws(() => assertTaskAcceptsInput(id), { code: 'PRECONDITION_FAILED' });
    f.resetReadSessionCalls();
    await assert.rejects(f.invokeWindow('one').compact(id, opts), { code: 'PRECONDITION_FAILED' });
    assert.equal(f.readSessionCalls, 0);
    assert.deepEqual(f.sent(id), []);
    assert.equal(f.snapshotRow(id), undefined);
  }
});

test('window compact keeps Desktop source gates and takes over local-agent visible sessions', async (t) => {
  const f = await setup(t);
  for (const source of ['cindy-make', 'cindy-make-merge', 'plugin-page', 'review'] as const) {
    const id = `compact-blocked-${source}`;
    await f.seed(id, source);
    await assert.rejects(f.invokeWindow('one').compact(id, opts), { code: 'UNSUPPORTED_CAPABILITY' }, source);
    assert.deepEqual(f.sent(id), [], source);
    assert.equal(f.snapshotRow(id), undefined, source);
  }

  const takeoverId = 'compact-takeover';
  await f.seed(takeoverId);
  const closedArgs: boolean[] = [];
  const unregister = registerLocalAgentVisibleRuntime(takeoverId, { mode: 'allow-all' } as never, async (sendLockHeld) => {
    closedArgs.push(sendLockHeld);
    unregister();
  }, () => {});
  t.after(unregister);
  await f.invokeWindow('one').compact(takeoverId, opts);
  assert.deepEqual(closedArgs, [false]);
  assert.deepEqual(f.sent(takeoverId), ['/compact']);

  const raceId = 'compact-takeover-race';
  await f.seed(raceId);
  const takeoverGate = gate();
  const unregisterRace = registerLocalAgentVisibleRuntime(raceId, { mode: 'allow-all' } as never, async () => {
    await takeoverGate.wait();
    unregisterRace();
  }, () => {});
  t.after(unregisterRace);
  const pending = f.invokeWindow('one').compact(raceId, opts);
  const raced = await Promise.race([
    takeoverGate.entered.then(() => 'entered' as const),
    pending.then(() => 'resolved-early' as const, () => 'rejected-early' as const),
  ]);
  assert.equal(raced, 'entered');
  await f.writeMoveRecord(raceId, 'complete');
  takeoverGate.release();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.sent(raceId), []);
});

test('authority loss while the window compact reads the session sends nothing', async (t) => {
  for (const cause of ['move', 'retire', 'hold', 'owner'] as const) {
    await t.test(cause, async (st) => {
      const f = await setup(st);
      const id = `compact-read-${cause}`;
      await f.seed(id);
      const g = gate();
      f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
      const pending = f.invokeWindow(cause === 'retire' ? 'two' : 'one').compact(id, opts);
      const entered = await Promise.race([
        g.entered.then(() => 'entered' as const),
        pending.then(() => 'resolved-early' as const, () => 'rejected-early' as const),
      ]);
      assert.equal(entered, 'entered', cause);
      if (cause === 'move') await f.writeMoveRecord(id, 'complete');
      if (cause === 'retire') f.retire('two');
      if (cause === 'hold') f.state.generation += 1;
      if (cause === 'owner') commitVolatileAppSession('cloud', 'B', true);
      g.release();
      await assert.rejects(pending);
      f.hooks.readSession = async () => {};
      assert.deepEqual(f.sent(id), [], cause);
      assert.equal(f.snapshotRow(id), undefined, cause);
    });
  }
});

test('stop, close or delete while the window compact waits inside prepare sends nothing and writes no extra snapshot', async (t) => {
  for (const cause of ['none', 'stop', 'close', 'delete'] as const) {
    await t.test(cause, async (st) => {
      const f = await setup(st);
      const id = `compact-abort-${cause}`;
      const control = `compact-abort-${cause}-control`;
      await f.seed(id);
      await f.seed(control);
      const g = gate();
      f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
      const abort = (sid: string): Promise<unknown> => cause === 'none' ? Promise.resolve()
        : cause === 'close' ? f.queue.disposeSession(sid)
        : cause === 'delete' ? f.queue.disposeSession(sid, { deleted: true })
        : f.queue.stop(sid);
      const pending = f.invokeWindow('one').compact(id, opts);
      const entered = await Promise.race([
        g.entered.then(() => 'entered' as const),
        pending.then(() => 'resolved-early' as const, () => 'rejected-early' as const),
      ]);
      assert.equal(entered, 'entered', cause);
      const aborting = abort(id);
      g.release();
      if (cause === 'none') {
        await pending;
        assert.deepEqual(f.sent(id), ['/compact']);
        return;
      }
      await assert.rejects(pending, cause);
      await aborting;
      await new Promise<void>((resolve) => setImmediate(resolve));
      f.hooks.readSession = async () => {};
      await abort(control);
      assert.deepEqual(f.sent(id), [], cause);
      assert.equal(f.queue.orcaCoordinator().hasPendingQueuedWork(id), false, cause);
      assert.equal(f.persistsFor(id), f.persistsFor(control), cause);
    });
  }
});

test('a cold moved task with a corrupt queue snapshot is refused before restore repairs it', async (t) => {
  const f = await setup(t);
  const id = 'compact-cold-corrupt';
  await f.seed(id);
  await f.db.exec('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)', [id, '{corrupt', 7]);
  await f.writeMoveRecord(id, 'complete');
  f.resetReadSessionCalls();
  await assert.rejects(f.invokeWindow('one').compact(id, opts), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.loadsFor(id), []);
  assert.equal(f.readSessionCalls, 0);
  assert.deepEqual(f.snapshotRow(id), { payload: '{corrupt', updatedAt: 7 });
  assert.deepEqual(f.sent(id), []);

  const admitted = 'compact-cold-corrupt-admitted';
  await f.seed(admitted);
  await f.db.exec('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)', [admitted, '{corrupt', 7]);
  await f.invokeWindow('one').compact(admitted, opts);
  assert.deepEqual(f.loadsFor(admitted), [false]);
  assert.deepEqual(f.sent(admitted), ['/compact']);
});

test('a busy task that moved away refuses a window compact before queueing it, and a queued compact rechecks at dispatch', async (t) => {
  const f = await setup(t);
  const coordinator = f.queue.orcaCoordinator();
  const done = (runtime: NonNullable<ReturnType<typeof f.maker.getSession>>) =>
    runtime.emit({ type: 'done', data: {}, sessionTurnGeneration: runtime.generation, sessionInstanceId: runtime.instanceId });

  const busyId = 'compact-busy-moved';
  await f.seed(busyId);
  await f.invokeWindow('one').compact(busyId, opts);
  const busy = f.maker.getSession(busyId)!;
  assert.deepEqual(busy.sent, ['/compact']);
  await f.writeMoveRecord(busyId, 'complete');
  f.resetReadSessionCalls();
  await assert.rejects(f.invokeWindow('two').compact(busyId, opts), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.readSessionCalls, 0);
  assert.equal(coordinator.hasPendingQueuedWork(busyId), false);
  done(busy);
  await t.waitFor(() => assert.equal(f.queue.projection(busyId).turnInProgress, false), { timeout: 5000 });
  assert.deepEqual(busy.sent, ['/compact']);

  const id = 'compact-queued';
  await f.seed(id);
  await f.invokeWindow('one').compact(id, opts);
  const runtime = f.maker.getSession(id)!;
  const queued = await f.invokeWindow('two').compact(id, opts);
  assert.equal(queued.turnInProgress, true);
  assert.equal(coordinator.hasPendingQueuedWork(id), true);
  await f.writeMoveRecord(id, 'complete');
  done(runtime);
  await t.waitFor(() => assert.equal(f.queue.projection(id).turnInProgress, false), { timeout: 5000 });
  assert.equal(coordinator.hasPendingQueuedWork(id), false);
  assert.deepEqual(runtime.sent, ['/compact']);
});

test('hold, committed receipts, retired window receipts, internal callers and Device Link keep their behavior', async (t) => {
  const f = await setup(t);
  const id = 'compact-hold';
  await f.seed(id);
  f.queue.holdForDesktop('desktop-active');
  f.resetReadSessionCalls();
  await assert.rejects(f.invokeWindow('one').compact(id, opts));
  assert.equal(f.readSessionCalls, 0);
  assert.deepEqual(f.sent(id), []);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  await f.invokeWindow('one').compact(id, opts);
  assert.deepEqual(f.sent(id), ['/compact']);

  const holdAfterSend = 'compact-receipt-hold';
  await f.seed(holdAfterSend);
  const stopHold = f.maker.onSent(() => { stopHold(); f.state.generation += 1; });
  const holdWindow = f.invokeWindow('one');
  const receipt = await holdWindow.compact(holdAfterSend, opts);
  assert.equal(receipt.turnInProgress, true);
  assert.equal(holdWindow.valid(), true);
  assert.deepEqual(f.sent(holdAfterSend), ['/compact']);

  const retireAfterSend = 'compact-receipt-retire';
  await f.seed(retireAfterSend);
  const stopRetire = f.maker.onSent(() => { stopRetire(); f.retire('two'); });
  await assert.rejects(f.invokeWindow('two').compact(retireAfterSend, opts));
  assert.deepEqual(f.sent(retireAfterSend), ['/compact']);

  const internalId = 'compact-internal';
  await f.seed(internalId);
  const closedArgs: boolean[] = [];
  const unregister = registerLocalAgentVisibleRuntime(internalId, { mode: 'allow-all' } as never, async (sendLockHeld) => {
    closedArgs.push(sendLockHeld);
  }, () => {});
  t.after(unregister);
  await f.queue.compactInput(internalId, opts);
  assert.deepEqual(closedArgs, []);
  assert.deepEqual(f.sent(internalId), ['/compact']);

  const bindings = bindInputQueue(() => assert.fail('owner must not be captured for device link'));
  const req = { owner: { dataOwnerId: 'A', ownerGeneration: 1 } } as unknown as HostIpcHandlerContext;
  await assert.rejects(
    async () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: 'maker:input:compact' },
      () => bindings['maker:input:compact']!([internalId, opts], req),
    ),
    { code: 'PERMISSION_DENIED' },
  );
  assert.deepEqual(f.sent(internalId), ['/compact']);
});
