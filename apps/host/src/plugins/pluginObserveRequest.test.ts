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
import type { HostPluginObserveDeviceLink } from './pluginObserveRemoteStatusCore.js';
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

type Device = { deviceId: string; platform: string; online: boolean; controlEnabled: boolean; remoteControlEnabled: boolean };
type Reply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

function remoteDevices() {
  const link = {
    self: 'host-self',
    devices: [] as Device[],
    closeEpochs: new Map<string, number>(),
    lists: 0,
    listGate: undefined as Promise<void> | undefined,
    listError: undefined as Error | undefined,
    invokes: [] as Array<{ peer: string; channel: string; args: unknown[]; noResultCache: boolean | undefined }>,
    reply: (_args: unknown[]): Reply => ({ ok: true, result: { sessions: [] } }),
    duringInvoke: undefined as (() => void) | undefined,
  };
  const port = {
    getSelfDeviceId: () => link.self,
    async listAccountDevices() {
      link.lists += 1;
      await link.listGate;
      if (link.listError) throw link.listError;
      return { devices: link.devices.map(device => ({ ...device, name: device.deviceId })) };
    },
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], preSend?: () => void, noResultCache?: boolean) {
      const change = link.duringInvoke;
      link.duringInvoke = undefined;
      change?.();
      preSend?.();
      link.invokes.push({ peer, channel, args, noResultCache });
      return link.reply(args);
    },
    getRemoteLinkCloseEpoch: (deviceId: string) => link.closeEpochs.get(deviceId) ?? 0,
  } as unknown as HostPluginObserveDeviceLink;
  return { link, port };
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
    deviceLink: HostPluginObserveDeviceLink | null;
    canUseDeviceLink: boolean;
    now: number;
  } = { revision: 'rev-1', boundary: false, window: undefined, deviceLink: null, canUseDeviceLink: true, now: 0 };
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
    remoteDevices: { link: () => state.deviceLink, canUseDeviceLink: () => state.canUseDeviceLink, now: () => state.now },
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status request'); },
      warn() {},
    },
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    profileDir: profile,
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

const statuses = (sessions: unknown) => ({ ok: true, data: { sessions } });

test('session-status reads a remote computer through the Host device link and keeps local and own ids on this computer', async t => {
  const f = await fixture(t);
  const remote = remoteDevices();
  f.state.deviceLink = remote.port;
  remote.link.devices = [
    { deviceId: 'device-2', platform: 'darwin', online: true, controlEnabled: true, remoteControlEnabled: true },
    { deviceId: 'device-off', platform: 'win32', online: false, controlEnabled: true, remoteControlEnabled: true },
    { deviceId: 'phone', platform: 'ios', online: true, controlEnabled: true, remoteControlEnabled: true },
    { deviceId: 'device-blocked', platform: 'darwin', online: true, controlEnabled: false, remoteControlEnabled: true },
    { deviceId: 'device-closed', platform: 'linux', online: true, controlEnabled: true, remoteControlEnabled: false },
  ];
  remote.link.reply = args => {
    const ids = (args[0] as { ids: string[] }).ids;
    return { ok: true, result: { sessions: ids.map(id => ({ id, status: 'running' })) } };
  };
  const local = statuses([{ id: 'task-a', status: 'idle' }]);
  assert.deepEqual(await f.send({ kind: 'session-status', sessionIds: ['task-a'] }), local);
  assert.deepEqual(await f.send({ kind: 'session-status', sessionIds: ['task-a'], deviceId: 'local' }), local);
  assert.deepEqual(await f.send({ kind: 'session-status', sessionIds: ['task-a'], deviceId: 'host-self' }), local);
  assert.equal(remote.link.lists, 0);

  assert.deepEqual(await f.send({ kind: 'session-status', sessionIds: ['remote-1', 'remote-2'], deviceId: 'device-2' }),
    statuses([{ id: 'remote-1', status: 'running' }, { id: 'remote-2', status: 'running' }]));
  assert.deepEqual(remote.link.invokes, [{
    peer: 'device-2', channel: 'local-db:sessions:get-many',
    args: [{ projection: 'sidebar-status', ids: ['remote-1', 'remote-2'] }], noResultCache: true,
  }]);

  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }, NO_HISTORY), 'PERMISSION_DENIED');
  for (const [deviceId, expected] of [
    ['device-off', 'REMOTE_UNAVAILABLE'], ['device-missing', 'REMOTE_UNAVAILABLE'], ['phone', 'REMOTE_UNAVAILABLE'],
    ['device-blocked', 'PERMISSION_DENIED'], ['device-closed', 'PERMISSION_DENIED'],
  ]) {
    assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId }), expected, deviceId);
  }
  for (const [reply, expected] of [
    [{ ok: false, error: { code: 'VERSION_MISMATCH', message: 'old peer' } }, 'UNSUPPORTED_CAPABILITY'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] revoked' } }, 'PERMISSION_DENIED'],
    [{ ok: false, error: { code: 'TIMEOUT', message: 'slow' } }, 'REMOTE_UNAVAILABLE'],
    [{ ok: true, result: { sessions: [{ id: 'other', status: 'running' }] } }, 'REMOTE_UNAVAILABLE'],
    [{ ok: true, result: { sessions: [{ id: 'remote-1', status: 'deleted' }] } }, 'REMOTE_UNAVAILABLE'],
  ] as Array<[Reply, string]>) {
    remote.link.reply = () => reply;
    assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }), expected, JSON.stringify(reply));
  }
  remote.link.listError = new Error('[PRECONDITION_FAILED] Device directory is unavailable');
  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }), 'REMOTE_UNAVAILABLE');
  remote.link.listError = undefined;
  f.state.canUseDeviceLink = false;
  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }), 'PERMISSION_DENIED');
  f.state.canUseDeviceLink = true;
  f.state.deviceLink = null;
  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }), 'REMOTE_UNAVAILABLE');
  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['task-a'], deviceId: 'host-self' }), 'REMOTE_UNAVAILABLE');
  f.state.canUseDeviceLink = false;
  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }), 'PERMISSION_DENIED');
  f.state.canUseDeviceLink = true;
  assert.deepEqual(await f.send({ kind: 'session-status', sessionIds: ['task-a'] }), local);
  assert.equal(remote.link.invokes.length, 6);
});

test('remote session-status refuses when authorization, the link or its close epoch changes mid-request', async t => {
  const f = await fixture(t);
  const remote = remoteDevices();
  f.state.deviceLink = remote.port;
  remote.link.devices = [{ deviceId: 'device-2', platform: 'darwin', online: true, controlEnabled: true, remoteControlEnabled: true }];
  remote.link.reply = () => ({ ok: true, result: { sessions: [{ id: 'remote-1', status: 'idle' }] } });
  const ask = () => f.send({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' });
  const changes: Array<[string, () => void, () => void, string]> = [
    ['revoked', () => { f.state.revision = 'rev-2'; }, () => { f.state.revision = 'rev-1'; }, 'PERMISSION_DENIED'],
    ['owner boundary', () => { f.state.boundary = true; }, () => { f.state.boundary = false; }, 'PERMISSION_DENIED'],
    ['link closed', () => { remote.link.closeEpochs.set('device-2', 1); }, () => {}, 'REMOTE_UNAVAILABLE'],
    ['link replaced', () => { f.state.deviceLink = remoteDevices().port; }, () => { f.state.deviceLink = remote.port; }, 'REMOTE_UNAVAILABLE'],
  ];
  for (const [label, change, restore, expected] of changes) {
    remote.link.duringInvoke = change;
    const result = await ask();
    restore();
    assert.equal(remote.link.duringInvoke, undefined, label);
    assert.equal(result.ok, false, `${label}: ${JSON.stringify(result)}`);
    assert.equal((result as Extract<Result, { ok: false }>).error.code, expected, label);
  }
  assert.equal(remote.link.invokes.length, 0);

  let release!: () => void;
  remote.link.listGate = new Promise(resolve => { release = resolve; });
  const pending = ask();
  await new Promise(resolve => setImmediate(resolve));
  f.state.revision = 'rev-2';
  release();
  assert.equal(((await pending) as Extract<Result, { ok: false }>).error.code, 'PERMISSION_DENIED');
  f.state.revision = 'rev-1';
  remote.link.listGate = undefined;
  assert.equal(remote.link.invokes.length, 0);
  assert.deepEqual(await ask(), statuses([{ id: 'remote-1', status: 'idle' }]));
});

test('concurrent remote session-status requests share one in-flight device directory read', async t => {
  const f = await fixture(t);
  const remote = remoteDevices();
  f.state.deviceLink = remote.port;
  remote.link.devices = [{ deviceId: 'device-2', platform: 'darwin', online: true, controlEnabled: true, remoteControlEnabled: true }];
  remote.link.reply = () => ({ ok: true, result: { sessions: [{ id: 'remote-1', status: 'done' }] } });
  const ask = () => f.send({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' });
  const done = statuses([{ id: 'remote-1', status: 'done' }]);

  let release!: () => void;
  remote.link.listGate = new Promise(resolve => { release = resolve; });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const first = ask();
  const second = ask();
  await flush();
  assert.equal(remote.link.lists, 1);
  f.state.now = 299;
  const third = ask();
  await flush();
  assert.equal(remote.link.lists, 1);
  f.state.now = 300;
  const late = ask();
  await flush();
  assert.equal(remote.link.lists, 2);
  release();
  assert.deepEqual(await Promise.all([first, second, third, late]), [done, done, done, done]);
  remote.link.listGate = undefined;

  assert.deepEqual(await ask(), done);
  assert.equal(remote.link.lists, 3);
  remote.link.listError = new Error('[PRECONDITION_FAILED] Device directory is incomplete');
  assert.equal(await f.code({ kind: 'session-status', sessionIds: ['remote-1'], deviceId: 'device-2' }), 'REMOTE_UNAVAILABLE');
  remote.link.listError = undefined;
  assert.deepEqual(await ask(), done);
  assert.equal(remote.link.lists, 5);
});
