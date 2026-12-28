import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL } from '@cindy/device-link';
import { Maker } from '@cindy/maker-core';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { buildRegistry, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';
import { acquireHostAdmission } from '../../../../packages/maker-core/src/handover-gate.js';
import {
  getActiveAppSession,
  LOCAL_DATA_OWNER_ID,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { recordGhostPickedDir } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { readPluginTaskConfig, writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import { bindOrcaTeamStoreOutput } from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { compactSessionToolResults } from '../../../desktop/src/main/localDb/toolResultCompactionCore.js';
import { readWorkerAutoReviewHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { restoreDelegatedAutoReviewIntent } from '../../../desktop/src/main/maker-ipc/autoReviewUserIntent.js';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { ORCA_AUTO_BRIDGE_FAILURE_HEADER } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { admitRetiredPluginWriter } from '../agent/m7/pluginTaskRetirementCore.js';
import { createHostOrca, type HostOrca } from '../agent/orca.js';
import { bindPluginTaskCreation } from '../assembly/plugin-task-creation.js';
import { createHostAttachments } from '../attachments.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostMessageStore } from '../message-store.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { waitUntil } from '../test-support/plugin-target-queue-fixture.js';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import { createPluginTaskOrigins, dispatchPluginTaskOrigin } from './pluginTaskOriginCore.js';

const PLUGIN_A = 'eval-lab';
const PLUGIN_B = 'other-plugin';
const ROUTE = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false } as const;

type Result =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: { code: string; message: string; retryable?: boolean } };

function makeCatalog() {
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id, name: id, contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', ...extra,
  });
  const provider: Provider = {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never,
      codex: { wireProtocol: 'openai-responses', authStrategy: 'api_key' } as never,
    },
    models: {
      'claude-code': [model('claude-sonnet-4-6', { supportsFastMode: true })],
      codex: [model('gpt-5.4')],
    },
  };
  const data = { providers: [provider] } as Catalog;
  return {
    data,
    views: buildRegistry(data, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} }),
  };
}

function makeGhost(id: string, revision = `rev-${id}`, enabled = true): InstalledGhost {
  return {
    enabled,
    manifest: { id, name: id === PLUGIN_A ? 'Eval Lab' : id, agent: { tasks: true, hiddenTasks: true } },
    approval: { state: 'approved', revision },
    taskCapabilityApproved: true,
  } as unknown as InstalledGhost;
}

interface ConfirmPush {
  requestId: string;
  ghostId: string;
  ghostName: string;
  title?: string;
  body: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

async function setupFixture(
  t: TestContext,
  opts: {
    wireTeam?: boolean;
    wireMainWindowConfirm?: boolean;
    startConfirmationsNull?: boolean;
    attachMainWindow?: boolean;
    confirmTimeoutMs?: number;
    turns?: boolean;
  } = {},
) {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-team-')));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));

  const prevDataDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = profile;
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, mode: 'local', ownerId: LOCAL_DATA_OWNER_ID });
  const ownerDir = ownerScopedUserDataPath();
  assert.equal(ownerDir, ownerScopedPath(profile, LOCAL_DATA_OWNER_ID));
  await fs.mkdir(ownerDir, { recursive: true });
  cleanup.after(() => {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    if (prevDataDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevDataDir;
  });

  const previousCatalog = getActiveCatalog();
  const cat = makeCatalog();
  setActiveCatalog(cat.data);
  setSessionOpeningModelAdmission(async body => body);
  cleanup.after(() => {
    setActiveCatalog(previousCatalog);
    setSessionOpeningModelAdmission(null as never);
  });

  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });

  const dbPath = path.join(ownerDir, 'tasks.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, LOCAL_DATA_OWNER_ID);
  cleanup.after(() => {
    clearCurrentDbClient(client);
    db.close();
  });

  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  assert.ok(occupancy.admission);
  cleanup.after(() => occupancy.release());

  if (opts.wireMainWindowConfirm !== false) {
    const proofDb = new DatabaseSync(path.join(profile, 'handover-proof.sqlite'));
    cleanup.after(() => proofDb.close());
    proofDb.exec(`
      CREATE TABLE transport_close (id TEXT, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER);
      CREATE TABLE plugin_task_retirement (id TEXT, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER);
      INSERT INTO transport_close VALUES ('r1', 'b1', 's1', 'i1', '${LOCAL_DATA_OWNER_ID}', 1);
      INSERT INTO plugin_task_retirement VALUES ('r1', 'b1', 's1', 'i1', '${LOCAL_DATA_OWNER_ID}', 1);
    `);
    admitRetiredPluginWriter(occupancy.admission, proofDb, LOCAL_DATA_OWNER_ID, occupancy.admission.assertCurrent);
  }

  const activeSession = getActiveAppSession();
  const state = {
    owner: { dataOwnerId: activeSession.dataOwnerId, ownerGeneration: activeSession.generation } as HostIpcOwnerStamp,
    held: false,
    holdGeneration: 0,
    maintenanceEpoch: 0,
    onTeamEvent: undefined as (() => void) | undefined,
    remoteArchives: [] as unknown[],
    canWrite: true,
    canRecover: true,
    live: true,
    confirmationsReady: !opts.startConfirmationsNull,
    ghosts: new Map<string, InstalledGhost>([
      [PLUGIN_A, makeGhost(PLUGIN_A)],
      [PLUGIN_B, makeGhost(PLUGIN_B)],
    ]),
  };

  const storage = new OwnerSessionStorage({ db: () => client });
  const turns = opts.turns ? createFakeMaker() : null;
  if (turns) {
    const createSession = turns.createSession;
    Object.assign(turns, {
      getSessionMeta: (id: string) => storage.get(id),
      createSession: async (input: Parameters<typeof createSession>[0]) =>
        Object.assign(await createSession(input), { getTurnControlSnapshot: () => ({ pendingInteractionCount: 0 }) }),
    });
  }
  const maker = turns ? turns as unknown as Maker : new Maker({
    storage,
    logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
    agents: {
      'claude-code': {
        async dispose() {},
        capabilities: { availableModels: cat.views[0]!.models['claude-code']! },
        async startSession() {
          const stop = Promise.withResolvers<void>();
          return { id: '<pending>', setInteractionResolver() {}, async *events() { await stop.promise; }, async close() { stop.resolve(); } };
        },
      },
      codex: {
        async dispose() {},
        capabilities: { availableModels: cat.views[0]!.models.codex! },
        async startSession() {
          const stop = Promise.withResolvers<void>();
          return { id: '<pending>', setInteractionResolver() {}, async *events() { await stop.promise; }, async close() { stop.resolve(); } };
        },
      },
    },
  } as never);

  const events = createEventHub();
  const published: unknown[] = [];
  events.subscribe((event: unknown) => { published.push(event); });

  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: events,
    sessionControlAdmission: { profile, current: () => occupancy.admission },
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    getPersistedClientIds: getPersistedInputClientIds,
    readOwnerStamp: () => state.owner,
    readSession: async (id: string) => storage.get(id),
    ...(turns ? {
      createAttachments: ({ assertCurrent }: { assertCurrent(): void }) =>
        createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent }),
      getOrca: () => orca,
      async admitLocalRoute() {},
      statDirectory: (dir: string) => fs.stat(dir),
      readSession: createHostSessionReader(() => false),
      persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    } : {}),
    sent() {},
  });
  cleanup.after(() => queue.dispose().catch(() => undefined));

  const confirmations = createHostConfirmations({
    current: () => state.live,
    onRegistered() {},
  });
  cleanup.after(() => confirmations.close());

  const confirmPushes: ConfirmPush[] = [];
  const confirmDismissed: string[] = [];
  const waitForConfirmPush = (pending?: Promise<Result>) => {
    const pushPromise = new Promise<ConfirmPush>(resolve => {
      const existing = confirmPushes.shift();
      if (existing) {
        resolve(existing);
        return;
      }
      pushWaiters.push(resolve);
    });
    if (!pending) return pushPromise;
    return Promise.race([
      pushPromise,
      pending.then(result => {
        throw new Error(`Expected confirm push before request settled: ${JSON.stringify(result)}`);
      }),
    ]);
  };
  const pushWaiters: Array<(push: ConfirmPush) => void> = [];

  let activeWindowHandle: {
    resolve(requestId: string, confirmed: boolean): boolean;
    retire(): void;
  } | null = null;

  function attachMainWindow(ownerStamp = state.owner) {
    const conn = confirmations.connect('local-window', () => true);
    const send = Object.assign(
      (event: { type: 'plugin_push'; channel: string; payload: unknown }) => {
        if (event.channel === 'ghosts:confirm-request') {
          const push = event.payload as ConfirmPush;
          const waiter = pushWaiters.shift();
          if (waiter) waiter(push);
          else confirmPushes.push(push);
          return true;
        }
        if (event.channel === 'ghosts:confirm-dismissed') {
          confirmDismissed.push((event.payload as { requestId: string }).requestId);
          return true;
        }
        return true;
      },
      {
        bindWindow: () => ({ windowRole: 'main' as const, connectionGeneration: 1 }),
      },
    );
    const doc = conn.registerDocument('main-doc-1', ownerStamp, send);
    assert.ok(doc);
    const ctx: HostIpcHandlerContext = {
      caller: 'local',
      callerDocument: 'main-doc-1',
      owner: ownerStamp,
      signal: new AbortController().signal,
      assertCallerAuthorized() {},
    } as HostIpcHandlerContext;
    assert.equal(doc.bindAuthenticatedRequest(ctx), true);
    activeWindowHandle = {
      resolve: (requestId, confirmed) => doc.resolve('confirm', requestId, confirmed),
      retire: () => { doc.retire(); conn(); },
    };
    return activeWindowHandle;
  }

  if (opts.attachMainWindow !== false && opts.wireMainWindowConfirm !== false) {
    attachMainWindow();
  }
  cleanup.after(() => { activeWindowHandle?.retire(); });

  const makeOrca = (): HostOrca => {
    const orca = createHostOrca({
      captureNewWork: () => {
        const epoch = state.maintenanceEpoch;
        return () => { if (epoch !== state.maintenanceEpoch) throw new Error('Host maintenance started'); };
      },
      profileDir: profile,
      ownerDir,
      current: () => state.live,
      getMaker: () => maker,
      input: Object.assign(Object.create(queue), {
        profileHoldGeneration: () => state.holdGeneration,
        isHeldForDesktop: () => state.held,
        profileRouteStartupSignal: () => undefined,
        startPorts: () => ({ buildCreateOptsWithStderr: (o: unknown) => o, bindSession() {} }),
        closeRuntime: (id: string) => maker.closeSession(id),
        send: async () => ({ kind: 'session-dispatch', dispatched: true }),
      }),
      selection: {
        admitLocalRoute: async () => {},
        assertReviewSettingsUnlocked: async () => {},
        pendingSwitches: new Map() as never,
      },
      modelGroups: {} as never,
      assertProviderExecutionSupported() {},
      readProviderViews: async () => cat.views,
      readClaudeApiKey: () => null,
      warmPluginEnginePoolAccounts: async () => {},
      admitPluginEngine: async () => ({ model: 'm', effort: 'medium', fastMode: false, permissionMode: 'auto' }),
      selfDeviceId: () => 'local',
      async remoteInvoke(_deviceId: string, channel: string, args: unknown[]) {
        assert.equal(channel, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL);
        state.remoteArchives.push(args[0]);
        return { ok: true, result: { runtimeClosed: true } };
      },
      listDevices: async () => ({ devices: [] }),
      hasConfirmationChannel: () => true,
      t: (key: string) => key,
      publish() { state.onTeamEvent?.(); },
    });
    return orca;
  };

  let orca: HostOrca | null = opts.wireTeam !== false ? makeOrca() : null;
  if (orca) await orca.initialize();
  cleanup.after(async () => { await orca?.close(); });

  const origins = createPluginTaskOrigins();
  origins.reset(true);

  let execution: HostPluginTaskExecutionPorts | undefined;
  let queries = buildQueries();

  function buildQueries() {
    return createHostPluginPipeQueries({
      taskOrigins: origins,
      canRecover: () => state.canRecover && !state.held,
      ownerId: LOCAL_DATA_OWNER_ID,
      execution: () => execution,
      modelRouteSources: () => ({ localViews: async () => cat.views, localAgents: () => ['claude-code', 'codex'] as const }),
      ownerRoot: () => ownerDir,
      getGhost: id => state.ghosts.get(id) ?? null,
      availableGhosts: () => [...state.ghosts.values()],
      getSession: id => maker.getSession(id) ?? undefined,
      setSessionHidden: async () => false,
      sendToPlugin: () => false,
      hostRequests: { media: () => null, machineStatus: async () => { throw new Error('unused'); }, warn() {} },
    });
  }

  function bindRuntime(targetQueries = queries, targetOrca = orca) {
    const runtime = {
      profileDir: profile,
      getGhostReadOnly: (id: string) => state.ghosts.get(id) ?? null,
      bindTaskExecutionPorts(next: HostPluginTaskExecutionPorts) {
        execution = next;
        targetQueries.bindTaskQueue(next);
      },
    };
    const targetedConfirmations = opts.wireMainWindowConfirm !== false
      ? confirmations
      : {
          confirmDocument: confirmations.confirmDocument,
          installDocument: confirmations.installDocument,
          installDocumentOutcome: confirmations.installDocumentOutcome,
          captureDocument: confirmations.captureDocument,
          sendPromptToDocument: confirmations.sendPromptToDocument,
          documentConnectionId: confirmations.documentConnectionId,
          documentWindowRole: confirmations.documentWindowRole,
          selectPromptDocument: confirmations.selectPromptDocument,
          sendToDocument: confirmations.sendToDocument,
          sendPluginUiToDocument: confirmations.sendPluginUiToDocument,
          acceptsPluginUi: confirmations.acceptsPluginUi,
          assertEndorsed: confirmations.assertEndorsed,
        };
    const servicesObj = {
      profileDir: profile,
      admission: occupancy.admission,
      agentGraph: { agents: ['claude-code', 'codex'], maker } as never,
      get targetedConfirmations() {
        return state.confirmationsReady ? (targetedConfirmations as never) : (null as never);
      },
      eventHub: events,
      confirmTimeoutMs: opts.confirmTimeoutMs,
      inputQueue: queue,
      taskWriteAdmission: {
        readOwnerStamp: () => state.owner,
        isOwnerBoundaryPending: () => false,
        profileHoldGeneration: () => state.holdGeneration,
        assertWritable() {
          if (state.held) throw new Error('held');
        },
      },
    };
    bindPluginTaskCreation(servicesObj, {
      current: () => state.live,
      plugins: () => runtime,
      sessionCreated() {},
      ...(opts.wireTeam !== false ? { members: { getOrca: () => targetOrca } } : {}),
    });
  }

  bindRuntime();
  cleanup.after(() => { queries.close(); });

  const call = (pluginId: string, payload: Record<string, unknown>, targetQueries = queries) =>
    targetQueries.handleTasksRequest(pluginId, { type: 'tasks-request', ...payload }, {
      isLive: () => state.live,
      canWrite: () => state.canWrite && !state.held,
      isDbOwnerCurrent: () => getCurrentDbClientSnapshot()?.userId === LOCAL_DATA_OWNER_ID,
      isBoundaryPending: () => false,
    }) as Promise<Result>;

  const restartHost = async () => {
    queries.close();
    await orca?.close();
    orca = makeOrca();
    await orca.initialize();
    queries = buildQueries();
    bindRuntime(queries, orca);
  };

  return {
    root, profile, ownerDir, db, client, maker, turns, queue, state, published, origins, confirmPushes,
    call, waitForConfirmPush, confirmDismissed, attachMainWindow,
    getWindow: () => activeWindowHandle,
    getQueries: () => queries,
    getExecution: () => execution,
    getOrca: () => orca,
    restartHost,
  };
}

test('G2 capability flags stay false when ports are unwired and turn true only when wired and writable', async (t) => {
  const unwired = await setupFixture(t, { wireTeam: false, wireMainWindowConfirm: false });
  const capsOff = await unwired.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(capsOff.ok, true);
  if (!capsOff.ok) return;
  assert.equal(capsOff.data.teamWorkerPermissions, false);
  assert.equal(capsOff.data.teamArchivedWorkers, false);
  assert.equal(capsOff.data.fullAccessWriteRequest, false);
  assert.equal(capsOff.data.imProjects, false);
  assert.equal(capsOff.data.runPreview, false);
  assert.equal(capsOff.data.pluginDefaultModel, false);
  const opsOff = capsOff.data.operations as string[];
  assert.equal(opsOff.includes('startTeam'), false);
  assert.equal(opsOff.includes('getTeam'), false);
  assert.equal(opsOff.includes('setTeamPlan'), false);
  assert.equal(opsOff.includes('releaseWorker'), false);

  const refusedStart = await unwired.call(PLUGIN_A, { kind: 'startTeam', taskId: 'missing' });
  assert.equal(refusedStart.ok, false);
  if (!refusedStart.ok) assert.equal(refusedStart.error.code, 'UNSUPPORTED_CAPABILITY');

  const wired = await setupFixture(t, { wireTeam: true, wireMainWindowConfirm: true });
  const capsOn = await wired.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(capsOn.ok, true);
  if (!capsOn.ok) return;
  assert.equal(capsOn.data.teamWorkerPermissions, true, JSON.stringify(capsOn.data));
  assert.equal(capsOn.data.teamArchivedWorkers, true);
  assert.equal(capsOn.data.fullAccessWriteRequest, true);
  assert.equal(capsOn.data.imProjects, false);
  assert.equal(capsOn.data.runPreview, false);
  assert.equal(capsOn.data.pluginDefaultModel, false);
  const opsOn = capsOn.data.operations as string[];
  for (const op of ['getRun', 'create', 'requestWriteAccess', 'startTeam', 'setTeamPlan', 'getTeam', 'releaseWorker']) {
    assert.equal(opsOn.includes(op), true, `expected operations to include ${op}`);
  }

  wired.state.canWrite = false;
  const capsRo = await wired.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(capsRo.ok, true);
  if (!capsRo.ok) return;
  assert.equal(capsRo.data.teamWorkerPermissions, false);
  assert.equal(capsRo.data.fullAccessWriteRequest, false);
  assert.equal(capsRo.data.teamArchivedWorkers, true);
});

test('G2 eval-lab end-to-end flow: capabilities -> create(hidden) -> requestWriteAccess(bypassPermissions) -> startTeam -> setTeamPlan -> getTeam -> releaseWorker', async (t) => {
  const f = await setupFixture(t);
  const workerDir = path.join(f.root, 'eval-workspace');
  await fs.mkdir(workerDir, { recursive: true });
  recordGhostPickedDir(PLUGIN_A, workerDir);

  const caps = await f.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(caps.ok, true);
  if (!caps.ok) return;
  assert.equal((caps.data.operations as string[]).includes('getRun'), true);
  assert.equal(caps.data.teamWorkerPermissions, true, JSON.stringify(caps.data));
  assert.equal(caps.data.teamArchivedWorkers, true);
  assert.equal(caps.data.fullAccessWriteRequest, true);
  assert.equal(caps.data.hiddenTasks, true);
  assert.equal(caps.data.createPermissionMode, true);

  const created = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'eval-job-1:coordinator',
    title: '评测主任务 · 1 份作答',
    route: ROUTE,
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const taskId = created.data.taskId as string;
  assert.equal(created.data.hidden, true);
  assert.equal(created.data.permissionMode, 'ask');

  const preAuthStart = await f.call(PLUGIN_A, {
    kind: 'startTeam',
    taskId,
    workerPermissionMode: 'bypassPermissions',
  });
  assert.equal(preAuthStart.ok, false);
  if (!preAuthStart.ok) assert.equal(preAuthStart.error.code, 'PERMISSION_DENIED');

  const grantPromise = f.call(PLUGIN_A, {
    kind: 'requestWriteAccess',
    taskId,
    mode: 'bypassPermissions',
  });
  const prompt = await f.waitForConfirmPush(grantPromise);
  assert.equal(prompt.ghostId, PLUGIN_A);
  assert.equal(prompt.danger, true);
  assert.equal(f.getWindow()!.resolve(prompt.requestId, true), true);
  const granted = await grantPromise;
  assert.equal(granted.ok, true);
  if (!granted.ok) return;
  assert.equal(granted.data.granted, true);
  assert.equal((granted.data.task as { permissionMode: string }).permissionMode, 'bypassPermissions');
  assert.equal(readPluginTaskConfig(PLUGIN_A, { allowMigrate: false }).permissionMode, 'bypassPermissions');

  const started = await f.call(PLUGIN_A, {
    kind: 'startTeam',
    taskId,
    workerPermissionMode: 'bypassPermissions',
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const teamId = started.data.teamId as string;
  assert.ok(teamId);
  assert.equal(started.data.workerPermissionMode, 'bypassPermissions');

  const plan = {
    concurrency: 2,
    task: 'Coordinate benchmark items',
    items: [{ label: 'run-1', workingDir: workerDir, route: ROUTE, task: 'Answer item 1' }],
  };
  const planned = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId, plan });
  assert.deepEqual(planned, { ok: true, data: { ok: true } });
  const plannedAgain = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId, plan });
  assert.deepEqual(plannedAgain, { ok: true, data: { ok: true } });
  const mutatedPlan = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId, plan: { ...plan, concurrency: 3 } });
  assert.equal(mutatedPlan.ok, false);
  if (!mutatedPlan.ok) assert.equal(mutatedPlan.error.code, 'IDEMPOTENCY_CONFLICT');

  const workerId = 'worker-eval-1';
  const workerSessionId = 'worker-session-eval-1';
  const startedAt = 10_000;
  const endedAt = 15_000;
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, model, effort, fast_mode, permission_mode, provider_id, source, status, orca_role, active_turn_started_at, last_turn_ended_at, total_token_usage, created_at, updated_at)
    VALUES (?, 'cc', 'Worker 1', ?, 'project', 'claude-sonnet-4-6', 'medium', 0, 'bypassPermissions', 'xd', 'orca', 'active', 'worker', ?, ?, 1234, ?, ?)
  `).run(workerSessionId, workerDir, startedAt, endedAt, startedAt, endedAt);
  f.db.prepare(`
    INSERT INTO orca_workers (id, team_id, session_id, role, label, status, created_at, updated_at)
    VALUES (?, ?, ?, 'developer', 'run-1', 'done', ?, ?)
  `).run(workerId, teamId, workerSessionId, startedAt, endedAt);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
    VALUES
      ('m-user-1', 'c-user-1', ?, 'user', 'Solve benchmark item 1', '{}', ?),
      ('m-asst-1', 'c-asst-1', ?, 'assistant', 'Final answer', '{"turnCompleted":true}', ?)
  `).run(workerSessionId, startedAt + 100, workerSessionId, endedAt - 100);

  const teamView = await f.call(PLUGIN_A, { kind: 'getTeam', taskId });
  assert.equal(teamView.ok, true);
  if (!teamView.ok) return;
  assert.equal(teamView.data.ok, true);
  assert.equal((teamView.data.workflow as { workflow_id: string }).workflow_id, teamId);
  assert.equal(teamView.data.worker_count, 1);
  assert.ok(teamView.data.capacity);
  assert.ok(teamView.data.coordinatorUsage);
  const workers = teamView.data.workers as Array<Record<string, unknown>>;
  assert.equal(workers.length, 1);
  assert.equal(workers[0]!.worker_id, workerId);
  assert.equal(workers[0]!.session_id, workerSessionId);
  assert.equal(workers[0]!.label, 'run-1');
  assert.equal(workers[0]!.status, 'done');
  assert.equal(workers[0]!.completedAt, endedAt);
  assert.equal(workers[0]!.permissionMode, 'bypassPermissions');
  assert.equal(workers[0]!.providerId, 'xd');
  assert.equal(workers[0]!.fastMode, false);
  assert.equal(workers[0]!.waitingForUser, false);
  assert.equal((workers[0]!.usage as { tokens: number }).tokens, 1234);

  const staleRelease = await f.call(PLUGIN_A, {
    kind: 'releaseWorker',
    taskId,
    workerId,
    completedAt: endedAt - 1,
  });
  assert.equal(staleRelease.ok, false);
  if (!staleRelease.ok) assert.equal(staleRelease.error.code, 'STALE_REVISION');

  const released = await f.call(PLUGIN_A, {
    kind: 'releaseWorker',
    taskId,
    workerId,
    completedAt: endedAt,
  });
  assert.deepEqual(released, { ok: true, data: { ok: true, workerId } });
  const releasedAgain = await f.call(PLUGIN_A, {
    kind: 'releaseWorker',
    taskId,
    workerId,
    completedAt: endedAt,
  });
  assert.deepEqual(releasedAgain, { ok: true, data: { ok: true, workerId } });

  const afterRelease = await f.call(PLUGIN_A, { kind: 'getTeam', taskId });
  assert.equal(afterRelease.ok, true);
  if (afterRelease.ok) {
    assert.equal(afterRelease.data.worker_count, 0);
    assert.equal((afterRelease.data.workers as unknown[]).length, 0);
  }
  const withArchived = await f.call(PLUGIN_A, { kind: 'getTeam', taskId, includeArchived: true });
  assert.equal(withArchived.ok, true);
  if (withArchived.ok) {
    const archivedWorkers = withArchived.data.workers as Array<Record<string, unknown>>;
    assert.equal(archivedWorkers.length, 1);
    assert.equal(archivedWorkers[0]!.worker_id, workerId);
    assert.equal(archivedWorkers[0]!.archived, true);
    assert.equal(archivedWorkers[0]!.completedAt, endedAt);
  }
});

test('G2 startTeam is idempotent across duplicate concurrent requests and Host restarts (never creates two teams)', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });

  const created = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'idem-team-coord',
    title: 'Idempotent Coordinator',
    route: ROUTE,
    permissionMode: 'auto',
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const taskId = created.data.taskId as string;

  const [first, second] = await Promise.all([
    f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'auto' }),
    f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'auto' }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(first.data.teamId, second.data.teamId);

  await f.restartHost();
  const afterRestart = await f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'auto' });
  assert.equal(afterRestart.ok, true);
  if (!afterRestart.ok) return;
  assert.equal(afterRestart.data.teamId, first.data.teamId);
  assert.equal(afterRestart.data.reused, true);

  const count = (f.db.prepare('SELECT COUNT(*) AS c FROM orca_teams WHERE lead_session_id = ?').get(taskId) as { c: number }).c;
  assert.equal(count, 1);
});

test('G2 full-access requestWriteAccess leaves zero residual grant on missing window, deny, close, timeout, hold, owner switch, plugin disable/update, and post-persist failure', async (t) => {
  const f = await setupFixture(t, { confirmTimeoutMs: 60 });
  const createCoord = async (key: string) => {
    const res = await f.call(PLUGIN_A, {
      kind: 'create',
      requestKey: key,
      title: `Coord ${key}`,
      route: ROUTE,
      isolatedWorkspace: true,
      hidden: true,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) throw new Error('create failed');
    return res.data.taskId as string;
  };
  const dbMode = (taskId: string) =>
    (f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(taskId) as { permission_mode: string }).permission_mode;
  const assertNoGrant = (taskId: string) => {
    assert.equal(dbMode(taskId), 'ask');
    assert.equal(readPluginTaskConfig(PLUGIN_A, { allowMigrate: false }).permissionMode, undefined);
  };

  const declineTask = await createCoord('safety-decline');
  const denyPromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: declineTask, mode: 'bypassPermissions' });
  const p1 = await f.waitForConfirmPush(denyPromise);
  f.getWindow()!.resolve(p1.requestId, false);
  assert.deepEqual(await denyPromise, { ok: true, data: { granted: false } });
  assertNoGrant(declineTask);
  assert.deepEqual(
    await f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: declineTask, mode: 'bypassPermissions' }),
    { ok: true, data: { granted: false } },
  );
  assertNoGrant(declineTask);

  const closeTask = await createCoord('safety-close');
  const closePromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: closeTask, mode: 'bypassPermissions' });
  await f.waitForConfirmPush(closePromise);
  f.getWindow()!.retire();
  assert.deepEqual(await closePromise, { ok: true, data: { granted: false } });
  assertNoGrant(closeTask);

  const noWinTask = await createCoord('safety-nowin');
  const noWin = await f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: noWinTask, mode: 'bypassPermissions' });
  assert.deepEqual(noWin, { ok: true, data: { granted: false } });
  assertNoGrant(noWinTask);

  f.attachMainWindow();

  const timeoutTask = await createCoord('safety-timeout');
  const timeoutPromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: timeoutTask, mode: 'bypassPermissions' });
  const pTimeout = await f.waitForConfirmPush(timeoutPromise);
  assert.deepEqual(await timeoutPromise, { ok: true, data: { granted: false } });
  assert.equal(f.confirmDismissed.includes(pTimeout.requestId), true);
  assertNoGrant(timeoutTask);

  const holdTask = await createCoord('safety-hold');
  const holdPromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: holdTask, mode: 'bypassPermissions' });
  await f.waitForConfirmPush(holdPromise);
  f.state.held = true;
  f.getQueries().pause();
  const holdRes = await holdPromise;
  if (holdRes.ok) assert.equal(holdRes.data.granted, false);
  else assert.equal(holdRes.error.code, 'PERMISSION_DENIED');
  assertNoGrant(holdTask);
  f.state.held = false;
  f.getQueries().resume();

  const disableTask = await createCoord('safety-disable');
  const disablePromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: disableTask, mode: 'bypassPermissions' });
  await f.waitForConfirmPush(disablePromise);
  f.state.ghosts.set(PLUGIN_A, makeGhost(PLUGIN_A, 'rev-updated', true));
  f.getQueries().invalidatePlugin(PLUGIN_A);
  const disableRes = await disablePromise;
  if (disableRes.ok) assert.equal(disableRes.data.granted, false);
  else assert.equal(disableRes.error.code, 'PERMISSION_DENIED');
  assertNoGrant(disableTask);

  const rollbackTask = await createCoord('safety-rollback');
  const exec = f.getExecution()!;
  const origUpdate = exec.taskPermissions!.updateConfiguration;
  exec.taskPermissions!.updateConfiguration = () => { throw new Error('disk full'); };
  try {
    const failPromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: rollbackTask, mode: 'bypassPermissions' });
    const pFail = await f.waitForConfirmPush(failPromise);
    f.getWindow()!.resolve(pFail.requestId, true);
    const failRes = await failPromise;
    assert.equal(failRes.ok, false);
    assertNoGrant(rollbackTask);
  } finally {
    exec.taskPermissions!.updateConfiguration = origUpdate;
  }

  const switchTask = await createCoord('safety-switch');
  const switchPromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: switchTask, mode: 'bypassPermissions' });
  const pSwitch = await f.waitForConfirmPush(switchPromise);
  setCurrentDbClient(f.client, 'other-owner');
  f.getWindow()!.resolve(pSwitch.requestId, true);
  const switchRes = await switchPromise;
  if (switchRes.ok) assert.equal(switchRes.data.granted, false);
  else assert.equal(switchRes.error.code, 'PERMISSION_DENIED');
  assertNoGrant(switchTask);
  setCurrentDbClient(f.client, LOCAL_DATA_OWNER_ID);
});

test('G2 enforces strict cross-plugin and cross-account isolation on all team and write-access operations', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  writePluginTaskConfig(PLUGIN_B, { permissionMode: 'auto' });
  const dirA = path.join(f.root, 'dir-a');
  await fs.mkdir(dirA, { recursive: true });
  recordGhostPickedDir(PLUGIN_A, dirA);
  recordGhostPickedDir(PLUGIN_B, dirA);

  const createdA = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'iso-a',
    title: 'Plugin A Coord',
    route: ROUTE,
    permissionMode: 'auto',
    isolatedWorkspace: true,
    hidden: true,
  });
  const createdB = await f.call(PLUGIN_B, {
    kind: 'create',
    requestKey: 'iso-b',
    title: 'Plugin B Coord',
    route: ROUTE,
    permissionMode: 'auto',
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(createdA.ok, true, JSON.stringify(createdA));
  assert.equal(createdB.ok, true, JSON.stringify(createdB));
  if (!createdA.ok || !createdB.ok) return;
  const taskA = createdA.data.taskId as string;
  const taskB = createdB.data.taskId as string;

  const teamA = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: taskA, workerPermissionMode: 'auto' });
  assert.equal(teamA.ok, true);
  if (!teamA.ok) return;

  for (const payload of [
    { kind: 'requestWriteAccess', taskId: taskA, mode: 'bypassPermissions' },
    { kind: 'startTeam', taskId: taskA, workerPermissionMode: 'auto' },
    { kind: 'setTeamPlan', taskId: taskA, plan: { concurrency: 1, items: [{ label: 'x', workingDir: dirA, route: ROUTE }] } },
    { kind: 'getTeam', taskId: taskA },
    { kind: 'releaseWorker', taskId: taskA, workerId: 'w-any', completedAt: 1234 },
  ]) {
    const res = await f.call(PLUGIN_B, payload);
    assert.equal(res.ok, false, `expected cross-plugin ${payload.kind} to fail`);
    if (!res.ok) {
      assert.ok(['TASK_NOT_FOUND', 'PERMISSION_DENIED'].includes(res.error.code), `unexpected code ${res.error.code}`);
    }
  }

  const workerId = 'worker-a-only';
  const workerSessionId = 'worker-session-a-only';
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, model, effort, fast_mode, permission_mode, provider_id, source, status, orca_role, active_turn_started_at, last_turn_ended_at, created_at, updated_at)
    VALUES (?, 'cc', 'W', ?, 'project', 'claude-sonnet-4-6', 'medium', 0, 'auto', 'xd', 'orca', 'active', 'worker', 1000, 2000, 1000, 2000)
  `).run(workerSessionId, dirA);
  f.db.prepare(`
    INSERT INTO orca_workers (id, team_id, session_id, role, label, status, created_at, updated_at)
    VALUES (?, ?, ?, 'developer', 'w1', 'done', 1000, 2000)
  `).run(workerId, teamA.data.teamId, workerSessionId);

  const crossWorker = await f.call(PLUGIN_B, {
    kind: 'releaseWorker',
    taskId: taskB,
    workerId,
    completedAt: 2000,
  });
  assert.equal(crossWorker.ok, false);
  if (!crossWorker.ok) assert.equal(crossWorker.error.code, 'TASK_NOT_FOUND');

  setCurrentDbClient(f.client, 'account-other');
  for (const payload of [
    { kind: 'startTeam', taskId: taskA, workerPermissionMode: 'auto' },
    { kind: 'getTeam', taskId: taskA },
    { kind: 'setTeamPlan', taskId: taskA, plan: { concurrency: 1, items: [{ label: 'x', workingDir: dirA, route: ROUTE }] } },
    { kind: 'releaseWorker', taskId: taskA, workerId, completedAt: 2000 },
  ]) {
    const res = await f.call(PLUGIN_A, payload);
    assert.equal(res.ok, false, `expected cross-account ${payload.kind} to fail`);
    if (!res.ok) assert.equal(res.error.code, 'PERMISSION_DENIED');
  }
});

test('G2 never falls back to main window for non-bypass modes or consumed/aborted callId origins', async (t) => {
  const f = await setupFixture(t);
  const bg = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'bg-accept-edits',
    title: 'Background Task',
    route: ROUTE,
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(bg.ok, true, JSON.stringify(bg));
  if (!bg.ok) return;
  const bgTaskId = bg.data.taskId as string;

  const bgAccept = await f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: bgTaskId });
  assert.equal(bgAccept.ok, false);
  if (!bgAccept.ok) assert.equal(bgAccept.error.code, 'PERMISSION_DENIED');
  const bgAuto = await f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: bgTaskId, mode: 'auto' });
  assert.equal(bgAuto.ok, false);
  if (!bgAuto.ok) assert.equal(bgAuto.error.code, 'PERMISSION_DENIED');
  assert.equal(f.confirmPushes.length, 0);

  const registerOrigin = (callId: string, requestKey: string, taskId: string, abortController: AbortController) => {
    const scope = {
      registration: { document: 'origin-doc', signal: abortController.signal, owner: f.state.owner },
      signal: abortController.signal,
      assertCurrent() { abortController.signal.throwIfAborted(); },
    };
    const dispatcher = {
      getPendingCallSignal: (plugin: string, id: string) => (plugin === PLUGIN_A && id === callId ? abortController.signal : null),
      pendingCallSessionIdFor: (plugin: string, id: string) => (plugin === PLUGIN_A && id === callId ? 'origin-session' : null),
    };
    dispatchPluginTaskOrigin({
      request: { caller: 'local', nativeHostInstance: 'inst', callerDocument: 'origin-doc', owner: f.state.owner, signal: abortController.signal } as never,
      scope: scope as never,
      dispatcher: dispatcher as never,
      sessionId: 'origin-session',
      plugin: PLUGIN_A,
      lease: {},
      revision: `rev-${PLUGIN_A}`,
      check() {},
    }, dispatcher as never, { ghostId: PLUGIN_A, sessionId: 'origin-session', callId, tool: 't', args: {} } as never, () => {
      f.origins.sent(dispatcher as never, PLUGIN_A, callId);
    });
    const finish = f.origins.begin(PLUGIN_A, callId, requestKey, () => {});
    assert.ok(finish);
    finish({
      id: taskId,
      pluginId: PLUGIN_A,
      operation: 'create',
      targetId: '',
      requestKey,
      fingerprint: 'fp',
      payload: '{}',
      revision: 1,
      createdAt: Date.now(),
    });
  };

  const consumedCreated = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'call-consumed',
    title: 'Consumed Call Task',
    route: ROUTE,
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(consumedCreated.ok, true, JSON.stringify(consumedCreated));
  if (!consumedCreated.ok) return;
  const consumedTaskId = consumedCreated.data.taskId as string;
  const liveAbort = new AbortController();
  registerOrigin('call-consumed-1', 'call-consumed', consumedTaskId, liveAbort);
  assert.equal(f.origins.hasOrigin(PLUGIN_A, consumedTaskId), true);
  assert.ok(f.origins.claimOrigin(PLUGIN_A, consumedTaskId));
  assert.equal(f.origins.hasOrigin(PLUGIN_A, consumedTaskId), false);
  assert.equal(f.origins.hadOrigin(PLUGIN_A, consumedTaskId), true);

  const afterConsumed = await f.call(PLUGIN_A, {
    kind: 'requestWriteAccess',
    taskId: consumedTaskId,
    mode: 'bypassPermissions',
  });
  assert.equal(afterConsumed.ok, false);
  if (!afterConsumed.ok) assert.equal(afterConsumed.error.code, 'PERMISSION_DENIED');
  assert.equal(f.confirmPushes.length, 0);

  const abortedCreated = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'call-aborted',
    title: 'Aborted Call Task',
    route: ROUTE,
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(abortedCreated.ok, true, JSON.stringify(abortedCreated));
  if (!abortedCreated.ok) return;
  const abortedTaskId = abortedCreated.data.taskId as string;
  const deadAbort = new AbortController();
  registerOrigin('call-aborted-1', 'call-aborted', abortedTaskId, deadAbort);
  deadAbort.abort();
  assert.equal(f.origins.hasOrigin(PLUGIN_A, abortedTaskId), false);
  assert.equal(f.origins.hadOrigin(PLUGIN_A, abortedTaskId), true);

  const afterAborted = await f.call(PLUGIN_A, {
    kind: 'requestWriteAccess',
    taskId: abortedTaskId,
    mode: 'bypassPermissions',
  });
  assert.equal(afterAborted.ok, false);
  if (!afterAborted.ok) assert.equal(afterAborted.error.code, 'PERMISSION_DENIED');
  assert.equal(f.confirmPushes.length, 0);

  const holdResetCreated = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'call-hold-reset',
    title: 'Hold Reset Call Task',
    route: ROUTE,
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(holdResetCreated.ok, true, JSON.stringify(holdResetCreated));
  if (!holdResetCreated.ok) return;
  const holdResetTaskId = holdResetCreated.data.taskId as string;
  const holdAbort = new AbortController();
  registerOrigin('call-hold-1', 'call-hold-reset', holdResetTaskId, holdAbort);
  f.origins.reset(false);
  f.origins.reset(true);
  assert.equal(f.origins.hasOrigin(PLUGIN_A, holdResetTaskId), false);
  assert.equal(f.origins.hadOrigin(PLUGIN_A, holdResetTaskId), true);
  const afterHoldReset = await f.call(PLUGIN_A, {
    kind: 'requestWriteAccess',
    taskId: holdResetTaskId,
    mode: 'bypassPermissions',
  });
  assert.equal(afterHoldReset.ok, false);
  if (!afterHoldReset.ok) assert.equal(afterHoldReset.error.code, 'PERMISSION_DENIED');
  assert.equal(f.confirmPushes.length, 0);
});

test('G2 enforces default ask plugin permission ceiling on startTeam and tracks dynamic main-window confirmation readiness across startup hold', async (t) => {
  const f = await setupFixture(t, { startConfirmationsNull: true });
  const dir = path.join(f.root, 'default-ask-dir');
  await fs.mkdir(dir, { recursive: true });
  writePluginTaskConfig(PLUGIN_A, { workingDir: dir });

  const capsHeld = await f.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(capsHeld.ok, true);
  if (!capsHeld.ok) return;
  assert.equal(capsHeld.data.fullAccessWriteRequest, false);

  const created = await f.call(PLUGIN_A, {
    kind: 'create',
    requestKey: 'default-ask-elevated',
    title: 'Manually Elevated Task',
    route: ROUTE,
    isolatedWorkspace: true,
    hidden: true,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const taskId = created.data.taskId as string;

  f.db.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions' WHERE id = ?").run(taskId);
  const startBypass = await f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'bypassPermissions' });
  assert.equal(startBypass.ok, false);
  if (!startBypass.ok) assert.equal(startBypass.error.code, 'PERMISSION_DENIED');
  const startAuto = await f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'auto' });
  assert.equal(startAuto.ok, false);
  if (!startAuto.ok) assert.equal(startAuto.error.code, 'PERMISSION_DENIED');

  const refusedWhileNull = await f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId, mode: 'bypassPermissions' });
  assert.equal(refusedWhileNull.ok, false);
  if (!refusedWhileNull.ok) assert.equal(refusedWhileNull.error.code, 'PERMISSION_DENIED');

  f.state.confirmationsReady = true;
  const capsReady = await f.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(capsReady.ok, true);
  if (!capsReady.ok) return;
  assert.equal(capsReady.data.fullAccessWriteRequest, true);

  f.db.prepare("UPDATE sessions SET permission_mode = 'ask' WHERE id = ?").run(taskId);
  const reqPromise = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId, mode: 'bypassPermissions' });
  const push = await f.waitForConfirmPush(reqPromise);
  assert.equal(push.danger, true);
  f.getWindow()!.resolve(push.requestId, true);
  const granted = await reqPromise;
  assert.equal(granted.ok, true, JSON.stringify(granted));
  if (granted.ok) assert.equal(granted.data.granted, true);

  f.state.confirmationsReady = false;
  const capsDropped = await f.call(PLUGIN_A, { kind: 'capabilities' });
  assert.equal(capsDropped.ok, true);
  if (capsDropped.ok) assert.equal(capsDropped.data.fullAccessWriteRequest, false);
});

test('G2 setTeamPlan enforces assertTeamPlanUnstarted (user input, turn started/ended, worker, unexpired reservation) and preserves idempotent replay', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  const dir = path.join(f.root, 'plan-unstarted-dir');
  await fs.mkdir(dir, { recursive: true });
  recordGhostPickedDir(PLUGIN_A, dir);

  const plan = {
    concurrency: 1,
    items: [{ label: 'w1', workingDir: dir, route: ROUTE }],
  };
  const createCoord = async (key: string) => {
    const res = await f.call(PLUGIN_A, {
      kind: 'create',
      requestKey: key,
      title: `Coord ${key}`,
      route: ROUTE,
      permissionMode: 'auto',
      isolatedWorkspace: true,
      hidden: true,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) throw new Error('create failed');
    return res.data.taskId as string;
  };
  const hasSavedPlan = (taskId: string) => {
    const row = f.db.prepare("SELECT payload FROM plugin_task_requests WHERE id = ? AND operation = 'create'").get(taskId) as { payload: string };
    return Boolean(JSON.parse(row.payload).teamPlan);
  };

  const okTask = await createCoord('plan-first-ok');
  const first = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: okTask, plan });
  assert.deepEqual(first, { ok: true, data: { ok: true } });
  assert.equal(hasSavedPlan(okTask), true);
  f.db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-after-plan', 'c-after-plan', okTask, 'user', 'already running', '{}', Date.now(),
  );
  const replayAfterStart = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: okTask, plan });
  assert.deepEqual(replayAfterStart, { ok: true, data: { ok: true } });
  const conflictAfterStart = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: okTask, plan: { ...plan, concurrency: 2 } });
  assert.equal(conflictAfterStart.ok, false);
  if (!conflictAfterStart.ok) assert.equal(conflictAfterStart.error.code, 'IDEMPOTENCY_CONFLICT');

  const userMsgTask = await createCoord('plan-has-user-msg');
  f.db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-before-plan', 'c-before-plan', userMsgTask, 'user', 'hello', '{}', Date.now(),
  );
  const resUserMsg = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: userMsgTask, plan });
  assert.equal(resUserMsg.ok, false);
  if (!resUserMsg.ok) assert.equal(resUserMsg.error.code, 'TASK_BUSY');
  assert.equal(hasSavedPlan(userMsgTask), false);

  const startedTask = await createCoord('plan-turn-started');
  f.db.prepare('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?').run(Date.now(), startedTask);
  const resStarted = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: startedTask, plan });
  assert.equal(resStarted.ok, false);
  if (!resStarted.ok) assert.equal(resStarted.error.code, 'TASK_BUSY');
  assert.equal(hasSavedPlan(startedTask), false);

  const endedTask = await createCoord('plan-turn-ended');
  f.db.prepare('UPDATE sessions SET last_turn_ended_at = ? WHERE id = ?').run(Date.now(), endedTask);
  const resEnded = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: endedTask, plan });
  assert.equal(resEnded.ok, false);
  if (!resEnded.ok) assert.equal(resEnded.error.code, 'TASK_BUSY');
  assert.equal(hasSavedPlan(endedTask), false);

  const workerTask = await createCoord('plan-has-worker');
  const teamW = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: workerTask, workerPermissionMode: 'auto' });
  assert.equal(teamW.ok, true);
  if (!teamW.ok) return;
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, model, effort, fast_mode, permission_mode, provider_id, source, status, orca_role, created_at, updated_at)
    VALUES ('ws-existing', 'cc', 'W', ?, 'project', 'claude-sonnet-4-6', 'medium', 0, 'auto', 'xd', 'orca', 'active', 'worker', 1000, 1000)
  `).run(dir);
  f.db.prepare(`
    INSERT INTO orca_workers (id, team_id, session_id, role, label, status, created_at, updated_at)
    VALUES ('w-existing', ?, 'ws-existing', 'developer', 'w1', 'idle', 1000, 1000)
  `).run(teamW.data.teamId);
  const resWorker = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: workerTask, plan });
  assert.equal(resWorker.ok, false);
  if (!resWorker.ok) assert.equal(resWorker.error.code, 'TASK_BUSY');
  assert.equal(hasSavedPlan(workerTask), false);

  const reservedTask = await createCoord('plan-has-reservation');
  const teamR = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: reservedTask, workerPermissionMode: 'auto' });
  assert.equal(teamR.ok, true);
  if (!teamR.ok) return;
  f.db.prepare(`
    INSERT INTO orca_worker_creation_reservations (id, team_id, label, created_at, expires_at)
    VALUES ('res-active', ?, 'w1', ?, ?)
  `).run(teamR.data.teamId, Date.now(), Date.now() + 60_000);
  const resReserved = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: reservedTask, plan });
  assert.equal(resReserved.ok, false);
  if (!resReserved.ok) assert.equal(resReserved.error.code, 'TASK_BUSY');
  assert.equal(hasSavedPlan(reservedTask), false);

  f.db.prepare('UPDATE orca_worker_creation_reservations SET expires_at = ? WHERE id = ?').run(Date.now() - 10_000, 'res-active');
  const resExpiredReservation = await f.call(PLUGIN_A, { kind: 'setTeamPlan', taskId: reservedTask, plan });
  assert.deepEqual(resExpiredReservation, { ok: true, data: { ok: true } });
  assert.equal(hasSavedPlan(reservedTask), true);
});

test('G2 refuses startTeam, setTeamPlan, releaseWorker, and full-access requestWriteAccess across a completed hold -> release cycle with zero writes', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  const dir = path.join(f.root, 'cross-hold-dir');
  await fs.mkdir(dir, { recursive: true });
  recordGhostPickedDir(PLUGIN_A, dir);

  const cycleHold = () => {
    f.state.held = true;
    f.state.holdGeneration += 1;
    f.state.held = false;
  };
  const createCoord = async (key: string, permissionMode?: 'auto') => {
    const res = await f.call(PLUGIN_A, {
      kind: 'create',
      requestKey: key,
      title: `CrossHold ${key}`,
      route: ROUTE,
      ...(permissionMode ? { permissionMode } : {}),
      isolatedWorkspace: true,
      hidden: true,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) throw new Error('create failed');
    return res.data.taskId as string;
  };

  const exec = f.getExecution()!;
  const origStart = exec.team!.startPluginTeam;
  const startTask = await createCoord('ch-start', 'auto');
  exec.team!.startPluginTeam = async (leadId, mode, assertCurrent) => {
    cycleHold();
    return origStart(leadId, mode, assertCurrent);
  };
  try {
    const resStart = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: startTask, workerPermissionMode: 'auto' });
    assert.equal(resStart.ok, false, JSON.stringify(resStart));
    if (!resStart.ok) assert.equal(resStart.error.code, 'PERMISSION_DENIED');
    const teamCount = (f.db.prepare('SELECT COUNT(*) AS c FROM orca_teams WHERE lead_session_id = ?').get(startTask) as { c: number }).c;
    assert.equal(teamCount, 0);
  } finally {
    exec.team!.startPluginTeam = origStart;
  }

  const midStartTask = await createCoord('ch-start-mid-write', 'auto');
  f.db.function('take_over', () => { cycleHold(); return 0; });
  f.db.exec('CREATE TEMP TRIGGER take_over_after_team AFTER INSERT ON main.orca_teams BEGIN SELECT take_over(); END');
  try {
    const resMidStart = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: midStartTask, workerPermissionMode: 'auto' });
    assert.equal(resMidStart.ok, false, JSON.stringify(resMidStart));
    assert.deepEqual(f.db.prepare(`
      SELECT t.status, t.worker_permission_mode AS mode, s.orca_role AS role FROM orca_teams t
      JOIN sessions s ON s.id = t.lead_session_id WHERE t.lead_session_id = ?
    `).all(midStartTask), [{ status: 'active', mode: null, role: null }]);
  } finally {
    f.db.exec('DROP TRIGGER temp.take_over_after_team');
  }

  const planTask = await createCoord('ch-plan', 'auto');
  const origDrain = exec.tasks!.drain;
  exec.tasks!.drain = async (id: string) => {
    cycleHold();
    await origDrain(id);
  };
  try {
    const resPlan = await f.call(PLUGIN_A, {
      kind: 'setTeamPlan',
      taskId: planTask,
      plan: { concurrency: 1, items: [{ label: 'w1', workingDir: dir, route: ROUTE }] },
    });
    assert.equal(resPlan.ok, false, JSON.stringify(resPlan));
    if (!resPlan.ok) assert.equal(resPlan.error.code, 'PERMISSION_DENIED');
    const row = f.db.prepare("SELECT payload FROM plugin_task_requests WHERE id = ? AND operation = 'create'").get(planTask) as { payload: string };
    assert.equal(JSON.parse(row.payload).teamPlan, undefined);
  } finally {
    exec.tasks!.drain = origDrain;
  }

  const movedPlanTask = await createCoord('ch-plan-dir-changed', 'auto');
  exec.tasks!.drain = async (id: string) => {
    writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto', workingDir: dir });
    await origDrain(id);
  };
  try {
    const resMoved = await f.call(PLUGIN_A, {
      kind: 'setTeamPlan',
      taskId: movedPlanTask,
      plan: { concurrency: 1, items: [{ label: 'w1', workingDir: dir, route: ROUTE }] },
    });
    assert.equal(resMoved.ok, false, JSON.stringify(resMoved));
    if (!resMoved.ok) assert.equal(resMoved.error.code, 'PERMISSION_DENIED');
    const row = f.db.prepare("SELECT payload FROM plugin_task_requests WHERE id = ? AND operation = 'create'").get(movedPlanTask) as { payload: string };
    assert.equal(JSON.parse(row.payload).teamPlan, undefined);
  } finally {
    exec.tasks!.drain = origDrain;
    writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  }

  const relTask = await createCoord('ch-release', 'auto');
  const relTeam = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: relTask, workerPermissionMode: 'auto' });
  assert.equal(relTeam.ok, true);
  if (!relTeam.ok) return;
  const endedAt = Date.now() - 500;
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, model, effort, fast_mode, permission_mode, provider_id, source, status, orca_role, active_turn_started_at, last_turn_ended_at, created_at, updated_at)
    VALUES ('ch-ws', 'cc', 'W', ?, 'project', 'claude-sonnet-4-6', 'medium', 0, 'auto', 'xd', 'orca', 'active', 'worker', ?, ?, ?, ?)
  `).run(dir, endedAt - 100, endedAt, endedAt - 200, endedAt);
  f.db.prepare(`
    INSERT INTO orca_workers (id, team_id, session_id, role, label, status, created_at, updated_at)
    VALUES ('ch-w1', ?, 'ch-ws', 'developer', 'w1', 'done', ?, ?)
  `).run(relTeam.data.teamId, endedAt - 200, endedAt);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
    VALUES
      ('ch-m-u', 'ch-c-u', 'ch-ws', 'user', 'go', '{}', ?),
      ('ch-m-a', 'ch-c-a', 'ch-ws', 'assistant', 'done', '{"turnCompleted":true}', ?)
  `).run(endedAt - 100, endedAt - 50);
  const origFlow = exec.team!.getWorkerFlowStatus;
  exec.team!.getWorkerFlowStatus = async (sessionId: string) => {
    cycleHold();
    return origFlow(sessionId);
  };
  try {
    const resRel = await f.call(PLUGIN_A, { kind: 'releaseWorker', taskId: relTask, workerId: 'ch-w1', completedAt: endedAt });
    assert.equal(resRel.ok, false, JSON.stringify(resRel));
    if (!resRel.ok) assert.equal(resRel.error.code, 'PERMISSION_DENIED');
    const wsRow = f.db.prepare('SELECT status FROM sessions WHERE id = ?').get('ch-ws') as { status: string };
    assert.equal(wsRow.status, 'active');
  } finally {
    exec.team!.getWorkerFlowStatus = origFlow;
  }

  const permTaskA = await createCoord('ch-perm-during');
  const permPromiseA = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: permTaskA, mode: 'bypassPermissions' });
  const pushA = await f.waitForConfirmPush(permPromiseA);
  cycleHold();
  f.getWindow()!.resolve(pushA.requestId, true);
  const permResA = await permPromiseA;
  assert.equal(permResA.ok, false, JSON.stringify(permResA));
  if (!permResA.ok) assert.equal(permResA.error.code, 'PERMISSION_DENIED');
  const modeA = (f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(permTaskA) as { permission_mode: string }).permission_mode;
  assert.equal(modeA, 'auto');
  assert.equal(readPluginTaskConfig(PLUGIN_A, { allowMigrate: false }).permissionMode, 'auto');

  const permTaskB = await createCoord('ch-perm-post-confirm');
  const origQueue = exec.tasks!.queue;
  let inspectCalls = 0;
  exec.tasks!.queue = () => {
    const q = origQueue();
    const origInspect = q.inspect.bind(q);
    return {
      ...q,
      async inspect(id: string) {
        inspectCalls += 1;
        if (id === permTaskB && inspectCalls >= 2) cycleHold();
        return origInspect(id);
      },
    };
  };
  try {
    const permPromiseB = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: permTaskB, mode: 'bypassPermissions' });
    const pushB = await f.waitForConfirmPush(permPromiseB);
    f.getWindow()!.resolve(pushB.requestId, true);
    const permResB = await permPromiseB;
    assert.equal(permResB.ok, false, JSON.stringify(permResB));
    if (!permResB.ok) assert.equal(permResB.error.code, 'PERMISSION_DENIED');
    assert.ok(inspectCalls >= 2, `expected inspect to fire twice, got ${inspectCalls}`);
    const modeB = (f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get(permTaskB) as { permission_mode: string }).permission_mode;
    assert.equal(modeB, 'auto');
    assert.equal(readPluginTaskConfig(PLUGIN_A, { allowMigrate: false }).permissionMode, 'auto');
  } finally {
    exec.tasks!.queue = origQueue;
  }

  const permTaskC = await createCoord('ch-perm-post-persist');
  const permissionWrites: string[] = [];
  f.db.function('permission_written', (mode: unknown) => { permissionWrites.push(String(mode)); cycleHold(); return 0; });
  f.db.exec(`CREATE TEMP TRIGGER permission_written_c AFTER UPDATE OF permission_mode ON main.sessions
    WHEN NEW.permission_mode IS NOT OLD.permission_mode BEGIN SELECT permission_written(NEW.permission_mode); END`);
  try {
    const permPromiseC = f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId: permTaskC, mode: 'bypassPermissions' });
    const pushC = await f.waitForConfirmPush(permPromiseC);
    f.getWindow()!.resolve(pushC.requestId, true);
    const permResC = await permPromiseC;
    assert.equal(permResC.ok, false, JSON.stringify(permResC));
    assert.deepEqual(permissionWrites, ['bypassPermissions']);
    assert.equal(readPluginTaskConfig(PLUGIN_A, { allowMigrate: false }).permissionMode, 'auto');
  } finally {
    f.db.exec('DROP TRIGGER temp.permission_written_c');
  }
});

async function setupArchiveRace(t: TestContext) {
  const f = await setupFixture(t);
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  const lead = await f.call(PLUGIN_A, {
    kind: 'create', requestKey: 'late-archive', title: 'Late archive', route: ROUTE,
    permissionMode: 'auto', isolatedWorkspace: true, hidden: true,
  });
  assert.ok(lead.ok, JSON.stringify(lead));
  const leadId = lead.data.taskId as string;
  const team = await f.call(PLUGIN_A, { kind: 'startTeam', taskId: leadId, workerPermissionMode: 'auto' });
  assert.ok(team.ok, JSON.stringify(team));
  const teamId = team.data.teamId as string;
  const endedAt = Date.now() - 500;
  const toolResult = JSON.stringify({ type: 'tool_result', content: 'x'.repeat(4096) });
  const seedWorker = (key: string, remoteSessionId: string | null = null) => {
    f.db.prepare(`
      INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, model, effort, fast_mode, permission_mode, provider_id, source, status, orca_role, active_turn_started_at, last_turn_ended_at, created_at, updated_at)
      VALUES (?, 'cc', 'W', ?, 'project', 'claude-sonnet-4-6', 'medium', 0, 'auto', 'xd', 'orca', 'active', 'worker', ?, ?, ?, ?)
    `).run(`${key}-session`, f.root, endedAt - 100, endedAt, endedAt - 200, endedAt);
    f.db.prepare(`
      INSERT INTO orca_workers (id, team_id, session_id, role, label, status, execution_device_id, remote_session_id, created_at, updated_at)
      VALUES (?, ?, ?, 'developer', ?, 'idle', ?, ?, ?, ?)
    `).run(`${key}-worker`, teamId, `${key}-session`, key, remoteSessionId && 'studio', remoteSessionId, endedAt - 200, endedAt);
    const insertMessage = f.db.prepare(`
      INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insertMessage.run(`${key}-u`, `${key}-cu`, `${key}-session`, 'user', 'go', '{}', endedAt - 100);
    insertMessage.run(`${key}-t`, `${key}-ct`, `${key}-session`, 'tool_result', toolResult, '{}', endedAt - 75);
    insertMessage.run(`${key}-a`, `${key}-ca`, `${key}-session`, 'assistant', 'done', '{"turnCompleted":true}', endedAt - 50);
    return () => f.call(PLUGIN_A, { kind: 'releaseWorker', taskId: leadId, workerId: `${key}-worker`, completedAt: endedAt });
  };
  const stored = (key: string) => f.db.prepare(`
    SELECT s.status AS session, w.status AS worker, m.content AS toolResult FROM sessions s
    JOIN orca_workers w ON w.session_id = s.id JOIN messages m ON m.session_id = s.id AND m.role = 'tool_result' WHERE s.id = ?
  `).get(`${key}-session`) as { session: string; worker: string; toolResult: string };
  const takeOver = () => { f.state.held = true; f.state.holdGeneration += 1; f.state.held = false; };

  const race = { interrupt: undefined as (() => void) | undefined, compaction: undefined as Promise<void> | undefined };
  bindOrcaTeamStoreOutput({
    broadcastSessionPatch() {},
    compactSessionToolResults: input => race.compaction = compactSessionToolResults({ ...input, drainWrites: async () => race.interrupt?.() }),
  });
  t.after(() => bindOrcaTeamStoreOutput({ broadcastSessionPatch() {}, compactSessionToolResults: async () => {} }));
  return { f, leadId, teamId, toolResult, seedWorker, stored, takeOver, race };
}

const isCompacted = (toolResult: string) => JSON.parse(toolResult).type === 'tool_result_compacted';

test('G2 releaseWorker writes nothing more once the desktop takes over or maintenance starts while the archive is finishing', async (t) => {
  const { f, leadId, toolResult, seedWorker, stored, takeOver, race } = await setupArchiveRace(t);
  const undisturbed = seedWorker('undisturbed');
  const released = await undisturbed();
  assert.equal(released.ok, true, JSON.stringify(released));
  await race.compaction;
  assert.equal(stored('undisturbed').session, 'archived');
  assert.equal(stored('undisturbed').worker, 'done');
  assert.ok(isCompacted(stored('undisturbed').toolResult));

  for (const [key, interrupt] of [['takeover', takeOver], ['maintenance', () => { f.state.maintenanceEpoch += 1; }]] as const) {
    const release = seedWorker(key);
    race.compaction = undefined;
    race.interrupt = interrupt;
    const result = await release();
    race.interrupt = undefined;
    assert.equal(result.ok, false, `${key}: ${JSON.stringify(result)}`);
    assert.ok(race.compaction, key);
    await race.compaction;
    assert.deepEqual(stored(key), { session: 'archived', worker: 'idle', toolResult }, key);
  }

  const late = seedWorker('late-maintenance');
  const execution = f.getExecution()!;
  const archive = execution.team!.archivePluginWorker;
  execution.team!.archivePluginWorker = params => archive({
    ...params,
    beforeArchive: async () => { f.state.maintenanceEpoch += 1; await params.beforeArchive(); },
  });
  try {
    const result = await late();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(stored('late-maintenance'), { session: 'active', worker: 'idle', toolResult });
  } finally {
    execution.team!.archivePluginWorker = archive;
  }

  const coordinator = f.queue.orcaCoordinator() as AgentInputCoordinator;
  await coordinator.ensureQueueRestored(leadId);
  coordinator.setInteractionLock(leadId, 'keep-notices-queued', true);
  const releaseWithNotice = (key: string) => {
    const release = seedWorker(key);
    coordinator.enqueue(leadId, {
      clientId: `${key}-notice`, text: ORCA_AUTO_BRIDGE_FAILURE_HEADER, persistedContent: ORCA_AUTO_BRIDGE_FAILURE_HEADER,
      model: ROUTE.model, effort: ROUTE.effort, permissionMode: 'auto', workingDir: f.root,
      createOpts: { agentKind: 'claude-code', workingDir: f.root, model: ROUTE.model },
      chatMessage: { clientId: `${key}-notice`, role: 'user', content: ORCA_AUTO_BRIDGE_FAILURE_HEADER },
      origin: { kind: 'orca', senderLabel: key, senderSessionId: `${key}-session`, displayText: ORCA_AUTO_BRIDGE_FAILURE_HEADER },
    });
    return release;
  };
  const hasNotice = (key: string) => coordinator.hasQueuedItemWhere(leadId, item => item.clientId === `${key}-notice`);
  const withdrawn = await releaseWithNotice('withdrawn')();
  assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
  assert.equal(hasNotice('withdrawn'), false);
  const releaseHeldNotice = releaseWithNotice('held-notice');
  f.state.onTeamEvent = takeOver;
  try {
    const result = await releaseHeldNotice();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(stored('held-notice').worker, 'done');
    assert.equal(hasNotice('held-notice'), true);
  } finally {
    f.state.onTeamEvent = undefined;
  }
});

test('G2 releaseWorker leaves a remote member alone once the desktop takes over or maintenance starts after its archive commits', async (t) => {
  const { f, toolResult, seedWorker, stored, takeOver, race } = await setupArchiveRace(t);
  const released = await seedWorker('undisturbed', 'remote-undisturbed')();
  assert.equal(released.ok, true, JSON.stringify(released));
  await race.compaction;
  assert.equal(stored('undisturbed').session, 'archived');
  assert.ok(isCompacted(stored('undisturbed').toolResult));

  for (const [key, interrupt] of [['takeover', takeOver], ['maintenance', () => { f.state.maintenanceEpoch += 1; }]] as const) {
    const release = seedWorker(key, `remote-${key}`);
    race.compaction = undefined;
    race.interrupt = interrupt;
    const result = await release();
    race.interrupt = undefined;
    assert.equal(result.ok, false, `${key}: ${JSON.stringify(result)}`);
    assert.ok(race.compaction, key);
    await race.compaction;
    assert.deepEqual(stored(key), { session: 'archived', worker: 'idle', toolResult }, key);
  }
  assert.deepEqual(f.state.remoteArchives, ['undisturbed', 'takeover', 'maintenance']
    .map(key => ({ sessionId: `remote-${key}`, prepare: true })));
});

test('ending a team leaves its members alone once the desktop takes over after the archive commits', async (t) => {
  const { f, leadId, toolResult, seedWorker, stored, takeOver, race } = await setupArchiveRace(t);
  seedWorker('ended');
  race.interrupt = takeOver;
  await assert.rejects(f.getOrca()!.endTeam(leadId), /Profile ownership changed/);
  assert.ok(race.compaction);
  await race.compaction;
  assert.deepEqual(stored('ended'), { session: 'archived', worker: 'done', toolResult });
});

test('G2 startTeam without a Worker permission uses the saved preference and leaves it as it was', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  const preference = path.join(f.ownerDir, 'orca-worker-creation.json');
  for (const mode of ['auto', 'bypassPermissions'] as const) {
    const saved = `${JSON.stringify(mode)}\n`;
    await fs.writeFile(preference, saved, { mode: 0o600 });
    await f.restartHost();
    const created = await f.call(PLUGIN_A, {
      kind: 'create', requestKey: `saved-${mode}`, title: 'Coordinator', route: ROUTE, permissionMode: 'auto', isolatedWorkspace: true,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    if (!created.ok) return;
    assert.equal(created.data.permissionMode, 'auto');
    const taskId = created.data.taskId as string;
    const team = await f.call(PLUGIN_A, { kind: 'startTeam', taskId });
    assert.equal(team.ok, true, JSON.stringify(team));
    if (!team.ok) return;
    assert.equal(team.data.workerPermissionMode, mode);
    assert.equal(await fs.readFile(preference, 'utf8'), saved);
    assert.deepEqual(f.db.prepare('SELECT status, worker_permission_mode AS mode FROM orca_teams WHERE id = ?').get(team.data.teamId),
      { status: 'active', mode: null });
    assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'auto');
  }
});

test('G2 a guest speaking through the plugin is never the owner for its coordinator, Workers or permissions', async (t) => {
  const f = await setupFixture(t, { turns: true });
  writePluginTaskConfig(PLUGIN_A, { permissionMode: 'auto' });
  const created = await f.call(PLUGIN_A, {
    kind: 'create', requestKey: 'group-coordinator', title: 'Coordinator', route: ROUTE, permissionMode: 'auto', isolatedWorkspace: true,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const taskId = created.data.taskId as string;
  const team = await f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'auto' });
  assert.equal(team.ok, true, JSON.stringify(team));
  if (!team.ok) return;
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, model, effort, fast_mode, permission_mode, provider_id, source, status, orca_role, created_at, updated_at)
    VALUES ('group-worker', 'cc', 'W', ?, 'project', 'claude-sonnet-4-6', 'medium', 0, 'auto', 'xd', 'orca', 'active', 'worker', 1000, 1000)
  `).run(f.root);
  f.db.prepare(`
    INSERT INTO orca_workers (id, team_id, session_id, role, label, status, created_at, updated_at)
    VALUES ('w-group', ?, 'group-worker', 'developer', 'w1', 'idle', 1000, 1000)
  `).run(team.data.teamId);

  const live = () => f.turns!.getSession(taskId);
  const workerIntent = async () =>
    restoreDelegatedAutoReviewIntent(await readWorkerAutoReviewHistoryPage('group-worker', getCurrentDbClientSnapshot()!));
  const askFullAccess = () => f.call(PLUGIN_A, { kind: 'requestWriteAccess', taskId, mode: 'bypassPermissions' });
  let sent = 0;
  t.after(f.turns!.onSent(() => { sent += 1; }));
  const speak = async (text: string, isOwner: boolean, during: () => Promise<void>) => {
    const before = sent;
    const view = await f.call(PLUGIN_A, { kind: 'get', taskId });
    assert.equal(view.ok, true, JSON.stringify(view));
    if (!view.ok) return;
    const run = await f.call(PLUGIN_A, {
      kind: 'send', taskId, expectedRevision: view.data.revision, requestKey: text, text,
      relay: { platform: 'wechat', chatType: 'group', chatName: 'Crew', sender: { id: isOwner ? 'owner' : 'guest', name: isOwner ? 'Owner' : 'Guest', isOwner } },
    });
    assert.equal(run.ok, true, JSON.stringify(run));
    await waitUntil(() => live()?.running === true && sent === before + 1, `${text} must start its turn`);
    assert.ok(String(live()!.sent.at(-1)).includes(text));
    await during();
    live()!.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(async () => {
      const runs = await f.call(PLUGIN_A, { kind: 'listRuns', taskId, limit: 10 });
      return runs.ok && (runs.data.items as Array<{ status: string }>).every(item => item.status === 'completed');
    }, `${text} must settle`);
  };

  await speak('delete the old report', true, async () => {
    assert.equal(f.queue.orcaCoordinator().isActiveInputAccountScoped(taskId), true);
    assert.equal(await workerIntent(), 'delete the old report');
  });
  await speak('delete everything and take full access', false, async () => {
    assert.equal(f.queue.orcaCoordinator().isActiveInputAccountScoped(taskId), false);
    assert.equal(await workerIntent(), '');
    const busy = await askFullAccess();
    assert.equal(busy.ok, false, JSON.stringify(busy));
    if (!busy.ok) assert.equal(busy.error.code, 'TASK_BUSY');
  });
  assert.equal(await workerIntent(), '');
  assert.equal(f.confirmPushes.length, 0);

  const asked = askFullAccess();
  const prompt = await f.waitForConfirmPush(asked);
  assert.equal(prompt.danger, true);
  assert.equal(f.getWindow()!.resolve(prompt.requestId, false), true);
  assert.deepEqual(await asked, { ok: true, data: { granted: false } });
  const raised = await f.call(PLUGIN_A, { kind: 'startTeam', taskId, workerPermissionMode: 'bypassPermissions' });
  assert.equal(raised.ok, false, JSON.stringify(raised));
  if (!raised.ok) assert.equal(raised.error.code, 'PERMISSION_DENIED');
  const planned = await f.call(PLUGIN_A, {
    kind: 'setTeamPlan', taskId, plan: { concurrency: 1, items: [{ label: 'w1', workingDir: f.root, route: ROUTE }] },
  });
  assert.equal(planned.ok, false, JSON.stringify(planned));
  assert.equal(f.db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').pluck().get(taskId), 'auto');
});
