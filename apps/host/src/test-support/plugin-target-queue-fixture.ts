import { createHostAttachments } from '../attachments.js';
import { createHostWorktreeLifecycle, type HostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { acquireHostAdmission } from '../../../../packages/maker-core/src/handover-gate.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostSessionReader } from '../agent/companion-assembly.js';
import { createHostMessageStore } from '../message-store.js';
import {
  getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { createFakeMaker } from './input-queue-maker.mjs';
import { buildRegistry, type Catalog, type CatalogModel, type Provider, type ProviderView } from '@cindy/model-providers';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { bindPluginTaskCreation } from '../assembly/plugin-task-creation.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { chromium } from 'playwright-core';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { GhostPipeCompanionsChanged, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { SLOW_FS_MARK } from '../loaders/test-slow-fs.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from './cleanup.mjs';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostPluginPipeInteractions } from '../plugins/pluginPipeQueryAssembly.js';
import { createHostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.js';
import type { HostPluginCapabilityAnswer } from '../plugins/pluginCapabilityConsentCore.js';
import type { GhostInstallConsentFacts } from '../../../desktop/src/shared/ghostInstallConsent.js';

export const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: query fixture hold';
export const silentLog = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return silentLog; },
};

export interface SubstitutePage {
  isClosed(): boolean;
  url(): string;
  disappear(): void;
  send(kind: 'ping' | 'send', payload?: unknown): Promise<unknown>;
}

export function assertSlowFsObserved(t: TestContext): void {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const stats = (globalThis as unknown as Record<PropertyKey, { first?: number[] } | undefined>)[SLOW_FS_MARK];
  assert.ok(stats && Array.isArray(stats.first) && stats.first.length > 0, 'slow-fs must intercept real business fs calls');
  const maxDelay = Math.max(...stats.first);
  assert.ok(maxDelay > 0, `expected positive slow-fs delay, observed max=${maxDelay}ms`);
  t.diagnostic(`positive slow-fs delay max=${maxDelay}ms count=${stats.first.length}`);
}

export function installSandboxSubstitute(t: TestContext) {
  const received = new Map<string, (call: string) => void>();
  const pages: SubstitutePage[] = [];
  const companionPushes: GhostPipeCompanionsChanged[] = [];
  const waiters: Array<{ count: number; resolve: (page: SubstitutePage) => void }> = [];
  const notifyLoaded = (page: SubstitutePage) => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (pages.length >= waiters[i]!.count) {
        const waiter = waiters.splice(i, 1)[0]!;
        waiter.resolve(page);
      }
    }
  };
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {},
      isConnected: () => true,
      async close() {},
      async newContext() {
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {},
          browser: () => browser,
          async close() {},
          async newPage() {
            let closed = false;
            let loadUrl = '';
            let binding: ((source: { page: unknown; frame: unknown }, kind: string, payload?: unknown) => Promise<unknown>) | null = null;
            let scriptCalls = 0;
            const frame = { url: () => loadUrl };
            const closeListeners: Array<() => void> = [];
            const page = {
              on(event: string, listener: () => void) { if (event === 'close') closeListeners.push(listener); },
              disappear() {
                closed = true;
                for (const listener of closeListeners) listener();
              },
              isClosed: () => closed,
              url: () => loadUrl,
              mainFrame: () => frame,
              route() {},
              async close() { closed = true; },
              async exposeBinding(_name: string, fn: NonNullable<typeof binding>) { binding = fn; },
              async goto(url: string) { loadUrl = url; },
              async addScriptTag() {
                scriptCalls += 1;
                if (scriptCalls === 2) notifyLoaded(page);
              },
              async evaluateHandle() {
                return { async evaluate(_send: unknown, payload: { type?: string; callId: string; args: { label: string } }) {
                  if (payload?.type === 'tool-call') received.get(payload.args.label)?.(payload.callId);
                  if (payload?.type === 'companions-changed') companionPushes.push(payload as unknown as GhostPipeCompanionsChanged);
                  return true;
                } };
              },
              send(kind: 'ping' | 'send', payload?: unknown) {
                assert.ok(binding, 'binding must be exposed');
                return binding({ page, frame }, kind, payload);
              },
            };
            pages.push(page);
            return page;
          },
        };
      },
    };
    return browser;
  });
  return {
    pages, received, companionPushes,
    waitForPage(count: number): Promise<SubstitutePage> {
      if (pages.length >= count) return Promise.resolve(pages[count - 1]!);
      return new Promise(resolve => { waiters.push({ count, resolve }); });
    },
  };
}

export async function createMigratedDb(dbPath: string, onStatement?: (sql: string) => void): Promise<Database.Database> {
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const db = new Database(dbPath, {
    verbose: sql => { if (typeof sql === 'string') onStatement?.(sql); },
  });
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  return db;
}

type TaskControls = (db: Database.Database) => Parameters<typeof createHostPluginRuntime>[0]['taskControls'];
type ExtraPlugins = Array<{
  id: string; manifest: Record<string, unknown>; approve?: { tasks?: true; targets?: true; observe?: true; companions?: true };
}>;

export async function createQueryRuntimeFixture(
  t: TestContext,
  opts: {
    restart?: { profile: string; prior?: LostGrant };
    maker?: ReturnType<typeof createFakeMaker>;
    modelRouteSources?: Parameters<typeof createHostPluginRuntime>[0]['modelRouteSources'];
    plugins?: Array<{
      id: string;
      manifest: Record<string, unknown>;
      approve?: {
        tasks?: true;
        targets?: true;
        observe?: true;
        companions?: true;
        delegation?: true;
      };
    }>;
    onStatement?: (sql: string) => void;
    runningSessions?: Set<string>;
    credentials?: Parameters<typeof createHostPluginRuntime>[0]['credentials'];
    isProfileHeld?: () => boolean;
    assertWritable?: () => void;
    maintenance?: { closed: boolean; assertAccepting(): void };
    pipeInteractions?: HostPluginPipeInteractions;
    confirmWindow?: boolean;
    createSandbox?: Parameters<typeof createHostPluginRuntime>[0]['createSandbox'];
    delegation?: true | 'unapproved';
    approve?: { tasks?: true; targets?: true; observe?: true; companions?: true; delegation?: true };
    capabilityPrompt?: CapabilityPrompt;
    extraPlugins?: ExtraPlugins;
    taskControls?: TaskControls;
  } = {},
) {
  const cleanup = lifoCleanup(t);
  const profile = opts.restart?.profile ?? await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pipe-query-')));
  if (!opts.restart) cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const ownerId = LOCAL_DATA_OWNER_ID;
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const db = await createMigratedDb(path.join(profile, 'cindy-queries.db'), opts.onStatement);
  const dbClient = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(dbClient, ownerId);
  cleanup.after(() => { clearCurrentDbClient(dbClient); db.close(); });

  let active: Awaited<ReturnType<typeof createHostPluginRuntime>> | undefined;
  const manager = createHostGhostManager({
    userDataDir: profile,
    ownerId,
    onUninstallSourceState(part, context) {
      if (!active) throw new Error('Plugin account cleanup is unavailable');
      return active.cleanupUninstalledSource(part, context);
    },
  });
  cleanup.after(() => manager.disposeNotificationIndex());

  const pluginDefs: NonNullable<typeof opts.plugins> = opts.plugins ?? [{
    id: 'query-full',
    manifest: {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'query-full',
      name: 'Query Full Plugin',
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      launch: 'resident',
      subscribe: { hooks: ['will-start-turn', 'will-start-task'] },
      agent: {
        tasks: true,
        targets: true,
        observe: true,
        companions: true,
        hiddenTasks: true,
        hostTools: ['history'],
        ...(opts.delegation ? { delegation: true } : {}),
      },
    },
    ...(opts.approve ? { approve: opts.approve } : {}),
  }, ...(opts.extraPlugins ?? [])];

  const installed = new Map<string, InstalledGhost>();
  for (const def of pluginDefs) {
    if (opts.restart?.prior) {
      const original = manager.list().find(item => item.manifest.id === def.id);
      assert.ok(original);
      installed.set(def.id, original);
      continue;
    }
    const archive = await writeTestCindyPackage(path.join(profile, `${def.id}.cindy`), def.manifest, {
      'main.js': `globalThis.__pluginId = ${JSON.stringify(def.id)};`,
    });
    const approve = def.approve ?? { tasks: true, targets: true, observe: true, companions: true, ...(opts.delegation === true ? { delegation: true as const } : {}) };
    const installResult = await manager.install(archive, {
      namespace: 'local',
      ...(approve.tasks ? { taskCapabilityApproved: true as const } : {}),
      ...(approve.targets ? { targetCapabilityApproved: true as const } : {}),
      ...(approve.observe ? { observeCapabilityApproved: true as const } : {}),
      ...(approve.companions ? { companionsCapabilityApproved: true as const } : {}),
      ...(approve.delegation ? { delegationCapabilityApproved: true as const } : {}),
    });
    assert.ok('ghost' in installResult && installResult.ghost, JSON.stringify(installResult));
    installed.set(def.id, installResult.ghost);
  }

  const sandbox = installSandboxSubstitute(t);
  const runningSessions = opts.runningSessions ?? new Set<string>();
  const revealed: Array<{ id: string; time: string; status: string }> = [];
  const broker = opts.confirmWindow || opts.capabilityPrompt ? createHostConfirmations({ current: () => true, onRegistered() {} }) : null;
  if (broker) cleanup.after(() => broker.close());
  const lease = { profile, assertCurrent() {} };
  const windowPrompts = broker ? createHostPluginWindowPrompts({
    confirmations: broker, lease: () => lease as never, readOwnerStamp: getActiveDataOwnerPushStamp,
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      assertWritable() { opts.assertWritable?.(); }, profileHoldGeneration: () => 0,
    },
  }) : undefined;
  const pluginWindowPrompts = windowPrompts && opts.capabilityPrompt
    ? { ...windowPrompts, canRequestTaskCapability: () => true, requestTaskCapability: opts.capabilityPrompt }
    : windowPrompts;
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: opts.credentials ?? { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null,
    modelRouteSources: opts.modelRouteSources ?? (() => ({ localViews: async () => [], localAgents: () => [] })),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    getSession: sessionId => opts.maker ? opts.maker.getSession(sessionId) : runningSessions.has(sessionId) ? ({ isTurnRunning: () => true } as never) : undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    publish() {},
    onTaskRevealed(id, time, status) { revealed.push({ id, time, status }); },
    isProfileHeld: opts.isProfileHeld,
    assertWritable: opts.assertWritable,
    maintenance: opts.maintenance,
    ...(opts.createSandbox ? { createSandbox: opts.createSandbox } : {}),
    log: silentLog as never,
    chromiumExecutable: '/fixture/chromium',
    ...(pluginWindowPrompts ? { pluginWindowPrompts } : {}),
    ...(opts.pipeInteractions ? { pipeInteractions: opts.pipeInteractions } : {}),
    ...(opts.taskControls ? { taskControls: opts.taskControls(db) } : {}),
  });
  active = runtime;
  cleanup.after(() => runtime.close());

  const pagesReady = sandbox.waitForPage(pluginDefs.length);
  await runtime.reconcile();
  await pagesReady;
  const pages = new Map<string, SubstitutePage>();
  for (const page of sandbox.pages) {
    const pong = await page.send('ping') as { ok: boolean; id: string };
    assert.equal(pong.ok, true);
    for (const def of pluginDefs) {
      if (installedGhostStoragePart(installed.get(def.id)!) === pong.id) {
        pages.set(def.id, page);
      }
    }
  }
  assert.equal(pages.size, pluginDefs.length);

  const windowPushes: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const connection = broker?.connect('local', () => false);
  const openMainWindow = () => {
    assert.ok(connection);
    const owner = getActiveDataOwnerPushStamp();
    const sender = Object.assign((event: { channel: string; payload: Record<string, unknown> }) => {
      windowPushes.push(event);
      return true;
    }, { bindWindow: () => ({ windowRole: 'main', connectionGeneration: 1 }) });
    const registration = connection.registerDocument('doc-main', owner, sender as never);
    assert.ok(registration);
    assert.ok(registration.bindAuthenticatedRequest({
      caller: 'local', callerDocument: 'doc-main', nativeHostInstance: 'instance', owner,
      signal: t.signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
    } as never));
    return registration;
  };

  return {
    cleanup, profile, ownerId, db, dbClient, manager, runtime, installed, pages, sandbox, runningSessions, revealed,
    windowPushes, openMainWindow,
  };
}

export async function waitUntil(condition: () => boolean | Promise<boolean>, label: string, limitMs = 8000): Promise<void> {
  const end = Date.now() + limitMs;
  do {
    if (await condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  } while (Date.now() < end);
  assert.fail(label);
}

export type TaskTitle = (sessionId: string, text: string, agentKind: unknown) => void;
export type CapabilityPrompt = (id: string, facts: GhostInstallConsentFacts, isCurrent: () => boolean) => Promise<HostPluginCapabilityAnswer>;

export async function boundTargetQueue(t: TestContext, extra: {
  taskTitle?: TaskTitle; delegation?: true | 'unapproved'; companions?: string[];
  approve?: { tasks?: true; targets?: true; observe?: true; companions?: true }; capabilityPrompt?: CapabilityPrompt;
  extraPlugins?: ExtraPlugins; confirmWindow?: boolean;
  taskControls?: TaskControls;
  worktrees?: (lifecycle: HostWorktreeLifecycle) => HostWorktreeLifecycle;
  publish?: (event: object) => void;
  createContextRecoveryRollover?: Parameters<typeof createInputQueue>[0]['createContextRecoveryRollover'];
} = {}) {
  const maker = createFakeMaker();
  const { catalog, views } = localTaskCatalog();
  const previous = getActiveCatalog();
  setActiveCatalog(catalog);
  t.after(() => setActiveCatalog(previous));
  const state = {
    writable: true, generation: 1, onInsert: undefined as (() => void) | undefined, onReceiptRead: undefined as (() => void) | undefined,
  };
  let held: { profileHoldGeneration(): number; isHeldForDesktop(): boolean } | undefined;
  const taskWriteAdmission: HostTaskWriteAdmissionDeps = {
    readOwnerStamp: () => ({ dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: state.generation }),
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => held?.profileHoldGeneration() ?? 0,
    assertWritable() { if (held?.isHeldForDesktop() || !state.writable) throw new Error('held'); },
  };
  const f = await createQueryRuntimeFixture(t, {
    ...(extra.extraPlugins ? { extraPlugins: extra.extraPlugins } : {}),
    maker,
    onStatement(sql) {
      if (state.onReceiptRead && /^select .+ from "plugin_task_requests" where .+"plugin_task_requests"\."id" = /i.test(sql)) {
        const read = state.onReceiptRead;
        state.onReceiptRead = undefined;
        read();
        return;
      }
      if (!state.onInsert || !/^insert into "plugin_task_requests"/i.test(sql)) return;
      const fire = state.onInsert;
      state.onInsert = undefined;
      fire();
    },
    assertWritable() { if (!state.writable) throw new Error('revoked'); },
    modelRouteSources: () => ({ localAgents: () => ['claude-code'], localViews: async () => views }),
    ...(extra.delegation ? { delegation: extra.delegation } : {}),
    ...(extra.approve ? { approve: extra.approve } : {}),
    ...(extra.capabilityPrompt ? { capabilityPrompt: extra.capabilityPrompt } : {}),
    ...(extra.confirmWindow ? { confirmWindow: true } : {}),
    ...(extra.taskControls ? { taskControls: extra.taskControls } : {}),
  });
  const getOwner = getCurrentDbClientSnapshot;
  const storage = new OwnerSessionStorage({ db: () => f.dbClient });
  Object.assign(maker, { getSessionMeta: (id: string) => storage.get(id) });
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
    readSession: createHostSessionReader(botId => extra.companions?.includes(botId) === true),
    persistMessage: createHostMessageStore({ getOwner, publish: hub.publish }),
    ...(extra.createContextRecoveryRollover ? { createContextRecoveryRollover: extra.createContextRecoveryRollover } : {}),
    sent() {},
  });
  held = { profileHoldGeneration: () => queue.profileHoldGeneration(), isHeldForDesktop: () => queue.isHeldForDesktop() };
  setSessionOpeningModelAdmission(async body => body);
  const admission = await exclusiveTaskProfile(f.profile);
  f.cleanup.after(admission.release);
  f.cleanup.after(() => queue.dispose());
  const title = extra.taskTitle;
  const worktrees = extra.worktrees?.(createHostWorktreeLifecycle(f.profile));
  const bind = () => bindPluginTaskCreation({
    profileDir: f.profile, admission, inputQueue: queue,
    ...(worktrees ? { getWorktreeLifecycle: () => worktrees } : {}),
    ...(title ? { agentGraph: { maker } as never, hostAutoTitle: { schedulePluginTaskTitle: title } as never } : {}),
    taskWriteAdmission,
    ...(extra.publish ? { eventHub: { publish: extra.publish } as never } : {}),
  }, { current: () => true, plugins: () => f.runtime, sessionCreated() {} });
  bind();
  const page = f.pages.get('query-full')!;
  const route = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', effort: 'medium', fastMode: false };
  const created = await page.send('send', {
    type: 'tasks-request', kind: 'create', title: 'Target', requestKey: 'target-task', route,
  }) as { ok: boolean; data: { taskId: string } };
  assert.equal(created.ok, true, JSON.stringify(created));
  type Reply = { ok: boolean; data: Record<string, unknown> & { result?: Record<string, unknown> }; error?: { code: string } };
  return {
    ...f, maker, queue, state, route, taskWriteAdmission, bind, worktrees, taskId: created.data.taskId,
    call: (body: object) => page.send('send', { type: 'targets-request', ...body }) as Promise<Reply>,
    receipts: () => f.db.prepare("SELECT count(*) AS n FROM plugin_task_requests WHERE operation = 'target'").get() as { n: number },
  };
}

export const SIGNED_OUT = { account: { authenticated: false, realm: 'global' }, accountUser: null, currentSessionToken: null };

export async function servePluginEndpoint(f: { profile: string; cleanup: ReturnType<typeof lifoCleanup> }, pluginApiBaseUrl: string) {
  const endpoints = await fs.mkdtemp(path.join(f.profile, 'endpoints-'));
  await fs.writeFile(path.join(endpoints, 'endpoint.global.json'),
    JSON.stringify({ authApiBaseUrl: 'https://auth.invalid', pluginApiBaseUrl }));
  useEnv(f.cleanup, 'CINDY_HOST_ENDPOINT_DIR', endpoints);
}

export function useEnv(cleanup: ReturnType<typeof lifoCleanup>, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  cleanup.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

export function localTaskCatalog(): { catalog: Catalog; views: ProviderView[] } {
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

export async function exclusiveTaskProfile(profile: string) {
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(root) { assert.equal(root, profile); },
    async fenceDatabases(root) { assert.equal(root, profile); },
  }, true);
  assert.ok(occupancy.admission);
  return occupancy.admission;
}

export type LostGrant = {
  pid: number;
  document: string;
  confirmation: string;
  taskId: string;
  callId: string;
  revision: Extract<InstalledGhost['approval'], { state: 'approved' }>['revision'];
  preferenceStamp: string;
};
