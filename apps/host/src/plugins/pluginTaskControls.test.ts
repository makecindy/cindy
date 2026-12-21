import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildRegistry, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../../desktop/src/main/localDb/archiveBusyGuard.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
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
} = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-controls-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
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
      sessionControl: () => opts.runtime!,
      pendingSwitch: () => undefined,
      updateSession: () => opts.updateSession!,
    }).archive } : {}),
    ...(opts.runtime ? { runtime: opts.runtime } : {}),
  } : undefined;
  const ghosts = new Map([[PLUGIN, ghost(PLUGIN)], [OTHER, ghost(OTHER)]]);
  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    execution: () => execution,
    taskControls: () => controls,
    taskWindow: () => opts.window,
    modelRouteSources: () => ({ localViews: async () => catalogViews(), localAgents: () => ['claude-code', 'codex'] }),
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
  const row = (id: string) => db.prepare('SELECT agent_kind, model, provider_id, effort, status FROM sessions WHERE id = ?').get(id) as {
    agent_kind: string; model: string; provider_id: string; effort: string; status: string;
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

function fakeRuntime(f: () => Awaited<ReturnType<typeof fixture>>, hooks: { beforeWrite?(): void } = {}) {
  const writes: Array<{ expectedGeneration: number; patch: Record<string, unknown> }> = [];
  const runtime: HostPluginTaskRuntimeControl = {
    readPendingSwitch: () => undefined,
    async getSessionRuntime({ targetSessionId }) {
      const row = f().row(targetSessionId);
      return {
        ok: true,
        runtime: {
          runtimeGeneration: 7,
          effectiveProfile: {
            agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
            model: row.model, providerId: row.provider_id, effort: row.effort, fastMode: false,
          },
          pendingMutation: null,
        },
      } as never;
    },
    async setSessionRuntime(params) {
      await params.beforeMutation();
      hooks.beforeWrite?.();
      await params.beforeMutation();
      writes.push({ expectedGeneration: params.expectedGeneration, patch: { ...params.patch } });
      const agent = params.patch.harness === 'claude-code' ? 'cc' : params.patch.harness;
      f().db.prepare('UPDATE sessions SET model = ?, provider_id = ?, effort = ?, agent_kind = COALESCE(?, agent_kind) WHERE id = ?')
        .run(params.patch.model, params.patch.providerId, params.patch.effort ?? '', agent ?? null, params.targetSessionId);
      return { ok: true, status: 'applied' };
    },
  };
  return { runtime, writes };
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
      focus(id) {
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
  assert.equal(focus.focus('ptask-1'), true);
  assert.deepEqual(requests[0]!.request, { documentId: 'doc-main', ownerGeneration: 4, sessionId: 'ptask-1' });
  attached = false;
  assert.equal(focus.focus('ptask-1'), false);
  attached = true;
  current = { dataOwnerId: OWNER, ownerGeneration: 5 };
  assert.equal(focus.available(), false);
  current = owner;
  registration = { ...registration, owner: { dataOwnerId: 'someone-else', ownerGeneration: 4 } };
  assert.equal(focus.focus('ptask-1'), false);
  registration = { ...registration, owner };
  document.abort();
  assert.equal(focus.focus('ptask-1'), false);
  registration = { ...registration, signal: new AbortController().signal };
  assert.equal(focus.focus('ptask-2'), true);
  focus.close();
  assert.equal(requests[1]!.signal.aborted, true);
  assert.equal(focus.focus('ptask-2'), false);
  assert.equal(requests.length, 2);
});
