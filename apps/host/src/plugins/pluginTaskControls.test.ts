import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildRegistry, type Catalog, type CatalogModel, type Provider, type ProviderView } from '@cindy/model-providers';
import {
  clearModelVisibilityMirror,
  setModelVisibilityMirror,
} from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../../desktop/src/main/localDb/archiveBusyGuard.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { createHostPluginTaskFocus } from '../agent/wave4/pluginTaskFocusCore.js';
import { createHostPluginTaskControls } from '../assembly/plugin-task-controls.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import type { HostPluginTaskRuntimeControl, HostPluginTaskWindow } from './pluginTaskControlsCore.js';

const OWNER = 'local-owner';
const PLUGIN = 'tasks-plugin';
const OTHER = 'other-plugin';

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; retryable: boolean } };

function ghost(id: string): InstalledGhost {
  return {
    enabled: true,
    manifest: { id, name: id, agent: { tasks: true } },
    approval: { state: 'approved', revision: `rev-${id}` },
    taskCapabilityApproved: true,
  } as unknown as InstalledGhost;
}

function catalogViews() {
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id, name: id, contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', ...extra,
  });
  const provider: Provider = {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never,
      codex: { wireProtocol: 'openai-responses', authStrategy: 'api_key' } as never,
      pi: { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never,
    },
    models: {
      'claude-code': [model('claude-sonnet-4-6', { supportsFastMode: true }), model('claude-opus-4-6')],
      codex: [model('gpt-5.4', { efforts: ['low', 'medium'], defaultEffort: 'high' })],
      pi: [model('pi-sonnet-4-6')],
    },
  };
  return buildRegistry({ providers: [provider] } as Catalog, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} });
}

async function fixture(t: TestContext, opts: {
  runtime?: HostPluginTaskRuntimeControl;
  updateSession?: (id: string, patch: Record<string, unknown>, options: undefined, assertAllowed: () => void) => Promise<unknown>;
  window?: HostPluginTaskWindow;
  busy?: Set<string>;
  pending?: Set<string>;
  views?: ProviderView[];
} = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-controls-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'tasks.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });

  db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at)
    VALUES
      ('ptask-1', 'cc', 'Task One', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'plugin', 'active', 1000, 1000),
      ('ptask-acp', 'acp', 'Engine Task', 'default', '', 0, 'ask', 0, 'acp-plugin:demo', 'plugin', 'active', 1100, 1100),
      ('ptask-done', 'cc', 'Done Task', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'plugin', 'archived', 1200, 1200),
      ('ptask-other', 'cc', 'Other Task', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'plugin', 'active', 1300, 1300)
  `).run();
  db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, agent_device_id, source, status, created_at, updated_at)
    VALUES ('ptask-remote', 'cc', 'Remote Task', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'device-2', 'plugin', 'active', 1400, 1400)
  `).run();
  db.prepare(`
    INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES
      ('ptask-1', ?, 'create', 'ptask-1', 'rk-1', 'fp-1', '{}', 0, 1000),
      ('ptask-acp', ?, 'create', 'ptask-acp', 'rk-2', 'fp-2', '{}', 0, 1100),
      ('ptask-done', ?, 'create', 'ptask-done', 'rk-3', 'fp-3', '{}', 0, 1200),
      ('ptask-other', ?, 'create', 'ptask-other', 'rk-4', 'fp-4', '{}', 0, 1300),
      ('ptask-remote', ?, 'create', 'ptask-remote', 'rk-5', 'fp-5', '{}', 0, 1400)
  `).run(PLUGIN, PLUGIN, PLUGIN, OTHER, PLUGIN);

  const busy = opts.busy ?? new Set<string>();
  const pending = opts.pending ?? new Set<string>();
  const tasks = {
    idle: (id: string) => !busy.has(id),
    drain: async () => {},
    bind: () => () => {},
    queue: () => ({
      inspect: async (id: string) => ({
        execution: busy.has(id) ? { instanceId: 'live', turn: 1 } : null,
        pending: pending.has(id) ? [{ clientId: 'queued' }] : [],
      }),
    }),
  } as unknown as NonNullable<HostPluginTaskExecutionPorts['tasks']>;
  const execution: HostPluginTaskExecutionPorts = { capture: () => () => {}, tasks, sessionCreated() {} };
  const controls = opts.runtime || opts.updateSession ? {
    ...(opts.updateSession ? { archive: createHostPluginTaskControls({
      sessionControl: () => ({ ...opts.runtime!, async applyPendingAgentSwitch() {} }),
      pendingSwitch: () => undefined,
      runtimeProfiles: async () => null,
      updateSession: () => opts.updateSession!,
    }).archive } : {}),
    ...(opts.runtime ? { runtime: opts.runtime } : {}),
  } : undefined;
  const ghosts = new Map([[PLUGIN, ghost(PLUGIN)], [OTHER, ghost(OTHER)]]);
  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    execution: () => execution,
    taskControls: () => controls,
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status request'); },
      warn() {},
    },
    taskWindow: () => opts.window,
    modelRouteSources: () => ({ localViews: async () => opts.views ?? catalogViews(), localAgents: () => ['claude-code', 'codex'] }),
    ownerRoot: () => profile,
    getGhost: id => ghosts.get(id) ?? null,
    availableGhosts: () => [...ghosts.values()],
    getSession: () => undefined,
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
  });
  cleanup.after(() => queries.close());
  const state = { writable: true };
  const ctx = {
    isLive: () => true,
    canWrite: () => state.writable,
    isDbOwnerCurrent: () => true,
    isBoundaryPending: () => false,
  };
  const send = (payload: Record<string, unknown>, plugin = PLUGIN) =>
    queries.handleTasksRequest(plugin, { type: 'tasks-request', ...payload }, ctx) as Promise<Result>;
  const row = (id: string) => db.prepare('SELECT agent_kind, agent_device_id, model, provider_id, effort, status FROM sessions WHERE id = ?').get(id) as {
    agent_kind: string; agent_device_id: string | null; model: string; provider_id: string; effort: string; status: string;
  };
  return { db, send, state, row, busy, pending };
}

function failure(result: Result) {
  assert.equal(result.ok, false, JSON.stringify(result));
  return (result as Extract<Result, { ok: false }>).error;
}

function data<T>(result: Result): T {
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as Extract<Result, { ok: true }>).data as T;
}

function fakeRuntime(f: () => Awaited<ReturnType<typeof fixture>>, hooks: { beforeWrite?(): void; defer?(): boolean } = {}) {
  const writes: Array<{ expectedGeneration: number; patch: Record<string, unknown> }> = [];
  const pending = new Map<string, Record<string, unknown>>();
  const switches = new Map<string, unknown>();
  const effective = (id: string) => {
    const row = f().row(id);
    return {
      agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind, agentDeviceId: row.agent_device_id,
      model: row.model, providerId: row.provider_id, effort: row.effort, fastMode: false,
    };
  };
  const mutation = (id: string) => (pending.has(id) ? { profile: pending.get(id) } : null);
  const runtime: HostPluginTaskRuntimeControl = {
    readPendingSwitch: id => switches.get(id) as never,
    async applyPendingSwitch() {},
    async readRuntimeProfiles(id) {
      if (!['cc', 'codex', 'pi'].includes(f().row(id).agent_kind)) return null;
      return { effective: effective(id), pendingMutation: mutation(id) } as never;
    },
    async getSessionRuntime({ targetSessionId }) {
      return {
        ok: true,
        runtime: { runtimeGeneration: 7 + writes.length, effectiveProfile: effective(targetSessionId), pendingMutation: mutation(targetSessionId) },
      } as never;
    },
    async setSessionRuntime(params) {
      await params.beforeMutation();
      hooks.beforeWrite?.();
      await params.beforeMutation();
      writes.push({ expectedGeneration: params.expectedGeneration, patch: { ...params.patch } });
      const id = params.targetSessionId;
      const next = {
        ...(pending.get(id) ?? effective(id)),
        ...(params.patch.harness ? { agentKind: params.patch.harness } : {}),
        model: params.patch.model, providerId: params.patch.providerId, effort: params.patch.effort ?? '', fastMode: params.patch.fastMode,
      };
      if (hooks.defer?.()) {
        pending.set(id, next);
        return { ok: true, status: 'deferred' };
      }
      pending.delete(id);
      const agent = next.agentKind === 'claude-code' ? 'cc' : next.agentKind;
      f().db.prepare('UPDATE sessions SET model = ?, provider_id = ?, effort = ?, agent_kind = ? WHERE id = ?')
        .run(next.model, next.providerId, next.effort, agent, id);
      return { ok: true, status: 'applied' };
    },
  };
  return { runtime, writes, pending, switches };
}

test('models lists only the local routes this Host can run, in the Desktop option shape', async t => {
  const f = await fixture(t);
  const caps = data<{ operations: string[] }>(await f.send({ kind: 'capabilities' }));
  assert.ok(caps.operations.includes('models'));
  for (const op of ['setModel', 'open', 'archive']) assert.equal(caps.operations.includes(op), false, op);
  const { models } = data<{ models: Array<{ id: string; route: Record<string, unknown>; efforts: string[]; supportsFastMode: boolean }> }>(
    await f.send({ kind: 'models' }));
  assert.deepEqual(models.map(option => option.id), [
    JSON.stringify(['claude', 'xd', 'claude-sonnet-4-6']),
    JSON.stringify(['claude', 'xd', 'claude-opus-4-6']),
    JSON.stringify(['codex', 'xd', 'gpt-5.4']),
  ]);
  assert.deepEqual(models[0], {
    id: JSON.stringify(['claude', 'xd', 'claude-sonnet-4-6']),
    route: { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
    efforts: ['low', 'medium', 'high'],
    supportsFastMode: true,
  });
  assert.equal(models[2]!.route.effort, '', 'a default effort the model does not offer is dropped');
  assert.equal(models[1]!.supportsFastMode, false);
});

test('models omits hidden models, honors visibility overrides, and skips providers with discovery failures', async t => {
  clearModelVisibilityMirror();
  t.after(() => clearModelVisibilityMirror());
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id, name: id, contextWindow: 200_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', ...extra,
  });
  const healthy: Provider = {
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
      'claude-code': [
        model('claude-sonnet-4-6'),
        model('claude-opus-4-6'),
        model('claude-opus-4-5', { defaultEnabled: false }),
        model('claude-haiku-4-5', { defaultEnabled: false }),
      ],
      codex: [model('gpt-5.4')],
    },
  };
  const failed: Provider = {
    id: 'openai',
    name: 'OpenAI',
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'apiKey' },
    routing: {
      codex: { wireProtocol: 'openai-responses', authStrategy: 'api_key' } as never,
    },
    models: {
      codex: [model('gpt-5.4')],
    },
  };
  const views = buildRegistry(
    { providers: [healthy, failed] } as Catalog,
    { xd: true, openai: true },
    { openai: { kind: 'unauthorized', at: '2026-12-22T00:00:00.000Z' } },
    { disabledModels: {}, disabledProviders: {} },
  );
  const f = await fixture(t, { views });

  const beforeMirror = data<{ models: Array<{ id: string }> }>(await f.send({ kind: 'models' }));
  assert.deepEqual(beforeMirror.models.map(option => option.id), [
    JSON.stringify(['claude', 'xd', 'claude-sonnet-4-6']),
    JSON.stringify(['claude', 'xd', 'claude-opus-4-6']),
    JSON.stringify(['codex', 'xd', 'gpt-5.4']),
  ]);

  setModelVisibilityMirror({
    'claude-code:xd:claude-opus-4-6': false,
    'claude-code:xd:claude-haiku-4-5': true,
    'codex:openai:gpt-5.4': true,
  }, { fallback: true });
  const afterMirror = data<{ models: Array<{ id: string }> }>(await f.send({ kind: 'models' }));
  assert.deepEqual(afterMirror.models.map(option => option.id), [
    JSON.stringify(['claude', 'xd', 'claude-sonnet-4-6']),
    JSON.stringify(['claude', 'xd', 'claude-haiku-4-5']),
    JSON.stringify(['codex', 'xd', 'gpt-5.4']),
  ]);
});

test('setModel moves an owned local task to another local route through session control', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const { runtime, writes } = fakeRuntime(() => f);
  f = await fixture(t, { runtime });
  assert.ok(data<{ operations: string[] }>(await f.send({ kind: 'capabilities' })).operations.includes('setModel'));
  const task = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));

  const same = data<{ status: string; task: PluginTaskView }>(await f.send({
    kind: 'setModel', taskId: 'ptask-1', expectedRevision: task.revision,
    route: { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'high', fastMode: false },
  }));
  assert.equal(same.status, 'applied');
  assert.deepEqual(writes.at(-1), {
    expectedGeneration: 7,
    patch: { model: 'claude-opus-4-6', providerId: 'xd', effort: 'high', fastMode: false },
  });
  assert.equal(same.task.resolvedConfig.model, 'claude-opus-4-6');
  assert.notEqual(same.task.revision, task.revision);

  const switched = data<{ status: string; task: PluginTaskView }>(await f.send({
    kind: 'setModel', taskId: 'ptask-1', expectedRevision: same.task.revision,
    route: { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4', effort: 'low', fastMode: false },
  }));
  assert.equal(writes.at(-1)!.patch.harness, 'codex');
  assert.equal(switched.task.resolvedConfig.agentKind, 'codex');
  assert.equal(f.row('ptask-1').agent_kind, 'codex');
});

test('setModel refuses routes and tasks the Host cannot run before touching the runtime', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const { runtime, writes } = fakeRuntime(() => f);
  f = await fixture(t, { runtime });
  const task = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));
  const local = { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'high', fastMode: false };
  const attempt = (route: unknown, taskId = 'ptask-1', revision = task.revision, plugin = PLUGIN) =>
    f.send({ kind: 'setModel', taskId, expectedRevision: revision, route }, plugin);

  assert.equal(failure(await attempt('plugin-default')).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(failure(await attempt({ ...local, modelGroup: 'group-1' })).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(failure(await attempt({ ...local, agentDeviceId: 'device-2' })).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(failure(await attempt({ ...local, agentKind: 'acp', providerId: 'acp-plugin:demo', model: 'default' })).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(failure(await attempt({ ...local, agentKind: 'pi', model: 'pi-sonnet-4-6' })).code, 'ROUTE_UNAVAILABLE');
  assert.equal(failure(await attempt({ ...local, model: 'missing-model' })).code, 'ROUTE_UNAVAILABLE');
  assert.equal(failure(await attempt(local, 'ptask-1', task.revision + 1)).code, 'STALE_REVISION');
  assert.equal(failure(await attempt(local, 'ptask-other')).code, 'TASK_NOT_FOUND');
  assert.equal(failure(await attempt(local, 'ptask-1', task.revision, OTHER)).code, 'TASK_NOT_FOUND');
  const done = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-done' }));
  assert.equal(failure(await attempt(local, 'ptask-done', done.revision)).code, 'TASK_BUSY');
  const engine = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-acp' }));
  assert.equal(failure(await attempt(local, 'ptask-acp', engine.revision)).code, 'UNSUPPORTED_CAPABILITY');
  const remote = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-remote' }));
  assert.equal(remote.resolvedConfig.agentDeviceId, 'device-2');
  assert.equal(failure(await attempt(local, 'ptask-remote', remote.revision)).code, 'UNSUPPORTED_CAPABILITY');
  f.state.writable = false;
  assert.equal(failure(await attempt(local)).code, 'PERMISSION_DENIED');
  assert.equal(writes.length, 0);
  assert.equal(f.row('ptask-1').model, 'claude-sonnet-4-6');
});

test('a deferred setModel moves the task revision, so a request carrying the old revision is refused', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  let defer = true;
  const fake = fakeRuntime(() => f, { defer: () => defer });
  f = await fixture(t, { runtime: fake.runtime });
  const task = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));
  const opus = { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'high', fastMode: false };
  const codex = { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4', effort: 'low', fastMode: false };

  const deferred = data<{ status: string; task: PluginTaskView }>(await f.send({
    kind: 'setModel', taskId: 'ptask-1', expectedRevision: task.revision, route: opus,
  }));
  assert.equal(deferred.status, 'deferred');
  assert.equal(f.row('ptask-1').model, 'claude-sonnet-4-6');
  assert.equal(deferred.task.resolvedConfig.model, 'claude-opus-4-6');
  assert.notEqual(deferred.task.revision, task.revision);
  const read = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));
  assert.deepEqual([read.resolvedConfig.model, read.revision], ['claude-opus-4-6', deferred.task.revision]);

  const stale = failure(await f.send({ kind: 'setModel', taskId: 'ptask-1', expectedRevision: task.revision, route: codex }));
  assert.equal(stale.code, 'STALE_REVISION');
  assert.equal(fake.writes.length, 1);
  assert.equal(fake.pending.get('ptask-1')?.model, 'claude-opus-4-6');

  defer = false;
  const applied = data<{ status: string; task: PluginTaskView }>(await f.send({
    kind: 'setModel', taskId: 'ptask-1', expectedRevision: deferred.task.revision, route: codex,
  }));
  assert.equal(applied.status, 'applied');
  assert.equal(fake.writes.length, 2);
  assert.equal(fake.writes[1]!.patch.harness, 'codex');
  assert.equal(f.row('ptask-1').agent_kind, 'codex');
  assert.equal(applied.task.resolvedConfig.model, 'gpt-5.4');
});

test('a staged Agent switch counts toward the task revision before setModel writes', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const fake = fakeRuntime(() => f);
  f = await fixture(t, { runtime: fake.runtime });
  const before = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));
  fake.switches.set('ptask-1', { targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'xd', effort: 'low', fastMode: false });
  const staged = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));
  assert.deepEqual([staged.resolvedConfig.agentKind, staged.resolvedConfig.model], ['codex', 'gpt-5.4']);
  assert.notEqual(staged.revision, before.revision);
  const opus = { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'high', fastMode: false };
  assert.equal(failure(await f.send({ kind: 'setModel', taskId: 'ptask-1', expectedRevision: before.revision, route: opus })).code, 'STALE_REVISION');
  assert.equal(fake.writes.length, 0);
  fake.switches.set('ptask-1', { targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'xd', effort: 'low', fastMode: false, configStaged: true });
  assert.equal(data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' })).revision, before.revision);
});

test('setModel still refuses a device-bound task whose pending selection points at this Host', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const fake = fakeRuntime(() => f);
  f = await fixture(t, { runtime: fake.runtime });
  fake.pending.set('ptask-remote', {
    agentKind: 'claude-code', agentDeviceId: null, model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'high', fastMode: false,
  });
  const task = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-remote' }));
  assert.equal(task.resolvedConfig.agentDeviceId, undefined);
  const opus = { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'high', fastMode: false };
  const refused = failure(await f.send({ kind: 'setModel', taskId: 'ptask-remote', expectedRevision: task.revision, route: opus }));
  assert.equal(refused.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(fake.writes.length, 0);
  assert.deepEqual([f.row('ptask-remote').agent_device_id, f.row('ptask-remote').model], ['device-2', 'claude-sonnet-4-6']);
  assert.equal(fake.pending.get('ptask-remote')?.model, 'claude-sonnet-4-6');
});

test('setModel stops when write authority moves away before the runtime write', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const { runtime, writes } = fakeRuntime(() => f, { beforeWrite() { f.state.writable = false; } });
  f = await fixture(t, { runtime });
  const task = data<PluginTaskView>(await f.send({ kind: 'get', taskId: 'ptask-1' }));
  const error = failure(await f.send({
    kind: 'setModel', taskId: 'ptask-1', expectedRevision: task.revision,
    route: { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'high', fastMode: false },
  }));
  assert.equal(error.code, 'PERMISSION_DENIED');
  assert.equal(writes.length, 0);
  assert.equal(f.row('ptask-1').model, 'claude-sonnet-4-6');
});

test('archive settles an idle owned task once and refuses busy, foreign or read-only requests', async t => {
  const calls: string[] = [];
  let f!: Awaited<ReturnType<typeof fixture>>;
  let rejectBusy = false;
  f = await fixture(t, {
    async updateSession(id, patch, _options, assertAllowed) {
      calls.push(id);
      assertAllowed();
      if (rejectBusy) throw createIpcError('PRECONDITION_FAILED', TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
      assert.deepEqual(patch, { status: 'archived' });
      f.db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(id);
    },
  });
  assert.ok(data<{ operations: string[] }>(await f.send({ kind: 'capabilities' })).operations.includes('archive'));

  f.pending.add('ptask-1');
  assert.equal(failure(await f.send({ kind: 'archive', taskId: 'ptask-1' })).code, 'TASK_BUSY');
  f.pending.delete('ptask-1');
  f.busy.add('ptask-1');
  assert.equal(failure(await f.send({ kind: 'archive', taskId: 'ptask-1' })).code, 'TASK_BUSY');
  f.busy.delete('ptask-1');
  assert.deepEqual(calls, []);

  rejectBusy = true;
  const blocked = failure(await f.send({ kind: 'archive', taskId: 'ptask-1' }));
  assert.equal(blocked.code, 'TASK_BUSY');
  rejectBusy = false;

  assert.equal(failure(await f.send({ kind: 'archive', taskId: 'ptask-other' })).code, 'TASK_NOT_FOUND');
  f.state.writable = false;
  assert.equal(failure(await f.send({ kind: 'archive', taskId: 'ptask-1' })).code, 'PERMISSION_DENIED');
  f.state.writable = true;
  assert.equal(f.row('ptask-1').status, 'active');

  const archived = data<PluginTaskView>(await f.send({ kind: 'archive', taskId: 'ptask-1' }));
  assert.equal(archived.status, 'archived');
  assert.equal(f.row('ptask-1').status, 'archived');
  const again = data<PluginTaskView>(await f.send({ kind: 'archive', taskId: 'ptask-1' }));
  assert.equal(again.status, 'archived');
  assert.deepEqual(calls, ['ptask-1', 'ptask-1']);
});

test('archive does not write once the task turns busy or write authority moves away inside the update', async t => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  let during: () => void = () => {};
  f = await fixture(t, {
    async updateSession(id, _patch, _options, assertAllowed) {
      during();
      assertAllowed();
      f.db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(id);
    },
  });
  during = () => { f.busy.add('ptask-1'); };
  assert.equal(failure(await f.send({ kind: 'archive', taskId: 'ptask-1' })).code, 'TASK_BUSY');
  f.busy.delete('ptask-1');
  during = () => { f.state.writable = false; };
  assert.equal(failure(await f.send({ kind: 'archive', taskId: 'ptask-1' })).code, 'PERMISSION_DENIED');
  assert.equal(f.row('ptask-1').status, 'active');
});

test('open focuses the task in the original window and reports HOST_NOT_READY without one', async t => {
  const focused: string[] = [];
  let attached = true;
  let focusable = true;
  const f = await fixture(t, {
    window: {
      available: () => attached,
      async focus(id) {
        if (!attached || !focusable) return false;
        focused.push(id);
        return true;
      },
    },
  });
  assert.ok(data<{ operations: string[] }>(await f.send({ kind: 'capabilities' })).operations.includes('open'));
  assert.deepEqual(data(await f.send({ kind: 'open', taskId: 'ptask-1' })), { opened: true, taskId: 'ptask-1' });
  assert.equal(failure(await f.send({ kind: 'open', taskId: 'ptask-other' })).code, 'TASK_NOT_FOUND');
  f.state.writable = false;
  assert.deepEqual(data(await f.send({ kind: 'open', taskId: 'ptask-1' })), { opened: true, taskId: 'ptask-1' });
  focusable = false;
  const lost = failure(await f.send({ kind: 'open', taskId: 'ptask-1' }));
  assert.equal(lost.code, 'HOST_NOT_READY');
  assert.equal(lost.retryable, true);
  focusable = true;
  attached = false;
  const missing = failure(await f.send({ kind: 'open', taskId: 'ptask-1' }));
  assert.equal(missing.code, 'HOST_NOT_READY');
  assert.equal(missing.retryable, true);
  assert.deepEqual(focused, ['ptask-1', 'ptask-1']);
});

test('open reports HOST_NOT_READY when the original window fails focus after the availability check', async t => {
  const owner = { dataOwnerId: OWNER, ownerGeneration: 4 };
  const registration = { document: 'doc-main', owner, signal: new AbortController().signal };
  let outcome: 'reject' | 'stale' | 'ok' = 'reject';
  const requests: string[] = [];
  const focus = createHostPluginTaskFocus({
    readOwnerStamp: () => owner as never,
    selectMainDocument: () => ({ id: 1, registration, send: () => true }) as never,
    platform: () => ({
      canOpenPluginWorkspace: () => true,
      async focusPluginTask(request) {
        requests.push(request.sessionId);
        await Promise.resolve();
        if (outcome === 'reject') throw new Error('original window disconnected');
        return { assertCurrent() { if (outcome === 'stale') throw new Error('original window owner changed'); } };
      },
    }),
  });
  t.after(() => focus.close());
  const f = await fixture(t, { window: focus });
  const rejected = failure(await f.send({ kind: 'open', taskId: 'ptask-1' }));
  assert.equal(rejected.code, 'HOST_NOT_READY');
  assert.equal(rejected.retryable, true);
  outcome = 'stale';
  const stale = failure(await f.send({ kind: 'open', taskId: 'ptask-1' }));
  assert.equal(stale.code, 'HOST_NOT_READY');
  assert.equal(stale.retryable, true);
  outcome = 'ok';
  assert.deepEqual(data(await f.send({ kind: 'open', taskId: 'ptask-1' })), { opened: true, taskId: 'ptask-1' });
  assert.deepEqual(requests, ['ptask-1', 'ptask-1', 'ptask-1']);
});

test('the original-window task focus follows the current owner and document', async () => {
  const owner = { dataOwnerId: OWNER, ownerGeneration: 4 };
  const document = new AbortController();
  let current: typeof owner | null = owner;
  let registration = { document: 'doc-main', owner, signal: document.signal };
  let attached = true;
  const requests: Array<{ request: Record<string, unknown>; signal: AbortSignal }> = [];
  const focus = createHostPluginTaskFocus({
    readOwnerStamp: () => current as never,
    selectMainDocument: () => ({ id: 1, registration, send: () => true }) as never,
    platform: () => ({
      canOpenPluginWorkspace: () => attached,
      async focusPluginTask(request, signal) {
        requests.push({ request, signal });
        return { assertCurrent() {} };
      },
    }),
  });
  assert.equal(focus.available(), true);
  assert.equal(await focus.focus('ptask-1'), true);
  assert.deepEqual(requests[0]!.request, { documentId: 'doc-main', ownerGeneration: 4, sessionId: 'ptask-1' });
  attached = false;
  assert.equal(await focus.focus('ptask-1'), false);
  attached = true;
  current = { dataOwnerId: OWNER, ownerGeneration: 5 };
  assert.equal(focus.available(), false);
  current = owner;
  registration = { ...registration, owner: { dataOwnerId: 'someone-else', ownerGeneration: 4 } };
  assert.equal(await focus.focus('ptask-1'), false);
  registration = { ...registration, owner };
  document.abort();
  assert.equal(await focus.focus('ptask-1'), false);
  registration = { ...registration, signal: new AbortController().signal };
  assert.equal(await focus.focus('ptask-2'), true);
  focus.close();
  assert.equal(requests[1]!.signal.aborted, true);
  assert.equal(await focus.focus('ptask-2'), false);
  assert.equal(requests.length, 2);
});
