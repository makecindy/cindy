import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { recordProjectRoot } from '../../../desktop/src/main/projectDirectoryStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { configureHostOwner } from './claude-auth.mjs';
import { admitHostProfile } from './handover-admission.js';
import { createHostScheduler } from './scheduler.ts';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';
import { createWave4RuntimeOwners } from './wave4/runtimeOwners.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { batchThreeSources } from '../assembly/wiring/services.js';

const OWNER = 'owner-project-operation';



const catalogModel = (id: string) => ({ id, mode: 'chat', efforts: ['low', 'medium', 'high'], supportsFastMode: false });
const catalogProviders = [
  { id: 'pinned-provider', name: 'Pinned', connected: true, source: 'user', agents: ['codex'], routing: { codex: {} as never },
    models: { codex: [catalogModel('pinned-model')] } },
  { id: 'buddy-provider', name: 'Buddy', connected: true, source: 'user', agents: ['codex'], routing: { codex: {} as never },
    models: { codex: [catalogModel('buddy-model'), catalogModel('pinned-model')] } },
] as never;

async function waitForDispatch(models: string[], count: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (models.length < count) {
    if (Date.now() > deadline) throw new Error('dispatch did not happen');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function waitForRun(engine: { listRuns: (scheduleId: string) => Promise<Array<{ id: string; status?: string }>> }, scheduleId: string, runId: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const run = (await engine.listRuns(scheduleId)).find(entry => entry.id === runId);
    if (run && run.status !== 'pending' && run.status !== 'running') return run;
    if (Date.now() > deadline) throw new Error('run did not settle: ' + scheduleId);
    await new Promise(resolve => setTimeout(resolve, 250));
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
  const projectIdentity = await captureProjectRoot(projectDir);
  await recordProjectRoot(projectIdentity, () => {});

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

  const dispatchedModels: string[] = [];
  const createdSessions = new Map<string, { id: string; model?: string; workDir?: string }>();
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
      dispatchedModels.push(String(opts.model));
      setSessionProvider(opts.id ?? '', String(opts.providerId ?? ''));
      opened.db.prepare(
        "INSERT INTO sessions (id, title, agent_kind, model, provider_id, working_dir, workspace_kind, status, source, permission_mode, plan_mode_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(opts.id, '[Schedule]', 'codex', opts.model, opts.providerId ?? null, opts.workingDir, 'project', 'active', 'scheduler', 'ask', 0, Date.now(), Date.now());
      const session = {
        id: opts.id ?? '',
        agentKind: 'codex',
        model: opts.model,
        providerId: opts.providerId ?? null,
        workDir: opts.workingDir,
        remoteHostId: null,
        isTurnRunning: () => false,
        onEvent: () => () => {},
        abort: async () => {},
        close: async () => {},
        getStatus: () => 'idle',
        setEffort: async () => {},
        setFastMode: async () => {},
        setModel: async () => {},
        instanceId: 1,
        get stablePermissionModeState() {
          const row = opened.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(opts.id) as { permission_mode?: string } | undefined;
          return { mode: row?.permission_mode ?? 'ask' };
        },
        get stablePlanModeState() {
          const row = opened.db.prepare('SELECT plan_mode_enabled FROM sessions WHERE id = ?').get(opts.id) as { plan_mode_enabled?: number } | undefined;
          return { enabled: row?.plan_mode_enabled === 1 };
        },
      } as never;
      createdSessions.set(opts.id ?? '', session as never);
      return session;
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
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      isPromptTracked: () => false,
      removeQueuedPrompt: () => {},
      enqueuePrompt: async (req) => {
        await req.onAccepted?.();
        return { clientId: 'queued-1' };
      },
    }),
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
    wireSessionToIpc: () => {},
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
    projectMutation: <T>(directory: string, mutation: () => Promise<T>): Promise<T> =>
      owners.runProjectMutation(directory, mutation),
  });

  const maker = {
    getSession: (id: string) => createdSessions.get(id) as never,
    getSessionMeta: async () => ({ workDir: projectDir, agentKind: 'codex', model: 'buddy-model' }),
    isSessionAlive: () => false,
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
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

  const lockStat = lstatSync(projectDir, { bigint: true });
  const lockKey = createHash('sha256').update(lockStat.dev + ':' + lockStat.ino).digest('hex');
  const lockPath = path.join(ownerScopedUserDataPath(), 'project-operation-locks', lockKey + '.lock');
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let entered!: () => void;
  let release!: () => void;
  const heldGate = new Promise<void>((resolve) => { entered = resolve; });
  const releaseGate = new Promise<void>((resolve) => { release = resolve; });
  const holder = withCrossProcessLock(lockPath, { label: 'test-project-operation-hold' }, async status => {
    if (!status.held) throw new Error('lock busy: ' + JSON.stringify(status));
    entered();
    await releaseGate;
  });
  await heldGate;
  const followFirePromise = engine.runNow(first.id);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.ok(dispatchedModels.length === 0, 'readback waits on the held project lock');
  release();
  await followFirePromise.catch(() => undefined);
  assert.deepEqual(dispatchedModels, ['buddy-model'], 'a follow buddy run dispatches the inherited buddy route');
  await holder;

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ modelGroup: 'daily' }), undefined);
  const groupContent = await fs.readFile(automationsPath, 'utf8');
  assert.ok(groupContent.includes('"modelGroup": "daily"'), 'group written through the real Host lock');
  const groupRow = await engine.get(first.id);
  assert.ok(groupRow?.modelGroup === 'daily', 'group visible in the host row');

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ model: 'pinned-model', modelAgentKind: 'codex' as const, providerId: 'pinned-provider' }), undefined);
  await engine.runNow(first.id).catch(() => undefined);
  assert.deepEqual(dispatchedModels, ['buddy-model', 'pinned-model'], 'the read re-resolves the saved explicit route');
  assert.equal((await engine.get(first.id))?.model, 'pinned-model', 'the saved route is committed to the host row');

  const second = await createSchedule('second', 'second', '0 10 * * *');
  const [modelUpdate, timeSave] = await Promise.all([
    hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
      async () => ({ effort: 'high' }), undefined),
    hostScheduler.companionAutomationLoader().upsertSchedule(projectDir, {
      id: 'second', name: 'Second', prompt: 'run checks', cronExpr: '0 11 * * *',
    }),
  ]);
  assert.ok(modelUpdate);
  assert.ok(timeSave.updated > 0 || timeSave.inserted > 0);
  const concurrentContent = await fs.readFile(automationsPath, 'utf8');
  assert.ok(concurrentContent.includes('"model": "pinned-model"'), 'model update survived');
  assert.ok(concurrentContent.includes('"cronExpr": "0 11 * * *"'), 'time save survived');

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ effort: 'high' }), undefined);
  const effortContent = await fs.readFile(automationsPath, 'utf8');
  assert.ok(effortContent.includes('"effort": "high"'), 'effort-only update written to the project file');
  assert.equal((await engine.get(first.id))?.effort, 'high', 'effort-only update kept in the host row');

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, first.id,
    async () => ({ providerId: 'buddy-provider' }), undefined);
  const providerContent = await fs.readFile(automationsPath, 'utf8');
  assert.ok(providerContent.includes('"providerId": "buddy-provider"'), 'source-only update written to the project file');

  const cancelled = await createSchedule('cancelled', 'cancelled', '0 13 * * *');
  const parsed = JSON.parse(await fs.readFile(automationsPath, 'utf8'));
  parsed.schedules.push({ id: 'cancelled', name: 'Cancelled', prompt: 'run checks', cronExpr: '0 13 * * *', followTeammateModel: true });
  await fs.writeFile(automationsPath, JSON.stringify(parsed, null, 2) + '\n');
  let cancelEntered!: () => void;
  let cancelRelease!: () => void;
  const cancelHeld = new Promise<void>((resolve) => { cancelEntered = resolve; });
  const cancelGate = new Promise<void>((resolve) => { cancelRelease = resolve; });
  const cancelHolder = withCrossProcessLock(lockPath, { label: 'test-project-operation-cancel' }, async status => {
    if (!status.held) throw new Error('lock busy');
    cancelEntered();
    await cancelGate;
  });
  await cancelHeld;
  const cancelledFirePromise = engine.runNow(cancelled.id);
  await new Promise(resolve => setTimeout(resolve, 600));
  const pausePromise = engine.pause(cancelled.id);
  const pauseOutcome = await Promise.race([
    pausePromise.then(() => 'resolved'),
    new Promise(resolve => setTimeout(() => resolve('stalled'), 8000)),
  ]);
  cancelRelease();
  await cancelHolder;
  await cancelledFirePromise.catch(() => undefined);
  assert.equal(pauseOutcome, 'resolved', 'cancellation exits the outer lock wait before the holder releases');
  await engine.delete(cancelled.id).catch(() => undefined);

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
  assert.ok((await engine.list()).every(row => row.projectConfigId !== 'second'), 'unregistered buddy removal works');

  assert.equal((await engine.get(first.id))?.providerId, 'buddy-provider', 'source-only update kept in the host row');


});
