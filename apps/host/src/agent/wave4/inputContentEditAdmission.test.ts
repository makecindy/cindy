import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { registerLocalAgentVisibleRuntime } from '../../../../desktop/src/main/local-agent/visibleSessions.js';
import { ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { assertTaskAcceptsInput, resetTaskMoveFenceForTest } from '../../../../desktop/src/main/task-migration/moveFence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { AgentInputQueuedMessage } from '../../../../desktop/src/shared/agentInputQueue.js';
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
  const dir = nativeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'content-edit-admission-')));
  const profile = path.join(dir, 'CindyHost', resolveHostRegion());
  const sourceDir = path.join(dir, 'source');
  const stageDir = path.join(dir, 'staged-attachments');
  await fs.mkdir(sourceDir);
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(stageDir, { recursive: true });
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
  const hooks = {
    readSession: async (_id: string) => {},
    materialize: async (_id: string, _item: AgentInputQueuedMessage) => {},
    afterPersist: async (_id: string) => {},
  };
  let stagedSeq = 0;
  let materializeCalls = 0;
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => {
      await hooks.readSession(id);
      return { ...baseRow, id, workingDir: dir, source: sessionSources.get(id) ?? 'desktop' };
    },
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    sent() {},
    admitLocalRoute: async () => {},
    sessionControlAdmission: { profile, current: () => lease },
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: async (...args: Parameters<typeof saveAgentInputQueueSnapshot>) => {
      await saveAgentInputQueueSnapshot(...args);
      await hooks.afterPersist(args[0]);
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
    createAttachments: () => ({
      collectRefs: (item: AgentInputQueuedMessage) =>
        new Set((item.files ?? []).map((file) => file.url).filter((url): url is string => typeof url === 'string')),
      materialize: async (id: string, item: AgentInputQueuedMessage, check: () => void) => {
        materializeCalls += 1;
        if (!item.files?.length) return { item };
        check();
        const filePath = path.join(stageDir, `${id}-${++stagedSeq}.bin`);
        await fs.writeFile(filePath, `staged:${item.text}`);
        await hooks.materialize(id, item);
        const cleanup = async () => {
          await fs.rm(filePath, { force: true });
        };
        const files = item.files.map((file) => ({ ...file, url: filePath }));
        return {
          item: { ...item, files },
          cleanupBeforeAcceptance: cleanup,
          cleanupLocalMaterialization: cleanup,
          materializedParts: [{ refs: [filePath], cleanup }],
        };
      },
      prepareUserMessage: async (_id: string, text: string) => text,
      closeSession: async () => {},
    }),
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
  const windows = new Map(['one', 'two'].map((id) => [id, connection.registerDocument(id, owner, () => true)!]));
  const ports: SessionWriteRuntimePorts = {
    queue: () => queue as unknown as ReturnType<SessionWriteRuntimePorts['queue']>,
    orca: () => orca,
    lease: () => lease,
    assertWritable: () => lease.assertCurrent(),
    holdGeneration: () => state.generation + queue.profileHoldGeneration(),
    documentRole: (id) => (windows.has(id) ? 'main' : null),
    captureDocument: confirmations.captureDocument,
    publish() {},
  };
  const open = createSessionWriteRuntime(ports);

  function call(id = 'one') {
    let finish = () => {};
    let valid = () => false;
    const abort = new AbortController();
    const ctx: HostIpcHandlerContext = {
      owner,
      signal: abort.signal,
      caller: 'local',
      callerDocument: id,
      assertCallerAuthorized() {},
      registerReplyCheck(fn) { valid = fn; },
      onReplyFinished(fn) { finish = fn; },
    };
    assert.ok(windows.get(id)?.bindAuthenticatedRequest(ctx));
    return { actions: open(ctx), finish: () => finish(), valid: () => valid(), abort };
  }

  let templateRow: AgentInputQueuedMessage | null = null;
  async function ensureTemplateRow() {
    if (templateRow) return templateRow;
    const tid = 'seed-template-desktop';
    sessionSources.set(tid, 'desktop');
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [tid]);
    queue.orcaCoordinator().setExecutionPaused(tid, true);
    await queue.enqueue(tid, { clientId: 'head', text: 'before' });
    const row = (await loadAgentInputQueueSnapshot(tid))[0];
    assert.ok(row);
    templateRow = row;
    return row;
  }

  async function seed(id: string, source = 'desktop') {
    sessionSources.set(id, source);
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,?,'active',1,1)", [id, source]);
    queue.orcaCoordinator().setExecutionPaused(id, true);
    if (source === 'desktop') {
      await queue.enqueue(id, { clientId: 'head', text: 'before' });
    } else {
      const tpl = await ensureTemplateRow();
      await saveAgentInputQueueSnapshot(id, [{ ...tpl }]);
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

  async function stagedFiles() {
    return (await fs.readdir(stageDir)).sort();
  }

  function retire(id: string) {
    windows.get(id)?.retire();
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
    stageDir,
    state,
    db,
    queue,
    hooks,
    sessionSources,
    get materializeCalls() { return materializeCalls; },
    resetMaterializeCalls() { materializeCalls = 0; },
    call,
    seed,
    writeMoveRecord,
    stored,
    stagedFiles,
    retire,
  };
}

function itemWithAttachment(base: AgentInputQueuedMessage, text: string): AgentInputQueuedMessage {
  return {
    ...base,
    text,
    persistedContent: text,
    files: [{
      id: 'f-new',
      name: 'note.txt',
      path: 'note.txt',
      ext: '.txt',
      size: 12,
      category: 'text',
      mimeType: 'text/plain',
      url: 'pending://note.txt',
    }],
  };
}

test('window content edit succeeds for desktop tasks and refuses moved or moving tasks before staging attachments', async (t) => {
  const f = await setup(t);
  await f.seed('normal');
  const initial = (await f.stored('normal'))!;
  const updated = await f.call().actions.queue().updateContent('normal', 'head', itemWithAttachment(initial, 'edited-ok'));
  assert.equal(updated.pendingQueue[0]?.text, 'edited-ok');
  assert.equal((await f.stored('normal'))?.text, 'edited-ok');
  const kept = await f.stagedFiles();
  assert.equal(kept.length, 1);

  for (const stage of ['complete', 'transferring'] as const) {
    const id = `moved-${stage}`;
    await f.seed(id);
    const before = (await f.stored(id))!;
    await f.writeMoveRecord(id, stage);
    assert.throws(() => assertTaskAcceptsInput(id), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(() => f.queue.moveLocal(id, 'head', 0, undefined, () => {}), { code: 'PRECONDITION_FAILED' });
    f.resetMaterializeCalls();
    await assert.rejects(
      f.call().actions.queue().updateContent(id, 'head', itemWithAttachment(before, `blocked-${stage}`)),
      { code: 'PRECONDITION_FAILED' },
    );
    assert.equal(f.materializeCalls, 0);
    assert.deepEqual(await f.stagedFiles(), kept);
    assert.deepEqual(await f.stored(id), before);
  }
});

test('window content edit preserves Desktop source gates and takes over local-agent visible sessions', async (t) => {
  const f = await setup(t);
  for (const source of ['cindy-make', 'cindy-make-merge', 'plugin-page', 'review'] as const) {
    const id = `blocked-${source}`;
    await f.seed(id, source);
    const before = (await f.stored(id))!;
    f.resetMaterializeCalls();
    await assert.rejects(
      f.call().actions.queue().updateContent(id, 'head', itemWithAttachment(before, 'must-fail')),
      { code: 'UNSUPPORTED_CAPABILITY' },
    );
    assert.equal(f.materializeCalls, 0);
    assert.deepEqual(await f.stagedFiles(), []);
    assert.deepEqual(await f.stored(id), before);
  }

  const takeoverId = 'local-agent-takeover';
  await f.seed(takeoverId, 'desktop');
  const before = (await f.stored(takeoverId))!;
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
  await f.call().actions.queue().updateContent(takeoverId, 'head', { ...before, text: 'after-takeover', persistedContent: 'after-takeover' });
  assert.deepEqual(closedArgs, [false]);
  assert.equal((await f.stored(takeoverId))?.text, 'after-takeover');

  const raceId = 'local-agent-race';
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
  f.resetMaterializeCalls();
  const pending = f.call().actions.queue().updateContent(raceId, 'head', itemWithAttachment(raceBefore, 'raced-out'));
  await takeoverGate.entered;
  await f.writeMoveRecord(raceId, 'complete');
  takeoverGate.release();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.equal(f.materializeCalls, 0);
  assert.deepEqual(await f.stagedFiles(), []);
  assert.deepEqual(await f.stored(raceId), raceBefore);
});

test('move or authority loss during read, attachment staging, or before SQLite commit leaves no writes or attachment remnants', async (t) => {
  for (const cause of ['move', 'retire', 'hold', 'owner'] as const) {
    await t.test(`during-read-${cause}`, async (st) => {
      const f = await setup(st);
      const id = `prep-read-${cause}`;
      await f.seed(id);
      const before = (await f.stored(id))!;
      const g = gate();
      f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
      const win = cause === 'retire' ? 'two' : 'one';
      f.resetMaterializeCalls();
      const pending = f.call(win).actions.queue().updateContent(id, 'head', itemWithAttachment(before, `lost-${cause}`));
      await g.entered;
      if (cause === 'move') await f.writeMoveRecord(id, 'complete');
      if (cause === 'retire') f.retire('two');
      if (cause === 'hold') f.state.generation += 1;
      if (cause === 'owner') commitVolatileAppSession('cloud', 'B', true);
      g.release();
      await assert.rejects(pending);
      f.hooks.readSession = async () => {};
      assert.equal(f.materializeCalls, 0, cause);
      assert.deepEqual(await f.stagedFiles(), [], cause);
      assert.deepEqual(await f.stored(id), before, cause);
    });
  }

  await t.test('during-attachment-staging-and-before-sqlite-commit', async (st) => {
    const f = await setup(st);
    const stageId = 'prep-stage-move';
    await f.seed(stageId);
    const stageBefore = (await f.stored(stageId))!;
    const stageGate = gate();
    f.hooks.materialize = async (sid) => { if (sid === stageId) await stageGate.wait(); };
    const stagePending = f.call('one').actions.queue().updateContent(stageId, 'head', itemWithAttachment(stageBefore, 'stage-moved'));
    await stageGate.entered;
    assert.equal((await f.stagedFiles()).length, 1);
    await f.writeMoveRecord(stageId, 'complete');
    stageGate.release();
    await assert.rejects(stagePending, { code: 'PRECONDITION_FAILED' });
    f.hooks.materialize = async () => {};
    assert.deepEqual(await f.stagedFiles(), []);
    assert.deepEqual(await f.stored(stageId), stageBefore);

    const commitId = 'commit-boundary-move';
    await f.seed(commitId);
    const commitBefore = (await f.stored(commitId))!;
    const origExec = f.db.exec;
    let intercepted = 0;
    const trap = st.mock.method(f.db, 'exec', (...args: Parameters<typeof origExec>) => {
      if (args[0].includes('insert into "agent_input_queue_snapshots"') && JSON.stringify(args[1]).includes('late-move')) {
        intercepted += 1;
        const records = path.join(ownerScopedPath('task-copies'), 'records');
        nativeFs.mkdirSync(records, { recursive: true });
        const file = path.join(records, 'move-late-commit.json');
        nativeFs.writeFileSync(file, JSON.stringify({
          kind: 'outgoing',
          move: true,
          stage: 'complete',
          sessionId: commitId,
          targetDeviceId: 'dev-target',
          targetDeviceName: 'Target',
          targetSessionId: 'remote-late',
        }));
        const bumped = new Date(Date.now() + 90_000);
        nativeFs.utimesSync(records, bumped, bumped);
      }
      return origExec(...args);
    });
    try {
      await assert.rejects(
        f.call('one').actions.queue().updateContent(commitId, 'head', itemWithAttachment(commitBefore, 'late-move')),
        { code: 'PRECONDITION_FAILED' },
      );
    } finally {
      trap.mock.restore();
    }
    assert.equal(intercepted, 1);
    assert.deepEqual(await f.stagedFiles(), []);
    assert.deepEqual(await f.stored(commitId), commitBefore);
    await f.queue.resume(commitId, { resumeExecution: false });
    assert.equal(f.queue.projection(commitId).pendingQueue[0]?.text, 'before');
  });
});

test('hold suspend/resume, committed receipt delivery, retired window receipt loss, internal no-request and Device Link semantics hold', async (t) => {
  const f = await setup(t);
  const id = 'hold-and-receipt';
  await f.seed(id);
  const initial = (await f.stored(id))!;

  f.queue.holdForDesktop('desktop-active');
  f.resetMaterializeCalls();
  await assert.rejects(
    f.call('one').actions.queue().updateContent(id, 'head', itemWithAttachment(initial, 'while-held')),
  );
  assert.equal(f.materializeCalls, 0);
  assert.deepEqual(await f.stagedFiles(), []);
  assert.deepEqual(await f.stored(id), initial);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  f.queue.orcaCoordinator().setExecutionPaused(id, true);

  const holdAfterCommit = f.call('one');
  f.hooks.afterPersist = async (sid) => {
    if (sid !== id) return;
    f.hooks.afterPersist = async () => {};
    f.state.generation += 1;
  };
  const receipt = await holdAfterCommit.actions.queue().updateContent(id, 'head', {
    ...initial,
    text: 'committed-before-hold',
    persistedContent: 'committed-before-hold',
  });
  assert.equal(receipt.pendingQueue[0]?.text, 'committed-before-hold');
  assert.equal(holdAfterCommit.valid(), true);
  assert.equal((await f.stored(id))?.text, 'committed-before-hold');

  const retireAfterCommit = f.call('two');
  f.hooks.afterPersist = async (sid) => {
    if (sid !== id) return;
    f.hooks.afterPersist = async () => {};
    f.retire('two');
  };
  const currentRow = (await f.stored(id))!;
  await assert.rejects(
    retireAfterCommit.actions.queue().updateContent(id, 'head', {
      ...currentRow,
      text: 'committed-before-retire',
      persistedContent: 'committed-before-retire',
    }),
  );
  assert.equal((await f.stored(id))?.text, 'committed-before-retire');
  await assert.rejects(async () =>
    retireAfterCommit.actions.queue().updateContent(id, 'head', itemWithAttachment(currentRow, 'after-retire')));
  assert.deepEqual(await f.stagedFiles(), []);
  assert.equal((await f.stored(id))?.text, 'committed-before-retire');

  const internalId = 'internal-and-dl';
  await f.seed(internalId, 'review');
  const reviewRow = (await f.stored(internalId))!;
  await f.writeMoveRecord(internalId, 'complete');
  await assert.rejects(
    f.call('one').actions.queue().updateContent(internalId, 'head', { ...reviewRow, text: 'window-blocked', persistedContent: 'window-blocked' }),
    { code: 'PRECONDITION_FAILED' },
  );
  const internalProjection = await f.queue.updateContent(internalId, 'head', {
    ...reviewRow,
    text: 'internal-ok',
    persistedContent: 'internal-ok',
  });
  assert.equal(internalProjection.pendingQueue[0]?.text, 'internal-ok');
  assert.equal((await f.stored(internalId))?.text, 'internal-ok');

  const dlProjection = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer-1', controllerPlatform: 'ios', controllerName: 'Peer', channel: 'maker:input:update-content' },
    () => f.queue.updateContent(internalId, 'head', {
      ...reviewRow,
      text: 'device-link-ok',
      persistedContent: 'device-link-ok',
    }),
  );
  assert.equal(dlProjection.pendingQueue[0]?.text, 'device-link-ok');
  const savedDl = (await f.stored(internalId))!;
  assert.equal(savedDl.text, 'device-link-ok');
  assert.equal(savedDl.sourceDevice?.deviceId, 'peer-1');
  assert.equal(savedDl.sourceDevice?.platform, 'mobile');
  assert.equal(savedDl.fromMobileClient, true);

  const bindings = bindInputQueue(() => assert.fail('owner must not be captured for device link'));
  const req = { owner: { dataOwnerId: 'A', ownerGeneration: 1 } } as unknown as HostIpcHandlerContext;
  await assert.rejects(
    async () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'peer-1', channel: 'maker:input:update-content' },
      () => bindings['maker:input:update-content']!([internalId, 'head', { clientId: 'head', text: 'nope' }], req),
    ),
    { code: 'PERMISSION_DENIED' },
  );
});
