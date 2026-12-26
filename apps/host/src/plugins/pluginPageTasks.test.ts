import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { readPluginSessionInstallationKey } from '../../../desktop/src/main/cindy-brain/pluginSessionInstallationKey.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createPluginTaskService, PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { createPluginTaskStore, openPluginPageSession } from '../../../desktop/src/main/maker-ipc/pluginTaskStore.js';
import { createPluginSessionPages, type PluginHostUiEntry } from '../../../desktop/src/main/mcp-apps/pluginSessionCore.js';
import { PluginMarketLedger, type PluginMarketInstallationRecord } from '../../../desktop/src/main/plugin-market/ledger.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { readHostSession, readHostSessionList } from '../session-reads.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginPageViews } from './pluginPageTasksCore.js';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';

const OWNER = 'page-owner';
const PLUGIN = 'pages-plugin';
const OTHER = 'plain-plugin';
const LEDGER = ['plugin-market', 'ledger.v1.json'] as const;

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; retryable: boolean } };
type PageView = { taskId: string; title: string; status: string; viewId: string };

function failure(result: Result) {
  assert.equal(result.ok, false, JSON.stringify(result));
  return (result as Extract<Result, { ok: false }>).error;
}

function data<T>(result: Result): T {
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as Extract<Result, { ok: true }>).data as T;
}

function hostUi(title: string): PluginHostUiEntry {
  return {
    config: { id: `server-${title}`, url: '', transport: 'in-process', plugin: { title, assertCurrent() {} } },
    host: {
      views: [
        { id: 'page', scope: 'task', title: 'Page', resourceUri: 'ui://page' },
        { id: 'panel', scope: 'global', title: 'Panel', resourceUri: 'ui://panel' },
      ],
    },
  } as unknown as PluginHostUiEntry;
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-page-tasks-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'pages.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, model, effort, fast_mode, permission_mode, plan_mode_enabled, provider_id, source, status, created_at, updated_at)
    VALUES ('ordinary', 'cc', 'Ordinary', 'claude-sonnet-4-6', 'medium', 0, 'ask', 0, 'xd', 'plugin', 'active', 1000, 1000)
  `).run();

  const ghosts = new Map<string, InstalledGhost>();
  const records = new Map<string, PluginMarketInstallationRecord>();
  for (const id of [PLUGIN, OTHER]) {
    const dir = path.join(profile, 'ghosts', id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'ghost.json'), JSON.stringify({
      schemaVersion: 3, minCindyVersion: '0.1.61', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js',
    }));
    const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    assert.equal(snapshot.ok, true);
    ghosts.set(id, {
      enabled: true, builtin: false, namespace: null, dir, installationSource: { kind: 'market' },
      manifest: { id, name: id, agent: { tasks: true } },
      approval: { state: 'approved', revision: `rev-${id}` },
      taskCapabilityApproved: true,
    } as unknown as InstalledGhost);
    records.set(id, {
      pluginId: `market-${id}`, ghostId: id, releaseId: `release-${id}`, version: '1.0.0', sha256: 'a'.repeat(64),
      scope: 'public', organizationId: null, namespace: null, installed: true, updatedAt: '2026-12-22T00:00:00.000Z',
      ...(id === PLUGIN
        ? { source: 'git-market', sourceKey: 'git:pages', rawManifestSha256: snapshot.ok ? snapshot.snapshot.rawManifestSha256 : '' }
        : { source: 'market', sourceKey: 'official' }),
    } as PluginMarketInstallationRecord);
  }
  const desktopLedger = new PluginMarketLedger(() => ownerScopedUserDataPath(...LEDGER));
  for (const record of records.values()) desktopLedger.upsertInstallation(record);
  const desktopKey = (id: string) => readPluginSessionInstallationKey(ghosts.get(id)!, () => desktopLedger);

  const ui = new Map([[PLUGIN, hostUi('Pages')], [OTHER, hostUi('Plain')]]);
  const views = createHostPluginPageViews({
    getGhost: id => ghosts.get(id) ?? null,
    ledgerPath: ownerScopedPath(profile, OWNER, ...LEDGER),
    readHostUi: id => ui.get(id),
    currentOwner: () => getCurrentDbClientSnapshot() ?? undefined,
    revision: () => 'server-revision',
  });

  const state = {
    writable: true, held: false, patchPort: true,
    resolve: undefined as typeof views.resolve | undefined,
    onResolve: undefined as (() => void) | undefined,
  };
  const created: string[] = [];
  const patched: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const execution: HostPluginTaskExecutionPorts = {
    capture: () => () => { if (state.held) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin task owner changed'); },
    sessionCreated: id => { created.push(id); },
    get sessionPatched() {
      return state.patchPort ? (id: string, patch: Record<string, unknown>) => { patched.push({ id, patch }); } : undefined;
    },
  };
  const resolver = (pluginId: string, viewId: string) => {
    state.onResolve?.();
    return views.resolve(pluginId, viewId);
  };
  state.resolve = resolver;
  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    execution: () => execution,
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status request'); },
      warn() {},
    },
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    profileDir: profile,
    ownerRoot: () => ownerScopedPath(profile, OWNER),
    getGhost: id => ghosts.get(id) ?? null,
    availableGhosts: () => [...ghosts.values()],
    getSession: () => undefined,
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
    pageViews: () => state.resolve,
  });
  cleanup.after(() => queries.close());
  const ctx = {
    isLive: () => true,
    canWrite: () => state.writable,
    isDbOwnerCurrent: () => true,
    isBoundaryPending: () => false,
  };
  const send = (payload: Record<string, unknown>, plugin = PLUGIN) =>
    queries.handleTasksRequest(plugin, { type: 'tasks-request', ...payload }, ctx) as Promise<Result>;
  const row = (id: string) => db.prepare(`
    SELECT s.title, s.status, s.source, s.list_preview AS preview,
      json_extract(r.payload, '$.hoverText') AS hoverText, json_extract(r.payload, '$.phase') AS phase
    FROM sessions s LEFT JOIN plugin_task_requests r ON r.id = s.id WHERE s.id = ?
  `).get(id) as { title: string; status: string; source: string; preview: string | null; hoverText: string | null; phase: string | null } | undefined;
  const receipt = (id: string) => db.prepare('SELECT plugin_id AS pluginId, operation, payload FROM plugin_task_requests WHERE id = ?')
    .get(id) as { pluginId: string; operation: string; payload: string } | undefined;
  const count = () => (db.prepare("SELECT count(*) AS n FROM sessions WHERE source = 'plugin-page'").get() as { n: number }).n;

  const desktopPages = createPluginSessionPages({
    findGhost: id => ghosts.get(id),
    sourceKey: ghost => readPluginSessionInstallationKey(ghost, () => desktopLedger),
    readHostUi: id => ui.get(id),
  });
  const unused = () => assert.fail('unexpected Desktop task dependency');
  const desktop = createPluginTaskService({
    store: createPluginTaskStore(client),
    assertCurrent() {},
    assertAuthorized() {},
    readPermissionMode: unused, readModelPreference: unused, resolveRoute: unused, readSession: unused,
    readLiveSession: unused, createSession: unused, dispatch: unused, inspect: unused, cancel: unused,
    resolvePage(pluginId, viewId) {
      const { entry, sourceKey } = desktopPages.requireView(pluginId, viewId);
      return { viewId, name: entry.config.plugin!.title, sourceKey };
    },
    async readPage(taskId) {
      const [page] = await client.drizzle.select({ title: schema.sessions.title, status: schema.sessions.status })
        .from(schema.sessions).where(and(eq(schema.sessions.id, taskId), eq(schema.sessions.source, 'plugin-page'))).limit(1);
      return !page || page.status === 'deleted' ? null : { taskId, ...page, status: page.status };
    },
    createPage: (pageReceipt, title, assertAllowed) => openPluginPageSession(client, pageReceipt, title, assertAllowed),
  });
  return {
    profile, client, db, views, resolver, state, created, patched, send, row, receipt, count, desktop, desktopKey, desktopLedger, records,
  };
}

test('Desktop and Host derive the same page source key and Host updates a page Desktop created', async t => {
  const f = await fixture(t);
  assert.equal(ownerScopedUserDataPath(...LEDGER), ownerScopedPath(f.profile, OWNER, ...LEDGER));
  const expected: Record<string, unknown[]> = {
    [PLUGIN]: ['market-installation', null, `market-${PLUGIN}`, 'git:pages', `rev-${PLUGIN}`],
    [OTHER]: ['market', null, `market-${OTHER}`, 'official'],
  };
  for (const id of [PLUGIN, OTHER]) {
    const key = f.desktopKey(id);
    assert.deepEqual(JSON.parse(key!), expected[id]);
    assert.equal(f.views.resolve(id, 'page').sourceKey, key);
  }

  const page = await f.desktop.createPage(PLUGIN, { requestKey: 'desktop-page', title: 'Desktop page', viewId: 'page' });
  assert.equal(JSON.parse(f.receipt(page.taskId)!.payload).sourceKey, f.desktopKey(PLUGIN));
  const updated = data<PageView>(await f.send({
    kind: 'updatePage', taskId: page.taskId, title: 'Updated on Host', preview: '  Preview  ', hoverText: ' a   b ', phase: 'running',
  }));
  assert.deepEqual(updated, { taskId: page.taskId, title: 'Updated on Host', status: 'active', viewId: 'page' });
  assert.deepEqual({ ...f.row(page.taskId), source: undefined }, {
    title: 'Updated on Host', status: 'active', source: undefined, preview: 'Preview', hoverText: 'a b', phase: 'running',
  });
  assert.equal(f.patched.length, 1);
  const { lastActivityAt, updatedAt, ...display } = f.patched[0]!.patch;
  assert.equal(typeof lastActivityAt, 'string');
  assert.equal(typeof updatedAt, 'string');
  assert.deepEqual({ id: f.patched[0]!.id, display }, {
    id: page.taskId,
    display: { title: 'Updated on Host', preview: 'Preview', pluginPageHoverText: 'a b', pluginPageActivityPhase: 'running' },
  });

  f.desktopLedger.upsertInstallation({ ...f.records.get(PLUGIN)!, sourceKey: 'git:moved' });
  assert.equal(failure(await f.send({ kind: 'updatePage', taskId: page.taskId, title: 'Moved' })).code, 'TASK_NOT_FOUND');
  assert.equal(f.row(page.taskId)!.title, 'Updated on Host');
  assert.equal(f.patched.length, 1);
});

test('Host creates a plugin page once per request key and announces it', async t => {
  const f = await fixture(t);
  const caps = data<{ operations: string[] }>(await f.send({ kind: 'capabilities' }));
  assert.ok(caps.operations.includes('createPage') && caps.operations.includes('updatePage'));

  const page = data<PageView>(await f.send({ kind: 'createPage', requestKey: 'page-1', title: '  Notes  ', viewId: 'page' }));
  assert.deepEqual({ ...page, taskId: undefined }, { taskId: undefined, title: 'Notes', status: 'active', viewId: 'page' });
  assert.deepEqual(f.row(page.taskId), { title: 'Notes', status: 'active', source: 'plugin-page', preview: null, hoverText: null, phase: null });
  const stored = f.receipt(page.taskId)!;
  assert.equal(stored.pluginId, PLUGIN);
  assert.equal(stored.operation, 'createPage');
  assert.deepEqual(JSON.parse(stored.payload), { viewId: 'page', name: 'Pages', sourceKey: f.desktopKey(PLUGIN) });
  assert.deepEqual(f.created, [page.taskId]);

  assert.deepEqual(data<PageView>(await f.send({ kind: 'createPage', requestKey: 'page-1', title: 'Notes', viewId: 'page' })), page);
  assert.deepEqual(f.created, [page.taskId]);
  assert.equal(failure(await f.send({ kind: 'createPage', requestKey: 'page-1', title: 'Other', viewId: 'page' })).code,
    'IDEMPOTENCY_CONFLICT');
  assert.equal(failure(await f.send({ kind: 'createPage', requestKey: 'panel', title: 'Panel', viewId: 'panel' })).code,
    'HOST_NOT_READY');
  assert.equal(f.count(), 1);

  assert.equal(failure(await f.send({ kind: 'updatePage', taskId: page.taskId, title: 'Stolen' }, OTHER)).code, 'TASK_NOT_FOUND');
  assert.equal(failure(await f.send({ kind: 'updatePage', taskId: 'ordinary', title: 'Stolen' })).code, 'TASK_NOT_FOUND');
  assert.equal(f.row(page.taskId)!.title, 'Notes');
  assert.equal(f.row('ordinary')!.title, 'Ordinary');
  assert.deepEqual(f.patched, []);
});

test('Host refuses unread page updates before writing anything', async t => {
  const f = await fixture(t);
  const page = data<PageView>(await f.send({ kind: 'createPage', requestKey: 'page-1', title: 'Notes', viewId: 'page' }));
  const refused = failure(await f.send({ kind: 'updatePage', taskId: page.taskId, title: 'Changed', phase: 'running', unread: true }));
  assert.deepEqual(refused, { code: 'UNSUPPORTED_CAPABILITY', message: 'Marking plugin pages unread is unavailable on this Host', retryable: false });
  assert.deepEqual(f.row(page.taskId), { title: 'Notes', status: 'active', source: 'plugin-page', preview: null, hoverText: null, phase: null });
  assert.deepEqual(f.patched, []);
  assert.equal(data<PageView>(await f.send({ kind: 'updatePage', taskId: page.taskId, title: 'Read' })).title, 'Read');
});

test('Host page writes need write authority and stop when their owner changes', async t => {
  const f = await fixture(t);
  f.state.writable = false;
  assert.equal(data<{ operations: string[] }>(await f.send({ kind: 'capabilities' })).operations.includes('createPage'), false);
  assert.equal(failure(await f.send({ kind: 'createPage', requestKey: 'ro', title: 'Read only', viewId: 'page' })).code,
    'PERMISSION_DENIED');
  f.state.writable = true;

  f.state.patchPort = false;
  assert.equal(data<{ operations: string[] }>(await f.send({ kind: 'capabilities' })).operations.includes('createPage'), false);
  assert.deepEqual(failure(await f.send({ kind: 'createPage', requestKey: 'no-port', title: 'No port', viewId: 'page' })),
    { code: 'HOST_NOT_READY', message: 'Plugin page tasks are unavailable', retryable: true });
  f.state.patchPort = true;

  f.state.held = true;
  assert.equal(failure(await f.send({ kind: 'createPage', requestKey: 'held', title: 'Held', viewId: 'page' })).code,
    'PERMISSION_DENIED');
  f.state.held = false;

  const replacement = (pluginId: string, viewId: string) => f.views.resolve(pluginId, viewId);
  f.state.onResolve = () => { f.state.resolve = replacement; };
  assert.deepEqual(failure(await f.send({ kind: 'createPage', requestKey: 'moved', title: 'Moved', viewId: 'page' })),
    { code: 'PERMISSION_DENIED', message: 'Plugin page owner changed', retryable: false });
  f.state.onResolve = undefined;
  f.state.resolve = f.resolver;
  assert.equal(f.count(), 0);
  assert.equal((f.db.prepare('SELECT count(*) AS n FROM plugin_task_requests').get() as { n: number }).n, 0);
  assert.deepEqual(f.created, []);

  const page = data<PageView>(await f.send({ kind: 'createPage', requestKey: 'page', title: 'Notes', viewId: 'page' }));
  f.state.onResolve = () => { f.state.held = true; };
  assert.equal(failure(await f.send({ kind: 'updatePage', taskId: page.taskId, title: 'Late' })).code, 'PERMISSION_DENIED');
  f.state.onResolve = undefined;
  f.state.held = false;
  assert.equal(f.row(page.taskId)!.title, 'Notes');
  assert.deepEqual(f.patched, []);
});

test('Host opens its plugin pages for the page viewer and reads them like Desktop', async t => {
  const f = await fixture(t);
  const page = data<PageView>(await f.send({ kind: 'createPage', requestKey: 'page', title: 'Notes', viewId: 'page' }));
  const binding = await f.views.bind(page.taskId);
  assert.equal(binding.pluginSession, true);
  assert.equal(binding.id, `${PLUGIN}:page`);
  assert.equal(binding.serverRevision, 'server-revision');
  assert.equal(binding.resourceUri, 'ui://page');
  assert.deepEqual(binding.projectContext!({}).context, { sessionId: page.taskId, task: { title: 'Notes', status: 'active' } });
  await assert.rejects(f.views.bind('ordinary'), { code: 'MCP_APP_SESSION_UNAVAILABLE' });

  f.desktopLedger.upsertInstallation({ ...f.records.get(PLUGIN)!, sourceKey: 'git:moved' });
  await assert.rejects(f.views.bind(page.taskId), { code: 'MCP_APP_PLUGIN_UNINSTALLED' });
  f.desktopLedger.upsertInstallation(f.records.get(PLUGIN)!);

  data<PageView>(await f.send({ kind: 'updatePage', taskId: page.taskId, hoverText: 'Hover', phase: 'running' }));
  const expected = {
    id: page.taskId, pluginSession: { instanceId: PLUGIN, name: 'Pages' },
    pluginPageHoverText: 'Hover', pluginPageActivityPhase: 'running',
  };
  const pick = (session: Record<string, unknown>) => ({
    id: session.id, pluginSession: session.pluginSession,
    pluginPageHoverText: session.pluginPageHoverText, pluginPageActivityPhase: session.pluginPageActivityPhase,
  });
  const list = await readHostSessionList(f.client.drizzle, {});
  assert.deepEqual(list.map(session => session.id).sort(), ['ordinary', page.taskId].sort());
  assert.deepEqual(pick(list.find(session => session.id === page.taskId) as unknown as Record<string, unknown>), expected);
  assert.deepEqual(pick(await readHostSession(f.client.drizzle, page.taskId) as unknown as Record<string, unknown>), expected);
});

test('Host scoped session detail keeps plugin page metadata', async t => {
  const f = await fixture(t);
  const page = data<PageView>(await f.send({ kind: 'createPage', requestKey: 'page', title: 'Notes', viewId: 'page' }));
  data<PageView>(await f.send({ kind: 'updatePage', taskId: page.taskId, hoverText: 'Hover', phase: 'running' }));
  const detail = await readHostSession(f.client.drizzle, page.taskId, true) as unknown as Record<string, unknown>;
  assert.deepEqual({
    id: detail.id, pluginSession: detail.pluginSession,
    pluginPageHoverText: detail.pluginPageHoverText, pluginPageActivityPhase: detail.pluginPageActivityPhase,
  }, {
    id: page.taskId, pluginSession: { instanceId: PLUGIN, name: 'Pages' },
    pluginPageHoverText: 'Hover', pluginPageActivityPhase: 'running',
  });
});
