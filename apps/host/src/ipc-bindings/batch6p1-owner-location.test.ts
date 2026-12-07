/*
 * 测试价值：用生产 Host HTTP 和临时 SQLite、profile 验证目录读取没有副作用。
 * 最小失败输入是被更换的软链接、跨账号路径和读取中切号。tier: 无窗口联调。
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createProjectFromTask } from '../../../desktop/src/main/createProjectFromTask.js';
import { runOwnerLocationPicker } from '../../../desktop/src/main/owner-location-picker.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { isManagedDialogueWorkspacePath } from '../../../desktop/src/main/localDb/dialogueWorkdirSelfHeal.js';
import { isManagedDialogueWorkspace } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { dialogueConversationFallbackDir } from '../../../desktop/src/main/maker-ipc/workingDirectoryRecovery.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { holdError } from '../agent/profile-hold.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { ownerLocationIpcBindings } from './owner-location-reads.js';

const OWNER = 'owner-locations-a';
const OTHER = 'owner-locations-b';
const PROJECTS = 'projects-root:get';
const BUDDY = 'buddy-workspace:get';
const DIALOGUE = 'dialogue-workspace:get';
const PREPARE = 'create-project-from-task:prepare';
const PROFILE = 'profile:get-state';
const EXPORT = 'task-export-directory:get';

async function fixture(context: TestContext, { linkedHome = false, linkedProfile = false } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-owner-location-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const profileDir = path.join(linkedProfile ? homeDir : root, 'profile');
  const appDataDir = path.join(root, 'app-data');
  const ownerRoot = ownerScopedPath(profileDir, OWNER);
  const otherRoot = ownerScopedPath(profileDir, OTHER);
  const mkdir = (directory: string) => { fs.mkdirSync(directory, { recursive: true }); return directory; };
  if (linkedHome) fs.symlinkSync(mkdir(path.join(root, 'home-storage')), homeDir, 'junction');
  else mkdir(homeDir);
  if (linkedProfile) fs.symlinkSync(mkdir(path.join(root, 'profile-storage')), profileDir, 'junction');
  mkdir(ownerRoot);
  mkdir(otherRoot);
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE recent_workdirs(path TEXT, last_used_at INTEGER); ' +
    'CREATE TABLE sessions(id TEXT, title TEXT, working_dir TEXT, workspace_kind TEXT, remote_host_id TEXT)');
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  const selectOwner = (ownerId: string) => {
    configureHostOwner({ userDataDir: profileDir, ownerId });
    setCurrentDbClient(client, ownerId);
  };
  selectOwner(OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
  });
  let userId = OWNER;
  let holdGeneration = 0;
  let held = true;
  const assertWritable = () => { if (held) throw holdError('Desktop is using the profile'); };
  const locations = { profileDir, homeDir, appDataDir, getAccountUser: () => ({ id: userId, name: 'Fixture', avatar: null }) };
  const admission = {
    assertWritable, profileHoldGeneration: () => holdGeneration,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
  };
  const contextPorts = testAssemblyContext({
    profileDir, assertWritable, ownerLocationResets: () => ({ ...locations, ...admission }),
  });
  const entries = [...HOST_IPC_FAMILIES['owner-location-reads'], ...HOST_IPC_FAMILIES['owner-location-resets']];
  const instanceId = 'owner-location-fixture';
  const token = 'synthetic-token';
  const outcomes: string[] = [];
  const ipcRoute = createHostIpcRoute({
    instanceId,
    entries,
    bindings: {
      ...ownerLocationIpcBindings({ ownerLocations: locations }),
      ...assembleHostFamilies(HOST_FAMILY_ASSEMBLY, contextPorts)['owner-location-resets'],
    },
    captureReplyScope: createHostReplyScopes(contextPorts),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable,
    log: event => outcomes.push(event.outcome),
  });
  let beforeReply: (() => Promise<void>) | undefined;
  const server = createHostServer({ instanceId, token, probe: () => ({}),
    ipcRoute: { ...ipcRoute, async handle(request: Parameters<typeof ipcRoute.handle>[0]) {
      const result = await ipcRoute.handle(request);
      if (request.channel.endsWith(':reset')) await beforeReply?.();
      return result;
    } },
    isOwnerReady: () => true, events: createEventHub(), webAuth: createWebAuth(),
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const replies: Array<{ pathname: string; status: number; body: any }> = [];
  const proxy = createHostIpcProxy({
    baseUrl, token, instanceId,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState() {},
    async fetch(input, init) {
      const response = await fetch(input, init);
      const pathname = new URL(response.url).pathname;
      if (entries.some(entry => hostIpcPath(entry.channel) === pathname)) {
        replies.push({ pathname, status: response.status, body: await response.clone().json() });
      }
      return response;
    },
  });
  async function invoke(channel: string, ...args: unknown[]) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry);
    const offset = replies.length;
    const outcome = await proxy.invoke(entry, args).then(value => ({ value }), (proxyError: Error) => ({ proxyError }));
    const reply = replies.slice(offset).find(item => item.pathname === hostIpcPath(channel));
    assert.ok(reply, 'The production proxy did not reach the Host for ' + channel);
    const { status, body } = reply;
    if ('proxyError' in outcome) {
      assert.equal(status >= 400, true, outcome.proxyError.message);
      return { status, body, proxyError: outcome.proxyError };
    }
    assert.equal(status, 200);
    assert.deepEqual(outcome.value, body.result);
    return { status, body };
  }
  async function pick(channel: string, directory: string | null, args: unknown[] = []) {
    return runOwnerLocationPicker(channel, args, {
      check() {},
      pick: async () => directory,
      invoke: (entry, forwarded) => invoke(entry.channel, ...forwarded),
    });
  }
  const fingerprint = () => fs.readdirSync(root, { recursive: true }).map(String).sort().map(name => {
    const abs = path.join(root, name);
    const info = fs.lstatSync(abs);
    return [name, info.isSymbolicLink() ? fs.readlinkSync(abs) : info.isFile() ? fs.readFileSync(abs) : null];
  });
  const put = (file: string, value: unknown) => fs.writeFileSync(path.join(ownerRoot, file), JSON.stringify(value));
  return { root, profileDir, homeDir, appDataDir, ownerRoot, otherRoot, sqlite, mkdir, put, invoke, pick, fingerprint, selectOwner, outcomes,
    release() { held = false; },
    hold() { held = true; holdGeneration++; },
    changeOwnerStamp(id: string) { configureHostOwner({ userDataDir: profileDir, ownerId: id }); },
    replaceDatabase() { setCurrentDbClient(client, getActiveDataOwnerPushStamp().dataOwnerId!); },
    pauseReply() {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeReply = () => { entered.resolve(); return release.promise; };
      t.after(() => release.resolve());
      return { entered: entered.promise, release: release.resolve };
    },
    setUser: (id: string) => { userId = id; }, changes: () => sqlite.prepare('SELECT total_changes()').pluck().get() };
}

test('held reads use owner directory choices, visible project history and the current profile with zero writes', async t => {
  const f = await fixture(t);
  const ownerKey = path.basename(f.ownerRoot);
  const buddy = f.mkdir(path.join(f.root, 'picked', 'buddy-workspaces', ownerKey));
  const dialogue = f.mkdir(path.join(f.root, 'picked', 'dialogues', ownerKey));
  const oldDialogue = f.mkdir(path.join(f.root, 'old-location', 'dialogues', ownerKey));
  const workingDir = f.mkdir(path.join(oldDialogue, '2026-12-06', 'test-task'));
  const projects = f.mkdir(path.join(f.root, 'projects'));
  const hidden = f.mkdir(path.join(f.root, 'hidden'));
  const exports = f.mkdir(path.join(f.root, 'exports'));
  const exportAlias = path.join(f.root, 'export-link');
  fs.symlinkSync(exports, exportAlias, 'junction');
  f.put('task-export-settings.json', { directory: exportAlias, realPath: exports });
  f.put('buddy-workspace-settings.json', { directory: buddy });
  f.put('dialogue-workspace-settings.json', { directory: dialogue, previousDirectories: [oldDialogue] });
  const addProject = f.sqlite.prepare('INSERT INTO recent_workdirs VALUES (?, ?)');
  for (const dir of [hidden, projects]) {
    for (const name of ['alpha', 'beta']) addProject.run(f.mkdir(path.join(dir, name)), dir === hidden ? 2 : 1);
  }
  f.put('sidebar-settings.json', { hiddenProjectKeys: ['local:' + path.join(hidden, 'alpha')] });
  f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('test-task', 'Fixture/Project', workingDir, 'dialogue', null);
  const before = f.fingerprint();
  const changes = f.changes();
  const root = { path: projects, source: 'inferred', exists: true };
  for (const [channel, args, result] of [
    [PROJECTS, [], root],
    [BUDDY, [], { directory: buddy, isCustomized: true }],
    [DIALOGUE, [], { directory: dialogue, isCustomized: true }],
    [PREPARE, ['test-task'], { suggestedName: 'Fixture Project', root, movesFiles: true }],
    [PROFILE, [], { name: 'Fixture', avatarUrl: null }],
    [EXPORT, [], { path: exportAlias, exists: true, unreadable: false }],
  ] as const) {
    assert.deepEqual(await f.invoke(channel, ...args), { status: 200, body: { ok: true, result } }, channel);
  }
  assert.deepEqual(f.fingerprint(), before);
  assert.equal(f.changes(), changes);
  assert.equal(f.outcomes.includes('result_mismatch'), false);
});

test('missing locations are projected without creation and a malformed export setting remains intact', async t => {
  const f = await fixture(t);
  const before = f.fingerprint();
  assert.deepEqual((await f.invoke(PROJECTS)).body.result,
    { path: path.join(f.homeDir, 'Projects'), source: 'default', exists: false });
  assert.deepEqual((await f.invoke(DIALOGUE)).body.result,
    { directory: path.join(f.ownerRoot, 'dialogues'), isCustomized: false });
  assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: null, exists: false, unreadable: false });
  assert.deepEqual(f.fingerprint(), before);
  const file = path.join(f.ownerRoot, 'task-export-settings.json');
  fs.writeFileSync(file, '{ damaged');
  assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: null, exists: false, unreadable: true });
  assert.equal(fs.readFileSync(file, 'utf8'), '{ damaged');
});

test('project inference counts an existing registered directory alias under its logical parent', async t => {
  const f = await fixture(t);
  const parent = f.mkdir(path.join(f.root, 'projects'));
  const direct = f.mkdir(path.join(parent, 'direct'));
  const alias = path.join(parent, 'alias');
  fs.symlinkSync(f.mkdir(path.join(f.root, 'linked-project')), alias, 'junction');
  const register = f.sqlite.prepare('INSERT INTO recent_workdirs VALUES (?, ?)');
  register.run(direct, 2);
  register.run(alias, 1);
  f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('test-task', 'Fixture', null, 'dialogue', null);
  const before = f.fingerprint();
  const changes = f.changes();
  const root = { path: parent, source: 'inferred', exists: true };
  assert.deepEqual((await f.invoke(PROJECTS)).body.result, root);
  assert.deepEqual((await f.invoke(PREPARE, 'test-task')).body.result, { suggestedName: 'Fixture', root, movesFiles: false });
  assert.deepEqual(f.fingerprint(), before);
  assert.equal(f.changes(), changes);
});

test('project roots keep the configured home spelling across default, inferred and explicit choices', async t => {
  const f = await fixture(t, { linkedHome: true });
  const projectRoot = path.join(f.homeDir, 'Projects');
  f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('test-task', 'Fixture', null, 'dialogue', null);
  const register = f.sqlite.prepare('INSERT INTO recent_workdirs VALUES (?, ?)');
  for (const [source, exists] of [['default', false], ['default', true], ['inferred', true], ['setting', true]] as const) {
    if (source === 'setting') f.put('projects-root-settings.json', { directory: projectRoot });
    else if (source === 'inferred') {
      register.run(f.mkdir(path.join(projectRoot, 'alpha')), 2);
      register.run(f.mkdir(path.join(projectRoot, 'beta')), 1);
    } else if (exists) f.mkdir(projectRoot);
    const before = f.fingerprint();
    const root = { path: projectRoot, source, exists };
    assert.deepEqual((await f.invoke(PROJECTS)).body.result, root);
    assert.deepEqual((await f.invoke(PREPARE, 'test-task')).body.result, { suggestedName: 'Fixture', root, movesFiles: false });
    assert.deepEqual(f.fingerprint(), before);
  }
});

test('under a configured profile alias, the preview and creator classify the stored path the same way', async t => {
  const f = await fixture(t, { linkedHome: true, linkedProfile: true });
  const directory = path.join(f.ownerRoot, 'dialogues');
  const taskDir = f.mkdir(path.join(directory, '2026-12-06', 'task'));
  const insert = f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
  const cases = [
    { id: 'logical', workingDir: taskDir, movesFiles: true },
    { id: 'physical', workingDir: fs.realpathSync(taskDir), movesFiles: false },
  ];
  for (const { id, workingDir } of cases) insert.run(id, 'Fixture', workingDir, 'dialogue', null);
  const before = f.fingerprint();
  const changes = f.changes();
  assert.deepEqual((await f.invoke(DIALOGUE)).body.result, { directory, isCustomized: false });
  assert.deepEqual((await f.invoke(BUDDY)).body.result, { directory: path.join(f.ownerRoot, 'bots'), isCustomized: false });
  const root = { path: path.join(f.homeDir, 'Projects'), source: 'default', exists: false };
  for (const { id, workingDir, movesFiles } of cases) {
    assert.equal(isManagedDialogueWorkspace(workingDir), movesFiles, id);
    assert.deepEqual((await f.invoke(PREPARE, id)).body.result, { suggestedName: 'Fixture', root, movesFiles }, id);
  }
  assert.deepEqual(f.fingerprint(), before);
  assert.equal(f.changes(), changes);
});

test('an unpinned redirect at the default projects destination remains unavailable', async t => {
  const f = await fixture(t);
  const destination = path.join(f.homeDir, 'Projects');
  fs.symlinkSync(f.mkdir(path.join(f.root, 'other-projects')), destination, 'junction');
  f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('test-task', 'Fixture', null, 'dialogue', null);
  const before = f.fingerprint();
  for (const [channel, args] of [[PROJECTS, []], [PREPARE, ['test-task']]] as const) {
    const reply = await f.invoke(channel, ...args);
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
  }
  assert.deepEqual(f.fingerprint(), before);
});

test('preparing an unavailable managed task does not claim its files will stay put', async t => {
  const f = await fixture(t);
  const fallback = path.join(f.ownerRoot, 'dialogues');
  const historical = path.join(f.root, 'old', 'dialogues', path.basename(f.ownerRoot));
  f.put('dialogue-workspace-settings.json', { previousDirectories: [historical] });
  const insert = f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
  const managed = path.join(f.mkdir(path.join(fallback, '2026-12-06')), 'test-task');
  fs.writeFileSync(managed, 'not a directory');
  fs.writeFileSync(path.join(f.mkdir(path.dirname(historical)), path.basename(historical)), 'not a directory');
  insert.run('fallback-task', 'Fixture', managed, 'dialogue', null);
  insert.run('historical-task', 'Fixture', path.join(historical, '2026-12-06', 'test-task'), 'dialogue', null);
  const before = f.fingerprint();
  for (const id of ['fallback-task', 'historical-task']) {
    const reply = await f.invoke(PREPARE, id);
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
  }
  assert.deepEqual(f.fingerprint(), before);
});

test('Windows project roots retain a usable saved spelling after a case-only rename', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const saved = f.mkdir(path.join(f.root, 'projects-directory'));
  const intermediate = path.join(f.root, 'rename-intermediate');
  fs.renameSync(saved, intermediate);
  fs.renameSync(intermediate, path.join(f.root, 'PROJECTS-DIRECTORY'));
  f.put('projects-root-settings.json', { directory: saved });
  assert.deepEqual((await f.invoke(PROJECTS)).body.result, { path: saved, source: 'setting', exists: true });
});

test('owner-named projects remain readable without exposing other profiles’ private directories', async t => {
  const f = await fixture(t);
  const project = f.mkdir(ownerScopedPath(path.join(f.homeDir, 'Projects', 'sample'), OTHER, 'source'));
  f.put('projects-root-settings.json', { directory: project });
  f.put('task-export-settings.json', { directory: project, realPath: project });
  assert.deepEqual((await f.invoke(PROJECTS)).body.result, { path: project, source: 'setting', exists: true });
  assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: project, exists: true, unreadable: false });
  const other = ownerScopedPath(path.join(f.appDataDir, 'CindyGlobal'), OTHER);
  const privatePath = path.join(other, 'private-project');
  const alias = path.join(f.root, 'profile-alias');
  fs.symlinkSync(f.mkdir(other), alias, 'junction');
  const outcomes: unknown[] = [];
  for (const directory of [privatePath, path.join(alias, 'private-project')]) {
    for (const exists of [true, false]) {
      if (exists) f.mkdir(privatePath);
      else fs.rmdirSync(privatePath);
      f.put('projects-root-settings.json', { directory });
      f.put('task-export-settings.json', { directory, realPath: privatePath });
      const before = f.fingerprint();
      const projects = await f.invoke(PROJECTS);
      assert.equal(projects.status, 409);
      assert.equal(projects.body.error.code, 'PRECONDITION_FAILED');
      assert.equal('result' in projects.body, false);
      assert.equal(JSON.stringify(projects.body).includes('private-project'), false);
      outcomes.push(projects.body);
      assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: null, exists: false, unreadable: true });
      assert.deepEqual(f.fingerprint(), before);
    }
  }
  for (const outcome of outcomes) assert.deepEqual(outcome, outcomes[0]);
  for (const relative of ['Cindy', 'CindyDev', 'xdt-maker', path.join('CindyHost', 'cn'), path.join('CindyHost', 'global')]) {
    const profile = path.join(f.appDataDir, relative);
    const foreign = ownerScopedPath(profile, OTHER, 'source');
    f.put('projects-root-settings.json', { directory: foreign });
    assert.deepEqual((await f.invoke(PROJECTS)).body, outcomes[0]);
    const owned = ownerScopedPath(profile, OWNER, 'source');
    f.put('projects-root-settings.json', { directory: owned });
    assert.deepEqual((await f.invoke(PROJECTS)).body.result, { path: owned, source: 'setting', exists: false });
  }
  const relocatedProfile = f.mkdir(path.join(f.root, 'relocated-profile'));
  fs.symlinkSync(relocatedProfile, path.join(f.appDataDir, 'CindyDev'), 'junction');
  const relocatedPrivate = f.mkdir(ownerScopedPath(relocatedProfile, OTHER, 'source'));
  f.put('projects-root-settings.json', { directory: relocatedPrivate });
  assert.deepEqual((await f.invoke(PROJECTS)).body, outcomes[0]);
});

test('prepare recognizes recovery directories in both active and previous managed dialogue roots', async t => {
  const f = await fixture(t);
  const key = path.basename(f.ownerRoot);
  const roots = ['current', 'previous'].map(name => f.mkdir(path.join(f.root, name, 'dialogues', key)));
  f.put('dialogue-workspace-settings.json', { directory: roots[0], previousDirectories: roots.slice(1) });
  const insert = f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
  for (const [index, root] of roots.entries()) {
    const id = 'task-' + index;
    const directory = f.mkdir(dialogueConversationFallbackDir(root, id, path.join(f.root, 'former-cwd')));
    insert.run(id, 'Recovered task', directory, 'dialogue', null);
    assert.equal((await f.invoke(PREPARE, id)).body.result.movesFiles, true, id);
  }
});

test('prepare and project creation agree when a managed recovery source is missing or present', async t => {
  const f = await fixture(t);
  const root = f.mkdir(path.join(f.ownerRoot, 'dialogues'));
  const projects = f.mkdir(path.join(f.root, 'projects'));
  f.put('projects-root-settings.json', { directory: projects });
  const id = 'recovered-task';
  const workingDir = dialogueConversationFallbackDir(root, id, path.join(f.root, 'former-cwd'));
  const task = { title: 'Recovered', workingDir, workspaceKind: 'dialogue' };
  f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(id, task.title, workingDir, task.workspaceKind, null);
  const create = () => createProjectFromTask({
    withTaskLock: (_id, run) => run(),
    readTask: async () => task,
    assertMovable: async () => {},
    isManagedDialogueWorkspace: dir => isManagedDialogueWorkspacePath(dir, root),
    validateProjectDirectory: async workingDir => ({ ok: true, workingDir }),
    registerProject: async (_id, workingDir) => ({ ok: true, workingDir }),
    hideProject: async () => {},
    moveTask: async (_id, workingDir) => ({ ok: true, workingDir, projectDir: workingDir }),
  }, { sessionId: id, name: 'recovered', parentDir: projects, createParent: false });

  const before = f.fingerprint();
  const missing = await f.invoke(PREPARE, id);
  assert.equal(missing.status, 409);
  assert.equal(missing.body.error.code, 'PRECONDITION_FAILED');
  await assert.rejects(create(), { code: 'ENOENT' });
  assert.deepEqual(f.fingerprint(), before);

  fs.writeFileSync(path.join(f.mkdir(workingDir), 'note.txt'), 'recovered content');
  const present = await f.invoke(PREPARE, id);
  assert.equal(present.status, 200);
  assert.equal(present.body.result.movesFiles, true);
  const created = await create();
  assert.equal(created.movedEntries, 1);
  assert.equal(fs.readFileSync(path.join(created.workingDir, 'note.txt'), 'utf8'), 'recovered content');
  assert.equal(fs.existsSync(path.join(workingDir, 'note.txt')), false);
});

test('directory settings normalize trailing separators while a changed physical pin is still unreadable', async t => {
  const f = await fixture(t);
  const directory = f.mkdir(path.join(f.root, 'picked'));
  const alias = path.join(f.root, 'export-alias');
  fs.symlinkSync(directory, alias, 'junction');
  f.put('projects-root-settings.json', { directory: directory + path.sep });
  f.put('task-export-settings.json', { directory: alias + path.sep, realPath: directory + path.sep });
  assert.deepEqual((await f.invoke(PROJECTS)).body.result, { path: directory, source: 'setting', exists: true });
  assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: alias, exists: true, unreadable: false });
  const other = f.mkdir(path.join(f.root, 'replacement'));
  f.put('task-export-settings.json', { directory: alias + path.sep, realPath: other + path.sep });
  assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: null, exists: false, unreadable: true });
});

async function verifiesOwnerRedirects(t: TestContext) {
  const f = await fixture(t);
  const link = path.join(f.root, 'redirect');
  fs.symlinkSync(f.otherRoot, link, 'junction');
  for (const directory of [f.otherRoot, link, f.ownerRoot + path.sep + '..' + path.sep + path.basename(f.otherRoot)]) {
    f.put('projects-root-settings.json', { directory });
    assert.equal((await f.invoke(PROJECTS)).status, 409);
  }
  const owned = f.mkdir(path.join(f.root, 'picked'));
  const unpinnedAlias = path.join(f.root, 'unpinned');
  fs.symlinkSync(owned, unpinnedAlias, 'junction');
  f.put('projects-root-settings.json', { directory: unpinnedAlias });
  assert.equal((await f.invoke(PROJECTS)).status, 409);
  f.put('projects-root-settings.json', { directory: owned + path.sep + '..' + path.sep + path.basename(owned) });
  assert.equal((await f.invoke(PROJECTS)).status, 409);
  f.put('task-export-settings.json', { directory: link, realPath: owned });
  assert.deepEqual((await f.invoke(EXPORT)).body.result, { path: null, exists: false, unreadable: true });
  const foreignWorkspace = f.mkdir(path.join(f.root, 'dialogues', path.basename(f.otherRoot)));
  f.put('dialogue-workspace-settings.json', { directory: foreignWorkspace });
  assert.equal((await f.invoke(DIALOGUE)).status, 409);
  const otherFile = path.join(f.otherRoot, 'buddy-workspace-settings.json');
  fs.writeFileSync(otherFile, JSON.stringify({ directory: foreignWorkspace }));
  let fileLink = false;
  try {
    fs.symlinkSync(otherFile, path.join(f.ownerRoot, 'buddy-workspace-settings.json'), 'file');
    fileLink = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    t.diagnostic('File symlink unavailable; the other path and argument cases still run.');
  }
  if (fileLink) assert.equal((await f.invoke(BUDDY)).status, 409);
  f.setUser(OTHER);
  assert.equal((await f.invoke(PROFILE)).status, 403);
  assert.equal((await f.invoke(PREPARE, '../invalid-id')).status, 404);
  assert.equal((await f.invoke(PROJECTS, { path: 'anything' })).status, 400);
}

test('denies traversal, owner redirects and a changed export pin without disclosing paths', verifiesOwnerRedirects);

test('directory junction and argument assertions still run without file symlink privileges', async t => {
  const symlink = fs.symlinkSync.bind(fs);
  let attempted = false;
  t.mock.method(fs, 'symlinkSync', (...args: Parameters<typeof symlink>) => {
    if (args[2] === 'file') {
      attempted = true;
      throw Object.assign(new Error('File symlink privilege unavailable'), { code: 'EPERM' });
    }
    symlink(...args);
  });
  await verifiesOwnerRedirects(t);
  assert.equal(attempted, true);
});

test('the route drops the old owner result when a directory read crosses an owner switch', async t => {
  const f = await fixture(t);
  f.put('projects-root-settings.json', { directory: f.homeDir });
  const lstat = fsPromises.lstat;
  const readEntered = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  t.mock.method(fsPromises, 'lstat', async (target: fs.PathLike) => {
    if (typeof target === 'string' && path.relative(f.profileDir, target) === '') {
      readEntered.resolve();
      await releaseRead.promise;
    }
    return lstat(target);
  });
  const before = f.fingerprint();
  const pending = f.invoke(PROJECTS);
  try {
    const first = await Promise.race([readEntered.promise, pending]);
    assert.equal(first, undefined, 'The directory read must pause before the route replies');
    f.selectOwner(OTHER);
  } finally {
    releaseRead.resolve();
  }
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'owner_scope_changed');
  assert.match(response.proxyError?.message ?? '', /OWNER_CHANGED/);
  assert.deepEqual(f.fingerprint(), before);
  assert.equal(f.changes(), 0);
});

// Reset goes through the same production route and Desktop proxy as the
// paired reads. Each directory is pre-existing and contains a sentinel file.
test('reset returns the paired read state and preserves current and historical task directories', async t => {
  const f = await fixture(t);
  f.release();
  const suffix = path.basename(f.ownerRoot);
  const picked = f.mkdir(path.join(f.root, 'picked'));
  const previous = f.mkdir(path.join(f.root, 'previous', 'dialogues', suffix));
  const buddy = f.mkdir(path.join(picked, 'buddy-workspaces', suffix));
  const dialogue = f.mkdir(path.join(picked, 'dialogues', suffix));
  for (const dir of [picked, previous, buddy, dialogue]) fs.writeFileSync(path.join(dir, 'keep.txt'), 'kept');
  f.put('projects-root-settings.json', { directory: picked, future: 'kept' });
  f.put('dialogue-workspace-settings.json', { directory: dialogue, previousDirectories: [previous] });
  f.put('buddy-workspace-settings.json', { directory: buddy });
  const taskDirectory = f.mkdir(path.join(dialogue, '2026-12-06', 'existing-task'));
  fs.writeFileSync(path.join(taskDirectory, 'note.txt'), 'kept');
  f.sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('existing-task', 'Old', taskDirectory, 'dialogue', null);
  const changes = f.changes();
  for (const family of ['projects-root', 'buddy-workspace', 'dialogue-workspace']) {
    const reset = await f.invoke(family + ':reset');
    assert.deepEqual(reset, await f.invoke(family + ':get'), family);
  }
  assert.deepEqual((await f.invoke(PROJECTS)).body.result,
    { path: path.join(f.homeDir, 'Projects'), source: 'default', exists: false });
  const settings = (file: string) => JSON.parse(fs.readFileSync(path.join(f.ownerRoot, file), 'utf8'));
  assert.deepEqual(settings('projects-root-settings.json'), { future: 'kept' });
  assert.deepEqual(settings('dialogue-workspace-settings.json'), { previousDirectories: [previous, dialogue] });
  assert.deepEqual(settings('buddy-workspace-settings.json'), { previousDirectories: [buddy] });
  assert.equal((await f.invoke(PREPARE, 'existing-task')).body.result.movesFiles, true);
  for (const dir of [picked, previous, buddy, dialogue]) assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'kept');
  assert.equal(f.changes(), changes);
});

test('reset refuses hold, extra arguments and linked settings without writing', async t => {
  const f = await fixture(t);
  const name = 'projects-root-settings.json';
  const file = path.join(f.ownerRoot, name);
  const other = path.join(f.otherRoot, name);
  const before = f.fingerprint();
  for (const family of ['projects-root', 'buddy-workspace', 'dialogue-workspace']) {
    assert.equal((await f.invoke(family + ':reset')).status, 409);
  }
  assert.deepEqual(f.fingerprint(), before);
  f.release();
  assert.equal((await f.invoke('projects-root:reset', f.otherRoot)).status, 400);
  assert.deepEqual(f.fingerprint(), before);
  fs.writeFileSync(file, '{malformed');
  const malformed = f.fingerprint();
  assert.equal((await f.invoke('projects-root:reset')).status, 409);
  assert.deepEqual(f.fingerprint(), malformed);
  fs.unlinkSync(file);
  fs.writeFileSync(other, '{"directory":null}');
  fs.linkSync(other, file);
  const linked = f.fingerprint();
  assert.equal((await f.invoke('projects-root:reset')).status, 403);
  assert.deepEqual(f.fingerprint(), linked);
});

for (const boundary of ['owner', 'hold', 'database'] as const) {
  test('reset queued before a ' + boundary + ' change cannot commit', async t => {
    const f = await fixture(t);
    f.release();
    const name = 'projects-root-settings.json';
    const selected = f.mkdir(path.join(f.root, 'selected'));
    f.put(name, { directory: selected });
    const before = f.fingerprint();
    const latch = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.after(() => resume.resolve());
    const actualOpen = fsPromises.open;
    t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof actualOpen>) => {
      if (args[0] === path.join(f.ownerRoot, name + '.lock') && args[1] === 'wx') {
        latch.resolve();
        await resume.promise;
      }
      return actualOpen(...args);
    });
    const pending = f.invoke('projects-root:reset');
    await Promise.race([latch.promise, pending.then(() => assert.fail('reset never reached its lock'))]);
    if (boundary === 'owner') { f.changeOwnerStamp(OTHER); f.changeOwnerStamp(OWNER); }
    if (boundary === 'hold') { f.hold(); f.release(); }
    if (boundary === 'database') f.replaceDatabase();
    resume.resolve();
    assert.equal((await pending).status, 409);
    assert.deepEqual(f.fingerprint(), before);
  });
}

test('reset drops its committed reply if the same owner gets a new database before HTTP writes bytes', async t => {
  const f = await fixture(t);
  f.release();
  f.put('projects-root-settings.json', { directory: f.root });
  const gate = f.pauseReply();
  const pending = f.invoke('projects-root:reset');
  await Promise.race([gate.entered, pending.then(() => assert.fail('reset never reached the HTTP reply'))]);
  f.replaceDatabase();
  gate.release();
  assert.equal((await pending).status, 409);
  assert.equal(fs.existsSync(path.join(f.ownerRoot, 'projects-root-settings.json')), false);
});

// The settings lock is real: the other process owns it until Host observes EEXIST.
// One registered project before that boundary and two afterwards distinguish the receipts.
test('projects-root reset uses the projects registered while a second process holds the settings lock', { timeout: 20_000 }, async context => {
  const t = lifoCleanup(context);
  const f = await fixture(t);
  f.release();
  const file = 'projects-root-settings.json';
  const explicit = f.mkdir(path.join(f.root, 'explicit'));
  const inferred = f.mkdir(path.join(f.root, 'work'));
  f.put(file, { directory: explicit });
  const add = f.sqlite.prepare('INSERT INTO recent_workdirs(path, last_used_at) VALUES (?, ?)');
  add.run(f.mkdir(path.join(inferred, 'first')), 1);
  const second = f.mkdir(path.join(inferred, 'second'));

  const lockPath = path.join(f.ownerRoot, file + '.lock');
  const holder = fork(new URL('../test-support/owner-location-lock-holder.ts', import.meta.url), [lockPath], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(holder, 'exit');
  let pending: ReturnType<typeof f.invoke> | undefined;
  t.after(async () => {
    if (holder.connected) holder.disconnect();
    await exited;
    await pending?.catch(() => undefined);
  });
  const [ready] = await Promise.race([
    once(holder, 'message'), exited.then(() => assert.fail('The lock holder exited before acquiring the lock')),
  ]);
  assert.equal(ready, 'held');

  const contended = Promise.withResolvers<void>();
  const open = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    try {
      return await open(...args);
    } catch (error) {
      if (args[0] === lockPath && args[1] === 'wx' && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        contended.resolve();
      }
      throw error;
    }
  });
  pending = f.invoke('projects-root:reset');
  await Promise.race([
    contended.promise, pending.then(() => assert.fail('The Host did not contend on the settings lock')),
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.ownerRoot, file), 'utf8')), { directory: explicit });
  add.run(second, 2);
  holder.send('release');
  assert.deepEqual(await exited, [0, null]);
  const reset = await pending;
  const current = await f.invoke(PROJECTS);
  assert.equal(reset.status, 200);
  assert.equal(current.status, 200);
  assert.deepEqual(current.body.result, { path: inferred, source: 'inferred', exists: true });
  assert.deepEqual(reset.body.result, current.body.result);
  assert.equal(fs.existsSync(path.join(f.ownerRoot, file)), false);
});

test('same-owner hold after reset commits keeps all three receipts', async t => {
  for (const channel of ['buddy-workspace:reset', 'dialogue-workspace:reset', 'projects-root:reset']) {
    await t.test(channel, async subtest => {
      const f = await fixture(subtest);
      f.release();
      const file = channel.replace(':reset', '-settings.json');
      f.put(file, { directory: path.join(f.root, 'previous') });
      const gate = f.pauseReply();
      const reply = f.invoke(channel);
      await Promise.race([gate.entered, reply.then(() => assert.fail('reset never reached the HTTP reply'))]);
      const stored = path.join(f.ownerRoot, file);
      assert.equal(fs.existsSync(stored) && Object.hasOwn(JSON.parse(fs.readFileSync(stored, 'utf8')), 'directory'), false);
      f.hold();
      gate.release();
      assert.equal((await reply).status, 200);
    });
  }
});

test('project reset returns default state when sidebar settings are malformed', async t => {
  const f = await fixture(t);
  f.release();
  f.put('projects-root-settings.json', { directory: f.mkdir(path.join(f.root, 'explicit')) });
  const sidebar = path.join(f.ownerRoot, 'sidebar-settings.json');
  fs.writeFileSync(sidebar, '{broken');
  const reply = await f.invoke('projects-root:reset');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.result, { path: path.join(f.homeDir, 'Projects'), source: 'default', exists: false });
  assert.equal(fs.readFileSync(sidebar, 'utf8'), '{broken');
});

const CHOOSERS = ['buddy-workspace:choose', 'dialogue-workspace:choose', 'projects-root:choose'] as const;

test('only a native folder selection reaches the guarded Host writer, and hold leaves all files untouched', async t => {
  const f = await fixture(t);
  const selected = f.mkdir(path.join(f.root, 'chosen'));
  const before = f.fingerprint();
  for (const channel of CHOOSERS) {
    await assert.rejects(f.pick(channel, selected, ['/unapproved']), { code: 'INVALID_PARAMS' });
    assert.equal((await f.pick(channel, selected) as { status: number }).status, 409);
    assert.deepEqual(f.fingerprint(), before);
    assert.equal((await f.pick(channel, null) as { status: number }).status, 200);
    assert.deepEqual(f.fingerprint(), before);
  }
  f.release();
  for (const channel of CHOOSERS) {
    const picked = await f.pick(channel, selected);
    assert.equal((picked as { status: number }).status, 200);
    assert.deepEqual((picked as { body: unknown }).body, (await f.invoke(channel.replace(':choose', ':get'))).body);
  }
});

test('directory writes have one registered reply scope per channel', () => {
  const capture = createHostReplyScopes(testAssemblyContext());
  for (const entry of HOST_IPC_FAMILIES['owner-location-resets']) {
    assert.equal(typeof capture(entry.channel), 'function', entry.channel);
  }
  const assembly = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'owner-location-resets')!;
  assert.throws(() => createHostReplyScopes(testAssemblyContext(), [assembly, assembly]), /two reply scopes/);
});
