import { acquireHostAdmission } from '../../../../packages/maker-core/src/handover-gate.js';
import { createHostAttachments } from '../attachments.js';
import { hostBlobStore } from '../media-store.js';
import { pluginMessageText } from '../../../desktop/src/shared/pluginMessage.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createHostMessageStore } from '../message-store.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import type { PluginTaskRun, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { buildRegistry, type Catalog, type CatalogModel, type Provider, type ProviderView } from '@cindy/model-providers';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { bindPluginTaskCreation } from '../assembly/plugin-task-creation.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  commitVolatileAppSession,
  LOCAL_DATA_OWNER_ID,
} from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { eq } from 'drizzle-orm';
import { createPluginTaskStore } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { preparePluginTaskCreation, type HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import { createPluginTaskDispatch, projectObservedRun, type TaskAction } from './pluginTaskDispatchCore.js';

const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: task queue hold';
const pluginId = 'local-task-queue';
const route = {
  agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false,
} as const;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=';
const text = 'Local task';
const context = 'Build output: step 3';
const file = (body: string, name: string) => ({ base64: Buffer.from(body).toString('base64'), name });
const media = {
  context, attachments: [{ base64: png, name: 'shot.png' }, file('body', 'body.txt')],
  contextAttachments: [file('private context', 'context.txt')],
};

function localTaskCatalog(): { catalog: Catalog; views: ProviderView[] } {
  const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    id,
    name: id,
    contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    ...extra,
  });
  const xdProvider: Provider = {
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
      'claude-code': [
        model('claude-sonnet-4-6', { supportsFastMode: true }),
        model('claude-opus-4-6', { supportsFastMode: true }),
      ],
      codex: [
        model('gpt-5.4', { supportsFastMode: false }),
        model('gpt-5.4-mini', { efforts: ['low', 'medium'], defaultEffort: 'medium', supportsFastMode: false }),
      ],
      pi: [
        model('pi-sonnet-4-6', { supportsFastMode: false }),
      ],
    },
  };
  const catalog = { providers: [xdProvider] } as Catalog;
  return { catalog, views: buildRegistry(catalog, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} }) };
}

async function setup(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-queue-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  let ownerId = LOCAL_DATA_OWNER_ID;
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'queue.sqlite');
  const db = new Database(dbPath);
  cleanup.after(() => db.close());
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, ownerId);
  cleanup.after(() => clearCurrentDbClient(dbClient));
  const maker = createFakeMaker();
  const { catalog, views } = localTaskCatalog();
  const previous = getActiveCatalog();
  setActiveCatalog(catalog);
  t.after(() => setActiveCatalog(previous));
  let writable = true;
  let duringRoute: (() => void) | undefined;
  const getOwner = getCurrentDbClientSnapshot;
  const storage = new OwnerSessionStorage({ db: () => dbClient });
  Object.assign(maker, { getSessionMeta: (id: string) => storage.get(id) });
  let sends = 0;
  const off = maker.onSent(() => { sends++; });
  const hub = { publish() {} };
  let failBeforeAdmission = false;
  const rejectedPaths: string[] = [];
  const newQueue = () => createInputQueue({
    createAttachments({ assertCurrent }: { assertCurrent(): void }) {
      const attachments = createHostAttachments({ getOwner, assertCurrent });
      return {
        ...attachments,
        async materialize(...args: Parameters<typeof attachments.materialize>) {
          if (failBeforeAdmission) {
            const [, item] = args;
            rejectedPaths.push(...[...item.files ?? [], ...item.contextFiles ?? []].map(file => file.path).filter(Boolean));
            throw new Error('Unavailable before admission');
          }
          return attachments.materialize(...args);
        },
      };
    },
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    loadQueueSnapshot: loadAgentInputQueueSnapshotState,
    getPersistedClientIds: getPersistedInputClientIds,
    async admitLocalRoute(opts: { providerId?: string; model?: string }) {
      assert.equal(opts.providerId, route.providerId);
      assert.equal(opts.model, route.model);
    },
    getMaker: () => maker,
    getOwner,
    hub,
    statDirectory: (dir: string) => fs.stat(dir),
    readSession: createHostSessionReader(() => false),
    persistMessage: createHostMessageStore({ getOwner, publish: hub.publish }),
    sent() {},
  });
  let queue = newQueue();
  setSessionOpeningModelAdmission(async body => body);

  const created: string[] = [];
  const dispatch = createPluginTaskDispatch();
  let execution: HostPluginTaskExecutionPorts;
  let detach: (() => void) | undefined;
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement() {}, async fenceDatabases() {},
  }, true);
  cleanup.after(occupancy.release);
  const runtime = {
    profileDir: profile,
    bindTaskExecutionPorts(ports: HostPluginTaskExecutionPorts) {
      detach?.();
      dispatch.reset();
      assert.ok(ports.tasks);
      execution = ports;
      detach = ports.tasks.bind(dispatch.hooks);
    },
  };
  let generation = 1;
  const published: unknown[] = [];
  const bind = () => bindPluginTaskCreation({
    profileDir: profile, admission: occupancy.admission,
    eventHub: { publish: (event: unknown) => { published.push(event); } } as never,
    inputQueue: queue,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration: generation }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => queue.profileHoldGeneration(),
      assertWritable() { if (queue.isHeldForDesktop() || !writable) throw new Error('held'); },
    },
  }, { current: () => true, plugins: () => runtime as never, sessionCreated: id => { created.push(id); } });
  bind();
  cleanup.after(async () => {
    off();
    await queue.dispose();
    await dispatch.flush();
    detach?.();
  });

  const modelRouteSources = () => ({
    localAgents: () => ['claude-code'] as const,
    localViews: async () => { duringRoute?.(); return views; },
  });
  const readSession = async (taskId: string): Promise<PluginTaskView | null> => {
    const [row] = await dbClient.drizzle.select().from(schema.sessions).where(eq(schema.sessions.id, taskId));
    if (!row || row.source !== 'plugin' || row.remoteHostId) return null;
    assert.equal(row.agentKind, route.agentKind);
    return {
      taskId, title: row.title, status: row.status, revision: 1, hidden: row.hiddenAt != null,
      permissionMode: row.permissionMode, planModeEnabled: row.planModeEnabled,
      resolvedConfig: {
        agentKind: route.agentKind, providerId: row.providerId ?? '', model: row.model,
        effort: row.effort, fastMode: row.fastMode,
      },
    };
  };
  const common = { pluginId, client: dbClient, readSession, modelRouteSources, getGhost: () => null };
  const create = () => preparePluginTaskCreation({
    ...common, check: execution.capture(), execution,
    request: { type: 'tasks-request', kind: 'create', title: 'Local', requestKey: 'create-local', route },
  })();
  const { taskId, revision } = await create();
  const action = (request: TaskAction) => dispatch.prepare({
    ...common, request, queue: execution.tasks!.queue(), check: execution.capture(),
    readLiveSession: id => maker.getSession(id) ?? undefined,
  })();
  const submit = (requestKey: string, body: Partial<typeof media> & Pick<Extract<TaskAction, { kind: 'send' }>, 'relay'> = media) => action({
    type: 'tasks-request', kind: 'send', taskId, expectedRevision: revision, text, requestKey, ...body,
  });
  const cancel = (runId: string) => action({ type: 'tasks-request', kind: 'cancel', runId, requestKey: 'stop-' + runId });
  const store = createPluginTaskStore(dbClient);
  const receipt = async (id: string): Promise<PluginTaskRun> => {
    const row = await store.get(id);
    assert.equal(row?.targetId, taskId);
    return JSON.parse(row!.payload);
  };
  const observe = async (id: string) => projectObservedRun(await receipt(id), execution.tasks!.queue().observe(taskId));
  const waitFor = async (id: string, ...states: string[]) => {
    const end = Date.now() + 8000;
    do {
      const run = await observe(id);
      if (states.includes(run.status)) return run;
      await new Promise(resolve => setImmediate(resolve));
    } while (Date.now() < end);
    assert.fail('missing run state ' + states.join('/'));
  };
  const message = db.prepare('SELECT role, content FROM messages WHERE session_id = ? AND client_id = ?');
  return {
    taskId, create, created, submit, cancel, receipt, observe, waitFor, bind, maker, rejectedPaths, published,
    patch: (id: string, patch: Record<string, unknown>) => execution.sessionPatched!(id, patch),
    sends: () => sends, queue: () => queue,
    hide: () => db.prepare('UPDATE sessions SET hidden_at = 1000 WHERE id = ?').run(taskId),
    message: (id: string) => message.get(taskId, id) as { role: string; content: string } | undefined,
    async reopen() {
      await queue.dispose();
      queue = newQueue();
      bind();
    },
    async rejectStaging() {
      failBeforeAdmission = true;
      try {
        return await submit('before-admission');
      } finally {
        failBeforeAdmission = false;
      }
    },
    async invalidate() {
      for (const retire of [
        () => { writable = false; }, () => { generation++; }, () => { ownerId = 'other-account'; },
        () => { queue.holdForDesktop(HOLD_MESSAGE); },
      ]) {
        let fired = false;
        duringRoute = () => { fired = true; retire(); };
        await assert.rejects(submit('revoked'), { code: 'PERMISSION_DENIED' });
        assert.equal(fired, true);
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'send'").get(), { n: 0 });
        assert.equal(sends, 0);
        writable = true;
        ownerId = LOCAL_DATA_OWNER_ID;
        if (queue.isHeldForDesktop()) assert.equal(await queue.releaseDesktopHold(), true);
      }
      duringRoute = undefined;
    },
  };
}

test('plugin queue creates once without dispatch, separates context and settles only the matching execution', async t => {
  const f = await setup(t);
  const { taskId } = f;
  assert.equal((await f.create()).taskId, taskId);
  assert.deepEqual(f.created, [taskId]);
  assert.equal(f.sends(), 0);
  f.patch(taskId, { title: 'Page title' });
  assert.deepEqual(f.published, [{
    type: 'session_changed', action: 'update', sessionId: taskId, patch: { title: 'Page title' },
    ownerStamp: { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 },
  }]);
  assert.equal(f.queue().hasPendingQueuedWork(taskId), false);
  const attempts = await Promise.allSettled([f.submit('first'), f.submit('first')]);
  const accepted = attempts.filter(result => result.status === 'fulfilled');
  assert.ok(accepted.length > 0);
  const first = accepted[0]!.value;
  for (const attempt of attempts) {
    if (attempt.status === 'rejected') assert.equal(attempt.reason.code, 'SQLITE_CONSTRAINT_UNIQUE');
    else assert.equal(attempt.value.runId, first.runId);
  }
  assert.equal((await f.submit('first')).runId, first.runId);
  const running = await f.waitFor(first.runId, 'running');
  const live = f.maker.getSession(taskId)!;
  assert.equal(live.sent.length, 1);
  assert.equal(running.execution?.instanceId, live.instanceId);
  const blocks = live.sent[0] as Array<{ type: string; text?: string; path?: string }>;
  assert.ok(Array.isArray(blocks));
  assert.ok(blocks.some(block => block.type === 'text' && block.text?.includes(pluginMessageText(text, context))));
  const image = blocks.find(block => block.type === 'image');
  assert.ok(image?.path && path.isAbsolute(image.path));
  assert.equal((await fs.readFile(image.path)).toString('base64'), png);
  const files = blocks.filter(block => block.type === 'file');
  assert.deepEqual(await Promise.all(files.map(block => fs.readFile(block.path!, 'utf8'))), ['body', 'private context']);
  for (const changed of [
    { context: 'Other context' }, { attachments: [file('changed', 'body.txt')] },
    { contextAttachments: [file('changed', 'context.txt')] },
  ]) {
    await assert.rejects(f.submit('first', { ...media, ...changed }), { code: 'IDEMPOTENCY_CONFLICT' });
  }
  const generation = live.generation;
  live.generation++;
  assert.equal((await f.observe(first.runId)).status, 'reconciling');
  live.generation = generation;
  const queued = await f.submit('cancel-queued');
  assert.equal(queued.status, 'queued');
  assert.equal((await f.cancel(queued.runId)).status, 'cancelled');
  assert.equal(live.aborted, 0);
  live.emit({ type: 'text', data: { text: 'Confirmed result' } });
  live.emit({ type: 'done', data: { status: 'completed' } });
  const terminal = await f.waitFor(first.runId, 'completed');
  assert.ok(terminal.outputMessageId);
  assert.equal(f.message(terminal.outputMessageId)?.role, 'assistant');
  assert.equal(f.message(queued.inputMessageId), undefined);
  const saved = f.message(first.inputMessageId);
  assert.equal(saved?.role, 'user');
  const history = JSON.parse(saved.content);
  assert.equal(history.text, pluginMessageText(text, context));
  assert.equal(history.pastedTextRanges[0].start, text.length + 2);
  assert.equal(history.pastedTextRanges[0].end, history.text.length);
  assert.equal(history.images.length, 1);
  assert.equal((await fs.readFile(hostBlobStore.resolveSafe(history.images[0].url).absPath)).toString('base64'), png);
  assert.equal(history.files.length, 1);
  assert.equal(await fs.readFile(history.files[0].path, 'utf8'), 'body');
  assert.equal(saved.content.includes('context.txt'), false);
  assert.equal(saved.content.includes('private context'), false);
  assert.deepEqual(await f.submit('first'), terminal);
  assert.equal(f.sends(), 1);
});

test('plugin queue refuses stale admission and cleans staged files before queue ownership', async t => {
  const f = await setup(t);
  await f.invalidate();
  const failed = await f.rejectStaging();
  assert.equal(failed.status, 'failed');
  assert.equal(f.rejectedPaths.length, 2);
  for (const filePath of f.rejectedPaths) await assert.rejects(fs.stat(filePath), { code: 'ENOENT' });
  assert.deepEqual(await f.submit('before-admission'), failed);
  assert.equal(f.message(failed.inputMessageId), undefined);
  assert.equal(f.sends(), 0);
  const active = await f.submit('after-hold');
  await f.waitFor(active.runId, 'running');
  await f.cancel(active.runId);
  await f.waitFor(active.runId, 'cancelled', 'interrupted');
  assert.equal(f.maker.getSession(f.taskId)?.aborted, 1);
  assert.equal(f.sends(), 1);
});

test('plugin queue rebind does not infer settlement, resend or consume unrelated persisted input', async t => {
  const f = await setup(t);
  const active = await f.submit('lost-settlement');
  await f.waitFor(active.runId, 'running');
  const manual = { clientId: 'manual-old', text: 'preserve me' };
  await f.queue().enqueue(f.taskId, manual);
  const waiting = await f.submit('waiting');
  assert.equal(waiting.status, 'queued');
  f.bind();
  await f.queue().stop(f.taskId, { keepQueue: true, pauseQueue: true });
  const ids = async () => (await loadAgentInputQueueSnapshotState(f.taskId)).items.map(item => item.clientId);
  assert.deepEqual(await ids(), [manual.clientId, waiting.inputMessageId]);
  await f.reopen();
  assert.equal((await f.queue().getProjection(f.taskId)).queuePaused, true);
  const snapshot = await f.queue().pluginTaskQueue().inspect(f.taskId);
  assert.equal(snapshot.execution, null);
  const restored = snapshot.pending.find((item: { clientId: string }) => item.clientId === waiting.inputMessageId);
  assert.equal(restored.text, pluginMessageText(text, context));
  assert.equal(restored.autoReviewUserText, text);
  assert.equal(restored.files.length, 2);
  assert.equal(restored.contextFiles.length, 1);
  assert.equal(await fs.readFile(restored.contextFiles[0].path, 'utf8'), 'private context');
  const before = await f.receipt(active.runId);
  assert.equal(before.status, 'running');
  assert.equal((await f.observe(active.runId)).status, 'reconciling');
  assert.deepEqual(await f.receipt(active.runId), before);
  assert.equal((await f.submit('waiting')).runId, waiting.runId);
  assert.equal((await f.cancel(waiting.runId)).status, 'cancelled');
  assert.deepEqual(await ids(), [manual.clientId]);
  assert.equal(f.message(waiting.inputMessageId), undefined);
  assert.equal(f.sends(), 1);
});

for (const hidden of [false, true]) test(`a guest whose name shows nothing is still a guest after the Host restarts with their message waiting${hidden ? ' in a hidden task' : ''}`, async t => {
  const f = await setup(t);
  if (hidden) f.hide();
  const unprintable = '\u0001';
  const from = (id: string, isOwner: boolean) => ({
    relay: { platform: 'wechat', chatType: 'group' as const, sender: { id, name: unprintable, isOwner } },
  });
  const active = await f.submit('active', {});
  await f.waitFor(active.runId, 'running');
  const waiting = [];
  for (const [key, body] of [
    ['guest', from('id-guest', false)], ['unnamed guest', from(unprintable, false)], ['owner', from('id-owner', true)], ['plugin', {}],
  ] as const) waiting.push(await f.submit(key, body));
  await f.queue().stop(f.taskId, { keepQueue: true, pauseQueue: true });
  await f.reopen();
  assert.equal((await f.queue().getProjection(f.taskId)).queuePaused, true);
  const { pending } = await f.queue().pluginTaskQueue().inspect(f.taskId);
  const restored = waiting.map(run => pending.find((item: { clientId: string }) => item.clientId === run.inputMessageId));
  assert.deepEqual(restored.map(item => [item.text, item.channelGuestInput ?? null, item.autoReviewUserText ?? null]),
    [[text, true, null], [text, true, null], [text, null, text], [text, null, text]]);
  assert.deepEqual(restored.map(item => item.sourcePlugin.relay?.sender.name ?? null), ['id-guest', null, 'id-owner', null]);
  assert.equal(f.sends(), 1);
});
