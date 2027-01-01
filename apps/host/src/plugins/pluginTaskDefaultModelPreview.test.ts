import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildRegistry, type Catalog, type CatalogModel, type Provider } from '@cindy/model-providers';
import type { Session } from '@cindy/maker-core';
import { LOCAL_DATA_OWNER_ID, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { isSessionHiddenSync } from '../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { buildLocalProviderRoutingContext } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import type { SessionExecutionIdentity } from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.js';
import { parseAuxiliaryModelRef, type ParsedAuxiliaryModelRef } from '../../../desktop/src/shared/auxiliaryModelChain.js';
import { encodeCatalogModelPin } from '../../../desktop/src/shared/catalogModelPin.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import {
  PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS,
  type PluginTaskRun,
  type PluginTaskView,
} from '../../../desktop/src/shared/pluginTasks.js';
import { createPluginTaskQueue } from '../agent/pluginTaskQueueCore.js';
import type { HostPluginTaskLifecycleHooks } from '../agent/coordinator-deps.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { assertSlowFsObserved, boundTargetQueue, waitUntil } from '../test-support/plugin-target-queue-fixture.js';
import { createHostPluginPipeCore } from './pluginPipeCore.js';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskControlPorts, HostPluginTaskRuntimeControl } from './pluginTaskControlsCore.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import { createHostPluginTaskDefaultRoutePorts } from './pluginTaskDefaultRouteCore.js';

const OWNER = LOCAL_DATA_OWNER_ID;
const CHROME = 'my-browser';
const OTHER = 'other-plugin';

type TaskResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: string; message: string; retryable: boolean } };

function makeGhost(id: string, opts: { enabled?: boolean; revision?: string; showTaskPreferences?: boolean; targets?: boolean } = {}): InstalledGhost {
  return {
    enabled: opts.enabled ?? true,
    dir: `/tmp/ghosts/${id}`,
    manifest: {
      id,
      name: id,
      version: '1.0.0',
      showTaskPreferences: opts.showTaskPreferences ?? true,
      agent: { tasks: true, hiddenTasks: true, ...(opts.targets ? { targets: true } : {}) },
    },
    approval: { state: 'approved', revision: opts.revision ?? `rev-${id}` },
    taskCapabilityApproved: true,
    ...(opts.targets ? { targetCapabilityApproved: true } : {}),
  } as unknown as InstalledGhost;
}

function makeCatalog() {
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
      'claude-code': [model('claude-sonnet-4-6', { supportsFastMode: true }), model('claude-haiku-4-5')],
      codex: [model('gpt-5.4', { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' })],
      pi: [model('pi-sonnet-4-6')],
    },
  };
  const data = { providers: [provider] } as Catalog;
  const views = buildRegistry(data, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} });
  return {
    data,
    views,
    routing: buildLocalProviderRoutingContext(views),
    sources: () => ({
      localViews: async () => views,
      localAgents: () => ['claude-code', 'codex', 'pi'] as const,
      remoteCatalogs: async () => [],
      modelGroups: () => [],
    }),
  };
}

async function setupFixture(t: TestContext, opts: {
  wireRuntime?: boolean;
  wireDefaultRoute?: boolean;
  wirePreview?: boolean;
  auxiliaryModels?: ParsedAuxiliaryModelRef[];
} = {}) {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-g3-')));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const prevDataDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = profile;
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, mode: 'local', ownerId: OWNER });
  const ownerDir = ownerScopedUserDataPath();
  assert.equal(ownerDir, ownerScopedPath(profile, OWNER));
  await fs.mkdir(ownerDir, { recursive: true });
  cleanup.after(() => {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    if (prevDataDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevDataDir;
  });

  const previousCatalog = getActiveCatalog();
  const catalog = makeCatalog();
  setActiveCatalog(catalog.data);
  setSessionOpeningModelAdmission(async body => body);
  cleanup.after(() => {
    setActiveCatalog(previousCatalog);
    setSessionOpeningModelAdmission(null as never);
  });

  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(ownerDir, 'g3.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  const state = {
    live: true,
    writable: true,
    held: false,
    holdGeneration: 1,
    dbOwnerCurrent: true,
    boundaryPending: false,
    queueCurrent: true,
  };
  const ghosts = new Map<string, InstalledGhost>([
    [CHROME, makeGhost(CHROME, { targets: true })],
    [OTHER, makeGhost(OTHER, { targets: true })],
  ]);

  const activeExecutions = new Map<string, SessionExecutionIdentity>();
  const mockSessions = new Map<string, Session>();
  const activeInputs = new Map<string, string[]>();
  const pendingInputs = new Map<string, Array<{ clientId: string; text: string }>>();
  const liveTexts = new Map<string, string | null>();
  const runtimeWrites: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
  let hooks: HostPluginTaskLifecycleHooks | undefined;
  let enqueuedTargets: Array<{ sessionId: string; clientId: string; text: string }> = [];

  const row = (id: string) => db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;

  const runtimeControl: HostPluginTaskRuntimeControl = {
    async getSessionRuntime({ targetSessionId }) {
      const r = row(targetSessionId);
      if (!r) return { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'Session not found' };
      return {
        ok: true,
        runtime: {
          revision: 1,
          turnGeneration: 1,
          isRunning: activeExecutions.has(targetSessionId),
          effectiveProfile: {
            agentKind: (r.agent_kind === 'cc' ? 'claude-code' : r.agent_kind) as 'claude-code' | 'codex' | 'pi',
            model: String(r.model ?? ''),
            providerId: String(r.provider_id ?? ''),
            effort: String(r.effort ?? ''),
            fastMode: Boolean(r.fast_mode),
          },
          desiredProfile: null,
        } as never,
      };
    },
    async setSessionRuntime(params) {
      runtimeWrites.push({ sessionId: params.targetSessionId, patch: params.patch as Record<string, unknown> });
      const patch = params.patch as { harness?: string; model?: string; providerId?: string; effort?: string; fastMode?: boolean };
      const agentKind = patch.harness === 'claude-code' ? 'cc' : patch.harness;
      const r = row(params.targetSessionId)!;
      db.prepare(`
        UPDATE sessions SET agent_kind = ?, model = ?, provider_id = ?, effort = ?, fast_mode = ?, updated_at = ?
        WHERE id = ?
      `).run(
        agentKind ?? r.agent_kind,
        patch.model ?? r.model,
        patch.providerId ?? r.provider_id,
        patch.effort ?? r.effort,
        patch.fastMode !== undefined ? (patch.fastMode ? 1 : 0) : r.fast_mode,
        Date.now(),
        params.targetSessionId,
      );
      return { ok: true, status: 'applied' } as never;
    },
    readPendingSwitch: () => undefined,
    async applyPendingSwitch() {},
    readRuntimeProfiles: async () => null,
  };

  const makeQueue = () => createPluginTaskQueue({
    coordinator: {
      isQueueRestored: () => true,
      ensureQueueRestored: async () => {},
      getQueueControlSnapshot: (id: string) => ({
        pendingQueue: pendingInputs.get(id) ?? [],
        steeringQueueClientIds: [],
      }) as never,
      getActiveInputClientIds: (id: string) => activeInputs.get(id) ?? [],
      getActiveInputClientId: (id: string) => activeInputs.get(id)?.[0] ?? null,
      getAcceptedInputProvenance: () => null,
      getGeneration: () => 1,
      remove: () => ({}) as never,
      discardRejectedInput: () => false,
    },
    current: () => state.queueCurrent && !state.held,
    command: async (_id, work) => { await work(); },
    withSessionLock: async (_id, work) => { await work(); },
    readExecution: id => activeExecutions.get(id) ?? null,
    ...(opts.wirePreview !== false ? { readLiveText: id => liveTexts.get(id) ?? null } : {}),
    async enqueue(id, item, handoff) {
      const checked = await handoff.validateTarget();
      if (!checked.ok) return checked;
      handoff.onQueueAcceptanceStarted();
      if (item.clientId.startsWith('plugin-target:')) {
        enqueuedTargets.push({ sessionId: id, clientId: item.clientId, text: item.text });
        return { ok: true };
      }
      const list = pendingInputs.get(id) ?? [];
      list.push({ clientId: item.clientId, text: item.text });
      pendingInputs.set(id, list);
      return { ok: true };
    },
    abort: async () => {},
    flush: async () => {},
    drainHistory: async () => {},
  });

  const auxRefs: ParsedAuxiliaryModelRef[] = [...(opts.auxiliaryModels ?? [])];
  let newTaskRoute = {
    harness: 'claude' as const,
    providerId: 'xd',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    fastMode: false,
  };
  let onResolveRouteStep: (() => void) | undefined;
  const defaultRoute = opts.wireDefaultRoute !== false
    ? createHostPluginTaskDefaultRoutePorts({
        captureOwner: () => () => {
          if (state.held || !state.writable) throw new Error('held');
        },
        readNewTaskRoute: async () => newTaskRoute,
        readCurrentNewTaskRoute: () => newTaskRoute,
        availableAgents: () => ['claude-code', 'codex', 'pi'],
        availableModels: agent => (catalog.views[0]!.models[agent] ?? []).map(m => ({
          id: m.id, name: m.name, displayName: m.name, supportsEffort: true, supportedEffortLevels: [...m.efforts],
        })),
        readProviderRouting: async () => {
          onResolveRouteStep?.();
          return catalog.routing;
        },
        hasCindyAiApiKey: () => true,
        auxiliaryModels: () => [...auxRefs],
      })
    : undefined;

  const execution: HostPluginTaskExecutionPorts = {
    capture() {
      const capturedHoldGen = state.holdGeneration;
      return () => {
        if (state.held || !state.writable || state.holdGeneration !== capturedHoldGen) {
          throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task owner changed');
        }
      };
    },
    ...(defaultRoute ? { defaultRoute } : {}),
    tasks: {
      idle: id => !activeExecutions.has(id) && (pendingInputs.get(id)?.length ?? 0) === 0,
      readyForInput: id => !activeExecutions.has(id) && (pendingInputs.get(id)?.length ?? 0) === 0,
      drain: async () => {},
      queue: makeQueue,
      bind: next => {
        hooks = next;
        return () => { if (hooks === next) hooks = undefined; };
      },
    },
    sessionCreated() {},
  };

  const taskControls: HostPluginTaskControlPorts | undefined = opts.wireRuntime !== false
    ? {
        runtime: runtimeControl,
        archive: async (taskId, assertAllowed) => {
          assertAllowed();
          db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('archived', taskId);
        },
      }
    : undefined;

  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    execution: () => execution,
    taskControls: () => taskControls,
    modelRouteSources: catalog.sources,
    ownerRoot: () => profile,
    getGhost: id => ghosts.get(id) ?? null,
    availableGhosts: () => [...ghosts.values()],
    getSession: id => {
      const exec = activeExecutions.get(id);
      if (!exec) { mockSessions.delete(id); return undefined; }
      let session = mockSessions.get(id);
      if (!session || session.instanceId !== exec.instanceId) {
        session = {
          isTurnRunning: () => activeExecutions.has(id),
          instanceId: exec.instanceId,
          stablePlanModeState: { enabled: false, generation: 1 },
        } as unknown as Session;
        mockSessions.set(id, session);
      }
      return session;
    },
    setSessionHidden: async () => true,
    sendToPlugin: () => true,
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unused'); },
      warn: () => {},
    },
  });
  queries.bindTaskQueue(execution);
  cleanup.after(() => queries.close());

  const pipe = createHostPluginPipeCore({
    ownerId: OWNER,
    signal: () => new AbortController().signal,
    isClosed: () => false,
    pauseFailure: () => null,
    canWriteProjection: () => state.writable && !state.held,
    isWritable: () => state.writable && !state.held,
    isCurrent: g => {
      const liveGhost = ghosts.get(g.manifest.id);
      return Boolean(liveGhost?.enabled && ghostInstallApprovalToken(liveGhost.approval) === ghostInstallApprovalToken(g.approval));
    },
    isAvailableForSession: () => true,
    admit: () => null,
    getGhost: id => ghosts.get(id) ?? null,
    getHostToolGhost: id => ghosts.get(id) ?? null,
    receiveCardDelivery: () => null,
    executeCore: () => undefined,
    handleBrowserExtension: async () => ({ ok: false }),
    handleEventVerdict: () => {},
    mailCards: { restore: async () => ({ ok: false }), handleRecords: async () => ({ ok: false }), handle: async () => ({ ok: false }) },
    cards: { callInfoOf: () => null, reopenForTool: () => false, handleCardUpdate: () => {} },
    readCard: async () => null,
    boundCallSession: () => null,
    getSession: () => undefined,
    readDbSessionRows: async () => [],
    isDbOwnerCurrent: () => state.dbOwnerCurrent,
    isBoundaryPending: () => state.boundaryPending,
    queries,
    appContext: () => ({ ok: true, mode: 'local' } as never),
    handleNotify: () => ({ ok: true }),
    handleBadge: () => ({ ok: true }),
    replaceRecommendations: () => ({ ok: true }),
    publishRecommendationsChanged: () => {},
  });
  cleanup.after(() => pipe.close());

  const ctx = {
    isLive: () => state.live,
    canWrite: () => state.live && state.writable && !state.held,
    isDbOwnerCurrent: () => state.dbOwnerCurrent,
    isBoundaryPending: () => state.boundaryPending,
  };

  return {
    root, db, client, state, ghosts, queries, pipe, runtimeWrites, auxRefs,
    activeExecutions, activeInputs, pendingInputs, liveTexts, enqueuedTargets,
    row,
    setOnResolveRouteStep: (fn: (() => void) | undefined) => { onResolveRouteStep = fn; },
    setNewTaskRoute: (next: typeof newTaskRoute) => { newTaskRoute = next; },
    hooks: () => hooks!,
    tasksCall: (pluginId: string, payload: Record<string, unknown>) =>
      queries.handleTasksRequest(pluginId, { type: 'tasks-request', ...payload }, ctx) as Promise<TaskResult>,
    targetsCall: (pluginId: string, payload: Record<string, unknown>) =>
      queries.handleTargetsRequest(pluginId, { type: 'targets-request', ...payload }, ctx) as Promise<TaskResult>,
    hostCaps: (pluginId: string) =>
      pipe.send(ghosts.get(pluginId)!, { type: 'host-request', kind: 'capabilities' }) as Promise<{ features: Record<string, boolean> }>,
  };
}

test('G3 capability flags stay false until backing ports are wired and flip off during hold', async (t) => {
  const unwired = await setupFixture(t, { wireRuntime: false, wireDefaultRoute: false, wirePreview: false });
  const c0 = await unwired.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(c0.ok, true);
  if (c0.ok) assert.deepEqual([c0.data.pluginDefaultModel, c0.data.runPreview], [false, false]);
  assert.equal((await unwired.hostCaps(CHROME)).features['tasks.pluginDefaultModel'], false);

  const noRuntime = await setupFixture(t, { wireRuntime: false, wireDefaultRoute: true, wirePreview: false });
  const c1 = await noRuntime.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(c1.ok, true);
  if (c1.ok) assert.deepEqual([c1.data.pluginDefaultModel, c1.data.runPreview], [false, false]);
  assert.equal((await noRuntime.hostCaps(CHROME)).features['tasks.pluginDefaultModel'], false);

  const noDefaultRoute = await setupFixture(t, { wireRuntime: true, wireDefaultRoute: false, wirePreview: false });
  const c1b = await noDefaultRoute.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(c1b.ok, true);
  if (c1b.ok) assert.deepEqual([c1b.data.pluginDefaultModel, c1b.data.runPreview], [false, false]);
  assert.equal((await noDefaultRoute.hostCaps(CHROME)).features['tasks.pluginDefaultModel'], false);

  const wired = await setupFixture(t);
  const c2 = await wired.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(c2.ok, true);
  if (c2.ok) assert.deepEqual([c2.data.pluginDefaultModel, c2.data.runPreview], [true, true]);
  assert.equal((await wired.hostCaps(CHROME)).features['tasks.pluginDefaultModel'], true);

  wired.state.held = true;
  const cHeld = await wired.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(cHeld.ok, true);
  if (cHeld.ok) assert.deepEqual([cHeld.data.pluginDefaultModel, cHeld.data.runPreview], [false, false]);
  assert.equal((await wired.hostCaps(CHROME)).features['tasks.pluginDefaultModel'], false);
});

test('G3 walks Cindy Chrome translation-task.js flow: create -> setModel(plugin-default) -> send -> streaming getRun().preview -> readMessages -> archive', async (t) => {
  const haikuPin = parseAuxiliaryModelRef(encodeCatalogModelPin({ agentKind: 'claude-code', providerId: 'xd', model: 'claude-haiku-4-5' }))!;
  const sonnetPin = parseAuxiliaryModelRef(encodeCatalogModelPin({ agentKind: 'claude-code', providerId: 'xd', model: 'claude-sonnet-4-6' }))!;
  const f = await setupFixture(t, { auxiliaryModels: [haikuPin] });
  writePluginTaskConfig(CHROME, { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false });

  const caps = await f.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(caps.ok, true);
  if (!caps.ok) return;
  const ops = caps.data.operations as string[];
  for (const op of ['create', 'get', 'send', 'getRun', 'readMessages', 'cancel', 'setModel', 'archive']) {
    assert.ok(ops.includes(op), `missing op ${op}`);
  }
  assert.equal(caps.data.pluginDefaultModel, true);
  assert.equal(caps.data.runPreview, true);

  const createdRes = await f.tasksCall(CHROME, {
    kind: 'create', requestKey: 'chrome-page-1', title: 'Webpage Chat', isolatedWorkspace: true,
  });
  assert.equal(createdRes.ok, true, JSON.stringify(createdRes));
  if (!createdRes.ok) return;
  const task = createdRes.data as unknown as PluginTaskView;
  assert.equal(task.resolvedConfig.model, 'claude-sonnet-4-6');

  writePluginTaskConfig(CHROME, { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4', effort: 'high', fastMode: false });
  const switchedRes = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: task.taskId, expectedRevision: task.revision, route: 'plugin-default',
  });
  assert.equal(switchedRes.ok, true, JSON.stringify(switchedRes));
  if (!switchedRes.ok) return;
  assert.equal(switchedRes.data.status, 'applied');
  const updatedTask = switchedRes.data.task as PluginTaskView;
  assert.equal(updatedTask.resolvedConfig.agentKind, 'codex');
  assert.equal(updatedTask.resolvedConfig.model, 'gpt-5.4');
  assert.notEqual(updatedTask.revision, task.revision);
  assert.equal(f.runtimeWrites.length, 1);

  const unchangedRes = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: task.taskId, expectedRevision: updatedTask.revision, route: 'plugin-default',
  });
  assert.equal(unchangedRes.ok, true);
  if (!unchangedRes.ok) return;
  assert.equal(unchangedRes.data.status, 'unchanged');
  assert.equal(f.runtimeWrites.length, 1);

  const sentRes = await f.tasksCall(CHROME, {
    kind: 'send', taskId: task.taskId, requestKey: 'chrome-send-1', expectedRevision: updatedTask.revision, text: 'Summarize article',
  });
  assert.equal(sentRes.ok, true, JSON.stringify(sentRes));
  if (!sentRes.ok) return;
  const queuedRun = sentRes.data as unknown as PluginTaskRun;
  assert.equal(queuedRun.status, 'queued');
  assert.equal(queuedRun.preview, undefined);

  const execution: SessionExecutionIdentity = { instanceId: 'chrome-inst-1', generation: 1 };
  f.pendingInputs.delete(task.taskId);
  f.activeExecutions.set(task.taskId, execution);
  f.activeInputs.set(task.taskId, [queuedRun.inputMessageId]);
  await f.hooks().onAccepted(task.taskId, {
    clientId: queuedRun.inputMessageId, text: 'Summarize article', sourcePlugin: { pluginId: CHROME },
  } as never, execution);

  f.liveTexts.set(task.taskId, '第一段摘要\uE200cite\uE202turn0search0\uE201继续生成');
  const streamingRes = await f.tasksCall(CHROME, { kind: 'getRun', runId: queuedRun.runId });
  assert.equal(streamingRes.ok, true, JSON.stringify(streamingRes));
  if (!streamingRes.ok) return;
  const streamingRun = streamingRes.data as unknown as PluginTaskRun;
  assert.equal(streamingRun.status, 'running');
  assert.deepEqual(streamingRun.preview, { text: '第一段摘要继续生成' });

  f.liveTexts.set(task.taskId, `${'a'.repeat(PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS - 1)}😀tail`);
  const cappedRes = await f.tasksCall(CHROME, { kind: 'getRun', runId: queuedRun.runId });
  assert.equal(cappedRes.ok, true);
  if (!cappedRes.ok) return;
  const cappedText = (cappedRes.data as unknown as PluginTaskRun).preview?.text ?? '';
  assert.equal(cappedText.length, PLUGIN_TASK_RUN_PREVIEW_MAX_CHARS - 1);

  const listRes = await f.tasksCall(CHROME, { kind: 'listRuns', taskId: task.taskId });
  assert.equal(listRes.ok, true);
  if (listRes.ok) assert.equal((listRes.data.items as PluginTaskRun[])[0]!.preview, undefined);

  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
    VALUES ('m-out-1', 'c-out-1', ?, 'assistant', '最终完整翻译', '{}', ?)
  `).run(task.taskId, Date.now());
  f.liveTexts.delete(task.taskId);
  f.activeExecutions.delete(task.taskId);
  f.activeInputs.delete(task.taskId);
  f.hooks().onSettled(task.taskId, execution, 'completed', 'c-out-1');
  await f.queries.flushTaskWrites?.(CHROME);

  const doneRes = await f.tasksCall(CHROME, { kind: 'getRun', runId: queuedRun.runId });
  assert.equal(doneRes.ok, true);
  if (doneRes.ok) {
    const doneRun = doneRes.data as unknown as PluginTaskRun;
    assert.equal(doneRun.status, 'completed');
    assert.equal(doneRun.outputMessageId, 'c-out-1');
    assert.equal(doneRun.preview, undefined);
  }
  const msgRes = await f.tasksCall(CHROME, { kind: 'readMessages', taskId: task.taskId, limit: 100 });
  assert.equal(msgRes.ok, true);
  if (msgRes.ok) assert.equal((msgRes.data.items as Array<{ content: string }>).some(m => m.content === '最终完整翻译'), true);
  const archRes = await f.tasksCall(CHROME, { kind: 'archive', taskId: task.taskId });
  assert.equal(archRes.ok, true);
  if (archRes.ok) assert.equal((archRes.data as unknown as PluginTaskView).status, 'archived');

  const hiddenPrefTaskRes = await f.tasksCall(CHROME, {
    kind: 'create', requestKey: 'chrome-aux-1', title: 'Aux', isolatedWorkspace: true,
  });
  assert.equal(hiddenPrefTaskRes.ok, true);
  if (!hiddenPrefTaskRes.ok) return;
  const auxTask = hiddenPrefTaskRes.data as unknown as PluginTaskView;
  f.ghosts.set(CHROME, makeGhost(CHROME, { showTaskPreferences: false, targets: true }));
  const auxSwitch = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: auxTask.taskId, expectedRevision: auxTask.revision, route: 'plugin-default',
  });
  assert.equal(auxSwitch.ok, true, JSON.stringify(auxSwitch));
  if (auxSwitch.ok) assert.equal((auxSwitch.data.task as PluginTaskView).resolvedConfig.model, 'claude-haiku-4-5');

  f.ghosts.set(CHROME, makeGhost(CHROME, { showTaskPreferences: true, targets: true }));
  writePluginTaskConfig(CHROME, { modelGroup: 'group-1' });
  const auxRev = auxSwitch.ok ? (auxSwitch.data.task as PluginTaskView).revision : auxTask.revision;
  const groupRefused = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: auxTask.taskId, expectedRevision: auxRev, route: 'plugin-default',
  });
  assert.equal(groupRefused.ok, false);
  if (!groupRefused.ok) assert.equal(groupRefused.error.code, 'UNSUPPORTED_CAPABILITY');

  f.ghosts.set(CHROME, makeGhost(CHROME, { showTaskPreferences: false, targets: true }));
  f.setOnResolveRouteStep(() => {
    f.auxRefs.splice(0, f.auxRefs.length, sonnetPin);
  });
  const driftRes = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: auxTask.taskId, expectedRevision: auxRev, route: 'plugin-default',
  });
  f.setOnResolveRouteStep(undefined);
  assert.equal(driftRes.ok, false, JSON.stringify(driftRes));
  if (!driftRes.ok) assert.equal(driftRes.error.code, 'STALE_REVISION');

  const writesBeforeHold = f.runtimeWrites.length;
  f.setOnResolveRouteStep(() => {
    f.state.held = true;
    f.state.holdGeneration += 1;
    f.state.held = false;
  });
  const crossHoldRes = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: auxTask.taskId, expectedRevision: auxRev, route: 'plugin-default',
  });
  f.setOnResolveRouteStep(undefined);
  assert.equal(crossHoldRes.ok, false, JSON.stringify(crossHoldRes));
  if (!crossHoldRes.ok) assert.equal(crossHoldRes.error.code, 'PERMISSION_DENIED');
  assert.equal(f.runtimeWrites.length, writesBeforeHold);
});

test('G3 targets-request project delivery omitting route resolves via pluginTaskDefaultRouteCore and refuses when unwired', async (t) => {
  const unwired = await setupFixture(t, { wireDefaultRoute: false });
  const dirA = await fs.realpath(await fs.mkdtemp(path.join(unwired.root, 'proj-a-')));
  unwired.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(dirA, Date.now());
  const refused = await unwired.targetsCall(CHROME, {
    kind: 'send', requestKey: 't-unwired', target: { kind: 'project', id: dirA }, text: 'Run without route',
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.error.code, 'UNSUPPORTED_CAPABILITY');

  const noDefaultRoute = await setupFixture(t, { wireRuntime: true, wireDefaultRoute: false, wirePreview: false });
  const c1b = await noDefaultRoute.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(c1b.ok, true);
  if (c1b.ok) assert.deepEqual([c1b.data.pluginDefaultModel, c1b.data.runPreview], [false, false]);
  assert.equal((await noDefaultRoute.hostCaps(CHROME)).features['tasks.pluginDefaultModel'], false);

  const wired = await setupFixture(t);
  const dirB = await fs.realpath(await fs.mkdtemp(path.join(wired.root, 'proj-b-')));
  wired.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(dirB, Date.now());
  writePluginTaskConfig(CHROME, { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4', effort: 'low', fastMode: false });

  const delivered = await wired.targetsCall(CHROME, {
    kind: 'send', requestKey: 't-default-route', target: { kind: 'project', id: dirB }, text: 'Use plugin default model',
  });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  if (!delivered.ok) return;
  const taskId = delivered.data.taskId as string;
  assert.equal(wired.row(taskId)?.agent_kind, 'codex');
  assert.equal(wired.row(taskId)?.model, 'gpt-5.4');
  assert.equal(wired.enqueuedTargets.some(e => e.sessionId === taskId), true);
});

test('G3 getRun().preview enforces strict own-task isolation and stops immediately on hold, owner switch, plugin disable, or plugin update', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(CHROME, { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false });

  const createAndRun = async (pluginId: string, key: string, instId: string, gen: number, previewText: string) => {
    const cr = await f.tasksCall(pluginId, { kind: 'create', requestKey: `c-${key}`, title: key, isolatedWorkspace: true });
    assert.equal(cr.ok, true);
    if (!cr.ok) throw new Error('create failed');
    const task = cr.data as unknown as PluginTaskView;
    const sr = await f.tasksCall(pluginId, {
      kind: 'send', taskId: task.taskId, requestKey: `s-${key}`, expectedRevision: task.revision, text: `msg-${key}`,
    });
    assert.equal(sr.ok, true);
    if (!sr.ok) throw new Error('send failed');
    const run = sr.data as unknown as PluginTaskRun;
    const exec: SessionExecutionIdentity = { instanceId: instId, generation: gen };
    f.pendingInputs.delete(task.taskId);
    f.activeExecutions.set(task.taskId, exec);
    f.activeInputs.set(task.taskId, [run.inputMessageId]);
    await f.hooks().onAccepted(task.taskId, {
      clientId: run.inputMessageId, text: `msg-${key}`, sourcePlugin: { pluginId },
    } as never, exec);
    f.liveTexts.set(task.taskId, previewText);
    return { task, run, exec };
  };

  const a = await createAndRun(CHROME, 'alpha', 'inst-a', 1, 'Alpha private stream');
  const b = await createAndRun(OTHER, 'beta', 'inst-b', 1, 'Beta secret stream');

  const ownA = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(ownA.ok, true);
  if (ownA.ok) assert.deepEqual((ownA.data as unknown as PluginTaskRun).preview, { text: 'Alpha private stream' });
  const cross = await f.tasksCall(CHROME, { kind: 'getRun', runId: b.run.runId });
  assert.equal(cross.ok, false);
  if (!cross.ok) assert.equal(cross.error.code, 'TASK_NOT_FOUND');

  f.activeExecutions.set(a.task.taskId, { instanceId: 'inst-a', generation: 2 });
  const staleExec = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(staleExec.ok, true);
  if (staleExec.ok) assert.equal((staleExec.data as unknown as PluginTaskRun).preview, undefined);
  f.activeExecutions.set(a.task.taskId, a.exec);

  f.state.held = true;
  const heldRes = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(heldRes.ok, true);
  if (heldRes.ok) assert.equal((heldRes.data as unknown as PluginTaskRun).preview, undefined);
  f.state.held = false;

  f.state.dbOwnerCurrent = false;
  const ownerChanged = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(ownerChanged.ok, false);
  if (!ownerChanged.ok) assert.equal(ownerChanged.error.code, 'PERMISSION_DENIED');
  f.state.dbOwnerCurrent = true;

  f.ghosts.set(CHROME, makeGhost(CHROME, { enabled: false, targets: true }));
  const disabled = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.equal(disabled.error.code, 'PERMISSION_DENIED');

  f.ghosts.set(CHROME, makeGhost(CHROME, { enabled: true, revision: 'rev-updated', targets: true }));
  const updatedOk = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(updatedOk.ok, true);
  if (updatedOk.ok) assert.deepEqual((updatedOk.data as unknown as PluginTaskRun).preview, { text: 'Alpha private stream' });
  const origReadLive = f.liveTexts.get.bind(f.liveTexts);
  f.liveTexts.get = (k: string) => {
    if (k === a.task.taskId) f.ghosts.set(CHROME, makeGhost(CHROME, { enabled: true, revision: 'rev-updated-2', targets: true }));
    return origReadLive(k);
  };
  const midUpdate = await f.tasksCall(CHROME, { kind: 'getRun', runId: a.run.runId });
  assert.equal(midUpdate.ok, false);
  if (!midUpdate.ok) assert.equal(midUpdate.error.code, 'PERMISSION_DENIED');
});

test('G3 allows own hidden background task send for Cindy Chrome subtitles while refusing foreign and desktop hidden tasks', async (t) => {
  const f = await setupFixture(t);
  writePluginTaskConfig(CHROME, { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false });

  const caps = await f.tasksCall(CHROME, { kind: 'capabilities' });
  assert.equal(caps.ok, true);
  if (caps.ok) assert.equal(caps.data.hiddenTasks, true);

  const created = await f.tasksCall(CHROME, {
    kind: 'create', requestKey: 'sub-video-1', title: 'Subtitles · Demo', isolatedWorkspace: true, hidden: true,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const hiddenTask = created.data as unknown as PluginTaskView;
  assert.equal(hiddenTask.hidden, true);

  writePluginTaskConfig(CHROME, { agentKind: 'codex', providerId: 'xd', model: 'gpt-5.4', effort: 'medium', fastMode: false });
  const synced = await f.tasksCall(CHROME, {
    kind: 'setModel', taskId: hiddenTask.taskId, expectedRevision: hiddenTask.revision, route: 'plugin-default',
  });
  assert.equal(synced.ok, true, JSON.stringify(synced));
  if (!synced.ok) return;
  const syncedTask = synced.data.task as PluginTaskView;
  assert.equal(syncedTask.hidden, true);
  assert.equal(syncedTask.resolvedConfig.model, 'gpt-5.4');

  const sent = await f.tasksCall(CHROME, {
    kind: 'send', taskId: syncedTask.taskId, requestKey: 'sub-send-1', expectedRevision: syncedTask.revision, text: 'Translate cue 1',
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  if (!sent.ok) return;
  const run = sent.data as unknown as PluginTaskRun;
  const exec: SessionExecutionIdentity = { instanceId: 'sub-inst-1', generation: 1 };
  f.pendingInputs.delete(syncedTask.taskId);
  f.activeExecutions.set(syncedTask.taskId, exec);
  f.activeInputs.set(syncedTask.taskId, [run.inputMessageId]);
  await f.hooks().onAccepted(syncedTask.taskId, {
    clientId: run.inputMessageId, text: 'Translate cue 1', sourcePlugin: { pluginId: CHROME },
  } as never, exec);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
    VALUES ('m-sub-1', 'c-sub-1', ?, 'assistant', '{"turns":[{"id":0,"captions":[{"text":"Hi","translation":"你好"}]}]}', '{}', ?)
  `).run(syncedTask.taskId, Date.now());
  f.activeExecutions.delete(syncedTask.taskId);
  f.activeInputs.delete(syncedTask.taskId);
  f.hooks().onSettled(syncedTask.taskId, exec, 'completed', 'c-sub-1');
  await f.queries.flushTaskWrites?.(CHROME);

  const settled = await f.tasksCall(CHROME, { kind: 'getRun', runId: run.runId });
  assert.equal(settled.ok, true);
  if (settled.ok) assert.equal((settled.data as unknown as PluginTaskRun).status, 'completed');
  const msgs = await f.tasksCall(CHROME, { kind: 'readMessages', taskId: syncedTask.taskId, limit: 100 });
  assert.equal(msgs.ok, true);
  if (msgs.ok) assert.equal((msgs.data.items as Array<{ id: string }>).some(m => m.id === 'c-sub-1'), true);
  const archived = await f.tasksCall(CHROME, { kind: 'archive', taskId: syncedTask.taskId });
  assert.equal(archived.ok, true);

  const foreignSend = await f.tasksCall(OTHER, {
    kind: 'send', taskId: syncedTask.taskId, requestKey: 'foreign-sub-send', expectedRevision: syncedTask.revision, text: 'Steal',
  });
  assert.equal(foreignSend.ok, false);
  if (!foreignSend.ok) assert.equal(foreignSend.error.code, 'TASK_NOT_FOUND');

  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at, hidden_at)
    VALUES ('desktop-hidden-1', 'cc', 'Desktop Hidden', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'desktop', 'active', 1000, 1000, 1000)
  `).run();
  const desktopHiddenSend = await f.tasksCall(CHROME, {
    kind: 'send', taskId: 'desktop-hidden-1', requestKey: 'desktop-hidden-send', expectedRevision: 1, text: 'No access',
  });
  assert.equal(desktopHiddenSend.ok, false);
  if (!desktopHiddenSend.ok) assert.equal(desktopHiddenSend.error.code, 'TASK_NOT_FOUND');

  f.db.prepare(`
    INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES ('desktop-hidden-1', ?, 'create', 'desktop-hidden-1', 'forged-rk', 'forged-fp', '{}', 0, 1000)
  `).run(CHROME);
  const forgedDesktopHiddenSend = await f.tasksCall(CHROME, {
    kind: 'send', taskId: 'desktop-hidden-1', requestKey: 'desktop-hidden-send-2', expectedRevision: 1, text: 'Still no access',
  });
  assert.equal(forgedDesktopHiddenSend.ok, false);
  if (!forgedDesktopHiddenSend.ok) assert.equal(forgedDesktopHiddenSend.error.code, 'TASK_NOT_FOUND');
});

test('G3 a hidden background task runs on the real queue while every other way into it stays closed', async (t) => {
  const f = await boundTargetQueue(t, {
    extraPlugins: [{
      id: OTHER,
      manifest: {
        schemaVersion: 3, minCindyVersion: '0.1.61', id: OTHER, name: 'Other', version: '1.0.0', kind: 'chip',
        entry: 'main.js', launch: 'resident', agent: { tasks: true, targets: true, hiddenTasks: true },
      },
    }],
  });
  const call = (plugin: string, body: object) =>
    f.pages.get(plugin)!.send('send', { type: 'tasks-request', ...body }) as Promise<TaskResult>;
  const value = <T>(reply: TaskResult) => {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return (reply as { data: unknown }).data as T;
  };
  const task = value<PluginTaskView>(await call('query-full', {
    kind: 'create', title: 'Subtitles', requestKey: 'subtitles', route: f.route, hidden: true,
  }));
  assert.equal(task.hidden, true);
  assert.equal(isSessionHiddenSync(task.taskId), true);

  const say = async (plugin: string, text: string) => {
    const { revision } = value<PluginTaskView>(await call('query-full', { kind: 'get', taskId: task.taskId }));
    return call(plugin, { kind: 'send', taskId: task.taskId, requestKey: text, expectedRevision: revision, text });
  };
  const live = () => f.maker.getSession(task.taskId);
  const run = value<PluginTaskRun>(await say('query-full', 'Translate cue 1'));
  await waitUntil(() => live()?.running === true, 'the hidden task must start its turn');

  const written = () => JSON.stringify([
    f.db.prepare('SELECT * FROM plugin_task_requests ORDER BY id').all(),
    f.db.prepare('SELECT * FROM messages ORDER BY id').all(),
    f.queue.projection(task.taskId).pendingQueue.length,
  ]);
  const before = written();
  for (const reply of [
    await say(OTHER, 'Steal'),
    await call(OTHER, { kind: 'cancel', runId: run.runId, requestKey: 'steal-cancel' }),
    await call(OTHER, { kind: 'get', taskId: task.taskId }),
  ]) assert.equal(reply.ok === false && reply.error.code, 'TASK_NOT_FOUND', JSON.stringify(reply));

  const queue = f.queue.pluginTaskQueue();
  const refuseAcceptance = { assertPending() {}, onQueueAcceptanceStarted() { assert.fail('must not reach the queue'); } };
  assert.deepEqual(await queue.enqueueAgentInput(task.taskId, {
    clientId: 'agent-input', text: 'x', persistedContent: 'x', sourcePlugin: { pluginId: OTHER },
    onQueueAcceptanceStarted: refuseAcceptance.onQueueAcceptanceStarted,
  }, async () => {}), { ok: false, errorCode: 'NOT_FOUND', message: 'Session does not exist' });
  await assert.rejects(queue.enqueueTarget(task.taskId, 'plugin-target:hidden', 'x', { pluginId: OTHER }, 'queue', async () => {}, {
    ...refuseAcceptance, files: [], onSteerAccepted() {},
  }), { code: 'TARGET_UNAVAILABLE' });
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at, hidden_at)
    VALUES ('desktop-hidden', 'cc', 'Desktop Hidden', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'desktop', 'active', 1000, 1000, 1000)
  `).run();
  assert.deepEqual(await queue.enqueueInput('desktop-hidden', 'plugin-task:forged', 'x', 'query-full', async () => {}, {
    ...refuseAcceptance, files: [], contextFiles: [], fromGuest: false,
  }), { ok: false, message: 'Session does not exist' });
  assert.equal(written(), before);
  assert.equal(live()?.running, true);

  live()!.emit({ type: 'done', data: { status: 'completed' } });
  await waitUntil(async () => value<PluginTaskRun>(await call('query-full', { kind: 'getRun', runId: run.runId })).status === 'completed',
    'the hidden task must settle');
  assertSlowFsObserved(t);
});
