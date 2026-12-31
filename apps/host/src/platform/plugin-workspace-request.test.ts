import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { WebSocket } from 'ws';
import type { AutoReviewDecision } from '@cindy/maker-core';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { commitVolatileAppSession, LOCAL_DATA_OWNER_ID, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import type { GhostGrantConfirmDecision, GhostGrantConfirmPayload } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import type { PluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { createHostPluginPickDialog } from '../../../desktop/src/main/host-window-adapters/hostPluginPickDialogCore.js';
import { createHostPluginTaskFocus } from '../../../desktop/src/main/host-window-adapters/hostPluginTaskFocusCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openSession, setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { encodeCatalogModelPin } from '../../../desktop/src/shared/catalogModelPin.js';
import type { GhostPipeWorkspaceResult, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import {
  createHostPluginWorkspaceRequests,
  type HostPluginWorkspaceCall,
  type HostPluginWorkspaceExecution,
  type HostPluginWorkspacePlatform,
} from '../agent/wave4/pluginWorkspaceRequestsCore.js';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { applyHostNewMakerDraftPref, resetHostDraftPreferencesForTest } from '../agent/remote-draft-preferences.js';
import { createPlatformClientBridge } from './client-bridge.js';

const headers = { authorization: 'Bearer fixture', 'x-cindy-host-instance': 'fixture' };
const NOW = 50_000;

type Win = { name: string; main: boolean };
type Dialog = { window: string; title: string; message: string; settle(pick?: string | null): void };
type Confirm = { sessionId: string; payload: GhostGrantConfirmPayload; resolve(decision: GhostGrantConfirmDecision): void };

async function openTaskDatabase(cleanup: Pick<TestContext, 'after'>, root: string) {
  configureHostOwner({ userDataDir: root, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(root, 'app-data'));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(root, 'tasks.sqlite');
  const db = new Database(dbPath);
  cleanup.after(() => db.close());
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, LOCAL_DATA_OWNER_ID);
  cleanup.after(() => clearCurrentDbClient(client));
  setSessionOpeningModelAdmission(async body => {
    if (!body.agentKind || !body.model) throw new Error('尚未选择任务模型');
    return { ...body, providerId: body.providerId ?? 'routed-provider', effort: body.effort ?? '' };
  });
  return db;
}

async function fixture(t: TestContext, opts: { desktopSupportsWorkspace?: boolean; storedPrefs?: boolean; realDefaults?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-workspace-')));
  const cleanup = lifoCleanup(t);
  let database: Database.Database | undefined;
  cleanup.after(() => {
    assert.notEqual(database?.open, true, 'the task database is closed before its folder is removed, as Windows requires');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const db = database = await openTaskDatabase(cleanup, root);
  const target = path.join(root, 'project');
  const source = path.join(root, 'source');
  const outside = path.join(root, 'outside');
  for (const dir of [target, source, path.join(source, 'sub'), outside]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'file.txt'), 'not a folder\n');

  const owner = { dataOwnerId: 'account-a', ownerGeneration: 4 };
  const ghost = (name: string) => ({
    enabled: true, approval: { state: 'approved' }, manifest: { name, workspace: true },
  }) as unknown as InstalledGhost;
  const state = {
    hostOwner: owner as typeof owner | null,
    desktopOwner: { ownerId: 'account-a', ownerGeneration: 4 },
    held: false,
    holdGeneration: 1,
    now: NOW,
    ghosts: new Map<string, InstalledGhost>([['folder-tool', ghost('Folder Tool')], ['repo-tool', ghost('Repo Tool')]]),
    revisions: new Map<string, string>([['folder-tool', 'rev-1'], ['repo-tool', 'rev-1']]),
    configs: new Map<string, PluginTaskConfig>(),
    defaultExecution: { agentKind: 'pi', model: 'default-model', providerId: 'default-provider', effort: 'low', fastMode: false } as HostPluginWorkspaceExecution | undefined,
    onDefaultRead: null as null | (() => void),
    calls: new Map<string, { ghostId: string; sessionId: string | null; sessionInstanceId?: string }>(),
    authorizations: new Map<string, () => boolean>(),
    review: { verdict: 'ask' } as AutoReviewDecision,
    forgeReply: false,
    forgeFocus: false,
    beforePick: null as null | (() => void),
  };
  const main: Win = { name: 'main', main: true };
  const desktopDocs = new Map([['doc-main', { window: main, controller: new AbortController() }]]);
  const dialogs: Dialog[] = [];
  const focused: Array<{ window: string; sessionId: string }> = [];
  const platformRequests: Array<Record<string, unknown>> = [];
  const desktopWindows = {
    readOwner: () => state.desktopOwner,
    isBoundaryPending: () => false,
    findDocumentWindow: (id: string) => {
      const doc = desktopDocs.get(id);
      return doc ? { window: doc.window, signal: doc.controller.signal } : undefined;
    },
    isMainWindow: (win: Win) => win.main,
  };
  const desktopDialog = createHostPluginPickDialog<Win>({
    ...desktopWindows,
    dialogText: ({ lane }) => (lane === 'workspace'
      ? { title: 'Open workspace', message: 'Open a task for {{name}}' }
      : { title: 'Choose', message: 'Let {{name}} use a folder' }),
    showOpenDialog: (win, options) => new Promise(resolve => {
      dialogs.push({ window: win.name, title: options.title, message: options.message,
        settle: (pick = target) => resolve(pick === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [pick] }) });
    }),
  });
  const desktopFocus = createHostPluginTaskFocus<Win>({
    ...desktopWindows,
    openSession: (win, sessionId) => { focused.push({ window: win.name, sessionId }); },
  });
  const bridge = createPlatformClientBridge({ ownerId: 'account-a', assertCurrent() {} });
  const server = createHostServer({ instanceId: 'fixture', token: 'fixture', platformClient: () => bridge });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = new WebSocket('ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/control/platform/socket', { headers });
  const rpc = createHostPlatformRpc(socket, {
    assertCurrent() {},
    async execute(op: unknown, signal?: AbortSignal) {
      assert.ok(op && typeof op === 'object' && 'method' in op);
      if (op.method === 'identity') {
        return { pid: process.pid, id: 'desktop', protocol: 1, pluginPickDialog: true,
          ...(opts.desktopSupportsWorkspace === false ? {} : { pluginWorkspace: true }) };
      }
      if (op.method === 'ready') return true;
      platformRequests.push(op as Record<string, unknown>);
      const handler = op.method === 'plugin.focusTask' ? desktopFocus : desktopDialog;
      assert.ok(op.method === 'plugin.focusTask' || op.method === 'plugin.pickDialog');
      const reply = await handler(op, { ...state.desktopOwner }, signal ?? new AbortController().signal);
      const forge = op.method === 'plugin.focusTask' ? state.forgeFocus : state.forgeReply;
      return forge ? { ...reply, nonce: '00000000-0000-0000-0000-000000000000' } : reply;
    },
  });
  cleanup.after(() => { rpc.close(); bridge.close(); server.close(); });
  await bridge.call({ method: 'ready' });

  const registrationControl = new AbortController();
  const registration = { connection: Symbol('connection'), document: 'doc-main', owner, signal: registrationControl.signal };
  const created: Array<{ sessionId: string; workdir?: string }> = [];
  const warnings: string[] = [];
  const confirms: Confirm[] = [];
  const reviews: Array<{ sessionId: string; instanceId: string; tool: string }> = [];
  const platform: HostPluginWorkspacePlatform = {
    canOpenPluginWorkspace: () => bridge.canOpenPluginWorkspace(),
    requestPluginPickDialog: (request, signal) => {
      state.beforePick?.();
      return bridge.requestPluginPickDialog(request, signal);
    },
    focusPluginTask: (request, signal) => bridge.focusPluginTask(request, signal),
  };
  const requests = createHostPluginWorkspaceRequests({
    selectMainDocument: () => (!registrationControl.signal.aborted ? { id: 1, registration, send: () => true } : null),
    readOwnerStamp: () => state.hostOwner,
    platform: () => platform,
    admission: {
      readOwnerStamp: () => state.hostOwner ?? { dataOwnerId: '', ownerGeneration: 0 },
      isOwnerBoundaryPending: () => false,
      assertWritable() { if (state.held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP: hold'); },
      profileHoldGeneration: () => state.holdGeneration,
    },
    sessionCreated: (sessionId, workdir) => { created.push({ sessionId, ...(workdir ? { workdir } : {}) }); },
    ...(opts.storedPrefs ? {} : { readTaskConfig: (id: string) => structuredClone(state.configs.get(id) ?? {}) }),
    ...(opts.realDefaults ? {} : { readDefaultExecution: async () => {
      state.onDefaultRead?.();
      return state.defaultExecution;
    } }),
    now: () => state.now,
    log: { info() {}, warn(message) { warnings.push(message); } },
  });
  cleanup.after(() => requests.close());

  const callFor = (id: string): HostPluginWorkspaceCall => ({
    signal: new AbortController().signal,
    isLive: () => true,
    getGhost: pluginId => state.ghosts.get(pluginId) ?? null,
    getMutationTarget: pluginId => state.revisions.get(pluginId) ?? null,
    callInfo: callId => state.calls.get(callId) ?? null,
    captureSessionAuthorization: sessionId => state.authorizations.get(sessionId) ?? null,
    reviewPermissionAction: async (sessionId, instanceId, action) => {
      reviews.push({ sessionId, instanceId, tool: JSON.parse((action as { description: string }).description).toolName });
      return state.review;
    },
    requestConfirmation: (sessionId, payload) => new Promise(resolve => { confirms.push({ sessionId, payload, resolve }); }),
  });
  const send = (id: string, payload: Record<string, unknown>) => {
    state.now += 5_000;
    return requests.handleWorkspaceRequest(id, { type: 'workspace-request', kind: 'ensure-session', ...payload }, callFor(id));
  };
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(check());
  };
  const opened = async (count: number) => {
    await until(() => dialogs.length >= count);
    return dialogs[count - 1]!;
  };
  const settled = async (promise: Promise<unknown>) => {
    let done = false;
    void promise.finally(() => { done = true; });
    for (let i = 0; i < 200 && !done; i++) await new Promise(resolve => setImmediate(resolve));
    return done;
  };
  const rows = () => db.prepare(`SELECT id, working_dir AS workingDir, source, title, permission_mode AS permissionMode,
    agent_kind AS agentKind, model, provider_id AS providerId, effort FROM sessions ORDER BY created_at, id`).all() as Array<Record<string, unknown>>;
  const sessionTuning = (id: string) => db.prepare(`SELECT effort, fast_mode AS fastMode FROM sessions WHERE id = ?`).get(id) as
    { effort: string | null; fastMode: number } | undefined;
  const sourceTask = async (id: string, body: Record<string, unknown> = {}) => {
    await openSession({ id, deferGitInit: true, body: { agentKind: 'codex', model: 'source-model', providerId: 'source-provider',
      effort: 'high', workingDir: source, workspaceKind: 'project', title: 'Source', ...body } as never });
    state.authorizations.set(id, () => true);
  };
  const stored = (dir: string) => normalizeWorkingDirForStorage(dir);
  return {
    stored, root, target, source, outside, owner, state, main, desktopDocs, dialogs, focused, platformRequests, registrationControl,
    created, warnings, confirms, reviews, requests, send, until, opened, settled, rows, sessionTuning, sourceTask, callFor,
  };
}

test('a plugin opens a workspace task for a folder the user picks in the original main window and finds it again', async t => {
  const f = await fixture(t);
  f.state.configs.set('folder-tool', { permissionMode: 'everything' as never });
  const pending = f.send('folder-tool', { mode: 'pick', title: 'Open repo', focus: true });
  const dialog = await f.opened(1);
  assert.deepEqual({ window: dialog.window, title: dialog.title, message: dialog.message },
    { window: 'main', title: 'Open workspace', message: 'Open a task for Folder Tool\nOpen repo' });
  assert.deepEqual({ ...f.platformRequests[0], nonce: undefined }, {
    method: 'plugin.pickDialog', nonce: undefined, documentId: 'doc-main', ownerId: 'account-a', ownerGeneration: 4,
    ghostName: 'Folder Tool', purpose: 'Open repo', fileAccess: false, lane: 'workspace',
  });
  dialog.settle();
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.deepEqual({ created: result.created, name: result.name }, { created: true, name: 'project' });
  assert.deepEqual(f.rows(), [{ id: result.sessionId, workingDir: f.stored(f.target), source: 'plugin', title: 'Open repo',
    permissionMode: 'ask', agentKind: 'pi', model: 'default-model', providerId: 'default-provider', effort: 'low' }],
  'an unknown saved permission falls back to ask and the Host default model is used');
  assert.deepEqual(f.created, [{ sessionId: result.sessionId, workdir: f.stored(f.target) }]);
  await f.until(() => f.focused.length === 1);
  assert.deepEqual(f.focused, [{ window: 'main', sessionId: result.sessionId }]);

  f.state.forgeFocus = true;
  const again = f.send('folder-tool', { mode: 'pick', focus: true });
  (await f.opened(2)).settle();
  assert.deepEqual(await again, { ok: true, sessionId: result.sessionId, created: false, name: 'project' });
  await f.until(() => f.warnings.includes('plugin workspace focus failed'));
  assert.equal(f.focused.length, 2, 'the Desktop focused the task, but the forged reply is only logged');
  assert.equal(f.rows().length, 1, 'the same folder reuses the task');
  assert.equal(f.created.length, 1);
});

test('dir mode trusts the source task folder, asks for anything outside it, and keeps the source task model', async t => {
  const f = await fixture(t);
  await f.sourceTask('source-1');
  f.state.calls.set('call-1', { ghostId: 'folder-tool', sessionId: 'source-1', sessionInstanceId: 'inst-1' });
  f.state.configs.set('folder-tool', { permissionMode: 'plan' });
  const inside = await f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub'), callId: 'call-1', title: 'Sub' });
  assert.equal(inside.ok, true, JSON.stringify(inside));
  assert.deepEqual(f.confirms.length + f.reviews.length, 0, 'a folder inside the source task needs no card or review');
  const insideRow = f.rows().find(row => row.workingDir === f.stored(path.join(f.source, 'sub')));
  assert.deepEqual(insideRow && { ...insideRow, id: undefined }, { id: undefined, workingDir: f.stored(path.join(f.source, 'sub')), source: 'plugin',
    title: 'Sub', permissionMode: 'plan', agentKind: 'codex', model: 'source-model', providerId: 'source-provider', effort: 'high' });
  const respelled = await f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub') + path.sep, callId: 'call-1', title: 'Sub' });
  assert.deepEqual(respelled.ok && [respelled.sessionId, respelled.created], [inside.ok && inside.sessionId, false],
    'another spelling of the same folder is trusted and reuses its task');
  assert.deepEqual(f.confirms.length + f.reviews.length, 0);

  const asked = f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-1' });
  await f.until(() => f.confirms.length === 1);
  assert.deepEqual(f.reviews, [{ sessionId: 'source-1', instanceId: 'inst-1', tool: 'plugin_workspace' }]);
  assert.deepEqual({ sessionId: f.confirms[0]!.sessionId, payload: f.confirms[0]!.payload }, { sessionId: 'source-1', payload: {
    ghostId: 'folder-tool', ghostName: 'Folder Tool', lane: 'workspace',
    items: [{ name: 'outside', absPath: f.outside, size: 0, isDirectory: true }] } });
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-1' }),
    { ok: false, errorCode: 'BUSY', message: '已有一个选择窗口或确认卡在等用户操作' });
  f.confirms[0]!.resolve({ confirmed: false, reason: 'cancelled' });
  assert.deepEqual(await asked, { ok: false, errorCode: 'CANCELLED',
    message: '用户拒绝了本次工作区会话请求,不要重试;如确有需要请先与用户沟通' });

  f.state.review = { verdict: 'block', reason: 'Not this folder' };
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-1' }),
    { ok: false, errorCode: 'CANCELLED', message: 'Not this folder' });
  f.state.review = { verdict: 'allow' };
  f.state.configs.set('folder-tool', { agentKind: 'cc', model: 'saved-model', providerId: 'saved-provider', permissionMode: 'plan' });
  const allowed = await f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-1' });
  assert.equal(allowed.ok, true);
  assert.equal(f.confirms.length, 1, 'an automatic allow skips the card');
  const savedRow = f.rows().find(row => row.workingDir === f.stored(f.outside));
  assert.deepEqual(savedRow && [savedRow.agentKind, savedRow.model, savedRow.providerId, savedRow.permissionMode],
    ['cc', 'saved-model', 'saved-provider', 'plan'], 'a fully saved plugin route wins over the source task');

  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: path.join(f.root, 'missing'), callId: 'call-1' }),
    { ok: false, errorCode: 'DIR_NOT_FOUND', message: '目录不存在(只支持本机已存在的目录)' });
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: path.join(f.root, 'file.txt'), callId: 'call-1' }),
    { ok: false, errorCode: 'NOT_DIRECTORY', message: '该路径不是目录' });
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-unknown' }),
    { ok: false, errorCode: 'PERMISSION_DENIED', message: 'callId 无效或不属于这个插件(只能在处理 ghost_call 期间使用)' });
  f.state.calls.set('call-other', { ghostId: 'repo-tool', sessionId: 'source-1', sessionInstanceId: 'inst-1' });
  assert.equal((await f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-other' })).ok, false,
    'a call that belongs to another plugin is refused');

  const link = path.join(f.source, 'link-out');
  fs.symlinkSync(f.outside, link, 'junction');
  const reviewsBefore = f.reviews.length;
  f.state.review = { verdict: 'block', reason: 'Not this folder' };
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: link, callId: 'call-1' }),
    { ok: false, errorCode: 'CANCELLED', message: 'Not this folder' },
    'a link inside the source task that leads outside it is judged by its real path and goes through review');
  assert.equal(f.reviews.length, reviewsBefore + 1);

  f.state.authorizations.delete('source-1');
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub'), callId: 'call-1' }),
    { ok: false, errorCode: 'PERMISSION_DENIED', message: 'The originating task cannot authorize this workspace operation.' },
    'a source task in plan mode or without a live instance cannot authorize');

  await f.sourceTask('remote-1', { remoteHostId: 'ssh-1' });
  f.state.calls.set('call-remote', { ghostId: 'folder-tool', sessionId: 'remote-1', sessionInstanceId: 'inst-2' });
  const remote = await f.send('folder-tool', { mode: 'dir', dir: f.target, callId: 'call-remote' });
  assert.equal(remote.ok === false && remote.errorCode, 'INVALID_REQUEST');
  assert.equal(f.rows().filter(row => row.source === 'plugin').length, 2);
});

test('a Host without the window bridge refuses pick and focus before any dialog but still serves dir mode', async t => {
  const f = await fixture(t, { desktopSupportsWorkspace: false });
  await f.sourceTask('source-1');
  f.state.calls.set('call-1', { ghostId: 'folder-tool', sessionId: 'source-1', sessionInstanceId: 'inst-1' });
  const unavailable = { ok: false, errorCode: 'HOST_NOT_READY', message: 'The original Cindy window is unavailable' };
  assert.equal(f.requests.available(), false);
  assert.deepEqual(await f.send('folder-tool', { mode: 'pick' }), unavailable);
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub'), callId: 'call-1', focus: true }), unavailable);
  assert.deepEqual(await f.send('folder-tool', { mode: 'pick', mobilePageId: 'page-1' }),
    { ok: false, errorCode: 'HOST_NOT_READY', message: 'This Host cannot open a workspace from a phone plugin page' });
  f.state.configs.set('folder-tool', { agentDeviceId: 'device-2', model: 'remote-model' });
  assert.deepEqual(await f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub'), callId: 'call-1' }),
    { ok: false, errorCode: 'HOST_NOT_READY', message: 'This plugin saves a task route that only the original Cindy app can run' });
  const folderTool = f.state.ghosts.get('folder-tool')!;
  f.state.ghosts.set('folder-tool', { ...folderTool, manifest: { ...folderTool.manifest, showTaskPreferences: false } } as InstalledGhost);
  f.state.configs.set('folder-tool', { agentDeviceId: 'device-2', model: 'remote-model', permissionMode: 'bypassPermissions' });
  const plain = await f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub'), callId: 'call-1' });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const hidden = f.rows().find(row => plain.ok && row.id === plain.sessionId);
  assert.deepEqual(hidden && [hidden.permissionMode, hidden.agentKind, hidden.model], ['ask', 'codex', 'source-model'],
    'a plugin that hides task preferences ignores the stored route and permission like the original app');
  f.state.ghosts.set('folder-tool', folderTool);
  f.state.configs.delete('folder-tool');
  assert.deepEqual(f.platformRequests, [], 'nothing reached the Desktop');

  const ghost = f.state.ghosts.get('repo-tool')!;
  f.state.ghosts.set('repo-tool', { ...ghost, manifest: { ...ghost.manifest, workspace: undefined } } as InstalledGhost);
  assert.deepEqual(await f.send('repo-tool', { mode: 'pick' }),
    { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未申请工作区会话权限(workspace),或当前未启用' });
});

test('disable, reinstall, account switch, hold, window loss or a late reply during the dialog create nothing', async t => {
  const f = await fixture(t);
  const cancelled: GhostPipeWorkspaceResult = { ok: false, errorCode: 'CANCELLED', message: '插件或发起任务已变化，请重新发起工作区请求' };
  const interrupt = async (index: number, change: () => void, restore: () => void, expected?: GhostPipeWorkspaceResult) => {
    const pending = f.send('folder-tool', { mode: 'pick' });
    const dialog = await f.opened(index);
    change();
    dialog.settle();
    const result = await pending;
    restore();
    if (expected) assert.deepEqual(result, expected);
    else assert.equal(result.ok, false);
  };
  const ghost = f.state.ghosts.get('folder-tool')!;
  await interrupt(1, () => f.state.ghosts.set('folder-tool', { ...ghost, enabled: false } as InstalledGhost),
    () => f.state.ghosts.set('folder-tool', ghost), cancelled);
  await interrupt(2, () => f.state.revisions.set('folder-tool', 'rev-2'), () => f.state.revisions.set('folder-tool', 'rev-1'), cancelled);
  await interrupt(3, () => { f.state.held = true; }, () => { f.state.held = false; }, cancelled);
  await interrupt(4, () => { f.state.holdGeneration++; }, () => {}, cancelled);
  await interrupt(5, () => { f.state.hostOwner = { dataOwnerId: 'account-b', ownerGeneration: 5 }; },
    () => { f.state.hostOwner = f.owner; }, cancelled);
  await interrupt(6, () => { f.state.desktopOwner = { ownerId: 'account-a', ownerGeneration: 5 }; },
    () => { f.state.desktopOwner = { ownerId: 'account-a', ownerGeneration: 4 }; });
  await interrupt(7, () => { f.main.main = false; }, () => { f.main.main = true; });
  await interrupt(8, () => { f.state.forgeReply = true; }, () => { f.state.forgeReply = false; }, cancelled);
  assert.ok(f.warnings.includes('plugin workspace pick reply rejected'),
    'a forged Desktop folder reply is refused as a stale reply instead of an internal error');

  const recovered = f.send('folder-tool', { mode: 'pick', title: 'Recovered' });
  (await f.opened(9)).settle(f.outside);
  const back = await recovered;
  assert.equal(back.ok && back.created, true, 'once the hold, handover and account switch are undone the next request opens the task');

  const disabling = f.send('folder-tool', { mode: 'pick' });
  const lateDialog = await f.opened(10);
  f.requests.invalidatePlugin('folder-tool');
  assert.equal(await f.settled(disabling), true, 'stopping the plugin ends the request without waiting for the user');
  assert.deepEqual(await disabling, cancelled);
  assert.equal((await f.send('folder-tool', { mode: 'pick' })).ok, false, 'the Desktop refuses a second dialog while one is open');
  assert.equal(f.dialogs.length, 10);
  lateDialog.settle();
  await f.until(() => f.dialogs.length === 10);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));

  f.state.onDefaultRead = () => { f.state.configs.set('folder-tool', { permissionMode: 'plan' }); };
  const reconfigured = f.send('folder-tool', { mode: 'pick' });
  (await f.opened(11)).settle();
  assert.deepEqual(await reconfigured, cancelled, 'a plugin setting change while the task is prepared creates nothing');
  f.state.onDefaultRead = null;

  const closing = f.send('folder-tool', { mode: 'pick' });
  const closingDialog = await f.opened(12);
  f.registrationControl.abort();
  assert.equal(await f.settled(closing), true, 'closing the original window fails the request without waiting for the user');
  assert.deepEqual(await closing, cancelled);
  closingDialog.settle();
  assert.equal(f.requests.available(), false);

  assert.deepEqual(f.rows().map(row => [row.title, row.workingDir]), [['Recovered', f.stored(f.outside)]],
    'no task was created for any interrupted request');
  assert.deepEqual(f.created, [{ sessionId: back.ok ? back.sessionId : '', workdir: f.stored(f.outside) }]);
});

test('a window that closes in the same tick the folder dialog is requested ends the request without an unhandled rejection', async t => {
  const f = await fixture(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  f.state.beforePick = () => { f.registrationControl.abort(); };
  const result = await f.send('folder-tool', { mode: 'pick' });
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(result, { ok: false, errorCode: 'CANCELLED', message: '插件或发起任务已变化，请重新发起工作区请求' });
  assert.deepEqual(unhandled, [], 'the abandoned dialog call is not left as an unhandled rejection in the Host process');
  assert.deepEqual(f.platformRequests, [], 'nothing reached the Desktop');
  assert.deepEqual(f.rows(), []);
});

test('a plugin model pin still in the legacy preference file picks the workspace task model without rewriting either file', async t => {
  const f = await fixture(t, { storedPrefs: true });
  const legacyFile = ownerScopedUserDataPath('ghost-cindy-prefs.json');
  const errandFile = ownerScopedUserDataPath('ghost-errand-prefs.json');
  const pin = encodeCatalogModelPin({ providerId: 'xd', agentKind: 'codex', model: 'legacy-model' });
  const legacy = JSON.stringify({ inflightLimits: {}, overrides: { 'folder-tool': { 'text.oneshot': pin } } });
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, legacy);
  const pending = f.send('folder-tool', { mode: 'pick', title: 'Pinned' });
  (await f.opened(1)).settle();
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(f.rows().map(row => [row.title, row.agentKind, row.providerId, row.model]),
    [['Pinned', 'codex', 'xd', 'legacy-model']], 'the legacy pin picks the model, as the original app does after migrating it');
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacy, 'the Host does not migrate or clear the legacy pin');
  assert.equal(fs.existsSync(errandFile), false, 'the Host does not write the plugin task preferences');
});

test('a dir request waiting on its confirm card survives the original window closing and skips the focus', async t => {
  const f = await fixture(t);
  await f.sourceTask('source-1');
  f.state.calls.set('call-1', { ghostId: 'folder-tool', sessionId: 'source-1', sessionInstanceId: 'inst-1' });
  f.state.authorizations.set('source-1', () => true);
  const pending = f.send('folder-tool', { mode: 'dir', dir: f.outside, callId: 'call-1', focus: true, title: 'Outside' });
  await f.until(() => f.confirms.length === 1);
  f.registrationControl.abort();
  assert.equal(f.requests.available(), false);
  f.confirms[0]!.resolve({ confirmed: true });
  const result = await pending;
  assert.equal(result.ok && result.created, true, JSON.stringify(result));
  assert.deepEqual(f.created.map(entry => entry.workdir), [f.stored(f.outside)], 'the approval the user gave still opens the task');
  assert.ok(f.warnings.includes('plugin workspace focus skipped'));
  assert.deepEqual(f.focused, [], 'nothing is focused once the original window is gone');
  assert.equal(f.platformRequests.filter(op => op.method === 'plugin.focusTask').length, 0);
});

test('concurrent requests keep their own plugin and task, one consent waits at a time, and one folder ends in one task', async t => {
  const f = await fixture(t);
  await f.sourceTask('source-1');
  f.state.calls.set('call-repo', { ghostId: 'repo-tool', sessionId: 'source-1', sessionInstanceId: 'inst-1' });
  f.state.calls.set('call-folder', { ghostId: 'folder-tool', sessionId: 'source-1', sessionInstanceId: 'inst-1' });
  f.state.configs.set('folder-tool', { permissionMode: 'plan' });
  f.state.configs.set('repo-tool', { permissionMode: 'acceptEdits' });
  f.state.defaultExecution = undefined;
  const top = path.join(f.source, 'top');
  fs.mkdirSync(top);

  const pair = await Promise.all([
    f.send('folder-tool', { mode: 'dir', dir: path.join(f.source, 'sub'), callId: 'call-folder', title: 'Sub' }),
    f.send('repo-tool', { mode: 'dir', dir: top, callId: 'call-repo', title: 'Root' }),
  ]);
  assert.ok(pair.every(result => result.ok && result.created), JSON.stringify(pair));
  const byTitle = () => Object.fromEntries(f.rows().filter(row => row.source === 'plugin').map(row => [row.title, row]));
  assert.deepEqual([byTitle().Sub?.permissionMode, byTitle().Sub?.workingDir], ['plan', f.stored(path.join(f.source, 'sub'))]);
  assert.deepEqual([byTitle().Root?.permissionMode, byTitle().Root?.workingDir], ['acceptEdits', f.stored(top)],
    'each concurrent request keeps its own plugin settings');
  assert.deepEqual(f.created.map(entry => entry.workdir).sort(), [f.stored(top), f.stored(path.join(f.source, 'sub'))].sort());

  f.state.defaultExecution = { agentKind: 'pi', model: 'default-model', providerId: 'default-provider', effort: 'low', fastMode: false };
  const picking = f.send('folder-tool', { mode: 'pick', title: 'Picked' });
  const dialog = await f.opened(1);
  const busy = { ok: false, errorCode: 'BUSY', message: '已有一个选择窗口或确认卡在等用户操作' };
  assert.deepEqual(await f.send('repo-tool', { mode: 'pick' }), busy);
  assert.deepEqual(await f.send('repo-tool', { mode: 'dir', dir: f.source, callId: 'call-repo' }), busy,
    'like the Desktop, one dialog or card waits for the user at a time');
  dialog.settle();
  assert.equal((await picking).ok, true);
  assert.deepEqual([byTitle().Picked?.permissionMode, byTitle().Picked?.agentKind], ['plan', 'pi']);
  assert.deepEqual(await f.requests.handleWorkspaceRequest('repo-tool',
    { type: 'workspace-request', kind: 'ensure-session', mode: 'dir', dir: f.source, callId: 'call-repo' }, f.callFor('repo-tool')),
  { ok: false, errorCode: 'RATE_LIMITED', message: '工作区会话请求太频繁,稍后再试' });

  const deep = path.join(f.source, 'deep');
  fs.mkdirSync(deep);
  const same = await Promise.all([
    f.send('repo-tool', { mode: 'dir', dir: deep, callId: 'call-repo' }),
    f.send('folder-tool', { mode: 'dir', dir: deep, callId: 'call-folder' }),
  ]);
  assert.ok(same.every(result => result.ok), JSON.stringify(same));
  const ids = new Set(same.map(result => (result.ok ? result.sessionId : '')));
  assert.equal(ids.size, 1, 'two requests for one folder end in one task');
  assert.deepEqual(same.map(result => result.ok && result.created).sort(), [false, true]);
  assert.equal(f.rows().filter(row => row.workingDir === f.stored(deep)).length, 1);
});

test('a workspace draft keeps the Host default route effort and fast mode after tuning-only draft writes', async t => {
  const f = await fixture(t, { storedPrefs: true, realDefaults: true });
  await resetHostDraftPreferencesForTest();
  try {
    await applyHostNewMakerDraftPref({
      agent: 'claude-code', providerId: 'prov-provider', modelId: 'prov-model',
      effort: 'low', fast: false, active: true, markModelChoice: true, selectDraftAgent: true, modelGroup: null,
    });
    await applyHostNewMakerDraftPref({
      agent: 'claude-code', providerId: 'prov-provider', modelId: 'prov-model',
      effort: 'high', active: true, markModelChoice: false,
    });
    await applyHostNewMakerDraftPref({
      agent: 'claude-code', providerId: 'prov-provider', modelId: 'prov-model',
      effort: 'high', fast: true, active: true, markModelChoice: false,
    });
    const pending = f.send('folder-tool', { mode: 'pick', title: 'Tuned' });
    (await f.opened(1)).settle();
    const result = await pending;
    assert.equal(result.ok && result.created, true, JSON.stringify(result));
    assert.deepEqual(f.sessionTuning(result.ok ? result.sessionId : ''),
      { effort: 'high', fastMode: 1 }, 'the new task uses the latest effort and fast mode of the chosen Host default');
  } finally {
    await resetHostDraftPreferencesForTest();
  }
});
