import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildRegistry, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { acquireHostAdmission } from '../../../../packages/maker-core/src/handover-gate.js';
import {
  activeOwnerScopeKey, commitVolatileAppSession, LOCAL_DATA_OWNER_ID, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { setNewMakerDraftCache } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { parseAuxiliaryModelRef, type ParsedAuxiliaryModelRef } from '../../../desktop/src/shared/auxiliaryModelChain.js';
import { encodeCatalogModelPin } from '../../../desktop/src/shared/catalogModelPin.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { getHostNewMakerDefaultsByVendor } from '../agent/remote-draft-preferences.js';
import { bindPluginTaskCreation } from '../assembly/plugin-task-creation.js';
import { createHostAttachments } from '../attachments.js';
import { createHostMessageStore } from '../message-store.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import { preparePluginTaskCreation, type HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';

const PLUGIN = 'task-defaults';
const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false } as const;
const lightModel = encodeCatalogModelPin({ agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4-mini' });

type Result = { ok: true; data: Record<string, unknown> } | {
  ok: false;
  error: { code: string; message: string; reason?: string; requiredPermissionMode?: string };
};
type Row = {
  title: string; agentKind: string; model: string; providerId: string; effort: string; permissionMode: string;
  workingDir: string | null; projectDir: string | null; workspaceKind: string;
};

function catalog() {
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id, name: id, contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', ...extra,
  });
  const models = {
    'claude-code': [model('claude-sonnet-4-6', { supportsFastMode: true })],
    codex: [model('gpt-5.4'), model('gpt-5.4-mini', { efforts: ['low', 'medium'] })],
  };
  const provider: Provider = {
    id: 'xd', name: 'Cindy AI', source: 'builtin', agents: ['claude-code', 'codex'], auth: { method: 'apiKey' },
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never,
      codex: { wireProtocol: 'openai-responses', authStrategy: 'api_key' } as never,
    },
    models,
  };
  const value = { providers: [provider] } as Catalog;
  return { value, models, views: buildRegistry(value, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} }) };
}

async function setup(t: TestContext, options: { ports?: boolean; showTaskPreferences?: false } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-create-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'tasks.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, LOCAL_DATA_OWNER_ID);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  const models = catalog();
  const previous = getActiveCatalog();
  setActiveCatalog(models.value);
  t.after(() => setActiveCatalog(previous));
  type Body = Parameters<Parameters<typeof setSessionOpeningModelAdmission>[0]>[0];
  let onAdmit: ((body: Body) => Body) | undefined;
  setSessionOpeningModelAdmission(async body => (onAdmit ? onAdmit(body) : body));
  await getHostNewMakerDefaultsByVendor();

  let metaHold: Promise<unknown> = Promise.resolve();
  const metaReads: Promise<unknown>[] = [];
  const maker = createFakeMaker();
  const storage = new OwnerSessionStorage({ db: () => client });
  Object.assign(maker, {
    getSessionMeta: async (id: string) => {
      const reading = metaHold.then(() => storage.get(id));
      metaReads.push(reading);
      return reading;
    },
    getCapabilities: (agent: keyof typeof models.models) => ({ availableModels: models.models[agent] ?? [] }),
  });
  const getOwner = getCurrentDbClientSnapshot;
  const hub = { publish() {} };
  const queue = createInputQueue({
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) => createHostAttachments({ getOwner, assertCurrent }),
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    async admitLocalRoute() {},
    getMaker: () => maker,
    getOwner,
    hub,
    statDirectory: (dir: string) => fs.stat(dir),
    readSession: createHostSessionReader(() => false),
    persistMessage: createHostMessageStore({ getOwner, publish: hub.publish }),
    sent() {},
  });
  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  cleanup.after(occupancy.release);

  const ghost = {
    enabled: true, builtin: false, namespace: null, dir: path.join(profile, 'ghosts', PLUGIN), installationSource: { kind: 'market' },
    manifest: { id: PLUGIN, name: PLUGIN, agent: { tasks: true }, ...(options.showTaskPreferences === false ? { showTaskPreferences: false } : {}) },
    approval: { state: 'approved', revision: 'rev-1' },
    taskCapabilityApproved: true,
  } as unknown as InstalledGhost;
  const modelRouteSources = () => ({ localViews: async () => models.views, localAgents: () => ['claude-code', 'codex'] as const });
  const aux = { refs: [lightModel], reported: [] as unknown[] };
  const titles: unknown[][] = [];
  let execution: HostPluginTaskExecutionPorts | undefined;
  const queries = createHostPluginPipeQueries({
    ownerId: LOCAL_DATA_OWNER_ID,
    execution: () => execution,
    hostRequests: { media: () => null, machineStatus: async () => { throw new Error('unexpected'); }, warn() {} },
    modelRouteSources,
    ownerRoot: () => profile,
    getGhost: id => (id === PLUGIN ? ghost : null),
    availableGhosts: () => [ghost],
    getSession: id => maker.getSession(id) ?? undefined,
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
  });
  cleanup.after(async () => { queries.close(); await queue.dispose(); });
  const ports = options.ports !== false;
  const runtime = {
    profileDir: profile,
    bindTaskExecutionPorts(next: HostPluginTaskExecutionPorts) { execution = next; queries.bindTaskQueue(next); },
  };
  bindPluginTaskCreation({
    profileDir: profile, admission: occupancy.admission, inputQueue: queue,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => queue.profileHoldGeneration(),
      assertWritable() { if (queue.isHeldForDesktop()) throw new Error('held'); },
    },
    ...(ports ? {
      agentGraph: { agents: ['claude-code', 'codex'], maker } as never,
      listProviders: (async () => ({ providers: models.views })) as never,
      currentGateway: (() => ({ endpoint: 'https://gateway.invalid', credential: 'fake-gateway-token' })) as never,
      runtime: { owner: null, state: 'running' },
      hostAuxiliaryModels: {
        chain: {
          getEffectiveAuxiliaryModelRefs: () => aux.refs,
          parsedAuxiliaryModelRefs: (refs: readonly string[]) =>
            refs.map(parseAuxiliaryModelRef).filter((ref): ref is ParsedAuxiliaryModelRef => ref !== null),
        } as never,
        reportPluginTaskAuxiliaryFallback: (fallback: unknown) => { aux.reported.push(fallback); },
      },
      hostAutoTitle: { schedulePluginTaskTitle: (...args: unknown[]) => { titles.push(args); } } as never,
    } : {}),
  }, {
    current: () => true,
    plugins: () => runtime,
    sessionCreated() {},
  });

  let live = true;
  const send = (payload: Record<string, unknown>) => queries.handleTasksRequest(PLUGIN, { type: 'tasks-request', ...payload }, {
    isLive: () => live, canWrite: () => true, isDbOwnerCurrent: () => true, isBoundaryPending: () => false,
  }) as Promise<Result>;
  let keys = 0;
  const create = (payload: Record<string, unknown> = {}) =>
    send({ kind: 'create', title: 'Plugin task', requestKey: `create-${++keys}`, ...payload });
  const row = (id: string) => db.prepare(`
    SELECT title, agent_kind AS agentKind, model, provider_id AS providerId, effort, permission_mode AS permissionMode,
      working_dir AS workingDir, project_dir AS projectDir, workspace_kind AS workspaceKind
    FROM sessions WHERE id = ?
  `).get(id) as Row;
  const tasks = () => (db.prepare("SELECT count(*) AS n FROM sessions WHERE source = 'plugin'").get() as { n: number }).n;
  return {
    db, profile, aux, titles, send, create, row, tasks,
    prepare: (request: Record<string, unknown>) => preparePluginTaskCreation({
      pluginId: PLUGIN, client, check() {}, execution: execution!, opened() {}, modelRouteSources,
      readSession: async () => null, getGhost: id => (id === PLUGIN ? ghost : null),
      request: { type: 'tasks-request', kind: 'create', title: 'Plugin task', requestKey: 'direct', ...request } as never,
    }),
    configure: (config: Record<string, unknown>) => writePluginTaskConfig(PLUGIN, config),
    hidePreferences() { Object.assign(ghost.manifest, { showTaskPreferences: false }); },
    holdMeta() {
      let release!: () => void;
      metaHold = new Promise<void>(resolve => { release = resolve; });
      return async () => { live = false; release(); await Promise.all(metaReads); };
    },
    admitting(change: ((body: Body) => Body) | undefined) { onAdmit = change; },
    created(result: Result) {
      assert.equal(result.ok, true, JSON.stringify(result));
      return row((result as Extract<Result, { ok: true }>).data.taskId as string);
    },
    refused(result: Result, code: string) {
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal((result as Extract<Result, { ok: false }>).error.code, code);
    },
  };
}

test('a create without a route uses the plugin task model and folder, and an isolated create skips the folder', async t => {
  const f = await setup(t);
  const folder = await fs.realpath(await fs.mkdtemp(path.join(f.profile, 'project-')));
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(folder, Date.now());
  f.configure({ agentKind: 'codex', model: 'gpt-5.4', providerId: 'xd', effort: 'high', workingDir: folder });
  const caps = await f.send({ kind: 'capabilities' });
  assert.equal(caps.ok, true);
  assert.deepEqual(
    [caps.ok && caps.data.pluginDefaultModel, caps.ok && caps.data.autoTitle, caps.ok && caps.data.createPermissionMode],
    [false, true, true],
  );
  const stored = normalizeWorkingDirForStorage(folder);
  assert.deepEqual(f.created(await f.create()), {
    title: 'Plugin task', agentKind: 'codex', model: 'gpt-5.4', providerId: 'xd', effort: 'high', permissionMode: 'ask',
    workingDir: stored, projectDir: stored, workspaceKind: 'project',
  });
  const isolated = f.created(await f.create({ isolatedWorkspace: true }));
  assert.notEqual(isolated.workingDir, stored);
  assert.deepEqual([isolated.projectDir, isolated.workspaceKind, isolated.model], [null, 'dialogue', 'gpt-5.4']);
  assert.deepEqual(f.aux.reported, []);
  f.admitting(body => { f.hidePreferences(); return body; });
  f.refused(await f.create(), 'PERMISSION_DENIED');
  assert.equal(f.tasks(), 2);
});

test('a project saved in another spelling admits the task under its stored folder, and a different folder is still refused', async t => {
  const f = await setup(t);
  const folder = await fs.realpath(await fs.mkdtemp(path.join(f.profile, 'project-')));
  const other = await fs.realpath(await fs.mkdtemp(path.join(f.profile, 'other-')));
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(`${folder}${path.sep}`, Date.now());
  f.configure({ agentKind: 'codex', model: 'gpt-5.4', providerId: 'xd', effort: 'high', workingDir: folder });
  const stored = normalizeWorkingDirForStorage(folder);
  const created = f.created(await f.create());
  assert.deepEqual([created.workingDir, created.projectDir, created.workspaceKind], [stored, stored, 'project']);
  f.admitting(body => ({ ...body, projectDir: other }));
  f.refused(await f.create(), 'ROUTE_UNAVAILABLE');
  assert.equal(f.tasks(), 1);
});

test('an open plugin route takes the auxiliary model, then the lightest new-task model, and never invents one', async t => {
  const f = await setup(t, { showTaskPreferences: false });
  f.configure({ agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'high', permissionMode: 'bypassPermissions' });
  const auxiliary = f.created(await f.create());
  assert.deepEqual([auxiliary.agentKind, auxiliary.model, auxiliary.effort, auxiliary.permissionMode], ['codex', 'gpt-5.4-mini', 'low', 'ask']);
  assert.ok(f.aux.reported.length > 0 && f.aux.reported.every(entry => entry === null));
  const independent = f.created(await f.create({ permissionMode: 'auto' }));
  assert.deepEqual([independent.model, independent.permissionMode], ['gpt-5.4-mini', 'auto']);
  assert.ok(f.aux.reported.every(entry => entry === null));
  f.aux.refs = [encodeCatalogModelPin({ agentKind: 'codex', providerId: 'xd', model: 'retired-model' })];
  f.refused(await f.create(), 'ROUTE_UNAVAILABLE');
  assert.equal(f.tasks(), 2);
  t.after(() => setNewMakerDraftCache({ lastByVendor: {}, fastModeByModel: {}, effortByModel: {} }, activeOwnerScopeKey()));
  setNewMakerDraftCache({
    lastByVendor: {}, fastModeByModel: {}, effortByModel: {},
    selectedRoute: { harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'high', fastMode: false },
  }, activeOwnerScopeKey());
  const fallback = f.created(await f.create());
  assert.deepEqual([fallback.agentKind, fallback.model, fallback.providerId, fallback.effort], ['cc', 'claude-sonnet-4-6', 'xd', 'low']);
  assert.deepEqual(f.aux.reported.at(-1), {
    agentKind: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'low', fastMode: false,
  });
});

test('saved routes the Host cannot run are refused instead of replaced by another model', async t => {
  const f = await setup(t);
  for (const config of [
    { modelGroup: 'team-group' },
    { ...route, agentDeviceId: 'peer-mac' },
    { agentKind: 'acp', providerId: 'acp-plugin:engine', model: 'engine-model' },
  ]) {
    f.configure(config);
    f.refused(await f.create(), 'UNSUPPORTED_CAPABILITY');
  }
  f.configure({});
  assert.throws(() => f.prepare({ callId: 'card-call' }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.tasks(), 0);
  assert.deepEqual(f.aux.reported, []);
});

test('a requested permission must stay within the plugin dispatch cap until the task is written', async t => {
  const f = await setup(t);
  f.refused(await f.create({ route, permissionMode: 'bypassPermissions' }), 'PERMISSION_DENIED');
  f.configure({ permissionMode: 'auto' });
  assert.equal(f.created(await f.create({ route, permissionMode: 'ask' })).permissionMode, 'ask');
  assert.equal(f.created(await f.create({ route, permissionMode: 'auto' })).permissionMode, 'auto');
  assert.equal(f.created(await f.create({ route })).permissionMode, 'auto');
  f.refused(await f.create({ route, permissionMode: 'bypassPermissions' }), 'PERMISSION_DENIED');
  f.configure({ permissionMode: 'bypassPermissions' });
  f.admitting(body => { f.configure({ permissionMode: 'ask' }); return body; });
  f.refused(await f.create({ route, permissionMode: 'bypassPermissions' }), 'PERMISSION_DENIED');
  f.configure({ permissionMode: 'bypassPermissions' });
  f.admitting(body => ({ ...body, permissionMode: 'auto' }));
  f.refused(await f.create({ route, permissionMode: 'bypassPermissions' }), 'ROUTE_UNAVAILABLE');
  f.admitting(undefined);
  assert.equal(f.created(await f.create({ route, permissionMode: 'bypassPermissions' })).permissionMode, 'bypassPermissions');
  assert.equal(f.tasks(), 4);
});

test('with task preferences hidden, saved preferences no longer limit new or existing tasks', async t => {
  const f = await setup(t);
  f.configure({ permissionMode: 'auto' });
  const earlier = await f.create({ route, permissionMode: 'auto' });
  assert.equal(f.created(earlier).permissionMode, 'auto');
  f.hidePreferences();
  f.configure({ permissionMode: 'plan' });
  const hidden = await f.create({ route });
  assert.equal(f.created(hidden).permissionMode, 'ask');
  const task = (hidden as Extract<Result, { ok: true }>).data;
  const sent = await f.send({ kind: 'send', taskId: task.taskId, expectedRevision: task.revision, text: 'Start', requestKey: 'hidden-first' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const wider = (earlier as Extract<Result, { ok: true }>).data;
  const widerSent = await f.send({
    kind: 'send', taskId: wider.taskId, expectedRevision: wider.revision, text: 'Start', requestKey: 'hidden-wider',
  });
  assert.equal(widerSent.ok, true, JSON.stringify(widerSent));
});

test('a plugin with hidden task preferences creates tasks with the permission it requests', async t => {
  const f = await setup(t, { showTaskPreferences: false });
  f.configure({ permissionMode: 'plan' });
  const autonomous = f.created(await f.create({ route, permissionMode: 'auto' }));
  assert.equal(autonomous.permissionMode, 'auto');
  const full = f.created(await f.create({ route, permissionMode: 'bypassPermissions' }));
  assert.equal(full.permissionMode, 'bypassPermissions');
  const fallback = f.created(await f.create({ route }));
  assert.equal(fallback.permissionMode, 'ask');
  const auto = await f.create({ route, permissionMode: 'auto' });
  const data = (auto as Extract<Result, { ok: true }>).data;
  const sent = await f.send({
    kind: 'send', taskId: data.taskId, expectedRevision: data.revision, text: 'Start', requestKey: 'hidden-auto-send',
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
});

test('capabilities list requestable create permissions for current settings and create denials name the exceeded ceiling', async t => {
  const f = await setup(t);
  const modes = async () => {
    const caps = await f.send({ kind: 'capabilities' });
    assert.equal(caps.ok, true, JSON.stringify(caps));
    return (caps as Extract<Result, { ok: true }>).data.createPermissionModes;
  };
  assert.deepEqual(await modes(), ['ask']);
  const deniedAuto = await f.create({ route, permissionMode: 'auto' });
  assert.equal(deniedAuto.ok, false);
  assert.deepEqual((deniedAuto as Extract<Result, { ok: false }>).error, {
    code: 'PERMISSION_DENIED',
    message: 'Requested permission exceeds plugin dispatch policy',
    retryable: false,
    reason: 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY',
    requiredPermissionMode: 'auto',
  });
  f.configure({ permissionMode: 'auto' });
  assert.deepEqual(await modes(), ['ask', 'auto']);
  assert.equal(f.created(await f.create({ route, permissionMode: 'auto' })).permissionMode, 'auto');
  const deniedBypass = await f.create({ route, permissionMode: 'bypassPermissions' });
  assert.equal(deniedBypass.ok, false);
  assert.equal((deniedBypass as Extract<Result, { ok: false }>).error.requiredPermissionMode, 'bypassPermissions');
  f.configure({ permissionMode: 'bypassPermissions' });
  assert.deepEqual(await modes(), ['ask', 'auto', 'bypassPermissions']);
  assert.equal(f.created(await f.create({ route, permissionMode: 'bypassPermissions' })).permissionMode, 'bypassPermissions');
  f.configure({ permissionMode: 'plan' });
  assert.deepEqual(await modes(), []);
  const deniedPlan = await f.create({ route, permissionMode: 'ask' });
  assert.equal(deniedPlan.ok, false);
  assert.equal((deniedPlan as Extract<Result, { ok: false }>).error.reason, 'PERMISSION_MODE_EXCEEDS_PLUGIN_POLICY');
  assert.equal((deniedPlan as Extract<Result, { ok: false }>).error.requiredPermissionMode, 'ask');
  f.configure({ permissionMode: 'bypassPermissions' });
  assert.deepEqual(await modes(), ['ask', 'auto', 'bypassPermissions']);
  f.configure({ permissionMode: 'ask' });
  assert.equal((await f.create({ route, permissionMode: 'bypassPermissions' })).ok, false);
});

test('hidden task preferences advertise all three requestable permissions and accept them on create', async t => {
  const f = await setup(t, { showTaskPreferences: false });
  f.configure({ permissionMode: 'plan' });
  const caps = await f.send({ kind: 'capabilities' });
  assert.equal(caps.ok, true, JSON.stringify(caps));
  assert.deepEqual((caps as Extract<Result, { ok: true }>).data.createPermissionModes,
    ['ask', 'auto', 'bypassPermissions']);
  assert.equal(f.created(await f.create({ route, permissionMode: 'bypassPermissions' })).permissionMode, 'bypassPermissions');
});

test('an auto-titled task opens with the draft title and asks for a title after its first send', async t => {
  const f = await setup(t);
  const result = await f.create({ route, title: undefined, autoTitle: true });
  const created = f.created(result);
  assert.equal(created.title, DEFAULT_DRAFT_SESSION_TITLE);
  assert.deepEqual(f.titles, []);
  const { taskId, revision } = (result as Extract<Result, { ok: true }>).data;
  const sent = await f.send({ kind: 'send', taskId, expectedRevision: revision, text: 'Plan the release', requestKey: 'first' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const deadline = Date.now() + 5_000;
  while (f.titles.length === 0) {
    assert.ok(Date.now() < deadline, 'auto title was not scheduled');
    // real-wait: the title port reads the stored session before scheduling.
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(f.titles, [[taskId, 'Plan the release', 'claude-code']]);

  const late = await f.create({ route, title: undefined, autoTitle: true });
  const lateTask = (late as Extract<Result, { ok: true }>).data;
  const revoke = f.holdMeta();
  const lateSend = await f.send({ kind: 'send', taskId: lateTask.taskId, expectedRevision: lateTask.revision, text: 'Too late', requestKey: 'late' });
  assert.equal(lateSend.ok, true, JSON.stringify(lateSend));
  await revoke();
  // real-wait: lets the title port finish after the session read settles.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.titles.length, 1);
});

test('a create without a route honors an unmigrated legacy pin without mutating preference files', async t => {
  const f = await setup(t);
  const cindyPath = ownerScopedUserDataPath('ghost-cindy-prefs.json');
  const errandPath = ownerScopedUserDataPath('ghost-errand-prefs.json');
  const legacyJson = JSON.stringify({ overrides: { [PLUGIN]: { 'text.oneshot': 'cat:xd:codex:gpt-5.4' } } });
  const errandJson = JSON.stringify({ errand: { [PLUGIN]: { permissionMode: 'auto' } } });
  await fs.mkdir(path.dirname(cindyPath), { recursive: true });
  await fs.writeFile(cindyPath, legacyJson);
  await fs.writeFile(errandPath, errandJson);

  const created = f.created(await f.create());
  assert.deepEqual(
    [created.agentKind, created.model, created.providerId, created.permissionMode],
    ['codex', 'gpt-5.4', 'xd', 'auto'],
  );
  assert.equal(await fs.readFile(cindyPath, 'utf8'), legacyJson);
  assert.equal(await fs.readFile(errandPath, 'utf8'), errandJson);
  assert.deepEqual(f.aux.reported, []);

  let changed = false;
  const migratedErrandJson = JSON.stringify({
    errand: { [PLUGIN]: { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4', permissionMode: 'auto' } },
  });
  f.admitting(body => {
    if (!changed) {
      changed = true;
      fsSync.writeFileSync(errandPath, migratedErrandJson);
      fsSync.rmSync(cindyPath);
    }
    return body;
  });
  const seamlesslyMigrated = f.created(await f.create());
  assert.deepEqual(
    [seamlesslyMigrated.agentKind, seamlesslyMigrated.model, seamlesslyMigrated.providerId, seamlesslyMigrated.permissionMode],
    ['codex', 'gpt-5.4', 'xd', 'auto'],
  );

  await fs.writeFile(cindyPath, legacyJson);
  await fs.writeFile(errandPath, errandJson);
  let mutated = false;
  f.admitting(body => {
    if (!mutated) {
      mutated = true;
      fsSync.writeFileSync(
        cindyPath,
        JSON.stringify({ overrides: { [PLUGIN]: { 'text.oneshot': 'cat:xd:claude-code:claude-sonnet-4-6' } } }),
      );
    }
    return body;
  });
  f.refused(await f.create(), 'PERMISSION_DENIED');

  f.admitting(undefined);
  await fs.writeFile(cindyPath, legacyJson);
  await fs.writeFile(errandPath, errandJson);
  f.hidePreferences();
  const hidden = f.created(await f.create());
  assert.deepEqual(
    [hidden.agentKind, hidden.model, hidden.providerId, hidden.permissionMode],
    ['codex', 'gpt-5.4-mini', 'xd', 'ask'],
  );
  assert.equal(await fs.readFile(cindyPath, 'utf8'), legacyJson);
  assert.equal(await fs.readFile(errandPath, 'utf8'), errandJson);
});

test('a Host without the default route, title or model ports keeps refusing those creates', async t => {
  const f = await setup(t, { ports: false });
  const caps = await f.send({ kind: 'capabilities' });
  assert.deepEqual([caps.ok && caps.data.autoTitle, caps.ok && caps.data.createPermissionMode], [false, true]);
  f.refused(await f.create(), 'UNSUPPORTED_CAPABILITY');
  f.refused(await f.create({ route, title: undefined, autoTitle: true }), 'UNSUPPORTED_CAPABILITY');
  assert.equal(f.created(await f.create({ route })).model, route.model);
});
