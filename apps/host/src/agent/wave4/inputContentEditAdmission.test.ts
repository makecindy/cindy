import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import {
  loadAgentInputQueueSnapshot,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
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
  const baseLease = occupancy.admission;
  let activeLease = baseLease;
  const rotateLease = () => {
    activeLease = { ...baseLease, assertCurrent: () => baseLease.assertCurrent() };
    return activeLease;
  };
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
    beforePersist: async (_id: string) => {},
    afterPersist: async (_id: string) => {},
    onPersistMessage: (_id: string) => {},
    onCleanup: (_filePath: string) => {},
    onCleanupAfterAcceptance: (_filePath: string) => {},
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
    persistMessage: async (id: string) => {
      hooks.onPersistMessage(id);
    },
    readAuthorizationHistory: async () => [],
    sent() {},
    admitLocalRoute: async () => {},
    sessionControlAdmission: { profile, current: () => activeLease },
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: async (...args: Parameters<typeof saveAgentInputQueueSnapshot>) => {
      await hooks.beforePersist(args[0]);
      await saveAgentInputQueueSnapshot(...args);
      await hooks.afterPersist(args[0]);
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
    createAttachments: () => ({
      collectRefs: (item: AgentInputQueuedMessage) =>
        new Set((item.files ?? []).map((file) => file.url).filter((url): url is string => typeof url === 'string')),
      materialize: async (id: string, item: AgentInputQueuedMessage, check: () => void) => {
        materializeCalls += 1;
        const pendingFiles = (item.files ?? []).filter((file) => typeof file.url !== 'string' || !file.url.startsWith(stageDir));
        if (!pendingFiles.length) return { item };
        check();
        const createdPaths: string[] = [];
        const materializedParts: {
          refs: string[];
          cleanup: () => Promise<void>;
          receipt: { kind: 'cache'; url: string };
        }[] = [];
        const files = await Promise.all((item.files ?? []).map(async (file) => {
          if (typeof file.url === 'string' && file.url.startsWith(stageDir)) return file;
          const filePath = path.join(stageDir, `${id}-${++stagedSeq}.bin`);
          await fs.writeFile(filePath, `staged:${item.text}:${file.name}`);
          createdPaths.push(filePath);
          materializedParts.push({
            refs: [filePath],
            cleanup: async () => {
              await fs.rm(filePath, { force: true });
              hooks.onCleanup(filePath);
            },
            receipt: { kind: 'cache', url: `xdt-image://${path.basename(filePath)}` },
          });
          return { ...file, url: filePath };
        }));
        await hooks.materialize(id, item);
        const cleanupAll = async () => {
          await Promise.all(createdPaths.map(async (filePath) => {
            await fs.rm(filePath, { force: true });
            hooks.onCleanup(filePath);
          }));
        };
        return {
          item: { ...item, files },
          cleanupBeforeAcceptance: cleanupAll,
          cleanupLocalMaterialization: cleanupAll,
          cleanupAfterAcceptance: async () => {
            for (const filePath of createdPaths) hooks.onCleanupAfterAcceptance(filePath);
          },
          materializedParts,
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
    lease: () => activeLease,
    assertWritable: () => activeLease.assertCurrent(),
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

  async function storedState(id: string) {
    return loadAgentInputQueueSnapshotState(id);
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
    maker,
    queue,
    hooks,
    sessionSources,
    get materializeCalls() { return materializeCalls; },
    resetMaterializeCalls() { materializeCalls = 0; },
    call,
    seed,
    writeMoveRecord,
    stored,
    storedState,
    stagedFiles,
    retire,
    rotateLease,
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

function pendingFile(id: string, name: string) {
  return {
    id,
    name,
    path: name,
    ext: '.txt',
    size: 12,
    category: 'text' as const,
    mimeType: 'text/plain',
    url: `pending://${name}`,
  };
}

test('transient snapshot persistence failure retains edited attachments for retry and settles ownership through dispatch', async (t) => {
  const f = await setup(t);
  const replaceId = 'transient-replace';
  await f.seed(replaceId);
  const seeded = (await f.stored(replaceId))!;
  const afterA = await f.call('one').actions.queue().updateContent(replaceId, 'head', {
    ...seeded,
    text: 'with-a',
    persistedContent: 'with-a',
    files: [pendingFile('f-a', 'a.txt')],
  });
  const fileA = afterA.pendingQueue[0]?.files?.[0];
  assert.ok(fileA?.url);
  const fileAName = path.basename(fileA.url);
  assert.deepEqual(await f.stagedFiles(), [fileAName]);

  let failPersist = true;
  f.hooks.beforePersist = async (sid) => {
    if (sid === replaceId && failPersist) {
      throw new Error('disk full');
    }
  };
  await assert.rejects(
    f.call('one').actions.queue().updateContent(replaceId, 'head', {
      ...afterA.pendingQueue[0]!,
      text: 'with-b',
      persistedContent: 'with-b',
      files: [pendingFile('f-b', 'b.txt')],
    }),
    /disk full/,
  );
  failPersist = false;
  f.hooks.beforePersist = async () => {};
  const duringFailure = await f.stagedFiles();
  assert.equal(duringFailure.length, 2);
  assert.ok(duringFailure.includes(fileAName));
  const fileBName = duringFailure.find((name) => name !== fileAName)!;
  assert.ok(fileBName);
  assert.equal((await f.stored(replaceId))?.text, 'with-a');

  await f.queue.resume(replaceId, { resumeExecution: false });
  const savedAfterRetry = (await f.stored(replaceId))!;
  assert.equal(savedAfterRetry.text, 'with-b');
  assert.equal(path.basename(savedAfterRetry.files?.[0]?.url ?? ''), fileBName);
  assert.deepEqual(await f.stagedFiles(), [fileBName]);

  const persisted = Promise.withResolvers<void>();
  f.hooks.onPersistMessage = (sid) => {
    if (sid === replaceId) persisted.resolve();
  };
  await f.queue.resume(replaceId);
  await persisted.promise;
  f.hooks.onPersistMessage = () => {};
  await f.queue.flushQueueSnapshots(replaceId);
  assert.deepEqual(await f.stagedFiles(), [fileBName]);

  const keepAddId = 'transient-keep-add';
  await f.seed(keepAddId);
  const keepSeed = (await f.stored(keepAddId))!;
  const keepA = await f.call('one').actions.queue().updateContent(keepAddId, 'head', {
    ...keepSeed,
    text: 'keep-a',
    persistedContent: 'keep-a',
    files: [pendingFile('f-ka', 'ka.txt')],
  });
  const keepFileA = keepA.pendingQueue[0]!.files![0]!;
  let failKeep = true;
  f.hooks.beforePersist = async (sid) => {
    if (sid === keepAddId && failKeep) {
      throw new Error('disk full keep');
    }
  };
  await assert.rejects(
    f.call('one').actions.queue().updateContent(keepAddId, 'head', {
      ...keepA.pendingQueue[0]!,
      text: 'keep-a-and-b',
      persistedContent: 'keep-a-and-b',
      files: [keepFileA, pendingFile('f-kb', 'kb.txt')],
    }),
    /disk full keep/,
  );
  failKeep = false;
  f.hooks.beforePersist = async () => {};
  await f.queue.resume(keepAddId, { resumeExecution: false });
  const savedKeep = (await f.stored(keepAddId))!;
  assert.equal(savedKeep.files?.length, 2);
  const expectedKeepNames = [fileBName, ...savedKeep.files!.map((file) => path.basename(file.url!))].sort();
  assert.deepEqual(await f.stagedFiles(), expectedKeepNames);
});

test('invalidated edit and delayed lease rotation discard uncommitted attachments while preserving committed ones', async (t) => {
  const f = await setup(t);
  const invalidId = 'invalidated-keep-committed';
  await f.seed(invalidId);
  const seeded = (await f.stored(invalidId))!;
  const withA = await f.call('one').actions.queue().updateContent(invalidId, 'head', {
    ...seeded,
    text: 'committed-a',
    persistedContent: 'committed-a',
    files: [pendingFile('f-a', 'a.txt')],
  });
  const fileA = withA.pendingQueue[0]!.files![0]!;
  const fileAName = path.basename(fileA.url!);
  assert.deepEqual(await f.stagedFiles(), [fileAName]);

  const origExec = f.db.exec;
  const trap = t.mock.method(f.db, 'exec', (...args: Parameters<typeof origExec>) => {
    if (args[0].includes('insert into "agent_input_queue_snapshots"') && JSON.stringify(args[1]).includes('late-inv')) {
      const records = path.join(ownerScopedPath('task-copies'), 'records');
      nativeFs.mkdirSync(records, { recursive: true });
      nativeFs.writeFileSync(path.join(records, 'move-invalid-commit.json'), JSON.stringify({
        kind: 'outgoing',
        move: true,
        stage: 'complete',
        sessionId: invalidId,
        targetDeviceId: 'dev-target',
        targetDeviceName: 'Target',
        targetSessionId: 'remote-inv',
      }));
      const bumped = new Date(Date.now() + 90_000);
      nativeFs.utimesSync(records, bumped, bumped);
    }
    return origExec(...args);
  });
  try {
    await assert.rejects(
      f.call('one').actions.queue().updateContent(invalidId, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'late-inv',
        persistedContent: 'late-inv',
        files: [fileA, pendingFile('f-b', 'b.txt')],
      }),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    trap.mock.restore();
  }
  assert.deepEqual(await f.stagedFiles(), [fileAName]);
  await f.queue.resume(invalidId, { resumeExecution: false });
  assert.equal(f.queue.projection(invalidId).pendingQueue[0]?.text, 'committed-a');
  assert.deepEqual(await f.stagedFiles(), [fileAName]);

  const rotatedId = 'transient-then-lease-rotate';
  await f.seed(rotatedId);
  const rotSeed = (await f.stored(rotatedId))!;
  const rotA = await f.call('one').actions.queue().updateContent(rotatedId, 'head', {
    ...rotSeed,
    text: 'rot-a',
    persistedContent: 'rot-a',
    files: [pendingFile('f-ra', 'ra.txt')],
  });
  const rotFileA = rotA.pendingQueue[0]!.files![0]!;
  const rotFileAName = path.basename(rotFileA.url!);
  let failRot = true;
  f.hooks.beforePersist = async (sid) => {
    if (sid === rotatedId && failRot) {
      throw new Error('disk full rot');
    }
  };
  await assert.rejects(
    f.call('one').actions.queue().updateContent(rotatedId, 'head', {
      ...rotA.pendingQueue[0]!,
      text: 'rot-b',
      persistedContent: 'rot-b',
      files: [pendingFile('f-rb', 'rb.txt')],
    }),
    /disk full rot/,
  );
  failRot = false;
  f.hooks.beforePersist = async () => {};
  assert.equal((await f.stagedFiles()).length, 3);
  f.rotateLease();
  await f.queue.resume(rotatedId, { resumeExecution: false });
  assert.equal(f.queue.projection(rotatedId).pendingQueue[0]?.text, 'rot-a');
  assert.deepEqual(await f.stagedFiles(), [fileAName, rotFileAName].sort());
});

test('chained edits, remove after transient failure, and non-updated edits clean up attachment ownership cleanly', async (t) => {
  const f = await setup(t);

  const chainKeepId = 'chain-keep';
  await f.seed(chainKeepId);
  const seed1 = (await f.stored(chainKeepId))!;
  const withA = await f.call('one').actions.queue().updateContent(chainKeepId, 'head', {
    ...seed1,
    text: 'a',
    persistedContent: 'a',
    files: [pendingFile('f-1a', '1a.txt')],
  });
  let fail1 = true;
  f.hooks.beforePersist = async (sid) => {
    if (sid === chainKeepId && fail1) {
      throw new Error('transient-1');
    }
  };
  await assert.rejects(
    f.call('one').actions.queue().updateContent(chainKeepId, 'head', {
      ...withA.pendingQueue[0]!,
      text: 'b',
      persistedContent: 'b',
      files: [pendingFile('f-1b', '1b.txt')],
    }),
    /transient-1/,
  );
  fail1 = false;
  f.hooks.beforePersist = async () => {};
  const inMemoryB = f.queue.projection(chainKeepId).pendingQueue[0]!;
  assert.equal(inMemoryB.text, 'b');
  const fileB = inMemoryB.files![0]!;
  const afterC = await f.call('one').actions.queue().updateContent(chainKeepId, 'head', {
    ...inMemoryB,
    text: 'b-and-c',
    persistedContent: 'b-and-c',
    files: [fileB, pendingFile('f-1c', '1c.txt')],
  });
  const keptBC = afterC.pendingQueue[0]!.files!.map((file) => path.basename(file.url!)).sort();
  assert.equal(keptBC.length, 2);
  assert.deepEqual(await f.stagedFiles(), keptBC);

  const chainDropId = 'chain-drop';
  await f.seed(chainDropId);
  const seed2 = (await f.stored(chainDropId))!;
  let fail2 = true;
  f.hooks.beforePersist = async (sid) => {
    if (sid === chainDropId && fail2) {
      throw new Error('transient-2');
    }
  };
  await assert.rejects(
    f.call('one').actions.queue().updateContent(chainDropId, 'head', {
      ...seed2,
      text: 'temp-b',
      persistedContent: 'temp-b',
      files: [pendingFile('f-2b', '2b.txt')],
    }),
    /transient-2/,
  );
  fail2 = false;
  f.hooks.beforePersist = async () => {};
  await f.call('one').actions.queue().updateContent(chainDropId, 'head', {
    ...f.queue.projection(chainDropId).pendingQueue[0]!,
    text: 'no-files',
    persistedContent: 'no-files',
    files: [],
  });
  assert.deepEqual(await f.stagedFiles(), keptBC);

  const removeId = 'transient-then-remove';
  await f.seed(removeId);
  const seed3 = (await f.stored(removeId))!;
  let fail3 = true;
  f.hooks.beforePersist = async (sid) => {
    if (sid === removeId && fail3) {
      throw new Error('transient-3');
    }
  };
  await assert.rejects(
    f.call('one').actions.queue().updateContent(removeId, 'head', {
      ...seed3,
      text: 'will-remove',
      persistedContent: 'will-remove',
      files: [pendingFile('f-3b', '3b.txt')],
    }),
    /transient-3/,
  );
  fail3 = false;
  f.hooks.beforePersist = async () => {};
  const removedCleanup = Promise.withResolvers<void>();
  f.hooks.onCleanup = (filePath) => {
    if (path.basename(filePath).startsWith(`${removeId}-`)) removedCleanup.resolve();
  };
  await f.queue.remove(removeId, 'head');
  await f.queue.flushQueueSnapshots(removeId);
  await removedCleanup.promise;
  f.hooks.onCleanup = () => {};
  assert.deepEqual(await f.stagedFiles(), keptBC);

  const notUpdatedId = 'not-updated-removed';
  await f.seed(notUpdatedId);
  const seed4 = (await f.stored(notUpdatedId))!;
  const notUpdatedCleanup = Promise.withResolvers<void>();
  f.hooks.onCleanup = (filePath) => {
    if (path.basename(filePath).startsWith(`${notUpdatedId}-`)) notUpdatedCleanup.resolve();
  };
  f.hooks.materialize = async (sid) => {
    if (sid === notUpdatedId) {
      f.queue.orcaCoordinator().remove(notUpdatedId, 'head');
    }
  };
  const result = await f.call('one').actions.queue().updateContent(notUpdatedId, 'head', {
    ...seed4,
    text: 'ignored-after-remove',
    persistedContent: 'ignored-after-remove',
    files: [pendingFile('f-4b', '4b.txt')],
  });
  f.hooks.materialize = async () => {};
  await notUpdatedCleanup.promise;
  f.hooks.onCleanup = () => {};
  assert.equal(result.pendingQueue.length, 0);
  assert.deepEqual(await f.stagedFiles(), keptBC);
});

test('revert to earlier committed attachment, concurrent remove during commit, and shutdown retry preserve committed files', async (t) => {
  await t.test('revert-b-to-a-preserves-a', async (st) => {
    const f = await setup(st);
    const id = 'revert-b-to-a';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-a', 'a.txt')],
    });
    const fileA = withA.pendingQueue[0]!.files![0]!;
    const fileAName = path.basename(fileA.url!);

    let failB = true;
    f.hooks.beforePersist = async (sid) => {
      if (sid === id && failB) throw new Error('transient-b');
    };
    await assert.rejects(
      f.call('one').actions.queue().updateContent(id, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'b',
        persistedContent: 'b',
        files: [pendingFile('f-b', 'b.txt')],
      }),
      /transient-b/,
    );
    failB = false;
    f.hooks.beforePersist = async () => {};

    const reverted = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...f.queue.projection(id).pendingQueue[0]!,
      text: 'back-to-a',
      persistedContent: 'back-to-a',
      files: [fileA],
    });
    assert.equal(reverted.pendingQueue[0]?.text, 'back-to-a');
    assert.equal(path.basename((await f.stored(id))?.files?.[0]?.url ?? ''), fileAName);
    assert.deepEqual(await f.stagedFiles(), [fileAName]);
  });

  await t.test('concurrent-remove-does-not-delete-committed-edit-before-remove-commits', async (st) => {
    const f = await setup(st);
    const id = 'concurrent-remove-commit';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const editGate = gate();
    const removeGate = gate();
    let persistCount = 0;
    f.hooks.beforePersist = async (sid) => {
      if (sid !== id) return;
      persistCount += 1;
      if (persistCount === 1) await editGate.wait();
      if (persistCount === 2) await removeGate.wait();
    };
    const editPromise = f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'edited-before-remove',
      persistedContent: 'edited-before-remove',
      files: [pendingFile('f-e', 'e.txt')],
    });
    await editGate.entered;
    f.queue.orcaCoordinator().remove(id, 'head');
    editGate.release();
    await removeGate.entered;
    const saved = (await f.stored(id))!;
    assert.equal(saved.text, 'edited-before-remove');
    const savedFile = path.basename(saved.files?.[0]?.url ?? '');
    assert.deepEqual(await f.stagedFiles(), [savedFile]);
    removeGate.release();
    await editPromise;
    await f.queue.flushQueueSnapshots(id);
    assert.equal(await f.stored(id), undefined);
  });

  await t.test('shutdown-drains-retry-before-discarding-pending-edit', async (st) => {
    const f = await setup(st);
    const id = 'shutdown-retry-edit';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-sa', 'sa.txt')],
    });
    let calls = 0;
    const firstGate = gate();
    f.hooks.beforePersist = async (sid) => {
      if (sid !== id) return;
      calls += 1;
      if (calls === 1) {
        await firstGate.wait();
        throw new Error('transient-before-shutdown');
      }
    };
    const editPromise = f.call('one').actions.queue().updateContent(id, 'head', {
      ...withA.pendingQueue[0]!,
      text: 'b-on-shutdown',
      persistedContent: 'b-on-shutdown',
      files: [pendingFile('f-sb', 'sb.txt')],
    });
    await firstGate.entered;
    const disposePromise = f.queue.dispose();
    firstGate.release();
    await assert.rejects(editPromise, /transient-before-shutdown/);
    await disposePromise;
    const saved = (await f.stored(id))!;
    assert.equal(saved.text, 'b-on-shutdown');
    const savedFile = path.basename(saved.files?.[0]?.url ?? '');
    assert.deepEqual(await f.stagedFiles(), [savedFile]);
  });

  await t.test('reuse-a-while-b-retry-commits-during-materialize', async (st) => {
    const f = await setup(st);
    const id = 'reuse-a-during-materialize';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-a', 'a.txt')],
    });
    const fileA = withA.pendingQueue[0]!.files![0]!;
    const fileAName = path.basename(fileA.url!);

    let persistCall = 0;
    const retryGate = gate();
    f.hooks.beforePersist = async (sid) => {
      if (sid !== id) return;
      persistCall += 1;
      if (persistCall === 1) throw new Error('transient-b');
      if (persistCall === 2) await retryGate.wait();
    };
    await assert.rejects(
      f.call('one').actions.queue().updateContent(id, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'b',
        persistedContent: 'b',
        files: [pendingFile('f-b', 'b.txt')],
      }),
      /transient-b/,
    );
    await retryGate.entered;

    f.hooks.materialize = async (sid) => {
      if (sid === id) {
        retryGate.release();
        await f.queue.flushQueueSnapshots(id);
      }
    };
    const withAC = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...f.queue.projection(id).pendingQueue[0]!,
      text: 'a-and-c',
      persistedContent: 'a-and-c',
      files: [fileA, pendingFile('f-c', 'c.txt')],
    });
    f.hooks.materialize = async () => {};
    f.hooks.beforePersist = async () => {};

    const saved = (await f.stored(id))!;
    assert.equal(saved.text, 'a-and-c');
    const savedNames = (saved.files ?? []).map((file) => path.basename(file.url ?? '')).sort();
    assert.equal(savedNames.length, 2);
    assert.ok(savedNames.includes(fileAName));
    assert.deepEqual(await f.stagedFiles(), savedNames);

    const dispatched = Promise.withResolvers<void>();
    f.hooks.onPersistMessage = () => dispatched.resolve();
    await f.queue.resume(id);
    await dispatched.promise;
    await f.queue.flushQueueSnapshots(id);
    assert.deepEqual(await f.stagedFiles(), savedNames);
    assert.equal(withAC.pendingQueue[0]?.text, 'a-and-c');
  });

  await t.test('invalidated-revert-releases-protected-a', async (st) => {
    const f = await setup(st);
    const id = 'invalidated-revert-a';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-a', 'a.txt')],
    });
    const fileA = withA.pendingQueue[0]!.files![0]!;

    let persistCall = 0;
    const retryGate = gate();
    const revertGate = gate();
    f.hooks.beforePersist = async (sid) => {
      if (sid !== id) return;
      persistCall += 1;
      if (persistCall === 1) throw new Error('transient-b');
      if (persistCall === 2) await retryGate.wait();
      if (persistCall === 3) await revertGate.wait();
    };
    await assert.rejects(
      f.call('one').actions.queue().updateContent(id, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'b',
        persistedContent: 'b',
        files: [pendingFile('f-b', 'b.txt')],
      }),
      /transient-b/,
    );
    await retryGate.entered;

    const revertStarted = Promise.withResolvers<void>();
    f.hooks.readSession = async (sid) => {
      if (sid === id) revertStarted.resolve();
    };
    const revertCall = f.call('one');
    const revertPromise = revertCall.actions.queue().updateContent(id, 'head', {
      ...f.queue.projection(id).pendingQueue[0]!,
      text: 'back-to-a',
      persistedContent: 'back-to-a',
      files: [fileA],
    });
    await revertStarted.promise;
    f.hooks.readSession = async () => {};
    retryGate.release();
    await revertGate.entered;
    f.retire('one');
    revertGate.release();
    await assert.rejects(revertPromise);
    f.hooks.beforePersist = async () => {};

    const savedB = (await f.stored(id))!;
    assert.equal(savedB.text, 'b');
    const fileBName = path.basename(savedB.files?.[0]?.url ?? '');
    assert.deepEqual(await f.stagedFiles(), [fileBName]);

    await f.queue.resume(id, { resumeExecution: false });
    await f.queue.flushQueueSnapshots(id);
    assert.deepEqual(await f.stagedFiles(), [fileBName]);

    const dispatched = Promise.withResolvers<void>();
    f.hooks.onPersistMessage = () => dispatched.resolve();
    await f.queue.resume(id);
    await dispatched.promise;
    await f.queue.flushQueueSnapshots(id);
    assert.deepEqual(await f.stagedFiles(), [fileBName]);
  });

  await t.test('snapshot-excluded-remote-exec-bg-edit-preserves-attachment', async (st) => {
    const f = await setup(st);
    const id = 'snapshot-excluded-edit';
    await f.seed(id);
    await f.queue.remove(id, 'head');
    await f.queue.flushQueueSnapshots(id);

    const bgClientId = 'remote-exec-bg:example';
    await f.queue.enqueue(id, { clientId: bgClientId, text: 'bg-before' });
    const queued = f.queue.projection(id).pendingQueue.find((row: AgentInputQueuedMessage) => row.clientId === bgClientId)!;
    assert.ok(queued);

    const updated = await f.call('one').actions.queue().updateContent(id, bgClientId, {
      ...queued,
      text: 'bg-after',
      persistedContent: 'bg-after',
      files: [pendingFile('f-bg', 'bg.txt')],
    });
    const edited = updated.pendingQueue.find((row) => row.clientId === bgClientId)!;
    const bgFileName = path.basename(edited.files?.[0]?.url ?? '');
    assert.ok(bgFileName.startsWith(`${id}-`));
    assert.deepEqual(await f.stagedFiles(), [bgFileName]);

    const dispatched = Promise.withResolvers<void>();
    f.hooks.onPersistMessage = () => dispatched.resolve();
    await f.queue.resume(id);
    await dispatched.promise;
    await f.queue.flushQueueSnapshots(id);
    assert.deepEqual(await f.stagedFiles(), [bgFileName]);
  });

  await t.test('failed-edit-after-message-persistence-failure-preserves-retryable-attachment', async (st) => {
    const f = await setup(st);
    const id = 'retryable-after-msg-persist-fail';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-ra', 'ra.txt')],
    });
    const fileA = withA.pendingQueue[0]!.files![0]!;
    const fileAName = path.basename(fileA.url!);

    const failedPersist = Promise.withResolvers<void>();
    f.hooks.onPersistMessage = () => {
      failedPersist.resolve();
      throw new Error('user-message-persist-failed');
    };
    await f.queue.resume(id);
    await failedPersist.promise;
    await f.queue.flushQueueSnapshots(id);
    f.hooks.onPersistMessage = () => {};

    f.hooks.readSession = async (sid) => {
      if (sid === id) throw new Error('read-session-failed');
    };
    await assert.rejects(
      f.call('one').actions.queue().updateContent(id, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'edit-that-fails-read',
        persistedContent: 'edit-that-fails-read',
        files: [fileA],
      }),
      /read-session-failed/,
    );
    f.hooks.readSession = async () => {};

    assert.deepEqual(await f.stagedFiles(), [fileAName]);

    const dispatched = Promise.withResolvers<void>();
    f.hooks.onPersistMessage = () => dispatched.resolve();
    await f.queue.retryLastError(id);
    await dispatched.promise;
    await f.queue.flushQueueSnapshots(id);
    assert.deepEqual(await f.stagedFiles(), [fileAName]);
  });

  await t.test('replacement-attachment-receipts-persisted-across-retry', async (st) => {
    const f = await setup(st);
    const id = 'receipts-across-retry';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-a', 'a.txt')],
    });
    const fileAUrl = withA.pendingQueue[0]!.files![0]!.url!;
    assert.deepEqual(
      (await f.storedState(id)).items[0]?.ownedAttachmentReceipts,
      [{ kind: 'cache', url: `xdt-image://${path.basename(fileAUrl)}` }],
    );

    let persistCall = 0;
    const retryGate = gate();
    f.hooks.beforePersist = async (sid) => {
      if (sid !== id) return;
      persistCall += 1;
      if (persistCall === 1) throw new Error('transient-b');
      if (persistCall === 2) await retryGate.wait();
    };
    await assert.rejects(
      f.call('one').actions.queue().updateContent(id, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'b',
        persistedContent: 'b',
        files: [pendingFile('f-b', 'b.txt')],
      }),
      /transient-b/,
    );
    await retryGate.entered;
    retryGate.release();
    await f.queue.flushQueueSnapshots(id);
    f.hooks.beforePersist = async () => {};

    const savedB = (await f.storedState(id)).items[0]!;
    const fileBUrl = savedB.files?.[0]?.url ?? '';
    assert.notEqual(fileBUrl, fileAUrl);
    assert.deepEqual(savedB.ownedAttachmentReceipts, [{ kind: 'cache', url: `xdt-image://${path.basename(fileBUrl)}` }]);
    assert.deepEqual(await f.stagedFiles(), [path.basename(fileBUrl)]);
  });

  await t.test('markDurable-only-triggers-committed-owner-not-later-uncommitted-edit', async (st) => {
    const f = await setup(st);
    const id = 'mark-durable-committed-only';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-a', 'a.txt')],
    });
    const durableCleanups: string[] = [];
    f.hooks.onCleanupAfterAcceptance = (filePath) => {
      durableCleanups.push(path.basename(filePath));
    };

    let persistCall = 0;
    const retryGate = gate();
    const editCGate = gate();
    f.hooks.beforePersist = async (sid) => {
      if (sid !== id) return;
      persistCall += 1;
      if (persistCall === 1) throw new Error('transient-b');
      if (persistCall === 2) await retryGate.wait();
      if (persistCall === 3) await editCGate.wait();
    };
    await assert.rejects(
      f.call('one').actions.queue().updateContent(id, 'head', {
        ...withA.pendingQueue[0]!,
        text: 'b',
        persistedContent: 'b',
        files: [pendingFile('f-b', 'b.txt')],
      }),
      /transient-b/,
    );
    await retryGate.entered;

    const editCMaterialized = Promise.withResolvers<void>();
    f.hooks.materialize = async (sid) => {
      if (sid === id) editCMaterialized.resolve();
    };
    const editCPromise = f.call('one').actions.queue().updateContent(id, 'head', {
      ...f.queue.projection(id).pendingQueue[0]!,
      text: 'c',
      persistedContent: 'c',
      files: [pendingFile('f-c', 'c.txt')],
    });
    await editCMaterialized.promise;
    f.hooks.materialize = async () => {};

    retryGate.release();
    await editCGate.entered;

    const savedB = (await f.stored(id))!;
    const fileBName = path.basename(savedB.files?.[0]?.url ?? '');
    assert.deepEqual(durableCleanups, [fileBName]);

    editCGate.release();
    await editCPromise;
    f.hooks.beforePersist = async () => {};
    const savedC = (await f.stored(id))!;
    const fileCName = path.basename(savedC.files?.[0]?.url ?? '');
    assert.deepEqual(durableCleanups, [fileBName, fileCName]);
    assert.deepEqual(await f.stagedFiles(), [fileCName]);
  });

  await t.test('repeated-failed-edits-retire-superseded-uncommitted-files', async (st) => {
    const f = await setup(st);
    const id = 'repeated-failed-edits';
    await f.seed(id);
    const seeded = (await f.stored(id))!;
    const withA = await f.call('one').actions.queue().updateContent(id, 'head', {
      ...seeded,
      text: 'a',
      persistedContent: 'a',
      files: [pendingFile('f-a', 'a.txt')],
    });
    const fileAName = path.basename(withA.pendingQueue[0]!.files![0]!.url!);

    let failPersist = true;
    f.hooks.beforePersist = async (sid) => {
      if (sid === id && failPersist) throw new Error('disk-full');
    };
    for (const label of ['b', 'c', 'd', 'e']) {
      await assert.rejects(
        f.call('one').actions.queue().updateContent(id, 'head', {
          ...f.queue.projection(id).pendingQueue[0]!,
          text: label,
          persistedContent: label,
          files: [pendingFile(`f-${label}`, `${label}.txt`)],
        }),
        /disk-full/,
      );
      const latestFileName = path.basename(f.queue.projection(id).pendingQueue[0]!.files![0]!.url!);
      assert.deepEqual(await f.stagedFiles(), [fileAName, latestFileName].sort());
    }

    failPersist = false;
    f.hooks.beforePersist = async () => {};
    await f.queue.resume(id, { resumeExecution: false });
    await f.queue.flushQueueSnapshots(id);
    const saved = (await f.stored(id))!;
    assert.equal(saved.text, 'e');
    const savedFileName = path.basename(saved.files?.[0]?.url ?? '');
    assert.deepEqual(await f.stagedFiles(), [savedFileName]);
  });
});
