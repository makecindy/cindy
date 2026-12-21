import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostPluginTaskFocus } from '../agent/wave4/pluginTaskFocusCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginTaskWindow } from './pluginTaskControlsCore.js';

const OWNER = 'local-owner';
const PLUGIN = 'observe-plugin';
const NO_HISTORY = 'observe-no-history';

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string } };

function recordingWindow(state: { attached: boolean; focusable: boolean }, focused: string[]): HostPluginTaskWindow {
  return {
    available: () => state.attached,
    async focus(sessionId) {
      if (!state.attached || !state.focusable) return false;
      focused.push(sessionId);
      return true;
    },
  };
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-observe-open-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'observe.sqlite');
  const state: {
    revision: string;
    boundary: boolean;
    window: HostPluginTaskWindow | undefined;
    duringSessionRead?: () => void;
  } = { revision: 'rev-1', boundary: false, window: undefined };
  const db = new Database(dbPath, {
    verbose: sql => {
      if (typeof sql !== 'string' || !state.duringSessionRead || !/from "sessions"/i.test(sql)) return;
      const change = state.duringSessionRead;
      state.duringSessionRead = undefined;
      change();
    },
  });
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });

  const project = path.join(profile, 'workspace');
  const outside = path.join(profile, 'unregistered');
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(project, 1000);
  db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, working_dir, workspace_kind, source, status, created_at, updated_at, hidden_at, orca_role, remote_host_id)
    VALUES
      ('task-a', 'cc', 'Task A', ?, 'project', 'desktop', 'active', 1000, 1000, NULL, NULL, NULL),
      ('task-archived', 'cc', 'Archived', ?, 'project', 'desktop', 'archived', 1000, 1000, NULL, NULL, NULL),
      ('task-outside', 'cc', 'Outside', ?, 'project', 'desktop', 'active', 1000, 1000, NULL, NULL, NULL),
      ('task-hidden', 'cc', 'Hidden', ?, 'project', 'desktop', 'active', 1000, 1000, 1000, NULL, NULL),
      ('task-worker', 'cc', 'Worker', ?, 'project', 'desktop', 'active', 1000, 1000, NULL, 'worker', NULL),
      ('task-deleted', 'cc', 'Deleted', ?, 'project', 'desktop', 'deleted', 1000, 1000, NULL, NULL, NULL),
      ('task-remote-host', 'cc', 'Remote Host', ?, 'project', 'desktop', 'active', 1000, 1000, NULL, NULL, 'device-2'),
      ('sess-bot', 'cc', 'Bot Chat', ?, 'project', 'bot', 'active', 1000, 1000, NULL, NULL, NULL)
  `).run(project, project, outside, project, project, project, project, project);

  const ghost = (id: string, hostTools: string[]) => ({
    enabled: true,
    manifest: { id, name: id, agent: { observe: true, hostTools } },
    approval: { state: 'approved', revision: state.revision },
    observeCapabilityApproved: true,
  }) as unknown as InstalledGhost;
  const getGhost = (id: string) => (id === PLUGIN ? ghost(PLUGIN, ['history']) : id === NO_HISTORY ? ghost(NO_HISTORY, []) : null);
  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    execution: () => undefined,
    taskWindow: () => state.window,
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status request'); },
      warn() {},
    },
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    ownerRoot: () => profile,
    getGhost,
    availableGhosts: () => [getGhost(PLUGIN)!, getGhost(NO_HISTORY)!],
    getSession: () => undefined,
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
  });
  cleanup.after(() => queries.close());
  const ctx = {
    isLive: () => true,
    canWrite: () => false,
    isDbOwnerCurrent: () => true,
    isBoundaryPending: () => state.boundary,
  };
  const send = (body: Record<string, unknown>, plugin = PLUGIN) =>
    queries.handleObserveRequest(plugin, { type: 'observe-request', ...body }, ctx) as Promise<Result>;
  const code = async (body: Record<string, unknown>, plugin = PLUGIN) => {
    const result = await send(body, plugin);
    assert.equal(result.ok, false, JSON.stringify(result));
    return (result as Extract<Result, { ok: false }>).error.code;
  };
  return { db, client, state, send, code };
}

const opened = { ok: true, data: { opened: true } };

test('open-task and open-session focus local observable sessions in the original window, read-only included', async t => {
  const f = await fixture(t);
  const focused: string[] = [];
  const window = { attached: true, focusable: true };
  f.state.window = recordingWindow(window, focused);

  assert.deepEqual(await f.send({ kind: 'open-task', taskId: 'task-a' }), opened);
  assert.deepEqual(await f.send({ kind: 'open-task', taskId: 'task-a' }, NO_HISTORY), opened);
  assert.deepEqual(await f.send({ kind: 'open-session', sessionId: 'task-a' }), opened);
  assert.deepEqual(await f.send({ kind: 'open-session', sessionId: 'task-archived', deviceId: 'local' }), opened);
  assert.deepEqual(await f.send({ kind: 'open-session', sessionId: 'task-outside' }), opened);

  for (const taskId of ['task-outside', 'task-hidden', 'task-deleted', 'task-remote-host', 'sess-bot', 'task-missing']) {
    assert.equal(await f.code({ kind: 'open-task', taskId }), 'TARGET_UNAVAILABLE', taskId);
  }
  for (const sessionId of ['task-hidden', 'task-worker', 'task-deleted', 'sess-bot', 'task-missing']) {
    assert.equal(await f.code({ kind: 'open-session', sessionId }), 'TARGET_UNAVAILABLE', sessionId);
  }
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'task-a' }, NO_HISTORY), 'PERMISSION_DENIED');
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'task-a', deviceId: 'device-2' }), 'UNSUPPORTED_CAPABILITY');
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'task-a', deviceId: '../x' }), 'INVALID_PARAMS');
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'device-2::task-a' }), 'INVALID_PARAMS');
  assert.equal(await f.code({ kind: 'open-task', taskId: 'task-a', mobilePageId: 'page-1' }), 'UNSUPPORTED_CAPABILITY');

  window.focusable = false;
  assert.equal(await f.code({ kind: 'open-task', taskId: 'task-a' }), 'HOST_NOT_READY');
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'task-a' }), 'HOST_NOT_READY');
  window.attached = false;
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'task-a' }), 'HOST_NOT_READY');
  f.state.window = undefined;
  assert.equal(await f.code({ kind: 'open-task', taskId: 'task-a' }), 'HOST_NOT_READY');
  assert.deepEqual(focused, ['task-a', 'task-a', 'task-a', 'task-archived', 'task-outside']);
});

test('open-task and open-session refuse without focusing when authorization, owner, account or window changes during the read', async t => {
  const f = await fixture(t);
  const focused: string[] = [];
  const first = recordingWindow({ attached: true, focusable: true }, focused);
  f.state.window = first;
  const other = createDbClientForHandle({ db: f.db, drizzle: drizzle(f.db, { schema }) });
  const changes: Array<[string, () => void, () => void, string]> = [
    ['revoked', () => { f.state.revision = 'rev-2'; }, () => { f.state.revision = 'rev-1'; }, 'PERMISSION_DENIED'],
    ['owner boundary', () => { f.state.boundary = true; }, () => { f.state.boundary = false; }, 'PERMISSION_DENIED'],
    ['account switched', () => setCurrentDbClient(other, OWNER), () => setCurrentDbClient(f.client, OWNER), 'PERMISSION_DENIED'],
    ['window replaced', () => { f.state.window = recordingWindow({ attached: true, focusable: true }, focused); }, () => { f.state.window = first; }, 'HOST_NOT_READY'],
  ];
  for (const [label, change, restore, expected] of changes) {
    for (const body of [{ kind: 'open-task', taskId: 'task-a' }, { kind: 'open-session', sessionId: 'task-a' }]) {
      f.state.duringSessionRead = change;
      const result = await f.send(body);
      assert.equal(f.state.duringSessionRead, undefined, `${label}: the change must fire during the session read`);
      restore();
      assert.equal(result.ok, false, `${label} ${body.kind}: ${JSON.stringify(result)}`);
      assert.equal((result as Extract<Result, { ok: false }>).error.code, expected, `${label} ${body.kind}`);
    }
  }
  assert.deepEqual(focused, []);
  assert.deepEqual(await f.send({ kind: 'open-session', sessionId: 'task-a' }), opened);
  assert.deepEqual(focused, ['task-a']);
});

test('open-session goes through the original-window focus port with the current document and owner generation', async t => {
  const f = await fixture(t);
  const owner = { dataOwnerId: OWNER, ownerGeneration: 4 };
  let current = owner;
  const registration = { document: 'doc-main', owner, signal: new AbortController().signal };
  const requests: Array<Record<string, unknown>> = [];
  const focus = createHostPluginTaskFocus({
    readOwnerStamp: () => current as never,
    selectMainDocument: () => ({ id: 1, registration, send: () => true }) as never,
    platform: () => ({
      canOpenPluginWorkspace: () => true,
      async focusPluginTask(request) {
        requests.push({ ...request });
        return { assertCurrent() {} };
      },
    }),
  });
  t.after(() => focus.close());
  f.state.window = focus;

  f.state.duringSessionRead = () => { current = { dataOwnerId: OWNER, ownerGeneration: 5 }; };
  assert.equal(await f.code({ kind: 'open-session', sessionId: 'task-a' }), 'HOST_NOT_READY');
  current = owner;
  assert.deepEqual(requests, []);

  assert.deepEqual(await f.send({ kind: 'open-task', taskId: 'task-a' }), opened);
  assert.deepEqual(await f.send({ kind: 'open-session', sessionId: 'task-archived' }), opened);
  assert.deepEqual(requests, [
    { documentId: 'doc-main', ownerGeneration: 4, sessionId: 'task-a' },
    { documentId: 'doc-main', ownerGeneration: 4, sessionId: 'task-archived' },
  ]);
});
