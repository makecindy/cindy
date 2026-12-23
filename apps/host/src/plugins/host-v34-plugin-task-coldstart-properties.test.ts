import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildRegistry } from '@cindy/model-providers';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.ts';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { createAgentHandoffPendingRegistry } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostRuntimeSelection } from '../agent/runtime-selection.ts';
import { createHostSessionControl } from '../agent/session-control.ts';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostPluginTaskControls } from '../assembly/plugin-task-controls.ts';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.ts';

const SIDECAR_DIR_NAME = 'host-pending-default-switches.v1';
const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE_DIR, '../../../..');
const DRIZZLE_DIR = path.join(REPO_ROOT, 'apps', 'desktop', 'drizzle');
const VEC_PATH = path.join(REPO_ROOT, 'apps', 'desktop', 'native', 'sqlite-vec', `${process.platform}-${process.arch}`, 'vec0.dll');

function makePrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function sessionSidecarPath(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return path.join(ownerScopedUserDataPath(), SIDECAR_DIR_NAME, `${digest}.json`);
}

function existingSidecarPath(sessionId: string): string {
  const perSession = sessionSidecarPath(sessionId);
  if (fs.existsSync(perSession)) return perSession;
  const legacy = path.join(ownerScopedUserDataPath(), `${SIDECAR_DIR_NAME}.json`);
  if (fs.existsSync(legacy)) return legacy;
  return perSession;
}

function catalogAndViews() {
  const model = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    ...extra,
  });
  const provider = {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin' as const,
    agents: ['claude-code', 'codex', 'pi'] as const,
    auth: { method: 'apiKey' as const },
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages' as const, authStrategy: 'api_key' as const },
      codex: { wireProtocol: 'openai-responses' as const, authStrategy: 'api_key' as const },
      pi: { wireProtocol: 'anthropic-messages' as const, authStrategy: 'api_key' as const },
    },
    models: {
      'claude-code': [model('claude-sonnet-4-6', { supportsFastMode: true }), model('claude-opus-4-6')],
      codex: [model('gpt-5.4', { supportsFastMode: true }), model('gpt-5.4-mini', { supportsFastMode: true })],
      pi: [model('pi-sonnet-4-6')],
    },
  };
  const catalog = { providers: [provider] };
  const views = buildRegistry(catalog as never, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} });
  return { catalog, views };
}

function ghost(id: string): InstalledGhost {
  return {
    enabled: true,
    manifest: { id, name: id, agent: { tasks: true } },
    approval: { state: 'approved' as const, revision: `rev-${id}` },
    taskCapabilityApproved: true,
  } as unknown as InstalledGhost;
}

function bootPluginHostStack(input: {
  ownerId: string;
  profileDir: string;
  dbPath: string;
  views: ReturnType<typeof catalogAndViews>['views'];
  taskIds: readonly string[];
  pluginId: string;
  otherPluginId: string;
  heldRef: { held: boolean };
  canWriteRef: { canWrite: boolean };
  ownerCurrentRef?: { current: boolean };
}) {
  for (const id of input.taskIds) {
    clearSessionProvider(id);
    setSessionEffort(id, null);
    setSessionFastMode(id, false);
  }
  const sqlite = new Database(input.dbPath);
  loadSqliteVec(sqlite);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
  setCurrentDbClient(client, input.ownerId);

  const live = new Map<string, unknown>();
  const maker = {
    getSession: (id: string) => live.get(id),
    getSessionMeta: async (id: string) => {
      const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      return row ? {
        id: row.id,
        agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
        model: row.model,
        workDir: row.working_dir,
        title: row.title,
        permissionMode: row.permission_mode ?? 'ask',
      } : null;
    },
    listActiveSessions: () => [...live.values()],
    listAvailableAgents: () => ['claude-code', 'codex', 'pi'],
    closeSession: async (id: string) => { live.delete(id); },
    closeSessionIfCurrent: async (s: { id?: string }) => { if (s?.id) live.delete(s.id); },
    getCapabilities: () => ({ permissionModes: [{ id: 'ask' }] }),
  };

  let holdGeneration = 0;
  const inputQueue = {
    canSettleTurnControls: () => true,
    isTurnRunning: () => false,
    retryTurnSettlement: () => {},
    cancelDeferredQuietArchive: () => {},
    discardWorkingDirectoryRecovery: () => {},
    refreshQueuedRoute: () => {},
    wakeSession: () => {},
    sessionDbAgentKind: () => null,
    startPorts: () => ({
      buildCreateOptsWithStderr: (o: unknown) => o,
      synthesizeOrcaVendorOptionsFromDb: async (_id: string, o: unknown) => o,
      readSessionExtraDirsFromDb: async () => [],
      readSessionWritableDirsFromDb: async () => [],
      checkWorkDirExists: async () => ({ exists: true }),
      ensureRemoteReadyForSessionStart: async () => undefined,
      bootstrapSession: async () => ({ session: null }),
      broadcastSessionCreated: () => {},
    }),
    contextRecoveryRollover: () => ({ clear: () => {}, cancel: () => {} }),
    profileRouteStartupSignal: () => new AbortController().signal,
    accountSelectionReplay: () => undefined,
    isHeldForDesktop: () => input.heldRef.held,
    profileHoldReason: () => (input.heldRef.held ? { reason: 'desktop-active' as const, message: 'Desktop active' } : null),
    profileHoldGeneration: () => holdGeneration,
    assertOrcaDispatchAllowed: () => {},
    cancelUsageLimitWait: () => {},
    recordRuntimeControlError: () => {},
    orcaCoordinator: () => ({ getVisibleQueueBlock: () => undefined }),
    setHold: () => {},
    releaseHold: () => {},
  };

  const runtimeSelection = createHostRuntimeSelection({
    getMaker: () => maker as never,
    getMakerIfReady: () => maker as never,
    publish: () => {},
    createDbMessage: async () => ({ id: 'msg-1' }),
    pendingHandoff: createAgentHandoffPendingRegistry(async () => null),
    listProviderViews: async () => input.views,
    userDataDir: input.profileDir,
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    inputQueue: inputQueue as never,
    log: { debug() {}, info() {}, warn() {}, error() {} } as never,
  });

  const hostSessionControl = createHostSessionControl({
    input: inputQueue as never,
    runtime: runtimeSelection,
    getMaker: () => maker as never,
    getLiveActivity: () => null,
    isSelfDeviceId: () => true,
    getKnownDeviceName: () => 'Self',
    readProviderGroupBinding: () => null,
    readSessionContextWindow: async () => null,
    commitSessionContextWindowBudget: async () => {},
    detachSessionModelGroup: async () => false,
  });

  const taskControls = createHostPluginTaskControls({
    sessionControl: () => hostSessionControl,
    pendingSwitch: (id) => runtimeSelection.pendingSwitches.get(id),
    runtimeProfiles: (id) => runtimeSelection.readSessionRuntimeProfiles(id),
    updateSession: () => async () => { throw new Error('unexpected updateSession'); },
  });

  const tasks = {
    idle: () => true,
    drain: async () => {},
    bind: () => () => {},
    queue: () => ({ inspect: async () => ({ execution: null, pending: [] }) }),
  };
  const execution = { capture: () => () => {}, tasks, sessionCreated() {} };
  const ghosts = new Map([[input.pluginId, ghost(input.pluginId)], [input.otherPluginId, ghost(input.otherPluginId)]]);

  const queries = createHostPluginPipeQueries({
    ownerId: input.ownerId,
    execution: () => execution as never,
    taskControls: () => taskControls,
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status'); },
      warn() {},
    },
    taskWindow: () => undefined,
    modelRouteSources: () => ({ localViews: async () => input.views, localAgents: () => ['claude-code', 'codex', 'pi'] }),
    ownerRoot: () => input.profileDir,
    getGhost: (id) => ghosts.get(id) ?? null,
    availableGhosts: () => [...ghosts.values()],
    getSession: (id) => live.get(id) as never,
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
  });

  const ctx = {
    isLive: () => true,
    canWrite: () => input.canWriteRef.canWrite,
    isDbOwnerCurrent: () => (input.ownerCurrentRef ? input.ownerCurrentRef.current : true),
    isBoundaryPending: () => false,
  };

  const send = (payload: Record<string, unknown>, plugin = input.pluginId) =>
    queries.handleTasksRequest(plugin, { type: 'tasks-request', ...payload }, ctx);

  const close = () => {
    queries.close();
    clearCurrentDbClient(client);
    sqlite.close();
  };

  return { sqlite, client, runtimeSelection, hostSessionControl, send, close, bumpHoldGen: () => { holdGeneration += 1; } };
}

test('V34-4 property(seed=202612228): cold-start plugin get/setModel restore explicit-default route & revision, guard stale/invalid revisions, auth, profileHold, account switches, concurrency, and propagate disk errors without clobbering newer choices', async () => {
  const next = makePrng(202612228);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v34-23063-')));
  const dbPathA = path.join(profileDir, 'ownerA.sqlite');
  const dbPathB = path.join(profileDir, 'ownerB.sqlite');
  const ownerA = 'owner-v34-23063-A';
  const ownerB = 'owner-v34-23063-B';
  const pluginId = 'tasks-plugin-v34';
  const otherPluginId = 'other-plugin-v34';
  const taskId = 'ptask-v34-primary';
  const siblingTaskId = 'ptask-v34-sibling';
  const { catalog, views } = catalogAndViews();
  const origRead = fs.readFileSync;

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureSqliteVecExtPath(VEC_PATH);
  configureMigrationRuntime({ drizzleDir: DRIZZLE_DIR, isPackaged: false });
  setActiveCatalog(catalog as never);

  try {
    for (const [ownerId, dbPath, tIds] of [
      [ownerA, dbPathA, [taskId, siblingTaskId]],
      [ownerB, dbPathB, [taskId]],
    ] as const) {
      const initDb = new Database(dbPath);
      loadSqliteVec(initDb);
      await runMigrations(initDb, dbPath);
      for (const tid of tIds) {
        initDb.prepare(`
          INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, working_dir, source, status, created_at, updated_at)
          VALUES (?, 'cc', 'Task', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', ?, 'plugin', 'active', 1700000000000, 1700000000000)
        `).run(tid, profileDir);
        initDb.prepare(`
          INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
          VALUES (?, ?, 'create', ?, ?, ?, '{}', 0, 1700000000000)
        `).run(tid, pluginId, tid, `rk-${ownerId}-${tid}`, `fp-${ownerId}-${tid}`);
      }
      initDb.close();
    }

    configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
    commitVolatileAppSession('cloud', ownerA, true);

    const heldRef = { held: false };
    const canWriteRef = { canWrite: true };
    let rOld = 0;
    let rPending = 0;
    {
      const s0 = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const g0 = await s0.send({ kind: 'get', taskId }) as { ok: true; data: { revision: number } };
      assert.equal(g0.ok, true);
      rOld = g0.data.revision;
      await s0.runtimeSelection.switchAgent({
        sessionId: taskId,
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: null,
        agentDeviceId: null,
        effort: 'high',
      });
      const g1 = await s0.send({ kind: 'get', taskId }) as { ok: true; data: { revision: number; resolvedConfig: { agentKind: string; model: string; providerId: string } } };
      assert.equal(g1.ok, true);
      rPending = g1.data.revision;
      assert.notEqual(rPending, rOld);
      assert.equal(g1.data.resolvedConfig.model, 'gpt-5.4');
      s0.close();
    }

    const sidecarA = existingSidecarPath(taskId);
    assert.equal(fs.existsSync(sidecarA), true);

    {
      const s1 = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      try {
        const gCold = await s1.send({ kind: 'get', taskId }) as {
          ok: true;
          data: { revision: number; resolvedConfig: { agentKind: string; providerId: string; model: string; effort: string } };
        };
        assert.equal(gCold.ok, true);
        assert.equal(gCold.data.revision, rPending, 'cold-start first get must return restored pending revision');
        assert.equal(gCold.data.resolvedConfig.agentKind, 'codex');
        assert.equal(gCold.data.resolvedConfig.providerId, '');
        assert.equal(gCold.data.resolvedConfig.model, 'gpt-5.4');
        assert.equal(gCold.data.resolvedConfig.effort, 'high');
      } finally {
        s1.close();
      }
    }

    const targetRoute = { agentKind: 'cc', providerId: 'xd', model: 'claude-opus-4-6', effort: 'medium', fastMode: false };

    for (let i = 0; i < 4; i++) {
      const sStale = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const badRev = i === 0 ? rOld : Math.floor(next() * 1_000_000_000) + 1;
      assert.notEqual(badRev, rPending);
      const res = await sStale.send({ kind: 'setModel', taskId, expectedRevision: badRev, route: targetRoute }) as {
        ok: false;
        error: { code: string };
      };
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'STALE_REVISION', 'cold-start setModel with stale/invalid revision must fail STALE_REVISION');
      assert.equal(fs.existsSync(sidecarA), true);
      sStale.close();
    }

    {
      const sAuth = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const otherGet = await sAuth.send({ kind: 'get', taskId }, otherPluginId) as { ok: false; error: { code: string } };
      assert.equal(otherGet.ok, false);
      assert.equal(otherGet.error.code, 'TASK_NOT_FOUND');

      canWriteRef.canWrite = false;
      const roSet = await sAuth.send({ kind: 'setModel', taskId, expectedRevision: rPending, route: targetRoute }) as { ok: false; error: { code: string } };
      assert.equal(roSet.ok, false);
      assert.equal(roSet.error.code, 'PERMISSION_DENIED');
      canWriteRef.canWrite = true;

      heldRef.held = true;
      const sidecarBeforeHold = fs.readFileSync(sidecarA, 'utf8');
      const heldGet = await sAuth.send({ kind: 'get', taskId }) as { ok: true; data: { revision: number } };
      assert.equal(heldGet.ok, true);
      assert.equal(heldGet.data.revision, rPending);
      const heldSet = await sAuth.send({ kind: 'setModel', taskId, expectedRevision: rPending, route: targetRoute }) as { ok: false };
      assert.equal(heldSet.ok, false);
      assert.equal(fs.readFileSync(sidecarA, 'utf8'), sidecarBeforeHold, 'profileHold must never mutate sidecar');
      heldRef.held = false;
      sAuth.close();
    }

    {
      const sErr = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const targetResolved = path.resolve(sidecarA);
      fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
        if (typeof p === 'string' && path.resolve(p) === targetResolved) {
          throw Object.assign(new Error('EIO: plugin cold-start read failure'), { code: 'EIO' });
        }
        return (origRead as (...args: unknown[]) => unknown).call(fs, p, ...a);
      }) as typeof fs.readFileSync;
      try {
        const gErr = await sErr.send({ kind: 'get', taskId }) as { ok: false; error: { code: string } };
        assert.equal(gErr.ok, false, 'disk EIO must NOT be swallowed into returning stale R_old');
        const setErr = await sErr.send({ kind: 'setModel', taskId, expectedRevision: rOld, route: targetRoute }) as { ok: false };
        assert.equal(setErr.ok, false, 'disk EIO on setModel must NOT be swallowed');
        const gSib = await sErr.send({ kind: 'get', taskId: siblingTaskId }) as { ok: true };
        assert.equal(gSib.ok, true, 'unrelated sibling task must stay readable despite taskId EIO');
      } finally {
        fs.readFileSync = origRead;
      }
      sErr.close();
    }

    {
      const sRace = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const [gRes, swRes] = await Promise.all([
        sRace.send({ kind: 'get', taskId }),
        sRace.runtimeSelection.switchAgent({
          sessionId: taskId,
          targetAgentKind: 'pi',
          model: 'pi-sonnet-4-6',
          providerId: null,
          agentDeviceId: null,
          effort: 'low',
        }),
      ]);
      assert.ok(gRes);
      assert.ok(swRes);
      const afterRace = await sRace.send({ kind: 'get', taskId }) as {
        ok: true;
        data: { revision: number; resolvedConfig: { agentKind: string; model: string } };
      };
      assert.equal(afterRace.ok, true);
      assert.equal(afterRace.data.resolvedConfig.agentKind, 'pi', 'stale cold-start restore must never overwrite concurrent newer switch');
      assert.equal(afterRace.data.resolvedConfig.model, 'pi-sonnet-4-6');
      rPending = afterRace.data.revision;
      sRace.close();
    }

    {
      configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
      commitVolatileAppSession('cloud', ownerB, true);
      const sB0 = bootPluginHostStack({ ownerId: ownerB, profileDir, dbPath: dbPathB, views, taskIds: [taskId], pluginId, otherPluginId, heldRef, canWriteRef });
      await sB0.runtimeSelection.switchAgent({
        sessionId: taskId,
        targetAgentKind: 'codex',
        model: 'gpt-5.4-mini',
        providerId: null,
        agentDeviceId: null,
        effort: 'low',
      });
      const gB = await sB0.send({ kind: 'get', taskId }) as { ok: true; data: { resolvedConfig: { model: string } } };
      assert.equal(gB.ok, true);
      assert.equal(gB.data.resolvedConfig.model, 'gpt-5.4-mini', 'owner B must see its own persisted choice, never owner A');
      const sidecarB = sessionSidecarPath(taskId);
      assert.equal(fs.existsSync(sidecarB), true);
      sB0.close();

      configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
      commitVolatileAppSession('cloud', ownerA, true);
      const sA = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const gA = await sA.send({ kind: 'get', taskId }) as { ok: true; data: { revision: number; resolvedConfig: { model: string } } };
      assert.equal(gA.ok, true);
      assert.equal(gA.data.revision, rPending);
      assert.equal(gA.data.resolvedConfig.model, 'pi-sonnet-4-6');
      assert.equal(fs.existsSync(sidecarB), true, 'switching back to owner A must not disturb owner B sidecar');
      sA.close();
    }

    {
      configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
      commitVolatileAppSession('cloud', ownerA, true);
      const sValid = bootPluginHostStack({ ownerId: ownerA, profileDir, dbPath: dbPathA, views, taskIds: [taskId, siblingTaskId], pluginId, otherPluginId, heldRef, canWriteRef });
      const res = await sValid.send({ kind: 'setModel', taskId, expectedRevision: rPending, route: targetRoute }) as {
        ok: true;
        data: { status: string; task: { resolvedConfig: { model: string; providerId: string } } };
      };
      assert.equal(res.ok, true, 'cold-start FIRST setModel with valid R_pending must succeed');
      assert.equal(res.data.status, 'deferred');
      assert.equal(res.data.task.resolvedConfig.model, 'claude-opus-4-6');
      assert.equal(res.data.task.resolvedConfig.providerId, 'xd');
      assert.equal(fs.existsSync(sidecarA), false, 'superseded explicit-default sidecar must be cleared after valid setModel');
      sValid.close();
    }
  } finally {
    fs.readFileSync = origRead;
    for (const id of [taskId, siblingTaskId]) {
      clearSessionProvider(id);
      setSessionEffort(id, null);
      setSessionFastMode(id, false);
    }
    clearCurrentDbClient();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
});
