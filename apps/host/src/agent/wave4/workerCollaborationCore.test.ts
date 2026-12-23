import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Maker } from '@cindy/maker-core';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET } from '@cindy/device-link';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { DrizzleScheduleStorage } from '../../../../desktop/src/main/scheduler-host/storage.js';
import { configurePreRunNodeScriptSpawner } from '../../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { normalizeWorkingDirForStorage } from '../../../../desktop/src/shared/workingDir.js';
import {
  getWorkerRolesMirror,
  setWorkerCreationPrefsCache,
} from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { setSessionRouteLockImplementation } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { batchTwoSources } from '../../assembly/wiring/services.js';
import { createEventHub } from '../../events.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createInputQueue } from '../input-queue.mjs';
import { createHostOrca } from '../orca.js';
import { createHostTaskBusy } from '../session-close.js';
import {
  createDeviceLinkWorkerCollaboration,
  createWorkerCollaborationCore,
  type CollaborationScope,
} from './workerCollaborationCore.js';

const getRoles = ORCA_WORKER_ROLES_GET;
const applyRoles = ORCA_WORKER_ROLES_APPLY;

configurePreRunNodeScriptSpawner((script, cwd, env) => spawn(process.execPath, [script], {
  cwd, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true, detached: process.platform !== 'win32',
}));

async function setup(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-collab-core-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = {
    held: false,
    writable: true,
    generation: 0,
    epoch: 1,
    paired: true,
    remoteUnknown: false,
    pushed: [] as Array<Record<string, unknown>>,
    replyCheck: () => true,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    verifyRetirement: async dir => ({
      profile: dir,
      inventory: 'complete',
      writerPids: [],
      telegram: 'unused',
      discord: 'unused',
      feishu: 'unused',
    }),
  }, () => state.held);
  const admitted = occupancy.admission;
  assert.ok(admitted);
  const lease = admitted;
  configureUserDataDir(profile);
  configureAppDataDir(root);
  setWorkerCreationPrefsCache({ roles: undefined, selection: null, workerPermissionMode: undefined, ownerStamp: undefined });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'owner-a',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-a');
  const model = { id: 'local', name: 'Local', displayName: 'Local', efforts: ['medium'], defaultEffort: 'medium' };
  const provider = {
    id: 'provider',
    name: 'Local',
    source: 'user',
    connected: true,
    agents: ['codex'],
    routing: { codex: { authStrategy: 'api-key' } },
    models: { codex: [model] },
  };
  const storage = new OwnerSessionStorage({ db: () => client });
  const maker = new Maker({
    storage,
    logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
    agents: {
      codex: {
        async dispose() {},
        capabilities: { availableModels: [model] },
        async startSession() {
          const stop = Promise.withResolvers<void>();
          return {
            id: '<pending>',
            setInteractionResolver() {},
            async *events() { await stop.promise; },
            async close() { stop.resolve(); },
          };
        },
      },
    },
  } as never);
  const workDir = path.join(root, 'project');
  fs.mkdirSync(workDir);
  await storage.create({
    id: 'lead',
    title: 'lead',
    workDir,
    workspaceKind: 'project',
    agentKind: 'codex',
    model: model.id,
    providerId: provider.id,
    permissionMode: 'auto',
  });
  const events = createEventHub();
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: events,
    sessionControlAdmission: { profile, current: () => lease },
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    readSession: async (id: string) => storage.get(id),
    sent: () => assert.fail(),
  });
  const orca = createHostOrca({
    profileDir: profile,
    ownerDir,
    current: () => getCurrentDbClientSnapshot()?.client === client,
    getMaker: () => maker,
    input: {
      ...queue,
      profileHoldGeneration: () => state.generation,
      assertOrcaDispatchAllowed: () => {
        lease.assertCurrent();
        if (!state.writable) throw new Error('[PRECONDITION_FAILED] Unwritable');
      },
      isHeldForDesktop: () => state.held,
      profileRouteStartupSignal: () => undefined,
      startPorts: () => ({ buildCreateOptsWithStderr: (opts: unknown) => opts, bindSession() {} }),
      closeRuntime: (id: string) => maker.closeSession(id),
      async send() { return { kind: 'session-dispatch', dispatched: true }; },
    },
    selection: {
      admitLocalRoute: async () => {},
      assertReviewSettingsUnlocked: async () => {},
      pendingSwitches: new Map(),
    },
    modelGroups: {},
    readProviderViews: async () => [provider],
    assertProviderExecutionSupported() {},
    selfDeviceId: () => 'host-self',
    readClaudeApiKey: () => null,
    publish() {},
  } as never);
  await orca.initialize();

  const liveDocs = new Map<string, { id: string; generation: number; abort: AbortController }>();
  let docSeq = 0;

  const core = createWorkerCollaborationCore({
    profileDir: profile,
    profileHoldGeneration: () => state.generation,
    assertWritable() {
      lease.assertCurrent();
      if (!state.writable) throw new Error('[PRECONDITION_FAILED] Unwritable');
    },
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false,
    admission: () => lease,
    heldReason: () => (state.held ? 'held' : null),
    orca: () => orca,
    documents: () => [...liveDocs.values()].map(({ id, generation }) => ({ id, generation })),
    taskArchive: {
      runtime: () => ({ busy: () => false, waiting: () => false, pending: async () => false }),
      remoteProtection: () => ({ viewed: new Set(), remoteUnknown: state.remoteUnknown }),
      hostDrafts: () => [],
      onRemoteProtectionRelaxed: () => () => {},
      canRun: () => true,
      publish: event => { state.pushed.push(event); },
      warn() {},
    },
  });

  const deviceLink = createDeviceLinkWorkerCollaboration({
    profileDir: profile,
    getOrca: () => orca,
    profileHoldGeneration: () => state.generation,
    held: () => state.held,
    assertCurrent() {
      if (getCurrentDbClientSnapshot()?.client !== client) throw new Error('[OWNER_CHANGED] Owner changed');
    },
    refuseWhileHeld() {
      if (state.held || !state.writable) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    captureControllerAccess(_peer, write) {
      const capturedEpoch = state.epoch;
      return () => {
        if (!state.paired || state.epoch !== capturedEpoch) throw new Error('[PERMISSION_DENIED] Controller revoked');
        if (write && (state.held || !state.writable)) throw new Error('[PRECONDITION_FAILED] Profile held');
      };
    },
  });

  function openWindow(id = `doc-${++docSeq}`) {
    const abort = new AbortController();
    const generation = docSeq;
    liveDocs.set(id, { id, generation, abort });
    const registration = Object.freeze({
      connection: Symbol(),
      document: id,
      owner: Object.freeze({ ...owner }),
      signal: abort.signal,
    });
    const deliver = () => {
      abort.signal.throwIfAborted();
      const live = getActiveDataOwnerPushStamp();
      if (live.dataOwnerId !== owner.dataOwnerId || live.ownerGeneration !== owner.ownerGeneration) {
        throw new Error('[OWNER_CHANGED] Window owner changed');
      }
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const beforeCommit = () => {
      deliver();
      if (state.held || !state.writable) throw new Error('[PRECONDITION_FAILED] Profile held');
      lease.assertCurrent();
    };
    const grant: CollaborationScope = {
      registration,
      document: { generation },
      signal: abort.signal,
      assertCurrent: deliver,
      assertBeforeCommit: beforeCommit,
    };
    function makeRequest(extra: Partial<HostIpcHandlerContext> = {}): HostIpcHandlerContext {
      const finished: Array<() => void> = [];
      const req: HostIpcHandlerContext = {
        caller: 'local',
        nativeHostInstance: 'host',
        callerDocument: id,
        owner,
        signal: abort.signal,
        assertCallerAuthorized: deliver,
        registerReplyCheck(fn) { state.replyCheck = fn; },
        onReplyFinished(fn) { finished.push(fn); },
        ...extra,
      };
      return Object.assign(req, { finishReply: () => { for (const fn of finished) fn(); } });
    }
    const retire = () => {
      liveDocs.delete(id);
      abort.abort();
      core.retireDocument(id);
    };
    return { id, grant, makeRequest, retire };
  }

  const hold = (held = true) => {
    state.held = held;
    state.generation += 1;
  };

  t.after(async () => {
    core.close();
    await maker.shutdown();
    await orca.close();
    await queue.dispose();
    clearCurrentDbClient(client);
    opened.db.close();
    occupancy.release();
    setWorkerCreationPrefsCache({ roles: undefined, selection: null, workerPermissionMode: undefined, ownerStamp: undefined });
    configureHostOwner({ userDataDir: profile, ownerId: null });
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  return { root, profile, ownerDir, workDir, owner, client, db: opened.db, lease, state, orca, core, deviceLink, openWindow, hold };
}

test('worker roles native and device-link paths enforce write-level hold on read replies and mirror owner scope', async t => {
  const f = await setup(t);
  const win = f.openWindow('main');
  const applyMutation = { kind: 'remember', role: 'reviewer', task: 'audit PR', permission: 'auto' };

  const applyReq = win.makeRequest();
  assert.deepEqual(await f.core.nativeRoles(applyReq, win.grant, applyRoles, [applyMutation]), { ok: true });
  assert.equal(f.state.replyCheck(), true);
  assert.equal(getWorkerRolesMirror(f.owner)?.roles[0]?.role, 'reviewer');
  (applyReq as HostIpcHandlerContext & { finishReply(): void }).finishReply();

  const readReq = win.makeRequest();
  const roles = await f.core.nativeRoles(readReq, win.grant, getRoles, []);
  assert.ok('roles' in roles);
  assert.equal(roles.roles[0]?.role, 'reviewer');
  assert.equal(f.state.replyCheck(), true);
  f.hold(true);
  assert.equal(f.state.replyCheck(), false);
  f.hold(false);
  assert.equal(f.state.replyCheck(), false);
  (readReq as HostIpcHandlerContext & { finishReply(): void }).finishReply();

  const mobileRead = await runDeviceLinkInvokeContext({
    controllerDeviceId: 'phone-1',
    channel: getRoles,
    assertWorkerPreferenceAccess() { assert.ok(f.state.paired); },
  }, () => f.deviceLink.workerRolesGet([]));
  assert.ok('roles' in mobileRead);
  assert.equal(mobileRead.roles[0]?.role, 'reviewer');

  await assert.rejects(runDeviceLinkInvokeContext({
    controllerDeviceId: 'phone-1',
    channel: applyRoles,
    sharedTask: { sharedTaskId: 's', sessionId: 'lead', memberId: 'm', guestAccountId: 'g', revision: 1, assertCurrent() {} } as never,
    assertWorkerPreferenceAccess() {},
  }, () => f.deviceLink.workerRolesApply([applyMutation])), /PERMISSION_DENIED/);

  await assert.rejects(runDeviceLinkInvokeContext({
    controllerDeviceId: 'phone-1',
    channel: getRoles,
  }, () => f.deviceLink.workerRolesGet([])), /PERMISSION_DENIED/);

  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow);
    const sample = slow.first.find(ms => ms > 0);
    assert.ok(sample);
    t.diagnostic('seed=' + slow.seed + ' positive_ms=' + sample);
  }
});

test('worker creation confirms pickedProject for local overrides and rejects unpicked paths', async t => {
  const f = await setup(t);
  const win = f.openWindow('main');
  await f.orca.memberPorts.enableOrca('lead', {
    workerAgent: 'codex',
    model: 'local',
    providerId: 'provider',
    label: 'seed',
    workerPermissionMode: 'auto',
  });
  const createdDefault = await f.core.createWorker(win.makeRequest(), win.grant, {
    leadSessionId: 'lead',
    role: 'builder',
    label: 'worker-default',
    agent: 'codex',
    model: 'local',
    providerId: 'provider',
    workerPermissionMode: 'auto',
  }) as { ok: boolean; workerId: string };
  assert.equal(createdDefault.ok, true);
  assert.ok(createdDefault.workerId);

  const otherProject = path.join(f.root, 'picked-repo');
  fs.mkdirSync(otherProject);
  await assert.rejects(f.core.createWorker(win.makeRequest(), win.grant, {
    leadSessionId: 'lead',
    role: 'builder',
    label: 'worker-unpicked',
    agent: 'codex',
    model: 'local',
    providerId: 'provider',
    workingDir: otherProject,
    projectPath: otherProject,
  }), /PERMISSION_DENIED/);

  const pickedProject = await captureProjectRoot(otherProject);
  const createdPicked = await f.core.createWorker(win.makeRequest({ pickedProject }), win.grant, {
    leadSessionId: 'lead',
    role: 'builder',
    label: 'worker-picked',
    agent: 'codex',
    model: 'local',
    providerId: 'provider',
    workingDir: otherProject,
    projectPath: otherProject,
    workerPermissionMode: 'auto',
  }) as { ok: boolean };
  assert.equal(createdPicked.ok, true);
  const history = JSON.parse(fs.readFileSync(path.join(f.profile, 'orca-worker-projects.json'), 'utf8')) as {
    byOwner: Record<string, string[]>;
  };
  assert.deepEqual(history.byOwner['owner-a'], [otherProject]);
});

test('schedule hook test enforces saved or same-document generated node scripts and rejects arbitrary commands', async t => {
  const f = await setup(t);
  const winA = f.openWindow('win-a');
  const winB = f.openWindow('win-b');

  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, {
    targetSessionId: 'lead',
    command: 'echo arbitrary-shell',
  }), /PERMISSION_DENIED/);

  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, {
    command: 'cindy-node-script "hook.cjs"',
  }), /PERMISSION_DENIED/);

  const scriptFile = path.join(f.workDir, 'generated-hook.cjs');
  const command = 'cindy-node-script "generated-hook.cjs"';
  const marker = path.join(f.root, 'tampered-ran.txt');
  const okBody = "process.stdout.write('ok-from-hook');";
  const badBody = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`;
  fs.writeFileSync(scriptFile, okBody);

  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command }), /PERMISSION_DENIED/);

  await f.core.recordGeneratedHook(winA.grant, 'lead', command, scriptFile, okBody);
  const result = await f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'ok-from-hook');

  await assert.rejects(f.core.testPreRunHook(winB.makeRequest(), winB.grant, { targetSessionId: 'lead', command }), /PERMISSION_DENIED/);

  fs.writeFileSync(scriptFile, badBody);
  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command }), /PERMISSION_DENIED/);
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(scriptFile, okBody);
  await f.core.recordGeneratedHook(winA.grant, 'lead', command, scriptFile, okBody);
  fs.unlinkSync(scriptFile);
  fs.writeFileSync(scriptFile, badBody);
  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command }), /PERMISSION_DENIED/);
  assert.equal(fs.existsSync(marker), false);

  const outside = path.join(f.root, 'outside-hook.cjs');
  fs.writeFileSync(outside, badBody);
  fs.writeFileSync(scriptFile, okBody);
  await f.core.recordGeneratedHook(winA.grant, 'lead', command, scriptFile, okBody);
  fs.unlinkSync(scriptFile);
  fs.symlinkSync(outside, scriptFile);
  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command }), /PERMISSION_DENIED/);
  assert.equal(fs.existsSync(marker), false);
  fs.unlinkSync(scriptFile);

  const subDir = path.join(f.workDir, 'hooks');
  const subFile = path.join(subDir, 'sub-hook.cjs');
  const subCmd = 'cindy-node-script "hooks/sub-hook.cjs"';
  fs.mkdirSync(subDir);
  fs.writeFileSync(subFile, okBody);
  await f.core.recordGeneratedHook(winA.grant, 'lead', subCmd, subFile, okBody);
  fs.renameSync(subDir, path.join(f.workDir, 'hooks-old'));
  fs.mkdirSync(subDir);
  fs.writeFileSync(subFile, badBody);
  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command: subCmd }), /PERMISSION_DENIED/);
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(scriptFile, okBody);
  await f.core.recordGeneratedHook(winA.grant, 'lead', command, scriptFile, okBody);
  f.hold(true);
  f.hold(false);
  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command }), /PERMISSION_DENIED/);

  const savedFile = path.join(f.workDir, 'saved-user-hook.cjs');
  const savedCmd = 'cindy-node-script "saved-user-hook.cjs"';
  fs.writeFileSync(savedFile, "process.stdout.write('saved-ok');");
  const normalizedWorkDir = normalizeWorkingDirForStorage(f.workDir);
  assert.ok(normalizedWorkDir);
  const storedSession = f.db.prepare("SELECT working_dir FROM sessions WHERE id='lead'").get() as { working_dir: string | null };
  assert.equal(storedSession.working_dir, normalizedWorkDir);
  const scheduleStorage = new DrizzleScheduleStorage(() => f.client.drizzle, () => {});
  await scheduleStorage.insert({
    id: 'saved-1',
    name: 'saved',
    prompt: 'p',
    kind: 'cron',
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: f.workDir,
    useWorktree: false,
    targetSessionId: 'lead',
    source: 'user',
    preRunHook: { command: savedCmd },
    notify: { desktop: false, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  });
  const storedSchedule = f.db.prepare("SELECT working_dir FROM schedules WHERE id='saved-1'").get() as { working_dir: string | null };
  assert.equal(storedSchedule.working_dir, f.workDir);
  const savedResult = await f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command: savedCmd });
  assert.equal(savedResult.exitCode, 0);
  assert.equal(savedResult.stdout, 'saved-ok');
  const savedNativeDir = await f.core.testPreRunHook(winA.makeRequest(), winA.grant, {
    targetSessionId: 'lead', workingDir: f.workDir, command: savedCmd,
  });
  assert.equal(savedNativeDir.exitCode, 0);
  assert.equal(savedNativeDir.stdout, 'saved-ok');
  const savedNormalizedDir = await f.core.testPreRunHook(winA.makeRequest(), winA.grant, {
    targetSessionId: 'lead', workingDir: normalizedWorkDir, command: savedCmd,
  });
  assert.equal(savedNormalizedDir.exitCode, 0);
  assert.equal(savedNormalizedDir.stdout, 'saved-ok');

  const otherDir = path.join(f.root, 'other-project');
  fs.mkdirSync(otherDir);
  const wrongDirHook = path.join(f.workDir, 'wrong-dir-hook.cjs');
  const wrongDirCmd = 'cindy-node-script "wrong-dir-hook.cjs"';
  fs.writeFileSync(wrongDirHook, badBody);
  await scheduleStorage.insert({
    id: 'saved-other-dir',
    name: 'other',
    prompt: 'p',
    kind: 'cron',
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: otherDir,
    useWorktree: false,
    targetSessionId: 'lead',
    source: 'user',
    preRunHook: { command: wrongDirCmd },
    notify: { desktop: false, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  });
  await assert.rejects(
    f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', workingDir: otherDir, command: savedCmd }),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command: wrongDirCmd }),
    /PERMISSION_DENIED/,
  );
  assert.equal(fs.existsSync(marker), false);

  winA.retire();
  await assert.rejects(f.core.testPreRunHook(winA.makeRequest(), winA.grant, { targetSessionId: 'lead', command: savedCmd }), /AbortError|PERMISSION_DENIED|PRECONDITION_FAILED/);
});

test('taskArchive reuses hostSessionStop busy protection, fails closed when unavailable, and re-checks before SQLite write', async t => {
  const f = await setup(t);
  const old = Date.now() - 30 * 86_400_000;
  const ids = ['recovering', 'live-bg', 'claude-bg', 'settling', 'cont-pending', 'queued', 'file-confirm', 'plugin-auth', 'race-lock', 'race-write', 'idle-ok'];
  const insert = f.db.prepare("INSERT INTO sessions (id, title, agent_kind, working_dir, project_dir, status, source, last_activity_at, created_at, updated_at) VALUES (?, ?, 'codex', ?, ?, 'active', 'desktop', ?, ?, ?)");
  for (const id of ids) insert.run(id, id, f.workDir, f.workDir, old, old, old);
  const flags = {
    recovering: new Set(['recovering']), settling: new Set(['settling']),
    continuation: new Set(['cont-pending']), queued: new Set(['queued']),
    liveBg: new Set(['live-bg']), claudeBg: new Set(['claude-bg']),
    fileConfirm: new Set(['file-confirm']), pluginAuth: new Set(['plugin-auth']),
  };
  let raceChecks = 0;
  const busy = createHostTaskBusy({
    maker: () => ({ getSession: id => ({ isTurnRunning: () => false, listBackgroundTasks: () => (flags.liveBg.has(id) ? [{}] : []) }) }),
    queue: {
      isTurnRunning: () => false, isTurnRecovering: id => flags.recovering.has(id),
      isTurnSettling: id => flags.settling.has(id), isTurnContinuationPending: id => flags.continuation.has(id),
      hasPendingQueuedWork: () => false, hasQueuedItems: id => flags.queued.has(id),
    },
    isProvisional: () => false,
    hasBackgroundActivity: id => flags.claudeBg.has(id),
    hasPendingInteraction: id => {
      if (id === 'race-write' && ++raceChecks >= 5) flags.pluginAuth.add('race-write');
      return flags.fileConfirm.has(id) || flags.pluginAuth.has(id);
    },
  });
  const baseServices = {
    agentGraph: {}, inputQueue: {}, eventHub: { publish() {} }, hostLog: { warn() {} }, profileDir: f.profile,
    currentGateway: () => null, taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp }, layout: { packaged: false },
  };
  assert.equal(batchTwoSources(baseServices as never, { current: () => true } as never).taskArchive?.runtime(), null);
  const wired = batchTwoSources({ ...baseServices, hostSessionStop: { busy } } as never, { current: () => true } as never);
  const win = f.openWindow();
  const archiveCore = createWorkerCollaborationCore({
    profileDir: f.profile, profileHoldGeneration: () => f.state.generation, assertWritable() {},
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    admission: () => f.lease, heldReason: () => null, orca: () => f.orca,
    documents: () => [{ id: win.id, generation: win.grant.document.generation }], taskArchive: wired.taskArchive,
  });
  t.after(() => archiveCore.close());
  const stamp = { ownerId: f.owner.dataOwnerId!, ownerGeneration: f.owner.ownerGeneration };
  await archiveCore.taskManagement(win.makeRequest(), win.grant, { operation: 'protect', value: { ...stamp, viewed: ['lead'], drafts: [] } });
  let onLock!: () => void;
  const lockQueued = new Promise<void>(resolve => { onLock = resolve; });
  setSessionRouteLockImplementation((id, work, getStage, signal) => {
    if (id === 'race-lock') onLock();
    return withSendToSessionLock(id, work, getStage, signal);
  });
  t.after(() => setSessionRouteLockImplementation(null));
  const releaseLock = Promise.withResolvers<void>();
  const holder = withSendToSessionLock('race-lock', () => releaseLock.promise);
  t.after(async () => { releaseLock.resolve(); await holder; });
  const firstCheck = archiveCore.checkTaskArchive(true);
  await Promise.race([lockQueued, firstCheck.then(() => { throw new Error('race-lock did not queue'); })]);
  flags.fileConfirm.add('race-lock');
  releaseLock.resolve();
  await holder;
  await firstCheck;
  assert.ok(raceChecks >= 5);
  const statusOf = (id: string) => f.db.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(id);
  for (const kept of ids.filter(id => id !== 'idle-ok')) assert.equal(statusOf(kept), 'active', kept);
  assert.equal(statusOf('idle-ok'), 'archived');
  for (const set of Object.values(flags)) set.clear();
  raceChecks = -100;
  await archiveCore.checkTaskArchive(true);
  for (const id of ids) assert.equal(statusOf(id), 'archived', id);
  assert.equal(statusOf('lead'), 'active');
});

test('task management serves read, update, preview, protect, reset and blocks wrong owner or hold', async t => {
  const f = await setup(t);
  const win = f.openWindow('main');
  const stamp = { ownerId: f.owner.dataOwnerId!, ownerGeneration: f.owner.ownerGeneration };

  assert.deepEqual(await f.core.taskManagement(win.makeRequest(), win.grant, { operation: 'read' }), {
    enabled: true,
    days: 7,
  });

  const updated = await f.core.taskManagement(win.makeRequest(), win.grant, {
    operation: 'update',
    owner: stamp,
    patch: { enabled: false, days: 14 },
  });
  assert.deepEqual(updated, { enabled: false, days: 14 });
  assert.ok(f.state.pushed.some(event => event.channel === 'task-management:changed'));

  const preview = await f.core.taskManagement(win.makeRequest(), win.grant, {
    operation: 'preview',
    days: 14,
  }) as { candidateCount: number; keptCount: number };
  assert.equal(typeof preview.candidateCount, 'number');
  assert.equal(typeof preview.keptCount, 'number');

  assert.equal(await f.core.taskManagement(win.makeRequest(), win.grant, {
    operation: 'protect',
    value: { ...stamp, viewed: ['lead'], drafts: [] },
  }), undefined);

  await assert.rejects(f.core.taskManagement(win.makeRequest(), win.grant, {
    operation: 'reset',
    owner: { ownerId: 'other-owner', ownerGeneration: stamp.ownerGeneration },
  }));

  f.hold(true);
  await assert.rejects(f.core.taskManagement(win.makeRequest(), win.grant, {
    operation: 'reset',
    owner: stamp,
  }));
  f.hold(false);

  assert.deepEqual(await f.core.taskManagement(win.makeRequest(), win.grant, {
    operation: 'reset',
    owner: stamp,
  }), { enabled: true, days: 7 });
});

test('desktop-cmd:run device-link handler restricts callers, working directory, and held profile', async t => {
  const f = await setup(t);

  const out = await runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-desktop',
    channel: 'desktop-cmd:run',
  }, () => f.deviceLink.desktopCmdRun({ cmdLine: `"${process.execPath}" -e "console.log('cmd-ok')"`, cwd: f.workDir }));
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /cmd-ok/);

  await assert.rejects(runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-desktop',
    channel: 'desktop-cmd:run',
    sharedTask: { sharedTaskId: 's', sessionId: 'lead', memberId: 'm', guestAccountId: 'g', revision: 1, assertCurrent() {} } as never,
  }, () => f.deviceLink.desktopCmdRun({ cmdLine: 'echo nope', cwd: f.workDir })), /PERMISSION_DENIED/);

  f.hold(true);
  await assert.rejects(runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-desktop',
    channel: 'desktop-cmd:run',
  }, () => f.deviceLink.desktopCmdRun({ cmdLine: 'echo held', cwd: f.workDir })), /PRECONDITION_FAILED/);
  f.hold(false);

  commitVolatileAppSession('cloud', 'owner-b', true);
  await assert.rejects(runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-desktop',
    channel: 'desktop-cmd:run',
  }, () => f.deviceLink.desktopCmdRun({ cmdLine: 'echo switched', cwd: f.workDir })));
});
