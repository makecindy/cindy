import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkHostIpcArgs, findHostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { registerLocalAgentVisibleRuntime } from '../../../../desktop/src/main/local-agent/visibleSessions.js';
import { ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { assertTaskAcceptsInput, resetTaskMoveFenceForTest } from '../../../../desktop/src/main/task-migration/moveFence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { AgentInputProjection, AgentInputQueuedMessage, AgentInputSessionRef } from '../../../../desktop/src/shared/agentInputQueue.js';
import { bindInputTextEdit } from '../../assembly/input-text-edit.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createHostOrca } from '../orca.js';
import { createSessionWriteRuntime, type SessionWriteRuntimePorts } from './sessionWriteRuntime.js';

const baseRow = {
  agentKind: 'claude-code',
  providerId: 'xd',
  model: 'stored-model',
  status: 'active',
  permissionMode: 'ask',
  source: 'desktop',
} as const;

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
  const dir = nativeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'text-edit-admission-')));
  const profile = path.join(dir, 'CindyHost', resolveHostRegion());
  const sourceDir = path.join(dir, 'source');
  await fs.mkdir(sourceDir);
  await fs.mkdir(profile, { recursive: true });
  const originalAppDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const state = { hold: false, generation: 0 };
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
  }, () => state.hold);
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
  const clearBoundaries = new Map<string, string | null>();
  const hooks = {
    readSession: async (_id: string) => {},
    afterPersist: async (_id: string) => {},
    load: async (_id: string) => {},
  };
  let readSessionCalls = 0;
  const loads: Array<[string, boolean | 'default']> = [];
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => {
      readSessionCalls += 1;
      await hooks.readSession(id);
      return { ...baseRow, id, workingDir: dir, source: sessionSources.get(id) ?? 'desktop' };
    },
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    sent() {},
    admitLocalRoute: async () => {},
    sessionControlAdmission: { profile, current: () => lease },
    loadClearBoundary: async (id: string) => clearBoundaries.get(id) ?? null,
    loadQueueSnapshot: async (id: string, options?: { repair?: boolean }) => {
      loads.push([id, options?.repair ?? 'default']);
      await hooks.load(id);
      return loadAgentInputQueueSnapshotState(id, options);
    },
    persistQueueSnapshot: async (...args: Parameters<typeof saveAgentInputQueueSnapshot>) => {
      await saveAgentInputQueueSnapshot(...args);
      await hooks.afterPersist(args[0]);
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
  const bindings = bindInputTextEdit((request) => ({
    operation: (area: string, channel: string) => {
      if (area !== 'sessionTools') return null;
      const controls = open(request).queue();
      if (channel === 'maker:input:update-text') {
        return (callArgs: unknown) => Reflect.apply(controls.updateText, controls, callArgs as unknown[]);
      }
      if (channel === 'maker:input:update-content') {
        return (callArgs: unknown) => Reflect.apply(controls.updateContent, controls, callArgs as unknown[]);
      }
      return null;
    },
  }) as never);

  function invokeWindow(winId = 'one') {
    let finish = () => {};
    let valid = () => false;
    const abort = new AbortController();
    const entry = findHostIpcEntry('maker:input:update-text');
    assert.ok(entry);
    function makeCtx(): HostIpcHandlerContext {
      const ctx: HostIpcHandlerContext = {
        owner,
        signal: abort.signal,
        caller: 'local',
        callerDocument: winId,
        assertCallerAuthorized() {},
        registerReplyCheck(fn) { valid = fn; },
        onReplyFinished(fn) { finish = fn; },
      };
      const reg = windows.get(winId)?.reg;
      if (reg) reg.bindAuthenticatedRequest(ctx);
      return ctx;
    }
    return {
      callUpdateText: async (...args: unknown[]): Promise<AgentInputProjection> => {
        const argErr = checkHostIpcArgs(entry, args);
        if (argErr) {
          const err = new Error(argErr) as Error & { code?: string };
          err.code = 'INVALID_PARAMS';
          throw err;
        }
        return (await bindings['maker:input:update-text']!(args, makeCtx())) as AgentInputProjection;
      },
      callUpdateTextDirect: async (...args: unknown[]): Promise<AgentInputProjection> =>
        (await bindings['maker:input:update-text']!(args, makeCtx())) as AgentInputProjection,
      finish: () => finish(),
      valid: () => valid(),
      abort,
    };
  }

  let templateRow: AgentInputQueuedMessage | null = null;
  async function ensureTemplateRow() {
    if (templateRow) return templateRow;
    const tid = 'seed-template-text-desktop';
    sessionSources.set(tid, 'desktop');
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [tid]);
    queue.orcaCoordinator().setExecutionPaused(tid, true);
    await queue.enqueue(tid, { clientId: 'head', text: 'before' });
    const row = (await loadAgentInputQueueSnapshot(tid))[0];
    assert.ok(row);
    templateRow = row;
    return row;
  }

  async function seed(
    id: string,
    source = 'desktop',
    extra?: { sessionRefs?: AgentInputSessionRef[]; fromMobileClient?: boolean; sourceDevice?: { deviceId: string; name?: string; platform: 'mobile' | 'desktop' } },
  ) {
    sessionSources.set(id, source);
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,?,'active',1,1)", [id, source]);
    queue.orcaCoordinator().setExecutionPaused(id, true);
    if (source === 'desktop') {
      await queue.enqueue(id, { clientId: 'head', text: 'before', ...extra });
    } else {
      const tpl = await ensureTemplateRow();
      await saveAgentInputQueueSnapshot(id, [{ ...tpl, ...(extra ?? {}) }]);
    }
  }

  let moveBump = 10;
  async function writeMoveRecord(id: string, stage: 'complete' | 'transferring') {
    const records = path.join(ownerScopedPath('task-copies'), 'records');
    await fs.mkdir(records, { recursive: true });
    const file = path.join(records, `move-${id}-${stage}-${++moveBump}.json`);
    await fs.writeFile(file, JSON.stringify({
      kind: 'outgoing',
      move: true,
      stage,
      sessionId: id,
      targetDeviceId: 'dev-target',
      targetDeviceName: 'Target',
      targetSessionId: `remote-${id}`,
    }));
    const bumped = new Date(Date.now() + moveBump * 2_000);
    await fs.utimes(records, bumped, bumped);
  }

  async function stored(id: string) {
    return (await loadAgentInputQueueSnapshot(id))[0];
  }

  function retire(id: string) {
    windows.get(id)?.reg.retire();
    windows.delete(id);
  }

  t.after(async () => {
    resetTaskMoveFenceForTest();
    state.hold = false;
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
    dir,
    state,
    db,
    queue,
    hooks,
    sessionSources,
    clearBoundaries,
    get readSessionCalls() { return readSessionCalls; },
    resetReadSessionCalls() { readSessionCalls = 0; },
    invokeWindow,
    seed,
    writeMoveRecord,
    stored,
    retire,
    loadsFor: (id: string) => loads.filter(([sid]) => sid === id).map(([, repair]) => repair),
    snapshotRow: (id: string) => opened.db.prepare('SELECT payload, updated_at AS updatedAt FROM agent_input_queue_snapshots WHERE session_id = ?').get(id),
    async coldCorrupt(id: string) {
      sessionSources.set(id, 'desktop');
      await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
      await db.exec('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)', [id, '{corrupt', 7]);
    },
  };
}

test('window text edit preserves references, local stamp, validation and serialization, and refuses moved or moving tasks before reading session', async (t) => {
  const f = await setup(t);
  const entry = findHostIpcEntry('maker:input:update-text');
  assert.deepEqual([entry?.audience, entry?.nativeOnly, entry?.documentScope], [['local'], true, 'connection']);

  const id = 'text-refs';
  const ref: AgentInputSessionRef = { sessionId: 's2', messageClientId: 'm1', deviceId: 'dev-B' };
  await f.seed(id, 'desktop', {
    sessionRefs: [ref],
    fromMobileClient: true,
    sourceDevice: { deviceId: 'phone', name: 'Phone', platform: 'mobile' },
  });

  const text = 'edited: see cindy://session/s2?message=m1 and cindy://session/s3';
  const forged = [{ sessionId: 's2', messageClientId: 'm1', deviceId: 'dev-B', forged: 'trusted-context-marker' }];
  const edited = await f.invokeWindow('one').callUpdateText(id, 'head', text, [ref], forged, { sessionRefDevices: { s3: 'dev-C' } });
  assert.equal(edited.pendingQueue[0]?.text, text);
  const row = (await f.stored(id))!;
  assert.equal(row.text, text);
  assert.deepEqual(row.sessionRefs, [ref]);
  assert.deepEqual(row.sessionRefDevices, { s3: 'dev-C' });
  assert.equal(row.fromMobileClient, undefined);
  assert.equal(row.sourceDevice, undefined);
  assert.ok(!JSON.stringify(row).includes('trusted-context-marker'));

  await f.invokeWindow('one').callUpdateText(id, 'head', 'legacy edit cindy://session/s2?message=m1');
  const legacy = (await f.stored(id))!;
  assert.equal(legacy.text, 'legacy edit cindy://session/s2?message=m1');
  assert.deepEqual(legacy.sessionRefs, [ref]);

  await f.invokeWindow('one').callUpdateText(id, 'head', '   ');
  assert.equal((await f.stored(id))?.text, 'legacy edit cindy://session/s2?message=m1');

  const missingProj = await f.invokeWindow('one').callUpdateText(id, 'missing', 'ghost');
  assert.equal(missingProj.pendingQueue[0]?.text, 'legacy edit cindy://session/s2?message=m1');
  assert.equal((await f.stored(id))?.text, 'legacy edit cindy://session/s2?message=m1');

  const many = Array.from({ length: 9 }, (_, index) => ({ sessionId: 's' + index }));
  for (const args of [
    [id, 'head', 1],
    [id, 'head', 'x', many],
    [id, 'head', 'x', [{ sessionId: 's' }, { sessionId: 's' }]],
    [id, 'head', 'x', [{ sessionId: 's', deviceId: '' }]],
    [id, 'head', 'x', [{ sessionId: 's', messageClientId: 7 }]],
    ['', 'head', 'x'],
    [id, '', 'x'],
  ]) {
    await assert.rejects(() => f.invokeWindow('one').callUpdateTextDirect(...args), { code: 'INVALID_PARAMS' });
  }
  assert.equal((await f.stored(id))?.text, 'legacy edit cindy://session/s2?message=m1');

  await Promise.all([
    f.invokeWindow('one').callUpdateText(id, 'head', 'from-main'),
    f.invokeWindow('two').callUpdateText(id, 'head', 'from-secondary'),
  ]);
  assert.equal((await f.stored(id))?.text, 'from-secondary');

  for (const stage of ['complete', 'transferring'] as const) {
    const mid = `moved-text-${stage}`;
    await f.seed(mid);
    const before = (await f.stored(mid))!;
    await f.writeMoveRecord(mid, stage);
    assert.throws(() => assertTaskAcceptsInput(mid), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(() => f.queue.moveLocal(mid, 'head', 0, undefined, () => {}), { code: 'PRECONDITION_FAILED' });
    f.resetReadSessionCalls();
    await assert.rejects(
      f.invokeWindow('one').callUpdateText(mid, 'head', `blocked-${stage}`, [ref]),
      { code: 'PRECONDITION_FAILED' },
    );
    assert.equal(f.readSessionCalls, 0);
    assert.deepEqual(await f.stored(mid), before);
  }
});

test('window text edit preserves Desktop source gates and takes over local-agent visible sessions', async (t) => {
  const f = await setup(t);
  for (const source of ['cindy-make', 'cindy-make-merge', 'plugin-page', 'review'] as const) {
    const id = `blocked-text-${source}`;
    await f.seed(id, source);
    const before = (await f.stored(id))!;
    await assert.rejects(
      f.invokeWindow('one').callUpdateText(id, 'head', 'must-fail'),
      { code: 'UNSUPPORTED_CAPABILITY' },
    );
    assert.deepEqual(await f.stored(id), before);
  }

  const takeoverId = 'local-agent-text-takeover';
  await f.seed(takeoverId, 'desktop');
  const closedArgs: boolean[] = [];
  const unregister = registerLocalAgentVisibleRuntime(
    takeoverId,
    { mode: 'allow-all' } as never,
    async (sendLockHeld) => {
      closedArgs.push(sendLockHeld);
      unregister();
    },
    () => {},
  );
  t.after(unregister);
  await f.invokeWindow('one').callUpdateText(takeoverId, 'head', 'after-takeover');
  assert.deepEqual(closedArgs, [false]);
  assert.equal((await f.stored(takeoverId))?.text, 'after-takeover');

  const raceId = 'local-agent-text-race';
  await f.seed(raceId, 'desktop');
  const raceBefore = (await f.stored(raceId))!;
  const takeoverGate = gate();
  const unregisterRace = registerLocalAgentVisibleRuntime(
    raceId,
    { mode: 'allow-all' } as never,
    async () => {
      await takeoverGate.wait();
      unregisterRace();
    },
    () => {},
  );
  t.after(unregisterRace);
  const pending = f.invokeWindow('one').callUpdateText(raceId, 'head', 'raced-out');
  const raceState = await Promise.race([
    takeoverGate.entered.then(() => 'entered' as const),
    pending.then(() => 'resolved-early' as const, () => 'rejected-early' as const),
  ]);
  assert.equal(raceState, 'entered');
  await f.writeMoveRecord(raceId, 'complete');
  takeoverGate.release();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await f.stored(raceId), raceBefore);
});

test('move or authority loss during read or right before SQLite commit leaves no writes', async (t) => {
  for (const cause of ['move', 'retire', 'hold', 'owner'] as const) {
    await t.test(`during-read-${cause}`, async (st) => {
      const f = await setup(st);
      const id = `prep-text-read-${cause}`;
      await f.seed(id);
      const before = (await f.stored(id))!;
      const g = gate();
      f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
      const win = cause === 'retire' ? 'two' : 'one';
      const pending = f.invokeWindow(win).callUpdateText(id, 'head', `lost-${cause}`);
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
      assert.deepEqual(await f.stored(id), before, cause);
    });
  }

  await t.test('before-sqlite-commit-boundary', async (st) => {
    const f = await setup(st);
    const commitId = 'commit-text-boundary-move';
    await f.seed(commitId);
    const commitBefore = (await f.stored(commitId))!;
    const origExec = f.db.exec;
    let intercepted = 0;
    const trap = st.mock.method(f.db, 'exec', (...args: Parameters<typeof origExec>) => {
      if (args[0].includes('insert into "agent_input_queue_snapshots"') && JSON.stringify(args[1]).includes('late-text-move')) {
        intercepted += 1;
        const records = path.join(ownerScopedPath('task-copies'), 'records');
        nativeFs.mkdirSync(records, { recursive: true });
        const file = path.join(records, 'move-late-text-commit.json');
        nativeFs.writeFileSync(file, JSON.stringify({
          kind: 'outgoing',
          move: true,
          stage: 'complete',
          sessionId: commitId,
          targetDeviceId: 'dev-target',
          targetDeviceName: 'Target',
          targetSessionId: 'remote-late-text',
        }));
        const bumped = new Date(Date.now() + 90_000);
        nativeFs.utimesSync(records, bumped, bumped);
      }
      return origExec(...args);
    });
    try {
      await assert.rejects(
        f.invokeWindow('one').callUpdateText(commitId, 'head', 'late-text-move'),
        { code: 'PRECONDITION_FAILED' },
      );
    } finally {
      trap.mock.restore();
    }
    assert.equal(intercepted, 1);
    assert.deepEqual(await f.stored(commitId), commitBefore);
    await f.queue.resume(commitId, { resumeExecution: false });
    assert.equal(f.queue.projection(commitId).pendingQueue[0]?.text, 'before');
  });
});

test('a cold window text edit checks write authority and move before a read-only restore and never repairs on refusal', async (t) => {
  await t.test('moved', async (st) => {
    const f = await setup(st);
    const id = 'cold-text-moved';
    await f.coldCorrupt(id);
    await f.writeMoveRecord(id, 'complete');
    f.resetReadSessionCalls();
    await assert.rejects(f.invokeWindow('one').callUpdateText(id, 'head', 'moved-edit'), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(f.loadsFor(id), []);
    assert.equal(f.readSessionCalls, 0);
    assert.deepEqual(f.snapshotRow(id), { payload: '{corrupt', updatedAt: 7 });
  });

  await t.test('hold-during-restore', async (st) => {
    const f = await setup(st);
    const id = 'cold-text-hold';
    await f.coldCorrupt(id);
    const g = gate();
    f.hooks.load = async (sid) => { if (sid === id) await g.wait(); };
    f.resetReadSessionCalls();
    const pending = f.invokeWindow('one').callUpdateText(id, 'head', 'held-edit');
    const entered = await Promise.race([
      g.entered.then(() => 'entered' as const),
      pending.then(() => 'resolved-early' as const, () => 'rejected-early' as const),
    ]);
    assert.equal(entered, 'entered');
    f.state.generation += 1;
    g.release();
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    f.hooks.load = async () => {};
    assert.deepEqual(f.loadsFor(id), [false]);
    assert.equal(f.readSessionCalls, 0);
    assert.deepEqual(f.snapshotRow(id), { payload: '{corrupt', updatedAt: 7 });
  });

  await t.test('admitted-window-and-internal', async (st) => {
    const f = await setup(st);
    const id = 'cold-text-admitted';
    await f.coldCorrupt(id);
    assert.deepEqual((await f.invokeWindow('one').callUpdateText(id, 'head', 'ghost')).pendingQueue, []);
    assert.deepEqual(f.loadsFor(id), [false]);
    const internal = 'cold-text-internal';
    await f.coldCorrupt(internal);
    await f.queue.updateText(internal, 'head', 'ghost');
    assert.deepEqual(f.loadsFor(internal), ['default']);
  });

  await t.test('cold-cleared-expected-boundary', async (st) => {
    const f = await setup(st);
    const id = 'cold-text-cleared';
    const clearedIso = '2026-01-01T00:00:00.000Z';
    const clearedMs = Date.parse(clearedIso);
    f.sessionSources.set(id, 'desktop');
    f.clearBoundaries.set(id, clearedIso);
    await f.db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
    await f.db.exec('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)', [
      id,
      JSON.stringify([{
        clientId: 'head',
        text: 'before',
        persistedContent: 'before',
        hostAcceptedAtMs: clearedMs + 10,
        chatMessage: { clientId: 'head', role: 'user', content: 'before' },
        createOpts: { agentKind: 'claude-code', providerId: 'xd', model: 'stored-model', permissionMode: 'ask', workingDir: f.dir },
      }]),
      7,
    ]);
    const updated = await f.invokeWindow('one').callUpdateText(
      id,
      'head',
      'after-clear-boundary',
      undefined,
      undefined,
      { expectedClearBoundaryMs: clearedMs },
    );
    assert.deepEqual(f.loadsFor(id), [false]);
    assert.equal(updated.pendingQueue[0]?.text, 'after-clear-boundary');
    assert.equal((await f.stored(id))?.text, 'after-clear-boundary');
    await assert.rejects(
      f.invokeWindow('one').callUpdateText(id, 'head', 'stale-boundary', undefined, undefined, { expectedClearBoundaryMs: clearedMs - 1 }),
      { code: 'PRECONDITION_FAILED' },
    );
  });
});

test('hold suspend/resume, committed receipt delivery, retired window receipt loss, internal no-request and Device Link semantics hold for text edit', async (t) => {
  const f = await setup(t);
  const id = 'hold-and-text-receipt';
  await f.seed(id);
  const initial = (await f.stored(id))!;

  f.queue.holdForDesktop('desktop-active');
  f.resetReadSessionCalls();
  await assert.rejects(f.invokeWindow('one').callUpdateText(id, 'head', 'while-held'));
  assert.equal(f.readSessionCalls, 0);
  assert.deepEqual(await f.stored(id), initial);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  f.queue.orcaCoordinator().setExecutionPaused(id, true);

  const holdAfterCommit = f.invokeWindow('one');
  f.hooks.afterPersist = async (sid) => {
    if (sid !== id) return;
    f.hooks.afterPersist = async () => {};
    f.state.generation += 1;
  };
  const receipt = await holdAfterCommit.callUpdateText(id, 'head', 'committed-before-hold');
  assert.equal(receipt.pendingQueue[0]?.text, 'committed-before-hold');
  assert.equal(holdAfterCommit.valid(), true);
  assert.equal((await f.stored(id))?.text, 'committed-before-hold');

  const retireAfterCommit = f.invokeWindow('two');
  f.hooks.afterPersist = async (sid) => {
    if (sid !== id) return;
    f.hooks.afterPersist = async () => {};
    f.retire('two');
  };
  await assert.rejects(retireAfterCommit.callUpdateText(id, 'head', 'committed-before-retire'));
  assert.equal((await f.stored(id))?.text, 'committed-before-retire');
  await assert.rejects(() => retireAfterCommit.callUpdateText(id, 'head', 'after-retire'));
  assert.equal((await f.stored(id))?.text, 'committed-before-retire');

  const internalId = 'internal-and-dl-text';
  await f.seed(internalId, 'review');
  await f.writeMoveRecord(internalId, 'complete');
  await assert.rejects(
    f.invokeWindow('one').callUpdateText(internalId, 'head', 'window-blocked'),
    { code: 'PRECONDITION_FAILED' },
  );
  f.resetReadSessionCalls();
  const internalProjection = await f.queue.updateText(internalId, 'head', 'internal-ok');
  assert.equal(f.readSessionCalls, 0);
  assert.equal(internalProjection.pendingQueue[0]?.text, 'internal-ok');
  assert.equal((await f.stored(internalId))?.text, 'internal-ok');

  const dlProjection = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer-1', controllerPlatform: 'ios', controllerName: 'Peer', channel: 'maker:input:update-text' },
    () => f.queue.updateText(internalId, 'head', 'device-link-ok'),
  );
  assert.equal(dlProjection.pendingQueue[0]?.text, 'device-link-ok');
  const savedDl = (await f.stored(internalId))!;
  assert.equal(savedDl.text, 'device-link-ok');
  assert.equal(savedDl.sourceDevice?.deviceId, 'peer-1');
  assert.equal(savedDl.sourceDevice?.platform, 'mobile');
  assert.equal(savedDl.fromMobileClient, true);

  const bindings = bindInputTextEdit(() => assert.fail('owner must not be captured for device link'));
  const req = { owner: { dataOwnerId: 'A', ownerGeneration: 1 } } as unknown as HostIpcHandlerContext;
  await assert.rejects(
    async () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: 'maker:input:update-text' },
      () => bindings['maker:input:update-text']!([internalId, 'head', 'nope'], req),
    ),
    { code: 'PERMISSION_DENIED' },
  );
});
