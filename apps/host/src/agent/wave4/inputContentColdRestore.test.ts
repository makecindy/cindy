import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { awaitAgentInputQueueSnapshotPersistence, loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { resetTaskMoveFenceForTest } from '../../../../desktop/src/main/task-migration/moveFence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { AgentInputQueuedMessage } from '../../../../desktop/src/shared/agentInputQueue.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createHostOrca } from '../orca.js';
import { createSessionWriteRuntime, type SessionWriteRuntimePorts } from './sessionWriteRuntime.js';

type Event = { seq: number; kind: 'broadcast' | 'revoke'; sessionId: string };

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

function editItem(workingDir: string, text: string, withAttachment = false): AgentInputQueuedMessage {
  return {
    clientId: 'head',
    text,
    persistedContent: text,
    chatMessage: { clientId: 'head', role: 'user', content: text },
    createOpts: { agentKind: 'claude-code', providerId: 'xd', model: 'stored-model', permissionMode: 'ask', workingDir },
    ...(withAttachment ? {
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
    } : {}),
  } as AgentInputQueuedMessage;
}

function legacyPayload(workingDir: string, controller = false) {
  const references = [{ kind: 'message', id: 'm1', text: 'LEGACY_SECRET_BODY', truncated: false }];
  return JSON.stringify([{
    clientId: 'head',
    text: 'before',
    persistedContent: 'before',
    chatMessage: { clientId: 'head', role: 'user', content: 'before', agentReferences: references },
    agentReferences: references,
    createOpts: { agentKind: 'claude-code', providerId: 'xd', model: 'stored-model', permissionMode: 'ask', workingDir },
    ...(controller ? { fromDeviceLinkClient: true } : {}),
  }]);
}

async function setup(t: TestContext) {
  resetTaskMoveFenceForTest();
  const dir = nativeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'content-cold-restore-')));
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
  const events: Event[] = [];
  let seq = 0;
  const unsubscribe = hub.subscribe((event: { type?: string; sessionId?: unknown }) => {
    if (event.type === 'input_projection' && typeof event.sessionId === 'string') {
      events.push({ seq: ++seq, kind: 'broadcast', sessionId: event.sessionId });
    }
  });
  const maker = createFakeMaker();
  const hooks = {
    readSession: async (_id: string) => {},
    load: async (_id: string) => {},
    materialize: async (_id: string) => {},
  };
  const loads: Array<[string, boolean | 'default']> = [];
  let stagedSeq = 0;
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => {
      await hooks.readSession(id);
      return { agentKind: 'claude-code', providerId: 'xd', model: 'stored-model', status: 'active', permissionMode: 'ask', source: 'desktop', id, workingDir: dir };
    },
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    sent() {},
    admitLocalRoute: async () => {},
    sessionControlAdmission: { profile, current: () => lease },
    loadQueueSnapshot: async (id: string, options?: { repair?: boolean }) => {
      loads.push([id, options?.repair ?? 'default']);
      await hooks.load(id);
      return loadAgentInputQueueSnapshotState(id, options);
    },
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    createAttachments: () => ({
      collectRefs: (item: AgentInputQueuedMessage) =>
        new Set((item.files ?? []).map((file) => file.url).filter((url): url is string => typeof url === 'string')),
      materialize: async (id: string, item: AgentInputQueuedMessage, check: () => void) => {
        if (!item.files?.length) return { item };
        check();
        const filePath = path.join(stageDir, `${id}-${++stagedSeq}.bin`);
        await fs.writeFile(filePath, `staged:${item.text}`);
        await hooks.materialize(id);
        const cleanup = async () => {
          await fs.rm(filePath, { force: true });
        };
        return {
          item: { ...item, files: item.files.map((file) => ({ ...file, url: filePath })) },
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
    assertWritable: () => {
      if (state.hold) throw Object.assign(new Error('Host profile is held'), { code: 'PRECONDITION_FAILED' });
      lease.assertCurrent();
    },
    holdGeneration: () => state.generation + queue.profileHoldGeneration(),
    documentRole: (id) => (windows.has(id) ? 'main' : null),
    captureDocument: confirmations.captureDocument,
    publish() {},
  };
  const open = createSessionWriteRuntime(ports);

  function controls(id = 'one') {
    const ctx: HostIpcHandlerContext = {
      owner,
      signal: new AbortController().signal,
      caller: 'local',
      callerDocument: id,
      assertCallerAuthorized() {},
      registerReplyCheck() {},
      onReplyFinished() {},
    };
    assert.ok(windows.get(id)?.bindAuthenticatedRequest(ctx));
    return open(ctx).queue();
  }

  async function cold(id: string, payload: string) {
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
    await db.exec('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,7)', [id, payload]);
    assert.equal(queue.orcaCoordinator().isQueueRestored(id), false);
  }

  let moveBump = 10;
  async function writeMoveRecord(id: string, stage: 'complete' | 'transferring') {
    const records = path.join(ownerScopedPath('task-copies'), 'records');
    await fs.mkdir(records, { recursive: true });
    await fs.writeFile(path.join(records, `move-${id}-${stage}-${++moveBump}.json`), JSON.stringify({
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

  function revoke(cause: 'window' | 'hold-generation' | 'hold-active', sessionId: string) {
    events.push({ seq: ++seq, kind: 'revoke', sessionId });
    if (cause === 'window') {
      windows.get('two')?.retire();
      windows.delete('two');
    } else {
      state.generation += 1;
      if (cause === 'hold-active') state.hold = true;
    }
  }

  t.after(async () => {
    unsubscribe();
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
    queue,
    hooks,
    controls,
    cold,
    writeMoveRecord,
    revoke,
    loadsFor: (id: string) => loads.filter(([sid]) => sid === id).map(([, repair]) => repair),
    eventsFor: (id: string) => events.filter((event) => event.sessionId === id).map((event) => event.kind),
    row: (id: string) => opened.db.prepare('SELECT payload, updated_at AS updatedAt FROM agent_input_queue_snapshots WHERE session_id = ?').get(id),
    restored: (id: string) => queue.orcaCoordinator().isQueueRestored(id),
    stagedFiles: async () => (await fs.readdir(stageDir)).sort(),
    settled: (id: string) => awaitAgentInputQueueSnapshotPersistence(id),
  };
}

test('a cold window content edit refuses moved or moving tasks before reading SQLite', async (t) => {
  for (const [stage, kind] of [['complete', 'corrupt'], ['transferring', 'legacy']] as const) {
    await t.test(`${stage}-${kind}`, async (st) => {
      const f = await setup(st);
      const id = `cold-content-${stage}`;
      const payload = kind === 'corrupt' ? '{corrupt' : legacyPayload(f.dir);
      await f.cold(id, payload);
      await f.writeMoveRecord(id, stage);
      await assert.rejects(f.controls().updateContent(id, 'head', editItem(f.dir, 'blocked', true)), { code: 'PRECONDITION_FAILED' });
      await f.settled(id);
      assert.deepEqual(f.loadsFor(id), []);
      assert.deepEqual(f.row(id), { payload, updatedAt: 7 });
      assert.deepEqual(f.eventsFor(id), []);
      assert.equal(f.restored(id), false);
      assert.deepEqual(await f.stagedFiles(), []);
    });
  }
});

test('a cold window content edit queued behind another command rechecks authority before restore', async (t) => {
  for (const cause of ['window', 'hold-generation', 'hold-active'] as const) {
    for (const kind of ['corrupt', 'legacy'] as const) {
      await t.test(`${cause}-${kind}`, async (st) => {
        const f = await setup(st);
        const id = `queued-${cause}-${kind}`;
        const payload = kind === 'corrupt' ? '{corrupt' : legacyPayload(f.dir);
        await f.cold(id, payload);
        const g = gate();
        f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
        const blocker = f.queue.remove(id, 'absent', { durableDelivery: true }).then(() => 'resolved', () => 'rejected');
        await g.entered;
        const pending = f.controls(cause === 'window' ? 'two' : 'one').updateContent(id, 'head', editItem(f.dir, 'queued', true));
        f.revoke(cause, id);
        g.release();
        assert.equal(await blocker, 'rejected');
        await assert.rejects(pending);
        f.hooks.readSession = async () => {};
        await f.settled(id);
        assert.deepEqual(f.loadsFor(id), []);
        assert.deepEqual(f.row(id), { payload, updatedAt: 7 });
        assert.deepEqual(f.eventsFor(id), ['revoke']);
        assert.equal(f.restored(id), false);
        assert.deepEqual(await f.stagedFiles(), []);
      });
    }
  }
});

test('authority lost while a cold restore reads storage stops before hydration or broadcast', async (t) => {
  await t.test('during-snapshot-read', async (st) => {
    const f = await setup(st);
    const id = 'lost-during-load';
    const payload = legacyPayload(f.dir);
    await f.cold(id, payload);
    const g = gate();
    f.hooks.load = async (sid) => { if (sid === id) await g.wait(); };
    const pending = f.controls('two').updateContent(id, 'head', editItem(f.dir, 'lost'));
    await g.entered;
    f.revoke('window', id);
    g.release();
    await assert.rejects(pending);
    await f.settled(id);
    assert.deepEqual(f.loadsFor(id), [false]);
    assert.deepEqual(f.row(id), { payload, updatedAt: 7 });
    assert.deepEqual(f.eventsFor(id), ['revoke']);
    assert.equal(f.restored(id), false);
  });

  await t.test('during-controller-input-session-read', async (st) => {
    const f = await setup(st);
    const id = 'lost-during-controller-read';
    const payload = legacyPayload(f.dir, true);
    await f.cold(id, payload);
    const g = gate();
    f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
    const pending = f.controls('two').updateContent(id, 'head', editItem(f.dir, 'lost'));
    const reached = await Promise.race([
      g.entered.then(() => 'entered' as const),
      pending.then(() => 'resolved-early' as const, () => 'rejected-early' as const),
    ]);
    assert.equal(reached, 'entered');
    f.revoke('window', id);
    g.release();
    await assert.rejects(pending);
    f.hooks.readSession = async () => {};
    await f.settled(id);
    assert.deepEqual(f.loadsFor(id), [false]);
    assert.deepEqual(f.row(id), { payload, updatedAt: 7 });
    assert.deepEqual(f.eventsFor(id), ['revoke']);
    assert.equal(f.restored(id), false);
  });

  await t.test('controller-input-admitted', async (st) => {
    const f = await setup(st);
    const id = 'controller-admitted';
    await f.cold(id, legacyPayload(f.dir, true));
    const updated = await f.controls('one').updateContent(id, 'head', editItem(f.dir, 'controller-ok'));
    assert.equal(updated.pendingQueue[0]?.text, 'controller-ok');
    assert.deepEqual(f.loadsFor(id), [false]);
  });
});

test('a legitimate cold restore may publish before authority is lost during attachment staging, but nothing after', async (t) => {
  const f = await setup(t);
  const id = 'lost-during-materialize';
  const payload = legacyPayload(f.dir);
  await f.cold(id, payload);
  const g = gate();
  f.hooks.materialize = async (sid) => { if (sid === id) await g.wait(); };
  const pending = f.controls('two').updateContent(id, 'head', editItem(f.dir, 'staged-then-lost', true));
  await g.entered;
  assert.equal(f.restored(id), true);
  const published = f.eventsFor(id);
  assert.ok(published.length > 0);
  assert.ok(published.every((kind) => kind === 'broadcast'));
  f.revoke('window', id);
  g.release();
  await assert.rejects(pending);
  f.hooks.materialize = async () => {};
  await f.settled(id);
  assert.deepEqual(f.loadsFor(id), [false]);
  assert.deepEqual(f.row(id), { payload, updatedAt: 7 });
  assert.deepEqual(f.eventsFor(id), [...published, 'revoke']);
  assert.deepEqual(await f.stagedFiles(), []);
});

test('after refused cold edits the next authorized edit restores read-only and saves, and internal edits keep default repair', async (t) => {
  const f = await setup(t);
  const id = 'next-legitimate';
  const payload = legacyPayload(f.dir);
  await f.cold(id, payload);
  const g = gate();
  f.hooks.readSession = async (sid) => { if (sid === id) await g.wait(); };
  const blocker = f.queue.remove(id, 'absent', { durableDelivery: true }).catch(() => {});
  await g.entered;
  const refused = f.controls('two').updateContent(id, 'head', editItem(f.dir, 'refused'));
  f.revoke('window', id);
  g.release();
  await blocker;
  await assert.rejects(refused);
  f.hooks.readSession = async () => {};
  assert.deepEqual(f.loadsFor(id), []);
  assert.deepEqual(f.row(id), { payload, updatedAt: 7 });

  const updated = await f.controls('one').updateContent(id, 'head', editItem(f.dir, 'accepted', true));
  assert.equal(updated.pendingQueue[0]?.text, 'accepted');
  assert.deepEqual(f.loadsFor(id), [false]);
  await f.settled(id);
  assert.equal((await loadAgentInputQueueSnapshot(id))[0]?.text, 'accepted');
  assert.ok(f.eventsFor(id).slice(1).includes('broadcast'));
  assert.equal((await f.stagedFiles()).length, 1);

  const corrupt = 'admitted-corrupt';
  await f.cold(corrupt, '{corrupt');
  assert.deepEqual((await f.controls('one').updateContent(corrupt, 'head', editItem(f.dir, 'ghost'))).pendingQueue, []);
  assert.deepEqual(f.loadsFor(corrupt), [false]);
  await f.settled(corrupt);
  assert.deepEqual(f.row(corrupt), { payload: '{corrupt', updatedAt: 7 });

  const internal = 'internal-corrupt';
  await f.cold(internal, '{corrupt');
  await f.queue.updateContent(internal, 'head', editItem(f.dir, 'ghost'));
  assert.deepEqual(f.loadsFor(internal), ['default']);
});
