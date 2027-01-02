import assert from 'node:assert/strict';
import nativeFs, { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createEventHub } from '../../events.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createUsageLimitRecoveryStore } from '../../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.js';
import { createNetworkRecoveryStore } from '../../../../desktop/src/main/maker-ipc/networkRecoveryStore.js';
import { initialWorkerRoles } from '../../../../desktop/src/main/maker-ipc/workerRolesCore.js';
import {
  getWorkerPermissionOverrideMirror,
  setWorkerCreationPrefsCache,
} from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { createStartupResumeDispatcher, startupResumeQueuePorts } from '../startupResumeDispatcher.js';
import { createFakeMaker } from '../../test-support/input-queue-maker.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createHostOrca } from '../orca.js';
import { createSessionWriteRuntime, type SessionWriteRuntimePorts } from './sessionWriteRuntime.js';

const row = { agentKind: 'claude-code', providerId: 'xd', model: 'stored-model', status: 'active', permissionMode: 'ask' } as const;
const reset = { kind: 'reset', confirmedFullAccess: true };
async function setup(t: TestContext, persistMessage = async () => {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-writer-')));
  const profile = path.join(dir, 'CindyHost', resolveHostRegion());
  const source = path.join(dir, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const originalAppDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const state = { hold: false, generation: 0 };
  const occupancy = await admitHostProfile(profile, dir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.hold);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  configureAppDataDir(dir);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'A', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, 'A');
  const hub = createEventHub();
  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, hub,
    statDirectory: async () => ({ isDirectory: () => true }), readSession: async (id: string) => ({ ...row, id, workingDir: dir }),
    persistMessage, readAuthorizationHistory: async () => [], sent() {}, admitLocalRoute: async () => {},
    sessionControlAdmission: { profile, current: () => lease }, loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: saveAgentInputQueueSnapshot, readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const ownerDir = ownerScopedUserDataPath();
  await fs.mkdir(ownerDir, { recursive: true });
  const orca = createHostOrca({ profileDir: profile, ownerDir, input: queue, getMaker: () => maker,
    current: () => getCurrentDbClientSnapshot()?.client === db, selection: { pendingSwitches: new Map() },
    selfDeviceId: () => 'host', publish: hub.publish, t: (key: string) => key } as never);
  await orca.initialize();
  const confirmations = createHostConfirmations({ current: () => getCurrentDbClientSnapshot()?.client === db });
  const owner = getActiveDataOwnerPushStamp();
  const connection = confirmations.connect('desktop', () => true);
  const windows = new Map(['one', 'two'].map(id => [id, connection.registerDocument(id, owner, () => true)!]));
  const pushes: string[] = [];
  const ports: SessionWriteRuntimePorts = {
    queue: () => queue as unknown as ReturnType<SessionWriteRuntimePorts['queue']>, orca: () => orca, lease: () => lease,
    assertWritable: () => lease.assertCurrent(), holdGeneration: () => state.generation,
    documentRole: id => windows.has(id) ? 'main' : null, captureDocument: confirmations.captureDocument,
    publish: channel => { pushes.push(channel); },
  };
  const open = createSessionWriteRuntime(ports);
  function call(id = 'one') {
    let finish = () => {};
    let valid = () => false;
    const abort = new AbortController();
    const ctx: HostIpcHandlerContext = { owner, signal: abort.signal, caller: 'local', callerDocument: id,
      assertCallerAuthorized() {}, registerReplyCheck(fn) { valid = fn; }, onReplyFinished(fn) { finish = fn; } };
    assert.ok(windows.get(id)?.bindAuthenticatedRequest(ctx));
    return { actions: open(ctx), finish: () => finish(), valid: () => valid(), abort };
  }
  async function session(id: string, pending = false) {
    await db.exec("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'desktop','active',1,1)", [id]);
    if (pending) {
      queue.orcaCoordinator().setExecutionPaused(id, true);
      await queue.enqueue(id, { clientId: 'head', text: 'before' });
    }
  }
  function retire(id: string) { windows.get(id)!.retire(); windows.delete(id); }
  t.after(async () => {
    state.hold = false;
    commitVolatileAppSession('cloud', 'A', true);
    connection();
    confirmations.close();
    try { await orca.close(); await queue.dispose(); } finally {
      clearCurrentDbClient(db);
      opened.db.close();
      occupancy.release();
      if (originalAppDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = originalAppDir;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  return { dir, profile, state, db, hub, queue, session, maker, orca, ports, call, retire, pushes, ownerDir, lease };
}

test('branch staging rechecks after mkdir and before writing an exclusively opened file', async t => {
  const f = await setup(t);
  const branch = { baseRepo: '/fixture/repo', sourceBranch: 'x'.repeat(178) };
  for (const phase of ['mkdir', 'open'] as const) {
    const mkdir = fs.mkdir, open = fs.open;
    const retirement = () => { f.state.hold = true; f.state.generation++; };
    const stagedOpen = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const fd = await open(...args);
      if (args[1] === 'wx' && phase === 'open') retirement();
      return fd;
    });
    const prepared = t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
      const result = await mkdir(...args);
      if (phase === 'mkdir') retirement();
      return result;
    });
    const write = t.mock.method(fs, 'writeFile');
    try {
      await assert.rejects(f.call().actions.applyBranchPreference(branch));
      assert.equal(write.mock.callCount(), 0);
      assert.equal(stagedOpen.mock.calls.filter(c => c.arguments[1] === 'wx').length, Number(phase === 'open'));
      assert.equal((await fs.readdir(f.profile)).some(file => file.endsWith('.tmp') || file.includes('branch-preferences')), false);
    } finally { prepared.mock.restore(); stagedOpen.mock.restore(); write.mock.restore(); f.state.hold = false; }
  }
});

test('published preferences survive a hold while revoked recipients receive no notification', async t => {
  const f = await setup(t);
  for (const kind of ['branch', 'worker'] as const) {
    for (const retire of [false, true]) {
      const id = kind === 'branch' && retire ? 'two' : 'one';
      const request = f.call(id);
      const afterCommit = () => { if (retire) f.retire(id); else { f.state.hold = true; f.state.generation++; } };
      const pref = path.join(f.ownerDir, 'orca-worker-creation.json');
      const original = f.orca.workerPreference.reset;
      const count = f.pushes.length;
      if (kind === 'worker') await fs.writeFile(pref, '"auto"');
      const resetHook = t.mock.method(f.orca.workerPreference, 'reset', async (...args: Parameters<typeof original>) => {
        await original(...args); afterCommit();
      });
      const published = { done: false };
      const originalRole = f.ports.documentRole;
      const branchFile = path.join(f.profile, 'new-maker-worktree-branch-preferences.json');
      const branchName = 'revision-' + count + '-' + id;
      const role = t.mock.method(f.ports, 'documentRole', (document: string) => {
        if (kind === 'branch' && !published.done && dbBranch() === branchName) { published.done = true; afterCommit(); }
        return originalRole(document);
      });
      function dbBranch() {
        try { return JSON.parse(readFileSync(branchFile, 'utf8')).preferences[f.dir].sourceBranch; } catch { return null; }
      }
      try {
        const invoke = () => kind === 'worker' ? request.actions.workerPermission(reset)
          : request.actions.applyBranchPreference({ baseRepo: f.dir, sourceBranch: branchName });
        if (retire) await assert.rejects(invoke);
        else { await invoke(); assert.equal(request.valid(), true); }
        assert.equal(f.pushes.length, count + Number(!retire));
        if (kind === 'worker') await assert.rejects(fs.access(pref), { code: 'ENOENT' });
        else assert.equal(dbBranch(), branchName);
      } finally { f.state.hold = false; role.mock.restore(); resetHook.mock.restore(); }
    }
  }
});

test('two authenticated windows retain their own edit and panel locks until the last document retires', async t => {
  const f = await setup(t);
  const id = 'two-windows';
  await f.session(id, true);
  const views = [f.call(), f.call('two')];
  for (const view of views) {
    const queue = view.actions.queue();
    await queue.setEditLock(id, 'head', true);
    await queue.setInteractionLock(id, 'pending-queue-panel', true);
    view.finish();
  }
  const inspect = () => {
    const view = f.queue.projection(id);
    return [view.queueEditLocks.includes('head'), view.queueInteractionLocks.includes('pending-queue-panel')];
  };
  f.retire('one');
  assert.deepEqual(inspect(), [true, true]);
  await assert.rejects(async () => views[0]!.actions.queue().setEditLock(id, 'head', false));
  f.retire('two');
  assert.deepEqual(inspect(), [false, false]);
});

test('revoking a queued edit before SQL preserves the old snapshot on recovery under the same lease', async t => {
  for (const mode of ['text', 'content'] as const) {
    await t.test(mode, async t => {
      const f = await setup(t);
      const id = 'edit-' + mode;
      await f.session(id, true);
      const { exec } = f.db;
      let attempts = 0;
      const trap = t.mock.method(f.db, 'exec', (...args: Parameters<typeof exec>) => {
        if (args[0].includes('insert into "agent_input_queue_snapshots"') && JSON.stringify(args[1]).includes('rejected')) {
          attempts++;
          f.retire('one');
        }
        return exec(...args);
      });
      const controls = f.call().actions.queue();
      if (mode === 'text') await assert.rejects(controls.updateText(id, 'head', 'rejected'));
      else {
        const item = f.queue.projection(id).pendingQueue[0];
        await assert.rejects(controls.updateContent(id, 'head', { ...item, text: 'rejected', persistedContent: 'rejected' }));
      }
      trap.mock.restore();
      assert.equal(attempts, 1);
      assert.equal((await loadAgentInputQueueSnapshot(id))[0]?.text, 'before');
      await f.queue.resume(id, { resumeExecution: false });
      assert.equal(f.queue.projection(id).pendingQueue[0]?.text, 'before');
      const successor = f.call('two').actions.queue();
      await successor.updateText(id, 'head', 'accepted');
      assert.equal((await loadAgentInputQueueSnapshot(id))[0]?.text, 'accepted');
    });
  }
});

test('an old request cannot mutate queue state after the account, lease or hold changes', async t => {
  for (const fault of ['hold', 'owner', 'release']) await t.test(fault, async t => {
    const f = await setup(t);
    const id = 'guarded-queue';
    await f.session(id, true);
    const before = f.queue.projection(id);
    const input = before.pendingQueue[0];
    const actions = (q: ReturnType<ReturnType<typeof f.call>['actions']['queue']>) => [
      () => q.cancelUsageLimitWait(id), () => q.clearSession(id), () => q.compactInput(id, { ...row, workingDir: f.dir }),
      () => q.updateText(id, 'head', 'dropped'), () => q.updateContent(id, 'head', { ...input, text: 'dropped' }),
      () => q.setEditLock(id, 'head', true), () => q.setInteractionLock(id, 'panel', true),
    ];
    const q = f.call().actions.queue();
    if (fault === 'hold') { f.state.hold = true; f.state.generation++; }
    if (fault === 'owner') commitVolatileAppSession('cloud', 'B', true);
    if (fault === 'release') f.lease.release();
    for (const invoke of actions(q)) await assert.rejects(async () => invoke());
    assert.deepEqual(f.queue.projection(id).queueEditLocks, before.queueEditLocks);
    assert.deepEqual(f.queue.projection(id).queueInteractionLocks, before.queueInteractionLocks);
    assert.deepEqual(f.maker.getSession(id)?.sent ?? [], []);
    assert.equal((await f.db.queryOne<{ cleared_at: number | null }>('select cleared_at from sessions where id=?', [id]))?.cleared_at, null);
    assert.equal((await loadAgentInputQueueSnapshot(id))[0]?.text, 'before');
    if (fault === 'hold') f.state.hold = false;
    if (fault === 'owner') commitVolatileAppSession('cloud', 'A', true);
  });
});

function connectRecovery(f: Awaited<ReturnType<typeof setup>>) {
  const settings = (name: string) => ({ filePath: () => path.join(f.ownerDir, name), scopeKey: () => 'A', log: console });
  const usage = createUsageLimitRecoveryStore(settings('usage-limit-waits.json'));
  const network = createNetworkRecoveryStore(settings('network-waits.json'));
  const cancelled: string[] = [];
  const dispatcher = createStartupResumeDispatcher({
    ...startupResumeQueuePorts(f.queue as never), readRow: async () => null, usageLimitWaits: () => usage, networkWaits: () => network,
    isSharedTaskActive: () => false, goalOwnsProbe: async () => false, companionShadow: () => null, readCompanion: async () => null,
    readQueue: loadAgentInputQueueSnapshot, scope: () => 'A', isBoundaryPending: () => false, probeUrl: () => null,
    fetch: () => assert.fail('Unexpected network access'), log() {},
  });
  assert.ok(dispatcher.bindSessionCancellation);
  dispatcher.bindSessionCancellation(id => cancelled.push(id));
  return { usage, cancelled };
}

test('the original queued command cancels the saved wait, dispatches one compact, and commits its clear boundary', async t => {
  const f = await setup(t);
  const id = 'ordinary';
  await f.session(id);
  const { cancelled } = connectRecovery(f);
  await f.call().actions.queue().cancelUsageLimitWait(id);
  assert.deepEqual(cancelled, [id]);
  await f.call().actions.queue().compactInput(id, { ...row, workingDir: f.dir });
  assert.deepEqual(f.maker.getSession(id)?.sent, ['/compact']);
  await f.session('cleared', true);
  await f.call().actions.queue().clearSession('cleared');
  assert.deepEqual(await loadAgentInputQueueSnapshot('cleared'), []);
  assert.ok((await f.db.queryOne<{ at: number }>("select cleared_at as at from sessions where id='cleared'"))?.at);
});

for (const kind of ['worker preference with saved roles', 'cancel saved wait with a neighbouring session']) {
  test(kind + ' writes no bytes if the writer retires after temporary open', async t => {
    const f = await setup(t);
    const worker = kind.startsWith('worker');
    const file = path.join(f.ownerDir, worker ? 'orca-worker-creation.json' : 'usage-limit-waits.json');
    if (worker) {
      await fs.writeFile(file, JSON.stringify({ permissionMode: 'auto', ...initialWorkerRoles('auto') }));
    } else {
      const { usage } = connectRecovery(f);
      for (const id of ['first', 'neighbour']) {
        await f.session(id, true);
        const item = f.queue.projection(id).pendingQueue[0];
        await usage.save({ id, sessionId: id, kind: 'queue-head', item, error: 'quota', route: 'local', savedAt: 1, resumeAt: 10, attempts: 0 });
      }
      assert.equal(usage.readAllStrict().length, 2);
    }
    const original = await fs.readFile(file);
    let descriptor: number | undefined;
    let byteCount: bigint | undefined;
    const { openSync, closeSync } = nativeFs;
    const opened = t.mock.method(nativeFs, 'openSync', (...args: Parameters<typeof openSync>) => {
      const fd = openSync(...args);
      if (String(args[0]).endsWith('.tmp') && path.dirname(String(args[0])) === f.ownerDir) {
        f.state.hold = true;
        descriptor = fd;
      }
      return fd;
    });
    const closed = t.mock.method(nativeFs, 'closeSync', (fd: number) => {
      if (fd === descriptor) { byteCount = nativeFs.fstatSync(fd, { bigint: true }).size; descriptor = undefined; }
      closeSync(fd);
    });
    try {
      const request = f.call().actions;
      await assert.rejects(worker ? request.workerPermission(reset) : request.queue().cancelUsageLimitWait('first'));
      assert.deepEqual(await fs.readFile(file), original);
      assert.equal(f.pushes.length, 0);
      assert.equal(byteCount, 0n);
    } finally { closed.mock.restore(); opened.mock.restore(); f.state.hold = false; }
  });
}

test('workerPermission read enforces write-level hold on reply and reset updates mirror cache for original owner', async t => {
  const f = await setup(t);
  t.after(() => setWorkerCreationPrefsCache({ roles: undefined, selection: null, workerPermissionMode: undefined, ownerStamp: undefined }));
  const owner = getActiveDataOwnerPushStamp();
  setWorkerCreationPrefsCache({ workerPermissionMode: 'auto', ownerStamp: owner });
  await fs.writeFile(path.join(f.ownerDir, 'orca-worker-creation.json'), '"auto"');
  const readReq = f.call('one');
  const before = await readReq.actions.workerPermission();
  assert.equal(before.override, 'auto');
  assert.equal(readReq.valid(), true);
  f.state.hold = true;
  f.state.generation++;
  assert.equal(readReq.valid(), false);
  await assert.rejects(f.call('one').actions.workerPermission());
  f.state.hold = false;
  f.state.generation++;
  assert.equal(readReq.valid(), false);

  const resetReq = f.call('one');
  const after = await resetReq.actions.workerPermission(reset);
  assert.equal(after.override, null);
  assert.equal(getWorkerPermissionOverrideMirror(owner), null);
});

test('stopping a session while a window queue edit is waiting to persist does not invalidate the queue', async t => {
  for (const mode of ['text', 'content'] as const) {
    for (const keepQueue of [true, false] as const) {
      await t.test(`${mode}-keepQueue-${keepQueue}`, async t => {
        const f = await setup(t);
        const id = `stop-during-edit-${mode}-${keepQueue}`;
        await f.session(id, true);
        const item = f.queue.projection(id).pendingQueue[0];
        const { exec } = f.db;
        let stopPromise: Promise<unknown> | undefined;
        const trap = t.mock.method(f.db, 'exec', (...args: Parameters<typeof exec>) => {
          if (!stopPromise && args[0].includes('insert into "agent_input_queue_snapshots"') && JSON.stringify(args[1]).includes('edited')) {
            stopPromise = f.queue.stop(id, { keepQueue, pauseQueue: true });
          }
          return exec(...args);
        });
        const controls = f.call().actions.queue();
        const editing = mode === 'text'
          ? controls.updateText(id, 'head', 'edited')
          : controls.updateContent(id, 'head', { ...item, text: 'edited', persistedContent: 'edited' });
        try {
          await editing;
          assert.ok(stopPromise);
          await stopPromise;
        } finally {
          trap.mock.restore();
        }
        const saved = await loadAgentInputQueueSnapshot(id);
        if (keepQueue) {
          assert.equal(saved[0]?.text, 'edited');
          await f.call('two').actions.queue().updateText(id, 'head', 'after-stop');
          assert.equal((await loadAgentInputQueueSnapshot(id))[0]?.text, 'after-stop');
        } else {
          assert.deepEqual(saved, []);
          await f.queue.enqueue(id, { clientId: 'after', text: 'after-stop' });
          assert.equal((await loadAgentInputQueueSnapshot(id))[0]?.text, 'after-stop');
        }
      });
    }
  }
});

test('stopping during pre-send preserves accepted window edits until the stop snapshot commits', async t => {
  for (const mode of ['text', 'content'] as const) {
    for (const keepQueue of [true, false]) {
      await t.test(`${mode}-keepQueue-${keepQueue}`, async t => {
        const preparing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const f = await setup(t, async () => {
          preparing.resolve();
          await release.promise;
        });
        const id = 'stop-pre-send';
        await f.session(id);
        await f.queue.enqueue(id, { clientId: 'first', text: 'first' });
        await preparing.promise;
        try {
          await f.queue.enqueue(id, { clientId: 'head', text: 'before' });
          const item = f.queue.projection(id).pendingQueue.find((row: { clientId: string }) => row.clientId === 'head');
          assert.ok(item);
          const controls = f.call().actions.queue();
          let stopping: Promise<unknown> | undefined;
          const unsubscribe = f.hub.subscribe(() => {
            if (f.queue.projection(id).pendingQueue.some((row: { text: string }) => row.text === 'edited')) {
              unsubscribe();
              stopping = f.queue.stop(id, { keepQueue, pauseQueue: true });
              release.resolve();
            }
          });
          const editing = mode === 'text'
            ? controls.updateText(id, 'head', 'edited')
            : controls.updateContent(id, 'head', { ...item, text: 'edited', persistedContent: 'edited' });
          await editing;
          assert.ok(stopping);
          await stopping;
          const saved = await loadAgentInputQueueSnapshot(id);
          if (keepQueue) assert.equal(saved.find(row => row.clientId === 'head')?.text, 'edited');
          else assert.deepEqual(saved, []);
          await f.queue.enqueue(id, { clientId: 'after', text: 'after-stop' });
          assert.equal((await loadAgentInputQueueSnapshot(id)).at(-1)?.text, 'after-stop');
        } finally {
          release.resolve();
        }
      });
    }
  }
});
