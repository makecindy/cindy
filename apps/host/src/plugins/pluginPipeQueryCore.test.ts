import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { chromium } from 'playwright-core';

import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  LOCAL_DATA_OWNER_ID,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { setOrgImLaneSource } from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import { companionHomes, companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createPluginTargetStore } from '../../../desktop/src/main/maker-ipc/pluginTargetStore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken, type GhostPipeCompanionsChanged, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { SLOW_FS_MARK } from '../loaders/test-slow-fs.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  createHostPluginPipeQueryCore,
  HOST_PLUGIN_TASK_OPERATIONS,
  type HostPluginPipeQueryContext,
  type HostPluginPipeQueryPorts,
} from './pluginPipeQueryCore.js';
import { createHostPluginRuntime } from './runtime.js';

const HOLD_MESSAGE = 'HOST_PROFILE_IN_USE_BY_DESKTOP: query fixture hold';
const silentLog = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return silentLog; },
};

interface SubstitutePage {
  isClosed(): boolean;
  url(): string;
  send(kind: 'ping' | 'send', payload?: unknown): Promise<unknown>;
}

function assertSlowFsObserved(t: TestContext): void {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const stats = (globalThis as unknown as Record<PropertyKey, { first?: number[] } | undefined>)[SLOW_FS_MARK];
  assert.ok(stats && Array.isArray(stats.first) && stats.first.length > 0, 'slow-fs must intercept real business fs calls');
  const maxDelay = Math.max(...stats.first);
  assert.ok(maxDelay > 0, `expected positive slow-fs delay, observed max=${maxDelay}ms`);
  t.diagnostic(`positive slow-fs delay max=${maxDelay}ms count=${stats.first.length}`);
}

function installSandboxSubstitute(t: TestContext) {
  const pages: SubstitutePage[] = [];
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
            const page = {
              on() {},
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
                return { async evaluate() { return true; } };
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
    pages,
    waitForPage(count: number): Promise<SubstitutePage> {
      if (pages.length >= count) return Promise.resolve(pages[count - 1]!);
      return new Promise(resolve => { waiters.push({ count, resolve }); });
    },
  };
}

async function createMigratedDb(dbPath: string, onStatement?: (sql: string) => void): Promise<Database.Database> {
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

async function createQueryRuntimeFixture(
  t: TestContext,
  opts: {
    plugins?: Array<{
      id: string;
      manifest: Record<string, unknown>;
      approve?: {
        tasks?: true;
        targets?: true;
        observe?: true;
        companions?: true;
      };
    }>;
    onStatement?: (sql: string) => void;
    runningSessions?: Set<string>;
    isProfileHeld?: () => boolean;
    assertWritable?: () => void;
    maintenance?: { closed: boolean; assertAccepting(): void };
  } = {},
) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pipe-query-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const ownerId = LOCAL_DATA_OWNER_ID;
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const db = await createMigratedDb(path.join(profile, 'queries.sqlite'), opts.onStatement);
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

  const pluginDefs = opts.plugins ?? [{
    id: 'query-full',
    manifest: {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'query-full',
      name: 'Query Full Plugin',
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
      },
    },
  }];

  const installed = new Map<string, InstalledGhost>();
  for (const def of pluginDefs) {
    const archive = await writeTestCindyPackage(path.join(profile, `${def.id}.cindy`), def.manifest, {
      'main.js': `globalThis.__pluginId = ${JSON.stringify(def.id)};`,
    });
    const approve = def.approve ?? { tasks: true, targets: true, observe: true, companions: true };
    const installResult = await manager.install(archive, {
      namespace: 'local',
      ...(approve.tasks ? { taskCapabilityApproved: true as const } : {}),
      ...(approve.targets ? { targetCapabilityApproved: true as const } : {}),
      ...(approve.observe ? { observeCapabilityApproved: true as const } : {}),
      ...(approve.companions ? { companionsCapabilityApproved: true as const } : {}),
    });
    assert.ok('ghost' in installResult && installResult.ghost, JSON.stringify(installResult));
    installed.set(def.id, installResult.ghost);
  }

  const sandbox = installSandboxSubstitute(t);
  const runningSessions = opts.runningSessions ?? new Set<string>();
  const revealed: Array<{ id: string; time: string; status: string }> = [];
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: { read: () => null, write() {}, remove: () => true },
    getLoginEmail: () => null,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    getSession: sessionId => runningSessions.has(sessionId) ? ({ isTurnRunning: () => true } as never) : undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    publish() {},
    onTaskRevealed(id, time, status) { revealed.push({ id, time, status }); },
    isProfileHeld: opts.isProfileHeld,
    assertWritable: opts.assertWritable,
    maintenance: opts.maintenance,
    log: silentLog as never,
    chromiumExecutable: '/fixture/chromium',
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

  return { profile, ownerId, db, dbClient, manager, runtime, installed, pages, sandbox, runningSessions, revealed };
}

test('host-request routes control-points and org-im-status and fails closed on unsupported host kinds', async t => {
  const f = await createQueryRuntimeFixture(t);
  t.after(() => setOrgImLaneSource('wecom', null));
  const page = f.pages.get('query-full')!;

  const points = await page.send('send', { type: 'host-request', kind: 'control-points' }) as {
    ok: boolean;
    points: Array<{ id: string; declared: boolean; active: boolean }>;
  };
  assert.equal(points.ok, true);
  const willTurn = points.points.find(p => p.id === 'will-start-turn');
  assert.deepEqual({ declared: willTurn?.declared, active: willTurn?.active }, { declared: true, active: true });
  const willStart = points.points.find(p => p.id === 'will-start-task');
  assert.deepEqual({ declared: willStart?.declared, active: willStart?.active }, { declared: true, active: false });
  const other = points.points.find(p => p.id !== 'will-start-turn' && p.id !== 'will-start-task');
  assert.equal(other?.declared, false);
  assert.equal(other?.active, false);

  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'org-im-status', provider: 'wecom' }),
    { ok: false, errorCode: 'HOST_NOT_READY' },
  );
  setOrgImLaneSource('wecom', () => ({
    url: 'wss://wecom.example/channel/',
    enabled: true,
    binding: { state: 'confirmed', scopeName: '  WeCom\u200e Ops Bot  ' },
  }));
  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'org-im-status', provider: 'wecom' }),
    {
      ok: true,
      provider: 'wecom',
      discoverUrl: 'https://wecom.example/channel/plugin/discover',
      enabled: true,
      linked: true,
      botName: 'WeCom Ops Bot',
    },
  );
  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'org-im-status', provider: 'unknown' }),
    { ok: false, errorCode: 'INVALID_REQUEST' },
  );

  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'open-org-im-settings', provider: 'wecom', intent: 'connect' }),
    { ok: false, errorCode: 'HOST_NOT_READY' },
  );
  assert.deepEqual(
    await page.send('send', { type: 'host-request', kind: 'open-org-im-settings', provider: 'bad' }),
    { ok: false, errorCode: 'INVALID_REQUEST' },
  );

  const mediaDenied = await page.send('send', { type: 'host-request', kind: 'cindy-preference', capability: 'image.generate' }) as {
    ok: boolean;
    errorCode: string;
  };
  assert.equal(mediaDenied.ok, false);
  assert.equal(mediaDenied.errorCode, 'PERMISSION_DENIED');
  const mediaInvalid = await page.send('send', { type: 'host-request', kind: 'cindy-preference', capability: 'audio.nope' }) as {
    ok: boolean;
    errorCode: string;
  };
  assert.equal(mediaInvalid.ok, false);
  assert.equal(mediaInvalid.errorCode, 'INVALID_REQUEST');

  await assert.rejects(
    page.send('send', { type: 'host-request', kind: 'resource-usage' }),
    /UNSUPPORTED_CAPABILITY/,
  );
  await assert.rejects(
    page.send('send', { type: 'host-request', kind: 'unknown-host-kind' }),
    /INVALID_PARAMS/,
  );
  assertSlowFsObserved(t);
});

test('observe-request serves project-tasks and local session-status while enforcing history approval and fail-closed actions', async t => {
  const f = await createQueryRuntimeFixture(t, {
    plugins: [
      {
        id: 'observe-full',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'observe-full', name: 'Observe Full',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { observe: true, hostTools: ['history'] },
        },
      },
      {
        id: 'observe-no-history',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'observe-no-history', name: 'Observe Limited',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { observe: true },
        },
      },
    ],
  });

  const projectDir = path.join(f.profile, 'workspace-alpha');
  await fs.mkdir(projectDir, { recursive: true });
  const now = Date.now();
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(projectDir, now);
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, created_at, updated_at, last_activity_at, hidden_at, orca_role)
    VALUES
      ('task-lead', 'cc', 'Lead Task', ?, 'project', 'desktop', 'active', ?, ?, ?, NULL, 'lead'),
      ('task-running', 'cc', 'Running Task', ?, 'project', 'desktop', 'active', ?, ?, ?, NULL, NULL),
      ('task-archived', 'codex', 'Archived Task', ?, 'project', 'desktop', 'archived', ?, ?, ?, NULL, NULL),
      ('task-hidden', 'cc', 'Hidden Task', ?, 'project', 'desktop', 'active', ?, ?, ?, ?, NULL),
      ('task-worker', 'cc', 'Worker Session', ?, 'project', 'desktop', 'active', ?, ?, ?, NULL, 'worker')
  `).run(
    projectDir, now - 5000, now - 2000, now - 2000,
    projectDir, now - 5000, now - 2500, now - 2500,
    projectDir, now - 5000, now - 3000, now - 3000,
    projectDir, now - 5000, now - 1000, now - 1000, now - 1000,
    projectDir, now - 5000, now - 1500, now - 1500,
  );
  f.db.prepare(`
    UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ?
    WHERE id = 'task-worker'
  `).run(now - 1600, now - 1500);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at)
    VALUES ('err-worker', 'cid-err-worker', 'task-worker', 'error', ?, ?)
  `).run(JSON.stringify({ message: 'worker failed', occurredAtMs: now - 1000 }), now - 1000);
  f.db.prepare("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('team-1', 'task-lead', 'active', ?, ?)").run(now - 5000, now - 1000);
  f.db.prepare("INSERT INTO orca_workers (id, team_id, session_id, role, status, created_at, updated_at) VALUES ('worker-1', 'team-1', 'task-worker', 'worker', 'running', ?, ?)").run(now - 5000, now - 1000);

  const fullPage = f.pages.get('observe-full')!;
  const limitedPage = f.pages.get('observe-no-history')!;

  const projectRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'project-tasks',
    project: projectDir,
  }) as { ok: boolean; data: { tasks: Array<{ id: string; status: string; archived: boolean }> } };
  assert.equal(projectRes.ok, true);
  assert.deepEqual(projectRes.data.tasks.map(item => item.id), ['task-lead', 'task-running', 'task-archived']);
  assert.equal(projectRes.data.tasks[0]!.status, 'error');
  assert.equal(projectRes.data.tasks[2]!.archived, true);

  const missingProject = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'project-tasks',
    project: path.join(f.profile, 'unregistered'),
  }) as { ok: boolean; error: { code: string } };
  assert.equal(missingProject.ok, false);
  assert.equal(missingProject.error.code, 'TARGET_UNAVAILABLE');

  f.runningSessions.add('task-running');
  const statusRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'session-status',
    sessionIds: ['task-lead', 'task-running', 'task-archived', 'task-hidden'],
  }) as { ok: boolean; data: { sessions: Array<{ id: string; status: string }> } };
  assert.equal(statusRes.ok, true);
  assert.deepEqual(statusRes.data.sessions, [
    { id: 'task-lead', status: 'error' },
    { id: 'task-running', status: 'running' },
    { id: 'task-archived', status: 'idle' },
  ]);

  const noHistoryRes = await limitedPage.send('send', {
    type: 'observe-request',
    kind: 'session-status',
    sessionIds: ['task-lead'],
  }) as { ok: boolean; error: { code: string } };
  assert.equal(noHistoryRes.ok, false);
  assert.equal(noHistoryRes.error.code, 'PERMISSION_DENIED');

  const remoteStatusRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'session-status',
    sessionIds: ['task-lead'],
    deviceId: 'remote-dev-1',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(remoteStatusRes.ok, false);
  assert.equal(remoteStatusRes.error.code, 'UNSUPPORTED_CAPABILITY');

  const openTaskRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'open-task',
    taskId: 'task-lead',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(openTaskRes.ok, false);
  assert.equal(openTaskRes.error.code, 'UNSUPPORTED_CAPABILITY');

  const openSessionNoHistory = await limitedPage.send('send', {
    type: 'observe-request',
    kind: 'open-session',
    sessionId: 'task-lead',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(openSessionNoHistory.ok, false);
  assert.equal(openSessionNoHistory.error.code, 'PERMISSION_DENIED');

  const mobileRes = await fullPage.send('send', {
    type: 'observe-request',
    kind: 'project-tasks',
    project: projectDir,
    mobilePageId: '00000000-0000-4000-8000-000000000001',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(mobileRes.ok, false);
  assert.equal(mobileRes.error.code, 'UNSUPPORTED_CAPABILITY');
  assertSlowFsObserved(t);
});

test('companions-request serves local directory, avatar, reply, history, watch/unwatch and fails closed on open/answer', async t => {
  const f = await createQueryRuntimeFixture(t, {
    plugins: [
      {
        id: 'comp-full',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'comp-full', name: 'Comp Full',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { companions: true, tasks: true, targets: true },
        },
      },
      {
        id: 'comp-readonly',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'comp-readonly', name: 'Comp Readonly',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { companions: true },
        },
      },
    ],
  });

  f.db.prepare(`
    INSERT INTO bot_profiles (id, display_name, description, avatar, status, created_at, updated_at)
    VALUES
      ('bot-alpha', 'Alpha Buddy', 'Local helper', '🦊', 'active', 1000, 5000),
      ('bot-beta', 'Beta Helper', 'Initial fallback', '', 'active', 1000, 4000),
      ('bot-shadowed', 'Shadowed Buddy', 'Remote home', '🛰️', 'active', 1000, 6000)
  `).run();
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, source, status, created_at, updated_at, cleared_at)
    VALUES
      ('sess-bot-alpha', 'cc', 'Alpha Chat', 'bot', 'active', 1000, 5000, 1500),
      ('sess-bot-beta', 'cc', 'Beta Chat', 'bot', 'active', 1000, 4000, NULL),
      ('sess-bot-shadow', 'cc', 'Shadow Chat', 'bot', 'active', 1000, 6000, NULL)
  `).run();
  f.db.prepare(`
    INSERT INTO bot_session_links (id, bot_id, session_id, role, archived_at, created_at)
    VALUES
      ('link-a', 'bot-alpha', 'sess-bot-alpha', 'canonical', NULL, 1000),
      ('link-b', 'bot-beta', 'sess-bot-beta', 'canonical', NULL, 1000),
      ('link-s', 'bot-shadowed', 'sess-bot-shadow', 'canonical', NULL, 1000)
  `).run();
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta)
    VALUES
      ('m-cleared', 'cid-cleared', 'sess-bot-alpha', 'assistant', 'Before clear', 1200, '{"turnCompleted":1}'),
      ('m-user-1', 'cid-user-1', 'sess-bot-alpha', 'user', 'Hello Alpha', 2000, NULL),
      ('m-asst-1', 'cid-asst-1', 'sess-bot-alpha', 'assistant', 'Latest reply from Alpha', 3000, '{"turnCompleted":1}'),
      ('m-beta-1', 'cid-beta-1', 'sess-bot-beta', 'assistant', 'Beta read reply', 2500, '{"turnCompleted":1}')
  `).run();

  const ownerDir = ownerScopedPath(f.profile, f.ownerId);
  await fs.mkdir(ownerDir, { recursive: true });
  await fs.writeFile(
    path.join(ownerDir, 'bot-read-state.json'),
    JSON.stringify({ positions: { 'bot-alpha': 2000, 'bot-beta': 3000 } }),
  );
  companionHomes.update(companionSnapshot({
    enabled: true,
    selfDeviceId: 'local-dev',
    humanActorId: null,
    actors: [
      { id: 'act-a', kind: 'bot', externalId: 'bot-alpha', name: 'Alpha Buddy', homeDeviceId: 'local-dev' },
      { id: 'act-b', kind: 'bot', externalId: 'bot-beta', name: 'Beta Helper', homeDeviceId: 'local-dev' },
      { id: 'act-s', kind: 'bot', externalId: 'bot-shadowed', name: 'Shadowed Buddy', homeDeviceId: 'remote-device-x' },
    ],
    demotedBotIds: ['bot-shadowed'],
  }));
  t.after(() => companionHomes.reset());
  f.runningSessions.add('sess-bot-alpha');

  const fullPage = f.pages.get('comp-full')!;
  const roPage = f.pages.get('comp-readonly')!;

  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'capabilities' }),
    { ok: true, data: { version: 1 } },
  );

  const listRes = await fullPage.send('send', { type: 'companions-request', kind: 'list' }) as {
    ok: boolean;
    data: { companions: Array<{ id: string; unread: boolean; status: string }> };
  };
  assert.equal(listRes.ok, true);
  assert.deepEqual(listRes.data.companions.map(item => item.id).sort(), ['bot-alpha', 'bot-beta']);
  const alpha = listRes.data.companions.find(item => item.id === 'bot-alpha')!;
  const beta = listRes.data.companions.find(item => item.id === 'bot-beta')!;
  assert.equal(alpha.unread, true);
  assert.equal(alpha.status, 'running');
  assert.equal(beta.unread, false);

  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'avatar', companionId: 'bot-alpha' }),
    { ok: true, data: { src: null, fallback: '🦊' } },
  );
  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'avatar', companionId: 'bot-beta' }),
    { ok: true, data: { src: null, fallback: 'B' } },
  );

  const replyRes = await fullPage.send('send', { type: 'companions-request', kind: 'reply', companionId: 'bot-alpha' }) as {
    ok: boolean;
    data: { reply: { text: string; createdAt: number } | null };
  };
  assert.equal(replyRes.ok, true);
  assert.equal(replyRes.data.reply?.text, 'Latest reply from Alpha');
  assert.equal(replyRes.data.reply?.createdAt, 3000);

  const historyRes = await fullPage.send('send', {
    type: 'companions-request',
    kind: 'history',
    companionId: 'bot-alpha',
    limit: 1,
  }) as { ok: boolean; data: { history: { messages: Array<{ text: string }>; more: boolean } } };
  assert.equal(historyRes.ok, true);
  assert.equal(historyRes.data.history.more, true);
  assert.deepEqual(historyRes.data.history.messages.map(m => m.text), ['Latest reply from Alpha']);

  const interactionRes = await fullPage.send('send', {
    type: 'companions-request',
    kind: 'interaction',
    companionId: 'bot-alpha',
    interactionRef: 'missing-ref',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(interactionRes.ok, false);
  assert.equal(interactionRes.error.code, 'TARGET_UNAVAILABLE');

  const watchRes = await fullPage.send('send', { type: 'companions-request', kind: 'watch' }) as {
    ok: boolean;
    data: { subscriptionId: string };
  };
  assert.equal(watchRes.ok, true);
  assert.ok(watchRes.data.subscriptionId.length > 0);
  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'unwatch', subscriptionId: 'wrong-sub' }),
    { ok: true, data: { stopped: false } },
  );
  assert.deepEqual(
    await fullPage.send('send', { type: 'companions-request', kind: 'unwatch', subscriptionId: watchRes.data.subscriptionId }),
    { ok: true, data: { stopped: true } },
  );

  const roAnswer = await roPage.send('send', {
    type: 'companions-request', kind: 'answer', companionId: 'bot-alpha', interactionRef: 'ref-1',
    answer: { kind: 'permission', decision: 'allow' },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(roAnswer.ok, false);
  assert.equal(roAnswer.error.code, 'PERMISSION_DENIED');

  const fullAnswer = await fullPage.send('send', {
    type: 'companions-request', kind: 'answer', companionId: 'bot-alpha', interactionRef: 'ref-1',
    answer: { kind: 'permission', decision: 'allow' },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(fullAnswer.ok, false);
  assert.equal(fullAnswer.error.code, 'UNSUPPORTED_CAPABILITY');

  const openRes = await fullPage.send('send', { type: 'companions-request', kind: 'open', companionId: 'bot-alpha' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(openRes.ok, false);
  assert.equal(openRes.error.code, 'UNSUPPORTED_CAPABILITY');
  assertSlowFsObserved(t);
});

test('targets-request serves capabilities, list, resolve, get and enforces permission before fail-closed send/cancel', async t => {
  const f = await createQueryRuntimeFixture(t, {
    plugins: [
      {
        id: 'target-full',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'target-full', name: 'Target Full',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true, targets: true },
        },
      },
      {
        id: 'target-tasks-only',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'target-tasks-only', name: 'Tasks Only',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true },
        },
      },
    ],
  });

  const projectDir = path.join(f.profile, 'repo-demo');
  await fs.mkdir(projectDir, { recursive: true });
  f.db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(projectDir, 8000);
  f.db.prepare('INSERT INTO project_aliases (project_key, alias, updated_at) VALUES (?, ?, 8000)').run(`local:${projectDir}`, 'Demo Alias');
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, created_at, updated_at)
    VALUES
      ('sess-task-1', 'cc', 'Demo Task', ?, 'project', 'user', 'active', 1000, 7000),
      ('sess-bot-1', 'cc', 'Bot Canonical', NULL, 'project', 'bot', 'active', 1000, 6000)
  `).run(projectDir);
  f.db.prepare("INSERT INTO bot_profiles (id, display_name, description, status, created_at, updated_at) VALUES ('bot-1', 'Bot One', 'Helper', 'active', 1000, 6000)").run();
  f.db.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('bsl-1', 'bot-1', 'sess-bot-1', 'canonical', 1000)").run();
  const fullStorageId = installedGhostStoragePart(f.installed.get('target-full')!);
  const targetStore = createPluginTargetStore(f.dbClient, () => {});
  await targetStore.reserve({
    id: 'plugin-target:exec-1',
    pluginId: fullStorageId,
    requestKey: 'req-done-1',
    hash: 'v2:abc',
    taskId: 'sess-task-1',
    target: { kind: 'task', id: 'sess-task-1' },
    approvalRevision: 'rev-1',
    status: 'accepted',
    delivery: 'queue',
  });
  await targetStore.settle('plugin-target:exec-1', 'sess-task-1', {
    instanceId: 'inst-1',
    generation: 1,
    outcome: 'completed',
    outputMessageId: 'msg-9',
  });

  const fullPage = f.pages.get('target-full')!;
  const tasksOnlyPage = f.pages.get('target-tasks-only')!;

  const caps = await fullPage.send('send', { type: 'targets-request', kind: 'capabilities' }) as {
    ok: boolean;
    data: { remoteRoutes: boolean; delegation: { execution: boolean; receiptQuery: boolean; settled: boolean } };
  };
  assert.equal(caps.ok, true);
  assert.equal(caps.data.remoteRoutes, false);
  assert.equal(caps.data.delegation.execution, false);
  assert.equal(caps.data.delegation.receiptQuery, true);

  const projects = await fullPage.send('send', { type: 'targets-request', kind: 'list', targetKind: 'project' }) as {
    ok: boolean;
    data: { targets: Array<{ id: string; label: string; alias?: string }> };
  };
  assert.equal(projects.ok, true);
  assert.equal(projects.data.targets.length, 1);
  assert.equal(projects.data.targets[0]!.id, projectDir);
  assert.equal(projects.data.targets[0]!.label, 'Demo Alias');

  const resolvedBot = await fullPage.send('send', { type: 'targets-request', kind: 'resolve', session: 'sess-bot-1' }) as {
    ok: boolean;
    data: { kind: string; id: string; label: string };
  };
  assert.equal(resolvedBot.ok, true);
  assert.deepEqual({ kind: resolvedBot.data.kind, id: resolvedBot.data.id, label: resolvedBot.data.label }, {
    kind: 'bot', id: 'bot-1', label: 'Bot One',
  });

  const resolvedTask = await fullPage.send('send', { type: 'targets-request', kind: 'resolve', target: { kind: 'task', id: 'sess-task-1' } }) as {
    ok: boolean;
    data: { kind: string; id: string };
  };
  assert.equal(resolvedTask.ok, true);
  assert.equal(resolvedTask.data.id, 'sess-task-1');

  const receiptFound = await fullPage.send('send', { type: 'targets-request', kind: 'get', requestKey: 'req-done-1' }) as {
    ok: boolean;
    data: { found: boolean; executionId: string; settled: boolean; result: { outcome: string } };
  };
  assert.equal(receiptFound.ok, true);
  assert.equal(receiptFound.data.found, true);
  assert.equal(receiptFound.data.executionId, 'plugin-target:exec-1');
  assert.equal(receiptFound.data.settled, true);
  assert.equal(receiptFound.data.result.outcome, 'completed');

  assert.deepEqual(
    await fullPage.send('send', { type: 'targets-request', kind: 'get', requestKey: 'req-missing' }),
    { ok: true, data: { found: false } },
  );

  const deniedSend = await tasksOnlyPage.send('send', {
    type: 'targets-request', kind: 'send', requestKey: 'k1',
    target: { kind: 'bot', id: 'bot-1' }, text: 'hi', delegation: { task: 'sub' },
  }) as { ok: boolean; error: { code: string } };
  assert.equal(deniedSend.ok, false);
  assert.equal(deniedSend.error.code, 'PERMISSION_DENIED');

  const unsupportedSend = await fullPage.send('send', {
    type: 'targets-request', kind: 'send', requestKey: 'k1',
    target: { kind: 'task', id: 'sess-task-1' }, text: 'hi',
  }) as { ok: boolean; error: { code: string } };
  assert.equal(unsupportedSend.ok, false);
  assert.equal(unsupportedSend.error.code, 'UNSUPPORTED_CAPABILITY');

  await assert.rejects(
    fullPage.send('send', {
      type: 'targets-request', kind: 'capabilities',
      mobilePageId: '00000000-0000-4000-8000-000000000002',
    }),
    /UNSUPPORTED_CAPABILITY/,
  );
  assertSlowFsObserved(t);
});

test('tasks-request serves own tasks, runs, messages, and single-writer setHidden with isolation and write-authority fences', async t => {
  let profileHeld = false;
  let writable = true;
  const maintenance = {
    closed: false,
    assertAccepting() {
      if (this.closed) throw new Error('MAINTENANCE');
    },
  };
  let observeSql: ((sql: string) => void) | undefined;
  const f = await createQueryRuntimeFixture(t, {
    onStatement: sql => observeSql?.(sql),
    plugins: [
      {
        id: 'task-owner-a',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'task-owner-a', name: 'Task Owner A',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true, targets: true, hiddenTasks: true },
        },
      },
      {
        id: 'task-owner-b',
        manifest: {
          schemaVersion: 3, minCindyVersion: '0.1.61', id: 'task-owner-b', name: 'Task Owner B',
          kind: 'chip', version: '1.0.0', entry: 'main.js', launch: 'resident',
          agent: { tasks: true },
        },
      },
    ],
    isProfileHeld: () => profileHeld,
    assertWritable: () => { if (!writable) throw new Error('READ_ONLY'); },
    maintenance,
  });

  const pluginA = installedGhostStoragePart(f.installed.get('task-owner-a')!);
  const pluginB = installedGhostStoragePart(f.installed.get('task-owner-b')!);
  f.db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at, hidden_at)
    VALUES
      ('ptask-1', 'cc', 'Task One', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 1000, 1000, NULL),
      ('ptask-2', 'codex', 'Task Two', 'gpt-5', 'medium', 0, 'ask', 0, 'openai', 'plugin', 'active', 2000, 2000, 2000),
      ('ptask-revoked', 'cc', 'Revoked Task', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 3000, 3000, NULL),
      ('ptask-other', 'cc', 'Other Plugin Task', 'claude-sonnet-4-6', '', 0, 'ask', 0, 'anthropic', 'plugin', 'active', 4000, 4000, NULL)
  `).run();
  f.db.prepare(`
    INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, revision, created_at)
    VALUES
      ('ptask-1', ?, 'create', 'ptask-1', 'rk-1', 'fp-1', '{}', 0, 1000),
      ('ptask-2', ?, 'create', 'ptask-2', 'rk-2', 'fp-2', '{}', 0, 2000),
      ('ptask-revoked', ?, 'create', 'ptask-revoked', 'rk-r', 'fp-r', '{"ownershipRevoked":true}', 0, 3000),
      ('ptask-other', ?, 'create', 'ptask-other', 'rk-b', 'fp-b', '{}', 0, 4000),
      ('run-1', ?, 'send', 'ptask-1', 'srk-1', 'sfp-1', '{"runId":"run-1","taskId":"ptask-1","inputMessageId":"plugin-task:run-1","status":"completed","acceptedAt":1500,"acceptedConfig":{"agentKind":"cc","providerId":"anthropic","model":"claude-sonnet-4-6","effort":"","fastMode":false},"acceptedModelGroup":"internal-grp","imLaneRevision":9,"usage":{"status":"unavailable","reason":"n/a"}}', 0, 1500),
      ('run-im-hidden', ?, 'send', 'ptask-1', 'srk-im', 'sfp-im', '{"runId":"run-im-hidden","taskId":"ptask-1","inputMessageId":"plugin-task:run-im","status":"completed","acceptedAt":1600,"imAdmission":{"botId":"b1","routeKey":"r1"},"acceptedConfig":{"agentKind":"cc","providerId":"anthropic","model":"claude-sonnet-4-6","effort":"","fastMode":false},"usage":{"status":"unavailable","reason":"n/a"}}', 0, 1600)
  `).run(pluginA, pluginA, pluginA, pluginB, pluginA, pluginA);
  f.db.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta)
    VALUES
      ('tm-1', 'plugin-task:run-1', 'ptask-1', 'user', '[{"type":"text","text":"Start work"}]', 1500, NULL),
      ('tm-2', 'cid-tm-2', 'ptask-1', 'assistant', '[{"type":"text","text":"Progress update"}]', 1550, '{"pluginProgressInputId":"plugin-task:run-1"}'),
      ('tm-3', 'cid-tm-3', 'ptask-1', 'assistant', '[{"type":"text","text":"Other turn"}]', 1700, NULL)
  `).run();

  const pageA = f.pages.get('task-owner-a')!;
  const pageB = f.pages.get('task-owner-b')!;

  const capsA = await pageA.send('send', { type: 'tasks-request', kind: 'capabilities' }) as {
    ok: boolean;
    data: { operations: string[]; hiddenTasks: boolean };
  };
  assert.equal(capsA.ok, true);
  assert.deepEqual(capsA.data.operations, [...HOST_PLUGIN_TASK_OPERATIONS]);
  assert.equal(capsA.data.hiddenTasks, true);

  const capsB = await pageB.send('send', { type: 'tasks-request', kind: 'capabilities' }) as {
    ok: boolean;
    data: { hiddenTasks: boolean };
  };
  assert.equal(capsB.ok, true);
  assert.equal(capsB.data.hiddenTasks, false);

  const list1 = await pageA.send('send', { type: 'tasks-request', kind: 'list', limit: 1 }) as {
    ok: boolean;
    data: { items: Array<{ taskId: string }>; nextCursor: string | null };
  };
  assert.equal(list1.ok, true);
  assert.deepEqual(list1.data.items.map(item => item.taskId), ['ptask-1']);
  assert.equal(list1.data.nextCursor, 'ptask-1');

  const list2 = await pageA.send('send', { type: 'tasks-request', kind: 'list', after: list1.data.nextCursor!, limit: 10 }) as {
    ok: boolean;
    data: { items: Array<{ taskId: string; hidden: boolean }>; nextCursor: string | null };
  };
  assert.equal(list2.ok, true);
  assert.deepEqual(list2.data.items.map(item => item.taskId), ['ptask-2']);
  assert.equal(list2.data.items[0]!.hidden, true);

  const crossGet = await pageA.send('send', { type: 'tasks-request', kind: 'get', taskId: 'ptask-other' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(crossGet.ok, false);
  assert.equal(crossGet.error.code, 'TASK_NOT_FOUND');

  const runRes = await pageA.send('send', { type: 'tasks-request', kind: 'getRun', runId: 'run-1' }) as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(runRes.ok, true);
  assert.equal(runRes.data.runId, 'run-1');
  assert.equal('acceptedModelGroup' in runRes.data, false);
  assert.equal('imLaneRevision' in runRes.data, false);

  const imRunRes = await pageA.send('send', { type: 'tasks-request', kind: 'getRun', runId: 'run-im-hidden' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(imRunRes.ok, false);
  assert.equal(imRunRes.error.code, 'TASK_NOT_FOUND');

  const runsList = await pageA.send('send', { type: 'tasks-request', kind: 'listRuns', taskId: 'ptask-1' }) as {
    ok: boolean;
    data: { items: Array<{ runId: string }> };
  };
  assert.equal(runsList.ok, true);
  assert.deepEqual(runsList.data.items.map(r => r.runId), ['run-1']);

  const progressMsgs = await pageA.send('send', {
    type: 'tasks-request', kind: 'readMessages', taskId: 'ptask-1', progressForRun: 'run-1',
  }) as { ok: boolean; data: { progressForRun: string; items: Array<{ id: string }> } };
  assert.equal(progressMsgs.ok, true);
  assert.equal(progressMsgs.data.progressForRun, 'run-1');
  assert.deepEqual(progressMsgs.data.items.map(m => m.id), ['cid-tm-2']);

  const hiddenDenied = await pageB.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-other', hidden: true }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(hiddenDenied.ok, false);
  assert.equal(hiddenDenied.error.code, 'PERMISSION_DENIED');

  const unhidden = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-2', hidden: false }) as {
    ok: boolean; data: { hidden: boolean };
  };
  assert.equal(unhidden.ok, true);
  assert.equal(unhidden.data.hidden, false);
  assert.equal(f.revealed.length, 1);
  assert.equal(f.revealed[0]!.id, 'ptask-2');

  const imDenied = await pageB.send('send', { type: 'tasks-request', kind: 'imProjects' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(imDenied.ok, false);
  assert.equal(imDenied.error.code, 'PERMISSION_DENIED');

  const archiveUnsupported = await pageA.send('send', { type: 'tasks-request', kind: 'archive', taskId: 'ptask-1' }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(archiveUnsupported.ok, false);
  assert.equal(archiveUnsupported.error.code, 'UNSUPPORTED_CAPABILITY');

  const readHiddenRow = () => (f.db.prepare('SELECT hidden_at FROM sessions WHERE id = ?').get('ptask-1') as { hidden_at: number | null }).hidden_at;

  profileHeld = true;
  const heldRead = await pageA.send('send', { type: 'tasks-request', kind: 'get', taskId: 'ptask-1' }) as { ok: boolean };
  assert.equal(heldRead.ok, true, 'read-only query still works when only profile lease is held');
  const heldWrite = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(heldWrite.ok, false);
  assert.equal(heldWrite.error.code, 'PERMISSION_DENIED');
  assert.equal(readHiddenRow(), null);
  profileHeld = false;

  writable = false;
  const roWrite = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(roWrite.ok, false);
  assert.equal(roWrite.error.code, 'PERMISSION_DENIED');
  assert.equal(readHiddenRow(), null);
  writable = true;

  let receipts = 0;
  let updates = 0;
  observeSql = sql => {
    if (/^select .*from .?plugin_task_requests/i.test(sql) && ++receipts === 2) writable = false;
    if (/^update .?sessions/i.test(sql)) updates++;
  };
  const lost = await pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true });
  observeSql = undefined;
  assert.equal(receipts, 2);
  assert.deepEqual(lost, roWrite);
  assert.equal(updates, 0);
  assert.equal(readHiddenRow(), null);
  writable = true;

  maintenance.closed = true;
  await assert.rejects(pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }));
  assert.equal(readHiddenRow(), null);
  maintenance.closed = false;

  const releaseHold = f.runtime.builtinChanges.hold(pluginA);
  await assert.rejects(pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }));
  assert.equal(readHiddenRow(), null);
  releaseHold();

  const hidden = await pageA.send('send', {
    type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-2', hidden: true,
  }) as { ok: boolean; data: { hidden: boolean } };
  assert.equal(hidden.ok, true);
  assert.equal(hidden.data.hidden, true);
  assert.equal('receipt' in hidden.data, false);
  const owned = await pageA.send('send', { type: 'tasks-request', kind: 'get', taskId: 'ptask-1' }) as {
    ok: boolean; data: { taskId: string };
  };
  assert.equal(owned.ok, true);
  assert.equal(owned.data.taskId, 'ptask-1');
  assert.equal('receipt' in owned.data, false);
  const concurrent = new Database(f.db.name, { fileMustExist: true });
  try {
    const revealedBefore = f.revealed.length;
    let revised = 0;
    observeSql = sql => {
      if (!/^update .?sessions/i.test(sql)) return;
      observeSql = undefined;
      revised = concurrent.prepare("UPDATE plugin_task_requests SET revision = revision + 1 WHERE id = 'ptask-1'").run().changes;
    };
    const stale = await pageA.send('send', {
      type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true,
    }) as { ok: boolean; error: { code: string } };
    assert.equal(revised, 1);
    assert.equal(readHiddenRow(), null);
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'REVISION_CONFLICT');
    const unchanged: unknown[] = [];
    const after: unknown[] = [];
    for (const [taskId, next] of [['ptask-1', true], ['ptask-2', false]] as const) {
      const readState = () => f.db.prepare('SELECT hidden_at, updated_at FROM sessions WHERE id = ?').get(taskId);
      unchanged.push(readState());
      let revoked = 0;
      observeSql = sql => {
        if (!/^update .?sessions/i.test(sql)) return;
        observeSql = undefined;
        revoked = concurrent.prepare(`UPDATE plugin_task_requests
          SET payload = json_set(payload, '$.ownershipRevoked', json('true')), revision = revision + 1
          WHERE id = ? AND plugin_id = ? AND operation = 'create'`).run(taskId, pluginA).changes;
      };
      const denied = await pageA.send('send', {
        type: 'tasks-request', kind: 'setHidden', taskId, hidden: next,
      }) as { ok: boolean; error: { code: string } };
      assert.equal(revoked, 1);
      assert.equal(denied.ok, false);
      assert.equal(denied.error.code, 'TASK_NOT_FOUND');
      after.push(readState());
    }
    assert.deepEqual(after, unchanged, 'a revoked task must not change visibility');
    assert.equal(f.revealed.length, revealedBefore);
  } finally {
    observeSql = undefined;
    concurrent.close();
  }

  f.runtime.pauseForDesktop(HOLD_MESSAGE);
  await assert.rejects(
    pageA.send('send', { type: 'tasks-request', kind: 'setHidden', taskId: 'ptask-1', hidden: true }),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(readHiddenRow(), null);

  await assert.rejects(
    pageA.send('send', { type: 'tasks-request', kind: 'capabilities', mobilePageId: '00000000-0000-4000-8000-000000000003' }),
  );
  assertSlowFsObserved(t);
});

test('mid-await revocation, owner boundary, pause, and close fail closed across query cores and clear companion watchers', async t => {
  let revision = 'rev-1';
  let approvedCapabilities = true;
  let live = true;
  let writable = true;
  let dbCurrent = true;
  let boundaryPending = false;
  const pushed: GhostPipeCompanionsChanged[] = [];

  const ghost = (): InstalledGhost => ({
    dir: '/fixture/plugin',
    enabled: true,
    approval: { state: 'approved', revision },
    ...(approvedCapabilities ? {
      taskCapabilityApproved: true as const,
      targetCapabilityApproved: true as const,
      observeCapabilityApproved: true as const,
      companionsCapabilityApproved: true as const,
    } : {}),
    manifest: {
      schemaVersion: 3, id: 'p1', name: 'P1', version: '1.0.0', kind: 'chip', entry: 'main.js',
      agent: { observe: true, companions: true, targets: true, tasks: true, hiddenTasks: true, hostTools: ['history'] },
    },
  } as InstalledGhost);

  let releaseObserve!: () => void;
  let observeStarted!: () => void;
  const observeGate = new Promise<void>(resolve => { releaseObserve = resolve; });
  const observeEntered = new Promise<void>(resolve => { observeStarted = resolve; });

  let releaseWrite!: () => void;
  let writeStarted!: () => void;
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const writeEntered = new Promise<void>(resolve => { writeStarted = resolve; });
  let writeCommitted = false;

  const ctx: HostPluginPipeQueryContext = {
    isLive: () => live,
    canWrite: () => live && writable,
    isDbOwnerCurrent: () => dbCurrent,
    isBoundaryPending: () => boundaryPending,
  };
  const ports: HostPluginPipeQueryPorts = {
    getGhost: () => ghost(),
    availableGhosts: () => [ghost()],
    readOrgImLane: () => null,
    sendToPlugin: (_id, payload) => { pushed.push(payload); return true; },
    observe: {
      async projectTasks(_project, assertAuthorized) {
        observeStarted();
        await observeGate;
        assertAuthorized();
        return [];
      },
      async sessionStatus() { return []; },
    },
    companions: {
      async list() { return []; },
      async avatar() { return { src: null, fallback: 'A' }; },
      async reply() { return null; },
      async history() { return null; },
    },
    targets: {
      store() { throw new Error('unused'); },
      async candidates() { return []; },
      async targetForSession() { return { kind: 'task', id: 't1' }; },
      async session() { return 't1'; },
    },
    tasks: {
      async list() { return { items: [], nextCursor: null }; },
      async get() { throw new Error('unused'); },
      async getRun() { throw new Error('unused'); },
      async listRuns() { return { items: [], nextCursor: null }; },
      async readMessages() { return { items: [], nextCursor: null }; },
      async setHidden(_pluginId, _taskId, _hidden, assertWritable) {
        writeStarted();
        await writeGate;
        assertWritable();
        writeCommitted = true;
        return { taskId: 't1', title: 'T', status: 'active', revision: 1, resolvedConfig: { agentKind: 'cc', providerId: 'anthropic', model: 'm', effort: '', fastMode: false }, hidden: true };
      },
    },
  };

  const queries = createHostPluginPipeQueryCore(ports);
  t.after(() => queries.close());

  const pendingObserve = queries.handleObserveRequest('p1', { type: 'observe-request', kind: 'project-tasks', project: '/p' }, ctx);
  await observeEntered;
  revision = 'rev-2';
  releaseObserve();
  const observeRes = await pendingObserve as { ok: boolean; error: { code: string } };
  assert.equal(observeRes.ok, false);
  assert.equal(observeRes.error.code, 'PERMISSION_DENIED');

  const pendingWrite = queries.handleTasksRequest('p1', { type: 'tasks-request', kind: 'setHidden', taskId: 't1', hidden: true }, ctx);
  await writeEntered;
  writable = false;
  releaseWrite();
  const writeRes = await pendingWrite;
  assert.equal(writeRes.ok, false);
  assert.equal(writeRes.error.code, 'PERMISSION_DENIED');
  assert.equal(writeCommitted, false);

  writable = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watchRes = await queries.handleCompanionsRequest('p1', { type: 'companions-request', kind: 'watch' }, ctx) as {
    ok: boolean; data: { subscriptionId: string };
  };
  assert.equal(watchRes.ok, true);
  queries.invalidateCompanions();
  t.mock.timers.tick(50);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]!.subscriptionId, watchRes.data.subscriptionId);

  const watch = async () => {
    const result = await queries.handleCompanionsRequest('p1', { type: 'companions-request', kind: 'watch' }, ctx);
    assert.ok(result && typeof result === 'object' && 'ok' in result && result.ok === true);
    queries.invalidateCompanions();
  };
  queries.invalidateCompanions();
  revision = 'rev-3';
  t.mock.timers.tick(2000);
  assert.equal(pushed.length, 1, 'replacement must not inherit a queued update');
  await watch();
  boundaryPending = true;
  t.mock.timers.tick(2000);
  assert.equal(pushed.length, 1, 'a switching account must not get a queued update');
  boundaryPending = false;
  await watch();
  queries.pause();
  queries.invalidateCompanions();
  t.mock.timers.tick(50);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pushed.length, 1, 'pause must clear companion watchers');
  t.mock.timers.reset();

  boundaryPending = true;
  assert.throws(() => queries.handleHostRequest('p1', { type: 'host-request', kind: 'control-points' }, ctx), /PLUGIN_PAGE_UNAVAILABLE/);
  boundaryPending = false;
  dbCurrent = false;
  const dbCut = await queries.handleTasksRequest('p1', { type: 'tasks-request', kind: 'list' }, ctx);
  assert.equal(dbCut.ok, false);
  assert.equal(dbCut.error.code, 'PERMISSION_DENIED');
  dbCurrent = true;
  live = false;
  const closedCut = await queries.handleTargetsRequest('p1', { type: 'targets-request', kind: 'capabilities' }, ctx) as {
    ok: boolean; error: { code: string };
  };
  assert.equal(closedCut.ok, false);
  assert.equal(closedCut.error.code, 'PERMISSION_DENIED');
  live = true;
  approvedCapabilities = false;
  for (const denied of [
    await queries.handleObserveRequest('p1', { type: 'observe-request', kind: 'project-tasks', project: '/p' }, ctx),
    await queries.handleCompanionsRequest('p1', { type: 'companions-request', kind: 'list' }, ctx),
    await queries.handleTargetsRequest('p1', { type: 'targets-request', kind: 'capabilities' }, ctx),
    await queries.handleTasksRequest('p1', { type: 'tasks-request', kind: 'list' }, ctx),
  ] as Array<{ ok: boolean; error: { code: string } }>) {
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'PERMISSION_DENIED');
  }
});

test('uninstall drains the original page and reinstalling the same package requires a fresh subscription', async t => {
  const f = await createQueryRuntimeFixture(t);
  const original = f.installed.get('query-full')!;
  const page = f.pages.get('query-full')!;
  const request = { type: 'companions-request', kind: 'watch' };
  const watch = await page.send('send', request) as { data: { subscriptionId: string } };
  const id = installedGhostStoragePart(original);
  await f.runtime.uninstall(id, ghostInstallApprovalToken(original.approval), () => {});
  await assert.rejects(page.send('send', request));
  const next = await f.manager.install(path.join(f.profile, 'query-full.cindy'), {
    namespace: 'local',
    taskCapabilityApproved: true,
    targetCapabilityApproved: true,
    observeCapabilityApproved: true,
    companionsCapabilityApproved: true,
  });
  assert.ok('ghost' in next && next.ghost, JSON.stringify(next));
  assert.equal(installedGhostStoragePart(next.ghost), id);
  const ready = f.sandbox.waitForPage(2);
  await f.runtime.reconcile();
  const replacement = await ready;
  await assert.rejects(page.send('send', request));
  assert.deepEqual(await replacement.send('send', {
    type: 'companions-request', kind: 'unwatch', subscriptionId: watch.data.subscriptionId,
  }), { ok: true, data: { stopped: false } });
  const current = await replacement.send('send', request) as typeof watch;
  assert.notEqual(current.data.subscriptionId, watch.data.subscriptionId);
  assertSlowFsObserved(t);
});

test('runtime boundary cut and runtime.close reject post-cut query operations cleanly', async t => {
  const f = await createQueryRuntimeFixture(t);
  const page = f.pages.get('query-full')!;
  const releaseBoundary = beginAppSessionBoundary();
  try {
    await assert.rejects(page.send('send', { type: 'host-request', kind: 'control-points' }));
    await assert.rejects(page.send('send', { type: 'tasks-request', kind: 'capabilities' }));
  } finally {
    releaseBoundary();
  }
  await f.runtime.close();
  await assert.rejects(page.send('send', { type: 'tasks-request', kind: 'list' }));
  assertSlowFsObserved(t);
});
