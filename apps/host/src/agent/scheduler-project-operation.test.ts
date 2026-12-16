import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { readAtResourceRootGrants } from '../../../desktop/src/main/projectDirectoryStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { configureHostOwner } from './claude-auth.mjs';
import { admitHostProfile } from './handover-admission.js';
import { createHostScheduler } from './scheduler.ts';
import { createInputQueue } from './input-queue.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';
import { createWave4RuntimeOwners } from './wave4/runtimeOwners.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { batchThreeSources } from '../assembly/wiring/services.js';
import { createHostImportProjectSources } from './import-project-sources.js';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';

const OWNER = 'owner-project-operation';



const catalogModel = (id: string) => ({ id, mode: 'chat', efforts: ['low', 'medium', 'high'], supportsFastMode: false });
const catalogProviders = [
  { id: 'pinned-provider', name: 'Pinned', connected: true, source: 'user', agents: ['codex'], routing: { codex: {} as never },
    models: { codex: [catalogModel('pinned-model'), catalogModel('buddy-model')] } },
  { id: 'buddy-provider', name: 'Buddy', connected: true, source: 'user', agents: ['codex'], routing: { codex: {} as never },
    models: { codex: [catalogModel('buddy-model'), catalogModel('pinned-model')] } },
] as never;

async function waitForRun(engine: { listRuns: (scheduleId: string) => Promise<Array<{ id: string; status?: string; errorMsg?: string }>> }, scheduleId: string, runId: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const run = (await engine.listRuns(scheduleId)).find(entry => entry.id === runId);
    if (run && run.status !== 'pending' && run.status !== 'running') return run;
    if (Date.now() > deadline) throw new Error('run did not settle: ' + scheduleId);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

async function assertPending(promise: Promise<unknown>, message: string): Promise<void> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(settled, false, message);
}

async function completeBefore<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('Host MCP model-route updates and pre-run readbacks share the project operation lock', async (t) => {
  const root = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-project-op-')));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
  });
  const profile = path.join(root, 'CindyHost', 'global');
  const importSource = path.join(root, 'source');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource, { recursive: true });

  const held = { reason: null as string | null, generation: 0 };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held.reason !== null);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);

  configureAppDataDir(root);
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
  });

  const now = Date.now();
  opened.db.prepare(
    "INSERT INTO bot_profiles (id, display_name, status, current_version, hidden_at, created_at, updated_at) VALUES (?, 'buddy', 'active', 1, NULL, ?, ?)",
  ).run('buddy-1', now, now);
  opened.db.prepare(
    "INSERT INTO bot_profile_versions (id, bot_id, version, identity_source, capabilities_json, created_at) VALUES (?, 'buddy-1', 1, '', '{\"projectMode\": true}', ?)",
  ).run('buddy-1-v1', now);

  const projectDir = path.join(ownerScopedUserDataPath(), 'bots', 'buddy-1', 'workspace');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(path.join(projectDir, '.cindy', 'automations'), { recursive: true });
  const automationsPath = path.join(projectDir, '.cindy', 'automations', 'schedules.json');
  await fs.writeFile(automationsPath, JSON.stringify({
    version: 1,
    schedules: [
      { id: 'first', name: 'First', prompt: 'run checks', cronExpr: '0 9 * * *', followTeammateModel: true },
      { id: 'second', name: 'Second', prompt: 'run checks', cronExpr: '0 10 * * *' },
      { id: 'third', name: 'Third', prompt: 'run checks', cronExpr: '0 12 * * *', followTeammateModel: true },
    ],
  }, null, 2) + '\n');
  execFileSync('git', ['init', '-q', '-b', 'main', projectDir]);
  execFileSync('git', ['-C', projectDir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'project-operation-control']);
  const importTargetId = 'unregistered-buddy-import';
  const importCreatedAt = Date.now();
  opened.db.prepare(
    "INSERT INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source, permission_mode, plan_mode_enabled, created_at, updated_at) VALUES (?, '[Import control]', 'codex', 'buddy-model', ?, 'project', 'active', 'import', 'ask', 0, ?, ?)",
  ).run(importTargetId, importSource, importCreatedAt, importCreatedAt);
  opened.db.prepare(
    "INSERT INTO session_imports (session_id, source, source_session_id, mode, status, imported_at, updated_at) VALUES (?, 'deepseek', 'unregistered-buddy-import-source', 'native', 'ready', ?, ?)",
  ).run(importTargetId, importCreatedAt, importCreatedAt);
  const ordinaryProjectGrantCount = readAtResourceRootGrants([projectDir]).filter(grant => !grant.attachmentScope).length;
  assert.equal(ordinaryProjectGrantCount, 0,
    'buddy workspace is not granted as an ordinary project resource');
  t.diagnostic(JSON.stringify({ projectDir, buddyId: teammateFolderOfProjectPath(projectDir),
    exactBuddyWorkspace: path.resolve(teammateWorkspaceDir(ownerScopedUserDataPath(), 'buddy-1')) === path.resolve(projectDir),
    activeBuddyProfiles: opened.db.prepare('SELECT id, status FROM bot_profiles').all() }));
  const directoryControls = createHostImportProjectSources({ profileDir: profile, admission: () => admission,
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => held.generation, assertWritable: () => {} } });
  t.after(async () => directoryControls.drain());
  const { checkout } = directoryControls.worktree({ getCallerScope: () => 'owner', listActivity: async () => [],
    isDeviceLinkInvoke: () => false, assertTrustedAppRendererEvent() {} });
  const imports = directoryControls.sessionImport({ listProviders: async () => [], codexAuthInjection: () => assert.fail('unexpected import route'),
    sendProgress() {}, sessionCreated() {} });
  const rejectedMessage = async (operation: Promise<unknown>) => {
    try { await operation; return 'resolved'; }
    catch (error) { return String(error); }
  };
  const [gitDirectoryError, importDestinationError] = await Promise.all([
    rejectedMessage(checkout({}, { baseRepo: projectDir, action: 'status' })),
    rejectedMessage(imports.relocate('unregistered-buddy-import', projectDir)),
  ]);
  t.diagnostic(JSON.stringify({ gitDirectoryError, importDestinationError }));
  assert.match(gitDirectoryError, /Project resource unavailable/,
    `an unregistered buddy workspace remains refused by the Git entry point: ${gitDirectoryError}`);
  assert.match(importDestinationError, /Project resource unavailable/,
    `an unregistered buddy workspace remains refused as an import destination: ${importDestinationError}`);
  assert.equal((opened.db.prepare('SELECT working_dir FROM sessions WHERE id = ?').get(importTargetId) as { working_dir: string }).working_dir,
    importSource, 'the rejected import destination left the imported session unchanged');

  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId: 'instance-project-operation',
    admission: () => admission,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {},
    heldReason: () => held.reason,
    profileHoldGeneration: () => held.generation,
    orca: () => null,
    maker: () => null,
    captureDocument: () => null,
  });

  const unused = (): never => assert.fail('unexpected fixture call');
  const services = {
    profileDir: profile,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: () => {},
      profileHoldGeneration: () => held.generation,
    },
    hostLog: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return services.hostLog; } },
    hostWriteRefusal: () => held.reason,
    inputQueue: { profileHoldGeneration: () => held.generation, profileHoldReason: () => held.reason },
    agentGraph: { maker: null },
    account: { realm: 'global' },
    accountUser: null,
    currentSessionToken: null,
    runtime: { owner: OWNER },
    eventHub: { publish: unused },
    serverApi: unused,
    listProviders: unused,
    currentGateway: () => null,
    companionAssembly: () => null,
    captureMaintenance: () => null,
  };
  const third = batchThreeSources(services as never, {
    current: () => getActiveDataOwnerPushStamp()?.dataOwnerId === OWNER,
    layout: { ...hostRuntimeLayout(), configDir: root },
    plugins: unused,
    groupEntry: () => null,
    market: unused,
    refresh: unused,
    invalidate: unused,
    sessionCreated: unused,
    background: unused,
    getScheduler: () => hostScheduler.getSchedulerIfInitialized(),
    codexAuthInjection: unused,
    idleMaintenance: () => null,
  } as never);
  (await owners.beginStartup())({ current: () => true, im: { official: unused }, rotate: unused, third, batch: { realm: 'global', ssh: null } as never });
  t.after(owners.retire);

  const maker = createFakeMaker() as unknown as Omit<ReturnType<typeof createFakeMaker>, 'getSessionMeta'> & {
    isSessionAlive(id: string): boolean;
    recyclePiRuntimeIfResourcesDrifted(session: unknown): Promise<boolean>;
    getSessionMeta(id: string): Promise<{ id: string; agentKind: string; model: string; workDir: string } | null>;
  };
  maker.isSessionAlive = (id: string) => Boolean(maker.getSession(id));
  maker.recyclePiRuntimeIfResourcesDrifted = async () => false;
  const createFakeSession = maker.createSession.bind(maker);
  maker.createSession = async opts => {
    return Object.assign(await createFakeSession(opts), { getStatus: () => 'idle' });
  };
  const dispatchedTurns: Array<{ sessionId: string; model: string; text: string }> = [];
  maker.onSent((sessionId: string) => {
    const session = maker.getSession(sessionId);
    assert.ok(session);
    dispatchedTurns.push({ sessionId, model: session.model, text: session.sent.at(-1) ?? '' });
    setImmediate(() => session.emit({ type: 'done', data: {}, turnOrigin: session.sendOptions.at(-1)?.origin,
      sessionTurnGeneration: session.generation,
      sessionInstanceId: session.instanceId }));
  });
  maker.getSessionMeta = async (id: string) => {
    const session = maker.getSession(id);
    if (!session) return null;
    return { id, agentKind: 'codex', model: session.model, workDir: session.workDir } as never;
  };
  const readHostSession = async (id: string) => {
    const row = opened.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id, status: row.status, agentKind: row.agent_kind, model: row.model, providerId: row.provider_id,
      workingDir: row.working_dir, permissionMode: row.permission_mode,
      planModeEnabled: row.plan_mode_enabled === 1, effort: row.effort, fastMode: row.fast_mode === 1,
      source: row.source,
    } as never;
  };
  const inputQueue = createInputQueue({
    getMaker: () => maker as never,
    getOwner: () => OWNER,
    hub: { publish() {} },
    sent() {},
    readSession: readHostSession,
    admitLocalRoute: async () => {},
  });
  t.after(() => inputQueue.dispose());
  let watchRouteWait = false;
  let routeWaitStarted!: () => void;
  let writeWaitStarted!: () => void;
  let writeWaitExpected = false;
  const routeWait = new Promise<void>(resolve => { routeWaitStarted = resolve; });
  const writeWait = new Promise<void>(resolve => { writeWaitStarted = resolve; });
  const hostScheduler = createHostScheduler({
    profileHold: () => held.reason,
    profileHoldGeneration: () => held.generation,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => createHostWorkingDirectory({
      stat: async () => ({ isDirectory: () => true }),
      readBoundWorkingDir: async () => [],
      listActiveSessions: () => [],
      isProfileHeld: () => held.reason !== null,
      restoreManagedWorktree: async () => assert.fail('unexpected'),
      ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
      log: { debug() {}, info() {}, warn() {} },
    })),
    listProviders: async () => catalogProviders,
    agents: () => ['codex'],
    bootstrapSession: async (opts) => {
      setSessionProvider(opts.id ?? '', String(opts.providerId ?? ''));
      opened.db.prepare(
        "INSERT INTO sessions (id, title, agent_kind, model, provider_id, working_dir, workspace_kind, status, source, permission_mode, plan_mode_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(opts.id, '[Schedule]', 'codex', opts.model, opts.providerId ?? null, opts.workingDir, 'project', 'active', 'scheduler', 'ask', 0, Date.now(), Date.now());
      return maker.createSession({ ...opts, id: opts.id ?? '' } as never) as never;
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {
      trace() {}, debug() {}, info() {}, error() {}, fatal() {},
      warn: (message: unknown, detail: unknown) => console.log('HOSTWARN', JSON.stringify(message), JSON.stringify(detail)),
    } as never,
    quietArchive: {
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => inputQueue.schedulerQueue() as never,
    modelGroupStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async () => ({} as never),
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: session => inputQueue.wireHostSession(session as never),
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: () => {} },
    teammateProjects: {
      readModelChain: async () => [{ harness: 'codex', model: 'buddy-model', providerId: 'buddy-provider', effort: '', fastMode: false }],
      captureHome: async () => ({
        assertCurrent() {},
        canDispatch: () => true,
        confirmDispatch: async () => true,
      } as never),
    },
    projectMutation: <T>(directory: string, mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
      if (watchRouteWait) routeWaitStarted();
      if (!signal && writeWaitExpected) writeWaitStarted();
      return owners.runProjectMutation(directory, mutation, signal);
    },
  });

  await hostScheduler.start({ maker: maker as never, getDb: () => client.drizzle });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const engine = hostScheduler.mcp.getScheduler();
  const createSchedule = async (configId: string, name: string, cron: string) => engine.create({
    name, prompt: 'run checks', kind: 'cron', cronExpr: cron, timezone: 'UTC',
    source: 'project', projectConfigId: configId, workingDir: projectDir,
    agentKind: 'codex', workspaceKind: 'project', useWorktree: false,
    notify: { desktop: false, feishu: false },
  } as never);

  const first = await createSchedule('first', 'first', '0 9 * * *');
  const inheritedFire = await engine.runNow(first.id);
  const inheritedRun = await waitForRun(engine as never, first.id, inheritedFire.runId);
  assert.equal(inheritedRun.status, 'success', inheritedRun.errorMsg);
  const inheritedTurn = dispatchedTurns.find(turn => turn.model === 'buddy-model' && turn.text.startsWith('run checks'));
  assert.ok(inheritedTurn,
    `the real Host input queue dispatched the inherited buddy model: ${JSON.stringify(dispatchedTurns)}`);

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ model: 'pinned-model', modelAgentKind: 'codex' as const, providerId: 'pinned-provider' }), undefined);
  const pinnedFire = await engine.runNow(first.id);
  const pinnedRun = await waitForRun(engine as never, first.id, pinnedFire.runId);
  assert.equal(pinnedRun.status, 'success', pinnedRun.errorMsg);
  const pinnedTurn = dispatchedTurns.find(turn => turn.model === 'pinned-model');
  assert.ok(pinnedTurn, 'the saved route was actually sent');
  assert.equal((await engine.get(first.id))?.model, 'pinned-model', 'the saved route is committed to the host row');

  const second = await createSchedule('second', 'second', '0 10 * * *');
  const [modelUpdate, timeSave] = await Promise.all([
    hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
      async () => ({ model: 'buddy-model', modelAgentKind: 'codex' as const, providerId: 'buddy-provider' }), undefined),
    hostScheduler.companionAutomationLoader().upsertSchedule(projectDir, {
      id: 'second', name: 'Second', prompt: 'run checks', cronExpr: '0 11 * * *',
    }),
  ]);
  assert.ok(modelUpdate);
  assert.ok(timeSave.updated > 0 || timeSave.inserted > 0);
  const concurrentContent = JSON.parse(await fs.readFile(automationsPath, 'utf8')) as {
    schedules: Array<{ id: string; model?: string; cronExpr?: string }>;
  };
  assert.equal(concurrentContent.schedules.find(schedule => schedule.id === 'first')?.model, 'buddy-model',
    'the model write for first survived');
  assert.equal(concurrentContent.schedules.find(schedule => schedule.id === 'second')?.cronExpr, '0 11 * * *',
    'the time write for second survived');
  assert.equal((await engine.get(first.id))?.model, 'buddy-model', 'the first host row kept its model');
  assert.equal((await engine.get(second.id))?.cronExpr, '0 11 * * *', 'the second host row kept its time');

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ providerId: 'pinned-provider' }), undefined);
  await hostScheduler.companionAutomationLoader().loadProjectSchedules(projectDir);
  const providerContent = JSON.parse(await fs.readFile(automationsPath, 'utf8')) as {
    schedules: Array<{ id: string; model?: string; providerId?: string }>;
  };
  const providerConfig = providerContent.schedules.find(schedule => schedule.id === 'first');
  assert.equal(providerConfig?.model, 'buddy-model', 'source-only update retained the model in the project file');
  assert.equal(providerConfig?.providerId, 'pinned-provider', 'source-only update reached the project file');
  assert.equal((await engine.get(first.id))?.model, 'buddy-model', 'source-only reconcile retained the host model');
  assert.equal((await engine.get(first.id))?.providerId, 'pinned-provider', 'source-only reconcile reached the host row');

  const cancelledConfig = JSON.parse(await fs.readFile(automationsPath, 'utf8')) as {
    schedules: Array<Record<string, unknown>>;
  };
  cancelledConfig.schedules.push({ id: 'cancelled', name: 'Cancelled', prompt: 'run checks', cronExpr: '0 13 * * *', followTeammateModel: true });
  await fs.writeFile(automationsPath, JSON.stringify(cancelledConfig, null, 2) + '\n');
  const cancelled = await createSchedule('cancelled', 'cancelled', '0 13 * * *');
  await hostScheduler.companionAutomationLoader().loadProjectSchedules(projectDir);
  const lockStat = lstatSync(projectDir, { bigint: true });
  const lockKey = createHash('sha256').update(lockStat.dev + ':' + lockStat.ino).digest('hex');
  const lockPath = path.join(ownerScopedUserDataPath(), 'project-operation-locks', lockKey + '.lock');
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let entered!: () => void;
  let release!: () => void;
  let holderReleased = false;
  const heldGate = new Promise<void>(resolve => { entered = resolve; });
  const releaseGate = new Promise<void>(resolve => { release = resolve; });
  const holder = withCrossProcessLock(lockPath, { label: 'test-project-operation-cancel' }, async status => {
    if (!status.held) throw new Error('lock busy: ' + JSON.stringify(status));
    entered();
    await releaseGate;
  });
  t.after(async () => {
    if (!holderReleased) {
      holderReleased = true;
      release();
    }
    await holder;
  });
  await heldGate;
  watchRouteWait = true;
  const cancelledFirePromise = engine.runNow(cancelled.id);
  await routeWait;
  watchRouteWait = false;
  await assertPending(cancelledFirePromise, 'the run entered the project operation lock wait');
  const preWriteSnapshot = {
    file: await fs.readFile(automationsPath, 'utf8'),
    hostRow: structuredClone(await engine.get(first.id)),
    dispatchedCount: dispatchedTurns.length,
  };
  const preWriteFileSha256 = createHash('sha256').update(preWriteSnapshot.file).digest('hex');
  const fileBeforeWrite = preWriteSnapshot.file;
  const hostRowBeforeWrite = preWriteSnapshot.hostRow;
  const dispatchedCountBeforeWrite = preWriteSnapshot.dispatchedCount;
  assert.ok(hostRowBeforeWrite);
  assert.equal(hostRowBeforeWrite.effort, undefined, 'the waiting writer has a distinct Host row value to commit');
  const firstConfigBeforeWrite = (JSON.parse(fileBeforeWrite) as { schedules: Array<{ id: string; effort?: string }> })
    .schedules.find(schedule => schedule.id === 'first');
  assert.equal(firstConfigBeforeWrite?.effort, undefined, 'the waiting writer has a distinct file value to commit');
  writeWaitExpected = true;
  const waitingWrite = hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ effort: 'high' }), undefined);
  await writeWait;
  writeWaitExpected = false;
  await assertPending(waitingWrite, 'the Host MCP writer waits behind the held project lock');
  const pauseStartedAt = Date.now();
  const pausePromise = engine.pause(cancelled.id);
  let cancellationWaitError: unknown;
  let heldSnapshotAfterCancel: { fileSha256: string; hostEffort: string | null; dispatchedCount: number } | undefined;
  try {
    await completeBefore(pausePromise, 2_500, 'pause waited for the natural project lock timeout');
    assert.equal(holderReleased, false, 'cancellation completed while the lock holder was still active');
    await completeBefore(cancelledFirePromise, 250, 'cancelled run did not exit before holder release');
    assert.equal(holderReleased, false, 'runNow exited before releasing the held project lock');
    const fileAfterCancel = await fs.readFile(automationsPath, 'utf8');
    const hostRowAfterCancel = await engine.get(first.id);
    assert.ok(hostRowAfterCancel);
    heldSnapshotAfterCancel = { fileSha256: createHash('sha256').update(fileAfterCancel).digest('hex'),
      hostEffort: hostRowAfterCancel.effort ?? null, dispatchedCount: dispatchedTurns.length };
    assert.equal(fileAfterCancel, fileBeforeWrite,
      'the project file did not change before lock release');
    assert.deepEqual(hostRowAfterCancel, hostRowBeforeWrite,
      'the Host row did not change before lock release');
    assert.equal(dispatchedTurns.length, dispatchedCountBeforeWrite,
      'the cancelled run did not dispatch before lock release');
  } catch (error) {
    cancellationWaitError = error;
  } finally {
    holderReleased = true;
    release();
    await holder;
  }
  await waitingWrite;
  const cancelledFire = await completeBefore(cancelledFirePromise, 10_000, 'cancelled run remained pending after lock release');
  await pausePromise;
  if (cancellationWaitError) throw cancellationWaitError;
  const cancellationElapsedMs = Date.now() - pauseStartedAt;
  assert.ok(cancellationElapsedMs < 3_000, 'cancellation beat the lock wait deadline');
  await hostScheduler.companionAutomationLoader().loadProjectSchedules(projectDir);
  const effortContent = JSON.parse(await fs.readFile(automationsPath, 'utf8')) as {
    schedules: Array<{ id: string; effort?: string }>;
  };
  assert.equal(effortContent.schedules.find(schedule => schedule.id === 'first')?.effort, 'high',
    'effort-only update wrote the project file after lock release');
  assert.equal((await engine.get(first.id))?.effort, 'high', 'effort-only reconcile updated the host row');
  const cancelledRun = await waitForRun(engine as never, cancelled.id, cancelledFire.runId);
  assert.notEqual(cancelledRun.status, 'success', 'paused run did not dispatch successfully');
  assert.equal(dispatchedTurns.length, dispatchedCountBeforeWrite,
    'the cancelled run did not dispatch after lock release');

  const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-other-dir-'));
  t.after(async () => {
    await fs.rm(otherDir, { recursive: true, force: true });
  });
  await assert.rejects(
    hostScheduler.companionAutomationLoader().upsertSchedule(otherDir, {
      id: 'other', name: 'Other', prompt: 'run checks', cronExpr: '0 14 * * *',
    }),
    (error: unknown) => String(error).includes('Project resource unavailable'),
    'unregistered non-buddy directories stay refused',
  );

  await hostScheduler.companionAutomationLoader().removeSchedule(projectDir, 'second');
  assert.ok((await engine.list()).every(row => row.id !== second.id), 'unregistered buddy removal works');
  t.diagnostic(JSON.stringify({
    ordinaryProjectGrantCount,
    directoryControls: { gitDirectoryError, importDestinationError, importedWorkingDirAfterRefusal: importSource },
    inheritedRun: { runId: inheritedFire.runId, status: inheritedRun.status, sentModel: inheritedTurn.model },
    pinnedRun: { runId: pinnedFire.runId, status: pinnedRun.status, sentModel: pinnedTurn.model },
    concurrentWrites: {
      first: { configId: 'first', model: concurrentContent.schedules.find(schedule => schedule.id === 'first')?.model },
      second: { configId: 'second', cronExpr: concurrentContent.schedules.find(schedule => schedule.id === 'second')?.cronExpr },
    },
    effortRoute: { file: effortContent.schedules.find(schedule => schedule.id === 'first')?.effort, host: (await engine.get(first.id))?.effort },
    sourceRoute: { file: providerConfig?.providerId, host: (await engine.get(first.id))?.providerId },
    preWriteSnapshot: { fileSha256: preWriteFileSha256, hostEffort: hostRowBeforeWrite.effort ?? null,
      dispatchedCount: preWriteSnapshot.dispatchedCount },
    heldSnapshotAfterCancel,
    cancelledRun: { status: cancelledRun.status, cancellationElapsedMs, lockReleasedBeforeCancellation: false,
      fileHostDispatchStableUntilCancellation: true, noDispatchAfterRelease: dispatchedTurns.length === dispatchedCountBeforeWrite },
  }));
});
