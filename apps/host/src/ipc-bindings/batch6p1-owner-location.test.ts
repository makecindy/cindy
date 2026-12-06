/*
 * 测试价值：用生产 Host HTTP 和临时 SQLite、profile 验证目录读取没有副作用。
 * 最小失败输入是被更换的软链接、跨账号路径和读取中切号。tier: 无窗口联调。
 */
import assert from 'node:assert/strict';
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
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { isManagedDialogueWorkspacePath } from '../../../desktop/src/main/localDb/dialogueWorkdirSelfHeal.js';
import { isManagedDialogueWorkspace } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { dialogueConversationFallbackDir } from '../../../desktop/src/main/maker-ipc/workingDirectoryRecovery.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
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
  const entries = HOST_IPC_FAMILIES['owner-location-reads'];
  const instanceId = 'owner-location-fixture';
  const token = 'synthetic-token';
  const outcomes: string[] = [];
  const ipcRoute = createHostIpcRoute({
    instanceId,
    entries,
    bindings: ownerLocationIpcBindings({ ownerLocations: {
      profileDir, homeDir, appDataDir, getAccountUser: () => ({ id: userId, name: 'Fixture', avatar: null }),
    } }),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => assert.fail('Hold forbids writes'),
    log: event => outcomes.push(event.outcome),
  });
  const server = createHostServer({ instanceId, token, probe: () => ({}), ipcRoute,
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
  const fingerprint = () => fs.readdirSync(root, { recursive: true }).map(String).sort().map(name => {
    const abs = path.join(root, name);
    const info = fs.lstatSync(abs);
    return [name, info.isSymbolicLink() ? fs.readlinkSync(abs) : info.isFile() ? fs.readFileSync(abs) : null];
  });
  const put = (file: string, value: unknown) => fs.writeFileSync(path.join(ownerRoot, file), JSON.stringify(value));
  return { root, profileDir, homeDir, appDataDir, ownerRoot, otherRoot, sqlite, mkdir, put, invoke, fingerprint, selectOwner, outcomes,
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
