import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AUTO_REVIEW_USER_INTENT } from '@cindy/maker-core';
import { setSharedProjectPref } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import { isSessionHiddenSync } from '../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import { bindImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { IM_DEFAULT_SETTINGS, type ImDefaultSettings } from '../../../desktop/src/shared/imDefaultSettings.js';
import type { PluginTaskRoute, PluginTaskRun, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { createHostImProjectPorts, installHostImProjectPorts } from '../agent/imProjectPortsCore.js';
import { createHostPluginTaskControls } from '../assembly/plugin-task-controls.js';
import {
  assertSlowFsObserved, boundTargetQueue, localTaskCatalog, waitUntil,
} from '../test-support/plugin-target-queue-fixture.js';
import { createHostPluginImProjects } from './pluginImProjectsCore.js';

const CHATS = 'im-chats';
const BARE = 'im-bare';
const SONNET = { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false } as const;
const OPUS = { ...SONNET, model: 'claude-opus-4-6', effort: 'high' } as const;
const CODEX = { ...SONNET, agentKind: 'codex', model: 'gpt-5.4' } as const;
const GROUP = { label: 'Launch crew', kind: 'group' };

type Failure = { code: string; message: string; retryable: boolean };
type Reply = { ok: boolean; data?: unknown; error?: Failure };
type Row = {
  agent_kind: string; model: string; provider_id: string; effort: string; fast_mode: number; permission_mode: string;
  status: string; working_dir: string | null; project_dir: string | null; workspace_kind: string;
};

const manifest = (id: string, agent: Record<string, unknown>) => ({
  schemaVersion: 3, minCindyVersion: '0.1.137', id, name: 'Chat Bridge', kind: 'chip', version: '1.0.0',
  entry: 'main.js', launch: 'resident', showTaskPreferences: false, agent,
});

function value<T>(reply: Reply): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as T;
}

function refused(reply: Reply): Failure {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error!;
}

async function sharedProjects(t: TestContext) {
  const settings: ImDefaultSettings = structuredClone(IM_DEFAULT_SETTINGS);
  settings.agents['claude-code'] = { providerId: 'xd', model: SONNET.model, effort: 'medium' };
  settings.agents.codex = { providerId: 'xd', model: CODEX.model, effort: 'medium' };
  t.after(bindImRuntimePorts({
    readDefaults: () => structuredClone(settings), listProviders: async () => localTaskCatalog().views,
    maker: () => ({
      getCapabilities: () => ({ availableModels: [], permissionModes: ['ask', 'auto', 'bypassPermissions'].map(id => ({ id })) }),
    }),
  } as never));

  let db!: Awaited<ReturnType<typeof boundTargetQueue>>['db'];
  const row = (id: string) => db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row;
  const hooks: { beforeWrite?(): void; beforeRestore?(): void } = {};
  const changes: Array<Record<string, unknown>> = [];
  const published: object[] = [];
  const staged = new Map<string, Record<string, unknown>>();
  const profile = (id: string) => {
    const current = row(id);
    return {
      agentKind: current.agent_kind === 'cc' ? 'claude-code' : current.agent_kind, agentDeviceId: null,
      model: current.model, providerId: current.provider_id, effort: current.effort, fastMode: current.fast_mode === 1,
    };
  };
  const taskControls = (handle: typeof db) => { db = handle; return createHostPluginTaskControls({
    pendingSwitch: () => undefined,
    runtimeProfiles: async id => ({ effective: profile(id), pendingMutation: null }) as never,
    sessionControl: () => ({
      getSessionRuntime: async ({ targetSessionId }: { targetSessionId: string }) => ({
        ok: true, runtime: { runtimeGeneration: changes.length + 1, effectiveProfile: profile(targetSessionId), pendingMutation: null },
      }) as never,
      async setSessionRuntime({ targetSessionId, expectedGeneration, beforeMutation, patch }) {
        assert.equal(expectedGeneration, changes.length + 1);
        await beforeMutation();
        hooks.beforeWrite?.();
        await beforeMutation();
        changes.push({ ...patch });
        if (patch.harness) {
          staged.set(targetSessionId, { ...patch });
          return { ok: true, status: 'deferred' };
        }
        const now = row(targetSessionId);
        db.prepare('UPDATE sessions SET model = ?, provider_id = ?, effort = ?, permission_mode = ? WHERE id = ?').run(
          patch.model ?? now.model, patch.providerId ?? now.provider_id, patch.effort ?? now.effort,
          patch.permissionMode ?? now.permission_mode, targetSessionId);
        return { ok: true, status: 'applied' };
      },
      async applyPendingAgentSwitch(id: string) {
        const next = staged.get(id)!;
        staged.delete(id);
        db.prepare('UPDATE sessions SET agent_kind = ?, model = ?, provider_id = ?, effort = ? WHERE id = ?')
          .run(next.harness, next.model, next.providerId, next.effort, id);
      },
    }),
    updateSession: () => async (id, patch, _options, assertAllowed) => {
      hooks.beforeRestore?.();
      assertAllowed();
      db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(patch.status, id);
    },
  }); };
  const f = await boundTargetQueue(t, {
    confirmWindow: true, taskControls, publish: event => { published.push(event); },
    extraPlugins: [
      { id: CHATS, manifest: manifest(CHATS, { tasks: true, targets: true, hiddenTasks: true }) },
      { id: BARE, manifest: manifest(BARE, { tasks: true }), approve: { tasks: true } },
    ],
  });
  const dirs: Record<string, string> = {};
  for (const name of ['alpha', 'beta']) {
    dirs[name] = path.join(f.profile, name);
    await fs.mkdir(dirs[name]!);
    db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, 1000)').run(dirs[name]);
  }
  const { alpha, beta } = dirs as { alpha: string; beta: string };
  setSharedProjectPref('alpha', { permissionMode: 'ask' });
  setSharedProjectPref('beta', { permissionMode: 'bypassPermissions' });
  const state: { onSync?(): void; removed?: Record<string, string> } = {};
  const ports = createHostImProjectPorts({
    workspaces: () => dirs, removedProjects: () => state.removed ?? {},
    async syncWorkspaces() { state.onSync?.(); },
    loadCatalog: async () => null,
    routePorts: {} as never, listProviders: async () => localTaskCatalog().views,
    isCurrent: () => true, assertCurrent() {}, log: { warn() {} },
  });
  const uninstall = installHostImProjectPorts(ports);
  t.after(uninstall);
  const send = (body: object, plugin = CHATS) => f.pages.get(plugin)!.send('send', { type: 'tasks-request', ...body }) as Promise<Reply>;
  const create = (requestKey: string, body: object) => send({ kind: 'create', requestKey, title: requestKey, ...body });
  const read = async (taskId: string) => value<PluginTaskView>(await send({ kind: 'get', taskId }));
  const follow = async (taskId: string, body: object) =>
    send({ kind: 'followImProject', taskId, expectedRevision: (await read(taskId)).revision, ...body });
  const say = async (taskId: string, text: string) =>
    send({ kind: 'send', taskId, expectedRevision: (await read(taskId)).revision, requestKey: text, text });
  const runs = async (taskId: string) => value<{ items: PluginTaskRun[] }>(await send({ kind: 'listRuns', taskId, limit: 50 })).items;
  async function turn(taskId: string, text: string) {
    const run = value<PluginTaskRun>(await say(taskId, text));
    await waitUntil(() => f.maker.getSession(taskId)?.running === true, `${text} must start its turn`);
    f.maker.getSession(taskId)!.emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(async () => (await runs(taskId)).find(item => item.runId === run.runId)?.status === 'completed', `${text} must settle`);
  }
  const receipts = (operation: string) => (f.db.prepare('SELECT count(*) AS n FROM plugin_task_requests WHERE operation = ? AND plugin_id != ?')
    .get(operation, f.installed.get('query-full')!.manifest.id) as { n: number }).n;
  return {
    ...f, published, writes: f.state, settings, state, hooks, changes, dirs, alpha, beta, uninstall, row, send, create, read, follow, say, runs, turn, receipts,
  };
}

test('shared projects are listed, read and turned into tasks that keep their directory, model and permission across turns', async t => {
  const f = await sharedProjects(t);
  const caps = value<Record<string, unknown> & { operations: string[] }>(await f.send({ kind: 'capabilities' }));
  assert.deepEqual(['imProjects', 'imProjectOverrides', 'imProjectRestore', 'companionImLanes'].map(flag => caps[flag]), [true, true, true, false]);
  for (const kind of ['imProjects', 'imProjectConfig', 'confirmImPermission', 'followImProject']) assert.ok(caps.operations.includes(kind), kind);

  const { projects } = value<{ projects: Array<{ id: string; label: string; directory?: string }> }>(await f.send({ kind: 'imProjects' }));
  assert.deepEqual(projects.map(({ id, directory }) => [id, directory]), [['chat', undefined], [f.alpha, f.alpha], [f.beta, f.beta]]);
  assert.deepEqual(projects.slice(1).map(project => project.label), ['alpha', 'beta']);
  assert.ok(projects[0]!.label && !projects[0]!.label.includes('settings.'), projects[0]!.label);
  assert.deepEqual(value(await f.send({ kind: 'imProjectConfig', imProject: f.alpha })), {
    imProject: f.alpha, route: SONNET, permissionMode: 'ask',
  });
  assert.equal(value<{ permissionMode: string }>(await f.send({ kind: 'imProjectConfig', imProject: 'chat' })).permissionMode, 'bypassPermissions');

  const task = value<PluginTaskView>(await f.create('first', { imProject: f.alpha }));
  const stored = normalizeWorkingDirForStorage(f.alpha);
  assert.deepEqual([task.workingDir, task.permissionMode, f.row(task.taskId).project_dir], [stored, 'ask', stored]);
  assert.equal(value<PluginTaskView>(await f.create('first', { imProject: f.alpha })).taskId, task.taskId);
  assert.equal(refused(await f.create('first', { imProject: f.beta })).code, 'IDEMPOTENCY_CONFLICT');
  const chat = value<PluginTaskView>(await f.create('chat', { imProject: 'chat', imOverride: { route: OPUS, permissionMode: 'auto' } }));
  assert.deepEqual([f.row(chat.taskId).project_dir, f.row(chat.taskId).workspace_kind, chat.permissionMode, chat.resolvedConfig.model],
    [null, 'dialogue', 'auto', OPUS.model]);

  await f.turn(task.taskId, 'one');
  const followed = value<{ status: string; task: PluginTaskView }>(await f.follow(task.taskId, { imProject: f.alpha }));
  assert.deepEqual([followed.status, followed.task.taskId], ['unchanged', task.taskId]);
  await f.turn(task.taskId, 'two');
  setSharedProjectPref('alpha', { permissionMode: 'auto' });
  assert.equal(value<{ status: string }>(await f.follow(task.taskId, { imProject: f.alpha, imOverride: { route: OPUS } })).status, 'applied');
  await f.turn(task.taskId, 'three');
  assert.deepEqual([f.row(task.taskId).model, f.row(task.taskId).permission_mode], [OPUS.model, 'auto']);
  assert.deepEqual((await f.runs(task.taskId)).map(run => run.status), ['completed', 'completed', 'completed']);
  assertSlowFsObserved(t);
});

test('a shared project task stops at the next message once its project, permission or approval no longer covers it', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('beta', { imProject: f.beta }));
  assert.equal(task.permissionMode, 'bypassPermissions');
  setSharedProjectPref('beta', { permissionMode: 'ask' });
  assert.equal(refused(await f.say(task.taskId, 'loose')).code, 'PERMISSION_DENIED');
  assert.equal(value<{ status: string }>(await f.follow(task.taskId, { imProject: f.beta })).status, 'applied');
  assert.equal(f.row(task.taskId).permission_mode, 'ask');
  await f.turn(task.taskId, 'tightened');

  assert.equal(refused(await f.follow(task.taskId, { imProject: f.alpha })).code, 'PROJECT_MISMATCH');
  assert.equal(refused(await f.follow(task.taskId, { imProject: 'chat' })).code, 'PROJECT_MISMATCH');
  f.db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(f.alpha, task.taskId);
  assert.equal(refused(await f.say(task.taskId, 'moved')).code, 'PROJECT_MISMATCH');
  f.db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(f.beta, task.taskId);

  delete f.dirs.beta;
  assert.equal(refused(await f.say(task.taskId, 'gone')).code, 'PROJECT_UNAVAILABLE');
  assert.equal(refused(await f.create('gone', { imProject: f.beta })).code, 'PROJECT_UNAVAILABLE');
  assert.equal(refused(await f.create('nested', { imProject: path.join(f.alpha, 'nested') })).code, 'PROJECT_UNAVAILABLE');
  f.dirs.beta = f.beta;
  f.uninstall();
  const paused = refused(await f.say(task.taskId, 'paused'));
  assert.deepEqual([paused.code, paused.retryable], ['HOST_NOT_READY', true]);
  assert.equal(refused(await f.send({ kind: 'imProjects' })).code, 'HOST_NOT_READY');

  for (const body of [{ kind: 'imProjects' }, { kind: 'imProjectConfig', imProject: 'chat' },
    { kind: 'confirmImPermission', imProject: 'chat', permissionMode: 'ask', conversation: GROUP },
    { kind: 'create', requestKey: 'bare', title: 'Bare', imProject: 'chat' }]) {
    const denied = refused(await f.send(body, BARE));
    assert.deepEqual([denied.code, denied.message], ['PERMISSION_DENIED', 'Shared IM projects require agent.targets approval'], body.kind);
  }
  assert.equal(refused(await f.send({ kind: 'followImProject', taskId: task.taskId, expectedRevision: 1, imProject: f.beta }, 'query-full')).code,
    'TASK_NOT_FOUND');
  assert.deepEqual(f.maker.getSession(task.taskId)!.sent.length, 1);
  assertSlowFsObserved(t);
});

test('a held message stays in the queue while the chat keeps asking and getting answers', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('held', { imProject: f.alpha }));
  const first = value<PluginTaskRun>(await f.say(task.taskId, 'first'));
  await waitUntil(() => f.maker.getSession(task.taskId)?.running === true, 'first must start its turn');
  value<PluginTaskRun>(await f.say(task.taskId, 'held'));
  const waiting = () => f.queue.projection(task.taskId).pendingQueue as Array<{ clientId: string; held?: boolean }>;
  const [held] = waiting();
  await f.queue.setHold(task.taskId, held!.clientId);
  assert.equal(refused(await f.follow(task.taskId, { imProject: f.alpha })).code, 'TASK_BUSY');
  f.maker.getSession(task.taskId)!.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => (await f.runs(task.taskId)).find(item => item.runId === first.runId)?.status === 'completed', 'first must settle');
  assert.equal(value<{ status: string }>(await f.follow(task.taskId, { imProject: f.alpha })).status, 'unchanged');
  await f.turn(task.taskId, 'next');
  assert.deepEqual(waiting().map(item => [item.clientId, item.held]), [[held!.clientId, true]]);
  assertSlowFsObserved(t);
});

test('full access given to the task itself does not get past the limit of its shared project', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('raised', { imProject: f.alpha }));
  assert.equal(task.permissionMode, 'ask');
  await f.turn(task.taskId, 'before');
  f.db.prepare('UPDATE sessions SET permission_mode = ? WHERE id = ?').run('bypassPermissions', task.taskId);
  assert.equal((await f.read(task.taskId)).permissionMode, 'bypassPermissions');
  assert.equal(refused(await f.say(task.taskId, 'raised')).code, 'PERMISSION_DENIED');
  assert.equal((await f.runs(task.taskId)).length, 1);
  setSharedProjectPref('alpha', { permissionMode: 'bypassPermissions' });
  await f.turn(task.taskId, 'project allows it');
  assertSlowFsObserved(t);
});

test('a looser permission needs the owner to allow it in the main window, once per project', async t => {
  const f = await sharedProjects(t);
  const loose = { imProject: f.alpha, imOverride: { permissionMode: 'bypassPermissions' } };
  const ask = (imProject: string, permissionMode = 'bypassPermissions') =>
    f.send({ kind: 'confirmImPermission', imProject, permissionMode, conversation: GROUP });
  assert.equal(refused(await f.create('loose', loose)).code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(value(await ask(f.beta)), { granted: true });
  const closed = refused(await ask(f.alpha));
  assert.deepEqual([closed.code, closed.retryable], ['HOST_NOT_READY', true]);

  const main = f.openMainWindow();
  const prompts = () => f.windowPushes.filter(push => push.channel === 'ghosts:confirm-request');
  const answer = async (reply: Promise<Reply>, count: number, allow: boolean) => {
    await waitUntil(() => prompts().length === count, 'the main window must be asked');
    assert.ok(main.resolve('confirm', String(prompts()[count - 1]!.payload.requestId), allow));
    return reply;
  };
  const declined = ask(f.alpha);
  await waitUntil(() => prompts().length === 1, 'the first request must open a prompt');
  assert.equal(refused(await ask(f.alpha)).code, 'TASK_BUSY');
  const body = String(prompts()[0]!.payload.body);
  for (const text of ['Chat Bridge', GROUP.label, 'alpha']) assert.ok(body.includes(text), body);
  assert.equal(/\{\{|pluginImPermission/.test(body), false, body);
  assert.deepEqual(value(await answer(declined, 1, false)), { granted: false });
  assert.equal(f.receipts('imPermission'), 0);

  const changed = ask(f.alpha);
  await waitUntil(() => prompts().length === 2, 'the second request must open a prompt');
  setSharedProjectPref('alpha', { permissionMode: 'auto' });
  main.resolve('confirm', String(prompts()[1]!.payload.requestId), true);
  const stale = await changed;
  assert.ok(!stale.ok || (stale.data as { granted: boolean }).granted === false, JSON.stringify(stale));
  assert.equal(f.receipts('imPermission'), 0);
  setSharedProjectPref('alpha', { permissionMode: 'ask' });

  const { grant } = value<{ granted: boolean; grant: string }>(await answer(ask(f.alpha), 3, true));
  assert.equal(f.receipts('imPermission'), 1);
  const granted = { ...loose, imOverride: { ...loose.imOverride, permissionGrant: grant } };
  setSharedProjectPref('beta', { permissionMode: 'ask' });
  assert.equal(refused(await f.create('elsewhere', { ...granted, imProject: f.beta })).code, 'CONFIRMATION_REQUIRED');
  assert.equal(refused(await f.create('forged', { ...loose, imOverride: { ...loose.imOverride, permissionGrant: 'forged' } })).code,
    'CONFIRMATION_REQUIRED');
  const task = value<PluginTaskView>(await f.create('granted', granted));
  assert.equal(task.permissionMode, 'bypassPermissions');
  await f.turn(task.taskId, 'allowed');

  const plain = value<PluginTaskView>(await f.create('plain', { imProject: f.alpha }));
  assert.equal(refused(await f.follow(plain.taskId, loose)).code, 'CONFIRMATION_REQUIRED');
  assert.equal(value<{ status: string }>(await f.follow(plain.taskId, granted)).status, 'applied');
  await f.turn(plain.taskId, 'loosened');
  assert.equal(value<{ status: string }>(await f.follow(plain.taskId, { imProject: f.alpha })).status, 'applied');
  assert.equal(f.row(plain.taskId).permission_mode, 'ask');
  f.db.prepare("DELETE FROM plugin_task_requests WHERE operation = 'imPermission'").run();
  assert.equal(refused(await f.say(task.taskId, 'grant gone')).code, 'PERMISSION_DENIED');
  assertSlowFsObserved(t);
});

test('a plugin with task preferences keeps its own limit on shared project tasks', async t => {
  const f = await sharedProjects(t);
  assert.equal(refused(await f.send({ kind: 'create', requestKey: 'capped', title: 'Capped', imProject: f.beta }, 'query-full')).code, 'PERMISSION_DENIED');
  const capped = refused(await f.send({ kind: 'confirmImPermission', imProject: f.alpha, permissionMode: 'auto', conversation: GROUP }, 'query-full'));
  assert.equal(capped.code, 'PERMISSION_DENIED');
  value(await f.create('beta', { imProject: f.beta }));
  assertSlowFsObserved(t);
});

test('project settings that cannot be read never count as full access', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('alpha', { imProject: f.alpha }));
  const file = path.join(f.profile, (await fs.readdir(f.profile, { recursive: true })).find(name => name.endsWith('hook-workspace-prefs.json'))!);
  const settings = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, settings.slice(0, -5));
  for (const reply of [await f.send({ kind: 'imProjectConfig', imProject: f.alpha }), await f.create('broken', { imProject: f.alpha }),
    await f.say(task.taskId, 'broken'), await f.follow(task.taskId, { imProject: f.alpha })]) {
    const failure = refused(reply);
    assert.deepEqual([failure.code, failure.retryable], ['HOST_NOT_READY', true]);
  }
  assert.equal(f.row(task.taskId).permission_mode, 'ask');
  await fs.writeFile(file, settings);
  await f.turn(task.taskId, 'readable again');
  assertSlowFsObserved(t);
});

test('an archived project task comes back only while its directory, project and write authority still hold', async t => {
  const f = await sharedProjects(t);
  const archived = async (key: string) => {
    const task = value<PluginTaskView>(await f.create(key, { imProject: f.alpha }));
    f.db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(task.taskId);
    return task.taskId;
  };
  const back = await archived('back');
  const { task } = value<{ task: PluginTaskView }>(await f.follow(back, { imProject: f.alpha }));
  assert.equal(task.status, 'active');
  await f.turn(back, 'again');

  const lost = await archived('lost');
  f.hooks.beforeRestore = () => { f.writes.writable = false; };
  assert.equal(refused(await f.follow(lost, { imProject: f.alpha })).code, 'PERMISSION_DENIED');
  assert.equal(f.row(lost).status, 'archived');
  f.writes.writable = true;
  f.hooks.beforeRestore = undefined;

  assert.equal(refused(await f.follow(lost, { imProject: f.beta })).code, 'PROJECT_MISMATCH');
  const { revision } = await f.read(lost);
  f.db.prepare("UPDATE sessions SET source = 'local' WHERE id = ?").run(lost);
  const foreign = await f.send({ kind: 'followImProject', taskId: lost, expectedRevision: revision, imProject: f.alpha });
  assert.ok(['TASK_NOT_FOUND', 'PERMISSION_DENIED', 'PROJECT_MISMATCH'].includes(refused(foreign).code), JSON.stringify(foreign));
  f.db.prepare("UPDATE sessions SET source = 'plugin' WHERE id = ?").run(lost);
  await fs.rm(f.alpha, { recursive: true });
  assert.equal(refused(await f.follow(lost, { imProject: f.alpha })).code, 'PROJECT_MISMATCH');
  assert.equal(f.row(lost).status, 'archived');
  assertSlowFsObserved(t);
});

test('losing write authority while project settings load leaves no task, grant or model change behind', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('kept', { imProject: f.alpha }));
  const created = f.receipts('create');
  f.state.onSync = () => { f.writes.writable = false; };
  assert.equal(refused(await f.create('late', { imProject: f.alpha })).code, 'PERMISSION_DENIED');
  f.writes.writable = true;
  assert.equal(refused(await f.follow(task.taskId, { imProject: f.alpha, imOverride: { route: OPUS } })).code, 'PERMISSION_DENIED');
  assert.ok((await f.send({ kind: 'imProjectConfig', imProject: f.alpha })).ok, 'reading stays available while writes are held');
  f.writes.writable = true;
  f.state.onSync = undefined;
  f.hooks.beforeWrite = () => { setSharedProjectPref('alpha', { permissionMode: 'auto' }); };
  assert.equal(refused(await f.follow(task.taskId, { imProject: f.alpha, imOverride: { route: OPUS } })).code, 'STALE_REVISION');
  assert.deepEqual([f.receipts('create'), f.changes.length, f.row(task.taskId).model], [created, 0, SONNET.model]);
  assertSlowFsObserved(t);
});

test('a project whose model this Host cannot run is refused instead of falling back, and a local Agent change keeps its permission', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('kept', { imProject: f.beta }));
  const created = f.receipts('create');
  const remote = { ...SONNET, agentDeviceId: 'device-2' } as PluginTaskRoute;
  for (const route of [{ ...SONNET, modelGroup: 'smart' }, remote, { ...SONNET, agentKind: 'acp', providerId: 'acp-plugin:demo' }]) {
    const imOverride = { route };
    assert.equal(refused(await f.create(`remote-${route.agentKind}`, { imProject: f.alpha, imOverride })).code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(refused(await f.follow(task.taskId, { imProject: f.beta, imOverride })).code, 'UNSUPPORTED_CAPABILITY');
  }
  f.settings.agentKind = 'acp';
  f.settings.agents.acp = { providerId: 'acp-plugin:demo:engine', model: 'demo', effort: '' };
  assert.equal(refused(await f.create('engine', { imProject: f.alpha })).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(refused(await f.create('missing', { imProject: f.alpha, imOverride: { route: { ...SONNET, model: 'missing' } } })).code, 'ROUTE_UNAVAILABLE');
  f.state.onSync = () => { throw new Error('catalog offline'); };
  const offline = refused(await f.create('offline', { imProject: f.alpha, imOverride: { route: SONNET } }));
  assert.deepEqual([offline.code, offline.retryable], ['HOST_NOT_READY', true]);
  f.state.onSync = undefined;
  assert.equal(f.receipts('create'), created);

  f.settings.agentKind = 'codex';
  setSharedProjectPref('beta', { permissionMode: 'ask' });
  assert.equal(value<{ status: string }>(await f.follow(task.taskId, { imProject: f.beta })).status, 'applied');
  const row = f.row(task.taskId);
  assert.deepEqual([row.agent_kind, row.model, row.permission_mode], ['codex', CODEX.model, 'ask']);
  assert.deepEqual(f.changes.map(change => [change.harness, change.permissionMode]), [['codex', undefined], [undefined, 'ask']]);
  assertSlowFsObserved(t);
});

test('a relayed message keeps its sender and platform, and a guest never speaks as the owner', async t => {
  const f = await sharedProjects(t);
  assert.equal(value<{ messageRelay: boolean; followUps: boolean }>(await f.send({ kind: 'capabilities' })).messageRelay, true);
  const task = value<PluginTaskView>(await f.create('relay', { imProject: f.alpha }));
  const relay = (name: string, isOwner: boolean) => ({
    platform: 'wechat', chatType: 'group', chatName: GROUP.label, sender: { id: `id-${name}`, name, isOwner },
  });
  const say = async (text: string, extra: object) =>
    f.send({ kind: 'send', taskId: task.taskId, expectedRevision: (await f.read(task.taskId)).revision, requestKey: text, text, ...extra });
  const meta = () => (f.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at, rowid").all(task.taskId) as
    Array<{ agent_meta: string }>).map(message => JSON.parse(message.agent_meta));
  const approvedWords = (turn: number) => JSON.stringify((live() as unknown as { sendOptions: Array<Record<symbol, unknown>> }).sendOptions[turn]![AUTO_REVIEW_USER_INTENT]);
  const live = () => f.maker.getSession(task.taskId)!;
  const speak = async (text: string, extra: object, sent: number) => {
    value(await say(text, extra));
    await waitUntil(() => f.maker.getSession(task.taskId)?.running === true && live().sent.length === sent, `${text} must start its turn`);
    const owner = f.queue.orcaCoordinator().isActiveInputAccountScoped(task.taskId);
    live().emit({ type: 'done', data: { status: 'completed' } });
    await waitUntil(async () => (await f.runs(task.taskId)).every(run => run.status === 'completed'), `${text} must settle`);
    return owner;
  };
  assert.equal(await speak('from the owner', { relay: relay('Owner', true) }, 1), true);
  assert.equal(await speak('from a guest', { relay: relay('Guest', false) }, 2), false);
  assert.equal(await speak('carry on', { relay: relay('Owner', true) }, 3), true);
  assert.deepEqual(meta().map(message => message.sourcePlugin.relay), [relay('Owner', true), relay('Guest', false), relay('Owner', true)]);
  assert.deepEqual(meta().map(message => message.autoReviewUserText ?? null), ['from the owner', null, 'carry on']);
  assert.deepEqual([approvedWords(0), approvedWords(1), approvedWords(2)], ['"from the owner"', '""', '"carry on"']);
  assert.ok(String(live().sent[1]).includes('Guest'), String(live().sent[1]));
  assert.equal(f.db.prepare('SELECT im_channel FROM sessions WHERE id = ?').pluck().get(task.taskId), 'wechat');
  assert.deepEqual(f.published.map(event => [(event as { sessionId: string }).sessionId, (event as { patch: object }).patch]),
    [[task.taskId, { imChannel: 'wechat' }]]);
  assert.equal(refused(await say('later', { relay: relay('Owner', true), followUps: true })).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(refused(await say('from the owner', { relay: relay('Guest', false) })).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(live().sent.length, 3);
  assertSlowFsObserved(t);
});

test('a task inside a project removed from IM is not reached through the project above it', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('alpha', { imProject: f.alpha }));
  const nested = path.join(f.alpha, 'nested');
  await fs.mkdir(nested);
  f.db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(nested, task.taskId);
  await f.turn(task.taskId, 'still part of alpha');
  f.state.removed = { nested };
  assert.equal(refused(await f.say(task.taskId, 'removed')).code, 'PROJECT_MISMATCH');
  assert.equal(refused(await f.follow(task.taskId, { imProject: f.alpha })).code, 'PROJECT_MISMATCH');
  f.state.removed = {};
  await f.turn(task.taskId, 'added back');
  assertSlowFsObserved(t);
});

const unprintable = '\u0001';
for (const [name, sender, shown] of [
  ['a guest whose nickname shows nothing', { id: 'id-guest', name: unprintable, isOwner: false }, { id: 'id-guest', name: 'id-guest', isOwner: false }],
  ['a guest whose id shows nothing', { id: unprintable, name: 'Guest', isOwner: false }, null],
  ['a guest whose nickname and id show nothing', { id: unprintable, name: unprintable, isOwner: false }, null],
  ['the owner whose nickname shows nothing', { id: 'id-owner', name: unprintable, isOwner: true }, { id: 'id-owner', name: 'id-owner', isOwner: true }],
] as const) test(`a relayed message counts as the owner only when the plugin says so: ${name}`, async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('relay', { imProject: f.alpha }));
  value(await f.send({ kind: 'send', taskId: task.taskId, expectedRevision: (await f.read(task.taskId)).revision,
    requestKey: 'delete it', text: 'delete it', relay: { platform: 'wechat', chatType: 'group', sender } }));
  const live = () => f.maker.getSession(task.taskId);
  await waitUntil(() => live()?.running === true && live()!.sent.length === 1, 'the message must start its turn');
  assert.ok(String(live()!.sent[0]).includes('delete it'));
  const [options] = (live() as unknown as { sendOptions: Array<Record<symbol, unknown>> }).sendOptions;
  assert.deepEqual([f.queue.orcaCoordinator().isActiveInputAccountScoped(task.taskId), options![AUTO_REVIEW_USER_INTENT]],
    sender.isOwner ? [true, 'delete it'] : [false, '']);
  live()!.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => (await f.runs(task.taskId)).every(run => run.status === 'completed'), 'the run must settle');
  const saved = JSON.parse(f.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'user'").pluck().get(task.taskId) as string);
  assert.deepEqual([saved.channelGuestInput ?? null, saved.autoReviewUserText ?? null], sender.isOwner ? [null, 'delete it'] : [true, null]);
  assert.deepEqual(saved.sourcePlugin.relay?.sender ?? null, shown);
  assertSlowFsObserved(t);
});

test('a guest in a hidden shared project task gets an answer, and none of it counts as the words of the owner', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('hidden', { imProject: f.alpha, hidden: true }));
  assert.deepEqual([task.hidden, task.permissionMode, isSessionHiddenSync(task.taskId)], [true, 'ask', true]);
  const live = () => f.maker.getSession(task.taskId)!;
  const say = async (text: string, sender: { id: string; name: string; isOwner: boolean }) => value<PluginTaskRun>(await f.send({
    kind: 'send', taskId: task.taskId, expectedRevision: (await f.read(task.taskId)).revision, requestKey: text, text,
    relay: { platform: 'wechat', chatType: 'group', sender },
  }));
  const guest = { id: unprintable, name: unprintable, isOwner: false };
  const started = (count: number) => waitUntil(() => f.maker.getSession(task.taskId)?.running === true && live().sent.length === count, `turn ${count} must start`);
  const finish = () => live().emit({ type: 'done', data: { status: 'completed' } });

  const first = await say('delete it', guest);
  await started(1);
  live().emit({ type: 'text', data: { text: 'looking at it', isFinal: false } });
  assert.equal(value<PluginTaskRun>(await f.send({ kind: 'getRun', runId: first.runId })).preview?.text, 'looking at it');
  assert.equal(refused(await f.send({ kind: 'getRun', runId: first.runId }, BARE)).code, 'TASK_NOT_FOUND');
  await say('and that one', guest);
  await say('carry on', { id: 'id-owner', name: 'Owner', isOwner: true });
  assert.equal(live().sent.length, 1);
  finish();
  await started(2);
  finish();
  await started(3);
  finish();
  await waitUntil(async () => (await f.runs(task.taskId)).every(run => run.status === 'completed'), 'every run must settle');

  const { sendOptions } = live() as unknown as { sendOptions: Array<Record<symbol, unknown>> };
  assert.deepEqual(sendOptions.map(options => options[AUTO_REVIEW_USER_INTENT]), ['', '', 'carry on']);
  const saved = (f.db.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at, rowid")
    .pluck().all(task.taskId) as string[]).map(meta => JSON.parse(meta));
  assert.deepEqual(saved.map(meta => [meta.channelGuestInput ?? null, meta.autoReviewUserText ?? null]),
    [[true, null], [true, null], [null, 'carry on']]);
  assertSlowFsObserved(t);
});

test('a hidden task inside a project removed from IM is refused before anything is queued', async t => {
  const f = await sharedProjects(t);
  const task = value<PluginTaskView>(await f.create('hidden', { imProject: f.alpha, hidden: true }));
  const nested = path.join(f.alpha, 'nested');
  await fs.mkdir(nested);
  f.db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(nested, task.taskId);
  await f.turn(task.taskId, 'still part of alpha');
  const written = () => [f.receipts('send'), f.db.prepare('SELECT count(*) FROM messages WHERE session_id = ?').pluck().get(task.taskId)];
  const before = written();
  f.state.removed = { nested };
  const { revision } = await f.read(task.taskId);
  for (const extra of [{}, { relay: { platform: 'wechat', chatType: 'group', sender: { id: 'id-guest', name: 'Guest', isOwner: false } } }]) {
    assert.equal(refused(await f.send({
      kind: 'send', taskId: task.taskId, expectedRevision: revision, requestKey: `removed-${Object.keys(extra).length}`, text: 'removed', ...extra,
    })).code, 'PROJECT_MISMATCH');
  }
  assert.equal(refused(await f.follow(task.taskId, { imProject: f.alpha })).code, 'PROJECT_MISMATCH');
  assert.deepEqual(written(), before);
  f.state.removed = {};
  await f.turn(task.taskId, 'added back');
  assertSlowFsObserved(t);
});

test('following the default model of the plugin changes nothing but the model of a shared project task', async t => {
  const f = await sharedProjects(t);
  let model: string = OPUS.model;
  const bindPorts = f.runtime.bindTaskExecutionPorts;
  f.runtime.bindTaskExecutionPorts = ports => bindPorts({
    ...ports,
    defaultRoute: {
      resolveExecution: async () => ({ agentKind: 'claude-code', providerId: 'xd', model, effort: 'high', fastMode: false }),
      auxiliaryModels: () => [],
    },
  });
  f.bind();
  const caps = value<Record<string, unknown>>(await f.send({ kind: 'capabilities' }));
  assert.deepEqual([caps.pluginDefaultModel, caps.imProjects], [true, true]);
  const task = value<PluginTaskView>(await f.create('beta', { imProject: f.beta }));
  const kept = () => { const row = f.row(task.taskId); return [row.permission_mode, row.working_dir, row.project_dir]; };
  const before = kept();
  assert.deepEqual([f.row(task.taskId).model, before[0]], [SONNET.model, 'bypassPermissions']);
  const followDefault = async () => f.send({
    kind: 'setModel', taskId: task.taskId, expectedRevision: (await f.read(task.taskId)).revision, route: 'plugin-default',
  });

  model = 'missing';
  assert.equal(refused(await followDefault()).code, 'ROUTE_UNAVAILABLE');
  assert.deepEqual([f.changes.length, f.row(task.taskId).model], [0, SONNET.model]);
  model = OPUS.model;
  assert.equal(value<{ status: string }>(await followDefault()).status, 'applied');
  assert.equal(value<{ status: string }>(await followDefault()).status, 'unchanged');
  assert.deepEqual([f.row(task.taskId).model, f.changes.map(change => change.permissionMode)], [OPUS.model, [undefined]]);
  assert.deepEqual(kept(), before);

  value(await f.send({ kind: 'send', taskId: task.taskId, expectedRevision: (await f.read(task.taskId)).revision, requestKey: 'guest', text: 'guest',
    relay: { platform: 'wechat', chatType: 'group', sender: { id: 'id-guest', name: 'Guest', isOwner: false } } }));
  await waitUntil(() => f.maker.getSession(task.taskId)?.running === true, 'the message must start its turn');
  const live = f.maker.getSession(task.taskId)!;
  assert.equal((live as unknown as { sendOptions: Array<Record<symbol, unknown>> }).sendOptions[0]![AUTO_REVIEW_USER_INTENT], '');
  live.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => (await f.runs(task.taskId)).every(run => run.status === 'completed'), 'the run must settle');

  setSharedProjectPref('beta', { permissionMode: 'ask' });
  assert.equal(refused(await f.say(task.taskId, 'tightened')).code, 'PERMISSION_DENIED');
  assert.equal(value<{ status: string }>(await f.follow(task.taskId, { imProject: f.beta })).status, 'applied');
  assert.deepEqual([f.row(task.taskId).model, f.row(task.taskId).permission_mode], [SONNET.model, 'ask']);
  await f.turn(task.taskId, 'back on the project model');
  assertSlowFsObserved(t);
});

test('an allowed permission is checked again when its turn to be saved comes', async () => {
  let approval = 'first';
  let permission = 'ask';
  let saved = 0;
  let beforeSave: (() => void) | undefined;
  const source = {
    projectWorkspaces: () => ({ alpha: '/alpha' }), async syncProjectWorkspaces() {},
    projectPermissionMode: () => permission, projectFingerprint: () => 'same',
  };
  const projects = createHostPluginImProjects({
    projects: () => source as never, t: key => key, approval: () => approval,
    confirm: async (_id, _dialog, isCurrent) => isCurrent(),
  });
  const { resolveImProjectPermission } = projects.serviceDeps(() => {});
  const allow = () => projects.confirm({
    pluginId: CHATS, pluginName: 'Chat Bridge', check() {}, ceiling: () => undefined,
    request: {
      type: 'tasks-request', kind: 'confirmImPermission', imProject: '/alpha', permissionMode: 'bypassPermissions',
      conversation: { label: GROUP.label, kind: 'group' },
    },
    service: {
      imProjectPermission: resolveImProjectPermission,
      async recordImPermissionGrant() { saved++; return 'grant'; },
    } as never,
    async serialize(run) { beforeSave?.(); return run(); },
  });
  beforeSave = () => { approval = 'second'; };
  await assert.rejects(allow(), { code: 'STALE_REVISION' });
  beforeSave = () => { permission = 'auto'; };
  await assert.rejects(allow(), { code: 'STALE_REVISION' });
  assert.equal(saved, 0);
  beforeSave = undefined;
  assert.deepEqual(await allow(), { granted: true, grant: 'grant' });
  assert.equal(saved, 1);
});
