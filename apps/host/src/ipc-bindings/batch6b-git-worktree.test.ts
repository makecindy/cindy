import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { LEGACY_MANAGED_WORKTREE_DIR_NAME } from '@cindy/maker-shared/worktree-paths';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { recentWorkdirs, sessionPrRefs, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../desktop/src/main/logger.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.ts';
import { worktreeProbeQueue } from '../../../desktop/src/main/worktree/worktreeProbeQueue.ts';
import { worktreeProbeMetrics } from '../../../desktop/src/main/worktree/worktreeProbeDemand.ts';
import { createHandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.ts';
import { normalizeSafeDirectorySpelling } from '../../../desktop/src/main/worktree/gitExec.ts';
import { resolveRepositoryTrust } from '../../../desktop/src/main/worktree/repositoryTrustCore.ts';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../../desktop/src/shared/sessionSource.ts';
import { holdError } from '../agent/profile-hold.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createWebAuth } from '../web-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitWorktreeIpcBindings } from './git-worktree.ts';

function fingerprint(root: string, observeMtimes = false) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const absolute = path.join(root, file);
    const entry = fs.lstatSync(absolute, { bigint: true });
    const value = entry.isDirectory() ? null : entry.isSymbolicLink() ? fs.readlinkSync(absolute)
      : createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
    return { file: file.split(path.sep).join('/'), value,
      mtime: observeMtimes && !entry.isDirectory() ? entry.mtimeNs : null };
  });
}

function replaceMetadata(file: string, contents: string | Buffer): void {
  const data = typeof contents === 'string' ? Buffer.from(contents) : contents;
  const descriptor = fs.openSync(file, 'r+');
  try {
    fs.writeFileSync(descriptor, data);
    fs.ftruncateSync(descriptor, data.length);
  } finally {
    fs.closeSync(descriptor);
  }
}

const GIT_TEMPLATE_POINTER_FILES = [
  'repo/.cindy-worktrees/linked/.git',
  'repo/.cindy-worktrees/idle/.git',
  'repo/.cindy-worktrees/foreign/.git',
  'repo/quarantine/.git',
  'outside/.git',
  'repo/nested-checkout/.git',
  'repo/.git/worktrees/linked/gitdir',
  'repo/.git/worktrees/idle/gitdir',
  'repo/.git/worktrees/foreign/gitdir',
  'repo/.git/worktrees/quarantine/gitdir',
  'repo/.git/worktrees/outside/gitdir',
  'other-repo/.git/worktrees/nested-checkout/gitdir',
] as const;

const DISABLE_AUTO_MAINTENANCE_CONFIG = '\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n\tautoDetach = false\n';

function initTestRepo(dir: string) {
  execFileSync('git', ['init', '-b', 'main'], {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  fs.appendFileSync(path.join(dir, '.git', 'config'), DISABLE_AUTO_MAINTENANCE_CONFIG);
}

let gitTemplateRoot: string | null = null;

function ensureGitTemplateRoot(): string {
  if (gitTemplateRoot) return gitTemplateRoot;
  const templateRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-nav-tpl-')));
  try {
    const repo = path.join(templateRoot, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    initTestRepo(repo);
    git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'initial');
    git('branch', 'feature/one');
    const linked = path.join(repo, '.cindy-worktrees', 'linked');
    git('worktree', 'add', '-b', 'cindy/linked', linked, 'main');
    const idle = path.join(repo, '.cindy-worktrees', 'idle');
    git('worktree', 'add', '-b', 'cindy/idle', idle, 'main');
    const foreign = path.join(repo, '.cindy-worktrees', 'foreign');
    git('worktree', 'add', '-b', 'cindy/foreign', foreign, 'main');
    const quarantine = path.join(repo, 'quarantine');
    git('worktree', 'add', '--detach', quarantine, 'main');
    for (const checkout of [foreign, quarantine]) fs.mkdirSync(path.join(checkout, 'subdir'));
    const outside = path.join(templateRoot, 'outside');
    git('worktree', 'add', '-b', 'outside', outside, 'main');
    const otherRepo = path.join(templateRoot, 'other-repo');
    fs.mkdirSync(otherRepo);
    const otherGit = (...args: string[]) => git('-C', otherRepo, ...args);
    initTestRepo(otherRepo);
    otherGit('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'initial');
    const nested = path.join(repo, 'nested-checkout');
    otherGit('worktree', 'add', '--detach', nested, 'main');
    gitTemplateRoot = templateRoot;
    return templateRoot;
  } catch (error) {
    fs.rmSync(templateRoot, { recursive: true, force: true });
    throw error;
  }
}

test.after(() => {
  if (!gitTemplateRoot) return;
  fs.rmSync(gitTemplateRoot, { recursive: true, force: true });
  gitTemplateRoot = null;
});

async function fixture(context: TestContext, { nonRepoRoots = 0 } = {}) {
  context.mock.method(os, 'loadavg', () => [0, 0, 0]);
  const t = lifoCleanup(context);
  const priorityCommands: string[] = [];
  const launchAtNormalPriority = (run: typeof childProcess.spawn | typeof childProcess.execFile) =>
    (file: string, args: unknown, ...rest: unknown[]) => {
      if (file === '/usr/sbin/taskpolicy' && Array.isArray(args) && args[0] === '-b') {
        priorityCommands.push(args[1]);
        return Reflect.apply(run, childProcess, [args[1], args.slice(2), ...rest]);
      }
      return Reflect.apply(run, childProcess, [file, args, ...rest]);
    };
  if (process.platform === 'darwin') {
    const spawn = context.mock.method(childProcess, 'spawn', launchAtNormalPriority(childProcess.spawn));
    const exec = context.mock.method(childProcess, 'execFile', launchAtNormalPriority(childProcess.execFile));
    syncBuiltinESMExports();
    t.after(() => { spawn.mock.restore(); exec.mock.restore(); syncBuiltinESMExports(); });
  }
  const templateRoot = ensureGitTemplateRoot();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-nav-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(templateRoot, root, { recursive: true });
  const templateResolved = fs.realpathSync(templateRoot);
  const templateCandidates = [
    templateRoot,
    templateRoot.split(path.sep).join('/'),
    templateResolved,
    templateResolved.split(path.sep).join('/'),
  ].filter((value, index, list) => list.indexOf(value) === index).sort((a, b) => b.length - a.length);
  const rootPosix = root.split(path.sep).join('/');
  const templatePattern = new RegExp(
    templateCandidates.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
    process.platform === 'win32' ? 'gi' : 'g',
  );
  for (const rel of GIT_TEMPLATE_POINTER_FILES) {
    const pointerFile = path.join(root, rel);
    const updated = fs.readFileSync(pointerFile, 'utf8').replace(templatePattern, () => rootPosix);
    assert.ok(updated.includes(rootPosix), `expected rewritten git pointer in ${rel}`);
    fs.chmodSync(pointerFile, 0o666);
    fs.unlinkSync(pointerFile);
    fs.writeFileSync(pointerFile, updated);
  }
  const profile = path.join(root, 'profile');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(profile);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const linked = path.join(repo, '.cindy-worktrees', 'linked');
  const idle = path.join(repo, '.cindy-worktrees', 'idle');
  const foreign = path.join(repo, '.cindy-worktrees', 'foreign');
  const quarantine = path.join(repo, 'quarantine');
  const outside = path.join(root, 'outside');
  fs.symlinkSync(outside, path.join(repo, 'directory-alias'), 'junction');
  const otherRepo = path.join(root, 'other-repo');
  const nested = path.join(repo, 'nested-checkout');

  const meta = { sessionId: 'session-a', name: 'linked', path: linked, baseRepo: repo,
    branch: 'cindy/linked', sourceBranch: 'main', createdAt: '2026-12-06T00:00:00.000Z' };
  fs.writeFileSync(path.join(profile, 'worktrees.json.bak'), JSON.stringify({ worktrees: {
    'session-a': meta,
    'session-b': { ...meta, sessionId: 'session-b', path: foreign, quarantinePath: quarantine,
      ownerStamp: { dataOwnerId: 'synthetic-b' } },
  } }));

  let owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  fs.writeFileSync(path.join(profile, 'worktree-provisioning.json'), JSON.stringify({ entries:
    ['synthetic-a', 'synthetic-b'].map((ownerScopeKey, index) => ({
      ownerScopeKey, sessionId: ['session-a', 'session-b'][index], baseRepo: repo,
      workingDir: repo, status: 'provisioning', startedAt: 1,
    })),
  }));
  const unexpected = () => { throw new Error('Read attempted a provisioning mutation'); };
  const provisioning = createHandoffProvisioningService({
    getUserDataDir: () => profile, getOwnerScopeKey: () => owner.dataOwnerId,
    captureOwnerToken: () => owner, isOwnerTokenCurrent: token => token === owner,
    readSessionLifecycle: unexpected, bindWorktreeToSession: unexpected,
    setProvisioningLock: unexpected, createWorktree: unexpected, discardOrphanWorktree: unexpected,
    isQueueBusy: unexpected,
  });

  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  db.exec('CREATE TABLE ' + getTableName(sessionPrRefs) + ' (' + Object.values(getTableColumns(sessionPrRefs))
    .map(column => column.name + ' ' + column.getSQLType()).join(',') + ')');
  db.exec('CREATE TABLE ' + getTableName(recentWorkdirs) + ' (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
  const insertSession = db.prepare('INSERT INTO sessions (id, source, status, workspace_kind, working_dir, project_dir, worktree_path) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < nonRepoRoots; i++) {
    const dir = fs.mkdtempSync(path.join(root, 'non-repo-'));
    insertSession.run('session-' + i, DESKTOP_VISIBLE_SESSION_SOURCES[0], 'archived', 'project', dir, dir, null);
  }
  insertSession.run('session-a', DESKTOP_VISIBLE_SESSION_SOURCES[0], 'running', 'project', linked, repo, linked);
  insertSession.run('session-idle', DESKTOP_VISIBLE_SESSION_SOURCES[0], 'archived', 'project', idle, repo, idle);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  const lifecycle = createHostWorktreeLifecycle(profile);
  const outcomes: string[] = [];
  const bindings = gitWorktreeIpcBindings({
    assertWritable: () => { throw holdError('Synthetic hold'); }, profileHoldGeneration: () => 0,
    getWorktree: () => lifecycle,
    listWorktreeProvisioning: provisioning.listSnapshots,
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    isOwnerBoundaryPending: () => false,
  });
  const instanceId = 'git-worktree-6b';
  const token = 'synthetic-local-api-token';
  const route = createHostIpcRoute({ instanceId, readOwnerStamp: () => owner,
    entries: HOST_IPC_FAMILIES['git-worktree'], bindings, assertWritable: () => { throw holdError('Synthetic hold'); },
    log: event => outcomes.push(event.outcome) });
  const server = createHostServer({ instanceId, token, probe: () => ({}), isOwnerReady: () => true,
    ipcRoute: route, webAuth: createWebAuth(), events: createEventHub(),
    getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  async function invoke(channel: string, args: unknown[], signal?: AbortSignal) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry);
    const response = await fetch(baseUrl + hostIpcPath(channel), {
      method: 'POST', signal,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-cindy-host-instance': instanceId, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
      body: JSON.stringify({ owner, args }),
    });
    return { status: response.status, body: await response.json() };
  }
  const read = async (channel: string, ...args: unknown[]) => {
    const request = async (name: string, params: unknown[]) => {
      const { status, body } = await invoke('worktree:' + name, params);
      assert.equal(status, 200, JSON.stringify(body));
      return body.result;
    };
    if (channel !== 'cleanup-candidates' && channel !== 'storage-overview') return request(channel, args);
    return request(channel + ':v3', channel === 'cleanup-candidates'
      ? [{ ...(args[0] as object), viewId: 'test-candidates', forceRefresh: true }]
      : [true, false, 'test-overview', repo, { forceRefresh: true }]);
  };
  return { t, root, profile, repo, linked, idle, foreign, quarantine, outside, nested, otherRepo, db, client, git, lifecycle, outcomes, invoke, read, priorityCommands,
    switchOwner: () => { owner = { dataOwnerId: 'synthetic-b', ownerGeneration: 2 }; },
  };
}

test('Host browses a registered local project before its first task, but not an arbitrary repository', { timeout: 30_000 }, async t => {
  const { db, otherRepo, outside, invoke, read } = await fixture(t);
  assert.equal((await invoke('worktree:detect-cwd', [{ cwd: otherRepo }])).status, 403);
  assert.equal((await invoke('worktree:list-branches', [{ baseRepo: otherRepo }])).status, 403);
  await drizzle(db).insert(recentWorkdirs).values({ path: otherRepo, lastUsedAt: 1 });
  const before = db.prepare('SELECT total_changes() AS count').get();
  assert.equal((await read('detect-cwd', { cwd: otherRepo })).isGitRepo, true);
  assert.deepEqual(await read('list-branches', { baseRepo: otherRepo }), { branches: ['main'], current: 'main' });
  assert.ok((await read('suggest-name', { baseRepo: otherRepo })).name.trim());
  assert.equal((await invoke('worktree:cleanup-candidates', [{ baseRepo: otherRepo }])).status, 403);
  assert.equal((await invoke('worktree:detect-cwd', [{ cwd: outside }])).status, 403);
  assert.deepEqual(db.prepare('SELECT total_changes() AS count').get(), before);
});

test('Host treats a repository of another account as an ordinary folder and never trusts it', { timeout: 30_000 }, async t => {
  const { root, otherRepo, db, read } = await fixture(t);
  await drizzle(db).insert(recentWorkdirs).values({ path: otherRepo, lastUsedAt: 1 });
  const globalConfig = path.join(root, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '');
  const overrides = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  for (const [name, value] of Object.entries(overrides)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const detected = await read('detect-cwd', { cwd: otherRepo });
  assert.equal(detected.isGitRepo, false);
  assert.equal(detected.gitInstalled, true);
  assert.equal('dubiousOwnership' in detected, false);
  assert.equal(fs.readFileSync(globalConfig, 'utf8'), '');
});

test('Host detects a managed worktree once local trust selection saves its trust', { timeout: 30_000 }, async t => {
  const { root, repo, linked, read } = await fixture(t);
  const globalConfig = path.join(root, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '');
  const overrides = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  for (const [name, value] of Object.entries(overrides)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const repoEntry = normalizeSafeDirectorySpelling(repo);
  const worktreeEntry = normalizeSafeDirectorySpelling(linked);
  execFileSync('git', ['config', '--global', '--add', 'safe.directory', repoEntry], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });

  const before = await read('detect-cwd', { cwd: linked });
  assert.equal(before.isGitRepo, false);
  assert.equal(before.gitInstalled, true);

  const asked = await resolveRepositoryTrust(linked);
  assert.equal(asked.status, 'confirm');
  if (asked.status !== 'confirm') throw new Error('Expected confirmation');
  assert.equal(path.resolve(asked.repository), linked);

  const reply = await resolveRepositoryTrust(linked, asked.repository);
  const trusted = execFileSync('git', ['config', '--global', '--get-all', 'safe.directory'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim().split('\n');
  assert.deepEqual(trusted, [repoEntry, worktreeEntry]);

  const after = await read('detect-cwd', { cwd: linked });
  assert.equal(after.isGitRepo, true);
  assert.equal(after.isInsideWorktree, true);
  assert.equal(after.currentBranch, 'cindy/linked');
  assert.deepEqual(reply, { status: 'trusted' });
  assert.deepEqual(await resolveRepositoryTrust(linked), { status: 'settled' });
});

test('Host lifecycle probes never auto-trust an untrusted managed worktree even when its main repository is trusted', { timeout: 30_000 }, async t => {
  const { root, repo, linked, lifecycle } = await fixture(t);
  const globalConfig = path.join(root, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '');
  const overrides = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  for (const [name, value] of Object.entries(overrides)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const repoEntry = normalizeSafeDirectorySpelling(repo);
  execFileSync('git', ['config', '--global', '--add', 'safe.directory', repoEntry], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });

  const detected = await lifecycle.detect(linked);
  assert.equal(detected.isGitRepo, false);
  assert.equal(detected.gitInstalled, true);
  await assert.rejects(() => lifecycle.listBranches(linked));
  assert.ok((await lifecycle.suggestName(linked)).trim());

  const trusted = execFileSync('git', ['config', '--global', '--get-all', 'safe.directory'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim().split('\n');
  assert.deepEqual(trusted, [repoEntry]);
});

test('Host volume, obsolete follow-up and cancellation never spawn a probe process', { timeout: 15_000 }, async t => {
  const { repo, outside, foreign, invoke, git } = await fixture(t);
  git('switch', '-c', 'local-feature');
  worktreeProbeMetrics.reset();
  const volume = await invoke('worktree:cleanup-candidates:v2', [{ baseRepo: repo, cacheOnly: true }]);
  assert.equal(volume.status, 200);
  assert.ok(volume.body.result.diskTotalBytes > 0);
  assert.equal(volume.body.result.mainBranch, 'local-feature');
  assert.equal(volume.body.result.defaultBranch, 'main');
  assert.equal((await invoke('worktree:cleanup-candidates:v2', [{ baseRepo: outside, cacheOnly: true }])).status, 403);
  assert.equal((await invoke('worktree:cleanup-candidates:v2', [{ baseRepo: foreign, cacheOnly: true }])).status, 403);
  const stopped = await invoke('worktree:storage-overview:v3', [false, true, 'closed-view']);
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.body.result.repos, []);
  assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
});

test('Host scoped overview probes only a small sample of the selected repository', { timeout: 25_000 }, async t => {
  const { repo, git, invoke, otherRepo, db } = await fixture(t);
  await drizzle(db).insert(recentWorkdirs).values({ path: otherRepo, lastUsedAt: 1 });
  for (const index of [1, 2, 3]) {
    git('worktree', 'add', '-b', `cindy/sample-${index}`, path.join(repo, '.cindy-worktrees', `sample-${index}`), 'main');
  }
  worktreeProbeMetrics.reset();
  const response = await invoke('worktree:storage-overview:v3', [false, false, 'selected-view', repo]);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.result.repos.map((row: { baseRepo: string }) => row.baseRepo), [repo]);
  const counters = worktreeProbeMetrics.snapshot();
  assert.equal(counters.find(metric => metric.key === 'overview:status')?.count, 3);
  assert.equal(counters.find(metric => metric.key === 'overview:worktree list')?.count, 1);
  assert.ok(counters.some(metric => metric.key === 'overview:rev-parse'));
  assert.ok(counters.every(metric => metric.elapsedMs >= 0));
});

test('Host scoped overview distinguishes unchecked projects from confirmed empty ones', { timeout: 25_000 }, async t => {
  const { root, otherRepo, outside, db, invoke } = await fixture(t);
  const plain = path.join(root, 'plain');
  const removed = path.join(root, 'removed');
  const lone = path.join(root, 'lone');
  for (const dir of [plain, lone]) fs.mkdirSync(dir);
  initTestRepo(lone);
  const broken = path.join(root, 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, '.git'), 'gitdir: ../gone/worktrees/linked\n');
  for (const dir of [plain, removed, lone, outside, broken]) {
    await drizzle(db).insert(recentWorkdirs).values({ path: dir, lastUsedAt: 1 });
  }
  db.prepare('UPDATE sessions SET working_dir = ?, project_dir = ?, worktree_path = NULL').run(outside, outside);
  const scan = async (channel: string, args: unknown[]) => {
    const { status, body } = await invoke('worktree:storage-overview' + channel, args);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.result.repos, []);
    return body.result.unavailableCount;
  };
  const selected = (dir: string) => scan(':v3', [true, false, 'empty-view', dir, { forceRefresh: true }]);
  assert.equal(await selected(plain), undefined);
  assert.equal(await selected(lone), undefined);
  assert.equal(await selected(removed), 1);
  assert.equal(await selected(otherRepo), 1);
  assert.equal(await selected(outside), 1);
  assert.equal(await scan(':v3', [true, false, 'empty-view']), 1);
  assert.equal(await selected(broken), 1);
  assert.equal(await scan('', []), undefined);
  assert.equal(await scan(':v2', [true]), undefined);
});

function captureMainLog(scopes = ['idleWorktreeCleanup']) {
  if (!getCurrentMainLogPath()) {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-nav-log-'));
    initLogger({ logDir, isPackaged: true, level: 'info' });
    process.once('exit', () => fs.rmSync(logDir, { recursive: true, force: true }));
  }
  flushMainLogSync({ enterSyncMode: true });
  const read = () => fs.readFileSync(getCurrentMainLogPath(), 'utf8');
  const start = read().length;
  return () => read().slice(start).split('\n').filter(line => scopes.some(scope => line.includes(`[${scope}]`)));
}

test('Host records a damaged repository without its path or Git output, and not a plain directory', { timeout: 25_000 }, async t => {
  const { root, db, invoke } = await fixture(t);
  const plain = path.join(root, 'plain');
  const damaged = path.join(root, 'damaged');
  for (const dir of [plain, damaged]) {
    fs.mkdirSync(dir);
    await drizzle(db).insert(recentWorkdirs).values({ path: dir, lastUsedAt: 1 });
  }
  initTestRepo(damaged);
  fs.writeFileSync(path.join(damaged, '.git', 'config'), '[core\nsynthetic-config-marker\n');
  const logged = captureMainLog();
  const selected = async (dir: string) => {
    const { status, body } = await invoke('worktree:storage-overview:v3', [true, false, 'damaged-view', dir, { forceRefresh: true }]);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.result.repos, []);
    return body.result.unavailableCount;
  };
  assert.equal(await selected(plain), undefined);
  assert.deepEqual(logged(), []);
  assert.equal(await selected(damaged), 1);
  const lines = logged();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /worktree repository check failed \{ command: 'rev-parse', exitCode: 128 \}$/);
});

for (const state of ['missing', 'not executable']) test(`Host records one failed process when Git is ${state}`, {
  timeout: 25_000, skip: state === 'not executable' && process.platform === 'win32',
}, async t => {
  const { root, repo, invoke } = await fixture(t);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  if (state !== 'missing') fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\n', { mode: 0o644 });
  const logged = captureMainLog(['idleWorktreeCleanup', 'exec-file-diagnostic']);
  const previous = process.env.PATH;
  process.env.PATH = bin;
  try {
    const { status, body } = await invoke('worktree:storage-overview:v3', [true, false, 'no-git-view', repo, { forceRefresh: true }]);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.result.repos, []);
    assert.equal(body.result.unavailableCount, 1);
  } finally {
    process.env.PATH = previous;
  }
  const lines = logged();
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /\[exec-file-diagnostic\] execFile call failed/);
  assert.ok(!lines[0].includes(root));
});

for (const wording of ['installed Git', 'not a git repository']) test(`Host counts an existing managed worktree whose gitdir vanished as unchecked, but not one of another account (${wording})`, { timeout: 30_000 }, async t => {
  const { root, repo, linked, idle, foreign, db, git, invoke, read } = await fixture(t);
  git('worktree', 'remove', '--force', linked);
  db.prepare('DELETE FROM sessions WHERE id = ?').run('session-a');
  const point = (checkout: string) => replaceMetadata(path.join(checkout, '.git'), 'gitdir: ' + path.join(root, 'gone', 'worktrees', 'idle') + '\n');
  point(foreign);
  const intact = fs.readFileSync(path.join(idle, '.git'), 'utf8');
  if (wording !== 'installed Git') {
    const spawn = childProcess.spawn;
    const fail = `process.stderr.write(${JSON.stringify(`fatal: ${wording}: ${path.join(root, 'gone')}\n`)});process.exitCode=128`;
    const mock = t.mock.method(childProcess, 'spawn', (file: string, args: readonly string[], options: childProcess.SpawnOptions) =>
      args.includes('--show-toplevel') && options.cwd === idle && fs.readFileSync(path.join(idle, '.git'), 'utf8') !== intact
        ? spawn(process.execPath, ['-e', fail], options) : spawn(file, args, options));
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }
  const logged = captureMainLog();
  assert.equal((await read('storage-overview')).unavailableCount, undefined);
  assert.deepEqual(logged(), []);

  point(idle);
  const before = fingerprint(root);
  const overview = await read('storage-overview');
  assert.equal(overview.unavailableCount, 1);
  assert.deepEqual(overview.repos.map((item: { baseRepo: string; idleCount: number; safeCount: number; activeCount: number; candidateCount: number; safePaths: string[]; nextCursor?: string }) =>
    [item.baseRepo, item.idleCount, item.safeCount, item.activeCount, item.candidateCount, item.safePaths, item.nextCursor]), [[repo, 0, 0, 0, 1, [], undefined]]);
  assert.equal(overview.totalIdleBytes, 0);
  const candidates = await read('cleanup-candidates', { baseRepo: repo });
  assert.deepEqual(candidates.items.map((item: { path: string; category: string; protectedReason?: string; unchecked?: boolean }) =>
    [item.path, item.category, item.protectedReason, item.unchecked]), [[idle, 'protected', 'check-unavailable', true]]);
  for (const channel of ['worktree:cleanup-candidates', 'worktree:cleanup-candidates:v2']) {
    const legacy = await invoke(channel, [{ baseRepo: repo }]);
    assert.equal(legacy.status, 200);
    assert.deepEqual(legacy.body.result.items, []);
  }
  const lines = logged();
  assert.ok(lines.length > 0);
  for (const line of lines) assert.match(line, /worktree repository check failed \{ command: 'rev-parse', exitCode: 128 \}$/);
  assert.deepEqual(fingerprint(root), before);

  replaceMetadata(path.join(idle, '.git'), intact);
  assert.equal((await read('storage-overview')).unavailableCount, undefined);
});

type ScannedItem = { path: string; category: string; protectedReason?: string; unchecked?: boolean };
const scannedItems = (items: ScannedItem[]) =>
  items.map(item => [item.path, item.category, item.protectedReason, item.unchecked]).sort();

test('Host counts registered managed worktrees that lost their .git file as unchecked without hiding healthy ones', { timeout: 60_000 }, async t => {
  const { root, repo, linked, idle, foreign, db, git, invoke, read } = await fixture(t);
  git('worktree', 'remove', '--force', linked);
  db.prepare('DELETE FROM sessions WHERE id = ?').run('session-a');
  const healthy = path.join(repo, '.cindy-worktrees', 'healthy');
  const second = path.join(repo, LEGACY_MANAGED_WORKTREE_DIR_NAME, 'second');
  for (const checkout of [healthy, second]) git('worktree', 'add', '--detach', checkout, 'main');
  const alias = path.join(root, 'repo-alias');
  fs.symlinkSync(repo, alias, 'junction');
  await drizzle(db).insert(recentWorkdirs).values({ path: alias, lastUsedAt: 1 });
  const links = new Map([idle, second].map(checkout => [checkout, fs.readFileSync(path.join(checkout, '.git'), 'utf8')]));
  const safe = async () => (await read('cleanup-candidates', { baseRepo: repo })).items
    .filter((item: ScannedItem) => item.category === 'safe').map((item: ScannedItem) => item.path).sort();
  assert.equal((await read('storage-overview')).unavailableCount, undefined);
  assert.deepEqual(await safe(), [healthy, idle, second]);

  fs.rmSync(path.join(foreign, '.git'));
  assert.equal((await read('storage-overview')).unavailableCount, undefined);
  for (const checkout of links.keys()) fs.rmSync(path.join(checkout, '.git'));
  const before = fingerprint(root);
  const logged = captureMainLog();
  for (const requested of [repo, alias, healthy]) {
    const { status, body } = await invoke('worktree:storage-overview:v3', [true, false, 'lost-link-view', requested, { forceRefresh: true }]);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.result.unavailableCount, 2, requested);
    assert.deepEqual(body.result.repos.map((item: { baseRepo: string; idleCount: number; activeCount: number; safePaths: string[] }) =>
      [item.baseRepo, item.idleCount, item.activeCount, item.safePaths]), [[repo, 1, 0, [healthy]]]);
  }
  const candidates = await read('cleanup-candidates', { baseRepo: repo });
  assert.deepEqual(scannedItems(candidates.items), [
    [healthy, 'safe', undefined, undefined],
    [idle, 'protected', 'check-unavailable', true],
    [second, 'protected', 'check-unavailable', true],
  ]);
  for (const channel of ['worktree:cleanup-candidates', 'worktree:cleanup-candidates:v2']) {
    const legacy = await invoke(channel, [{ baseRepo: repo }]);
    assert.equal(legacy.status, 200);
    assert.deepEqual(legacy.body.result.items.map((item: ScannedItem) => item.path), [healthy]);
  }
  assert.deepEqual(logged(), []);
  assert.deepEqual(fingerprint(root), before);

  for (const [checkout, link] of links) fs.writeFileSync(path.join(checkout, '.git'), link);
  assert.equal((await read('storage-overview')).unavailableCount, undefined);
  assert.deepEqual(await safe(), [healthy, idle, second]);
});

test('Host keeps a referenced worktree that lost its .git file protected by its task', { timeout: 30_000 }, async t => {
  const { linked, idle, repo, git, read } = await fixture(t);
  git('worktree', 'remove', '--force', idle);
  fs.rmSync(path.join(linked, '.git'));
  const overview = await read('storage-overview');
  assert.equal(overview.unavailableCount, undefined);
  assert.deepEqual(overview.repos.flatMap((item: { safePaths: string[] }) => item.safePaths), []);
  assert.deepEqual(scannedItems((await read('cleanup-candidates', { baseRepo: repo })).items),
    [[linked, 'protected', 'running-session', undefined]]);
});

for (const link of ['missing', 'vanished', 'healthy'] as const) {
  for (const [protection, status, reason] of [
    ['locked', null, 'locked'],
    ['keep', null, 'keep-sentinel'],
    ['keep', 'active', 'active-session'],
    ['locked', 'active', 'active-session'],
    ['keep', 'running', 'running-session'],
  ] as const) test(`Host marks a protected worktree as unchecked only when it could not check it (${link} .git, ${protection}, ${status ?? 'no'} task)`, { timeout: 30_000 }, async t => {
    const { root, repo, linked, idle, db, git, invoke, read } = await fixture(t);
    git('worktree', 'remove', '--force', linked);
    db.prepare('DELETE FROM sessions WHERE id = ?').run('session-a');
    if (status) db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(status, 'session-idle');
    const healthy = path.join(repo, '.cindy-worktrees', 'healthy');
    git('worktree', 'add', '--detach', healthy, 'main');
    fs.writeFileSync(path.join(idle, 'notes.txt'), 'synthetic unsaved');
    if (protection === 'locked') git('worktree', 'lock', idle);
    else fs.writeFileSync(path.join(idle, '.worktree-keep'), '');
    if (link === 'missing') fs.rmSync(path.join(idle, '.git'));
    if (link === 'vanished') replaceMetadata(path.join(idle, '.git'), 'gitdir: ' + path.join(root, 'gone', 'worktrees', 'idle') + '\n');
    const before = fingerprint(root);

    const unchecked = link !== 'healthy' && (reason === 'locked' || (protection === 'keep' && status !== 'running'));
    const response = await read('cleanup-candidates', { baseRepo: repo });
    assert.deepEqual(scannedItems(response.items), [
      [healthy, 'safe', undefined, undefined],
      [idle, 'protected', reason, unchecked || undefined],
    ]);
    assert.deepEqual(response.items.find((item: ScannedItem) => item.path === idle), {
      path: idle, name: 'cindy/idle', branch: 'cindy/idle', managed: true, category: 'protected', protectedReason: reason,
      dirtyFiles: 0, unpushedCommits: 0, merged: false, hasKeepSentinel: protection === 'keep', failedRecycle: false, idleDays: 0,
      ...(unchecked ? { unchecked: true } : {}),
    });
    const overview = await read('storage-overview');
    assert.equal(overview.unavailableCount, unchecked ? 1 : undefined);
    assert.deepEqual(overview.repos.map((item: { idleCount: number; activeCount: number; candidateCount: number; safePaths: string[] }) =>
      [item.idleCount, item.activeCount, item.candidateCount, item.safePaths]), [[1, unchecked ? 0 : 1, 2, [healthy]]]);
    for (const channel of ['worktree:cleanup-candidates', 'worktree:cleanup-candidates:v2']) {
      const legacy = await invoke(channel, [{ baseRepo: repo }]);
      assert.equal(legacy.status, 200);
      assert.deepEqual(legacy.body.result.items.map((item: ScannedItem) => item.path).sort(), unchecked ? [healthy] : [healthy, idle]);
    }
    assert.deepEqual(fingerprint(root), before);
  });
}

for (const state of ['unregistered folder', 'other repository', 'other linked checkout', 'folder link',
  'managed folder link', 'outside managed folder', 'nested below managed folder', 'invalid .git folder'] as const) {
  test(`Host does not report a lost .git file for a different directory (${state})`, { timeout: 30_000 }, async t => {
    const { root, repo, linked, idle, foreign, otherRepo, db, git, read } = await fixture(t);
    git('worktree', 'remove', '--force', linked);
    git('worktree', 'remove', '--force', foreign);
    db.prepare('DELETE FROM sessions WHERE id = ?').run('session-a');
    const managed = path.dirname(idle);
    const plain = path.join(managed, 'plain');
    fs.mkdirSync(plain);
    const elsewhere = path.join(repo, 'elsewhere');
    fs.mkdirSync(elsewhere);
    if (state === 'unregistered folder') git('worktree', 'remove', '--force', idle);
    else if (state === 'outside managed folder' || state === 'nested below managed folder') {
      git('worktree', 'remove', '--force', idle);
      const checkout = path.join(state === 'outside managed folder' ? elsewhere : plain, 'checkout');
      git('worktree', 'add', '--detach', checkout, 'main');
      fs.rmSync(path.join(checkout, '.git'));
    } else {
      fs.rmSync(idle, { recursive: true });
      if (state === 'folder link' || state === 'managed folder link') {
        fs.symlinkSync(state === 'folder link' ? elsewhere : plain, idle, 'junction');
      } else if (state === 'other linked checkout') git('-C', otherRepo, 'worktree', 'add', '--detach', idle, 'main');
      else {
        fs.mkdirSync(idle);
        if (state === 'other repository') initTestRepo(idle);
        if (state === 'invalid .git folder') fs.mkdirSync(path.join(idle, '.git'));
      }
    }
    const before = fingerprint(root);
    const { items } = await read('cleanup-candidates', { baseRepo: repo });
    assert.deepEqual(items.filter((item: ScannedItem) => item.protectedReason === 'check-unavailable'), []);
    assert.ok(items.every((item: ScannedItem) => ![repo, plain, elsewhere, otherRepo].includes(item.path)));
    const overview = await read('storage-overview');
    assert.deepEqual(overview.repos.flatMap((item: { safePaths: string[] }) => item.safePaths), []);
    assert.equal(overview.unavailableCount, undefined);
    assert.deepEqual(fingerprint(root), before);
  });
}

const closedDirectories = { timeout: 60_000, skip: process.platform === 'win32' || process.getuid?.() === 0 };

async function closedParentFixture(context: TestContext) {
  const base = await fixture(context);
  const { t, root, db, git, invoke } = base;
  const project = async (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    initTestRepo(dir);
    git('-C', dir, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'initial');
    await drizzle(db).insert(recentWorkdirs).values({ path: dir, lastUsedAt: 1 });
    return dir;
  };
  const close = (dir: string, mode = 0) => {
    fs.mkdirSync(dir, { recursive: true });
    t.after(() => fs.chmodSync(dir, 0o700));
    fs.chmodSync(dir, mode);
  };
  const overview = async (dir: string, view = 'closed-parent-view') => {
    const { status, body } = await invoke('worktree:storage-overview:v3', [true, false, view, dir, { forceRefresh: true }]);
    assert.equal(status, 200, JSON.stringify(body));
    return body.result;
  };
  return { ...base, project, close, overview };
}

test('Host marks an overview incomplete once when a managed folder cannot be entered, whatever it holds', closedDirectories, async context => {
  const { profile, db, git, project, close, overview, invoke } = await closedParentFixture(context);
  const expected = { repos: [], unavailableCount: 1, totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin' };
  for (const holds of ['nothing', 'own', 'foreign', 'manual', 'two folders'] as const) {
    const repo = await project('closed-' + holds.replace(' ', '-'));
    const parent = path.join(repo, '.cindy-worktrees');
    const checkout = path.join(parent, 'checkout');
    db.prepare('INSERT INTO sessions (id, source, status, workspace_kind, working_dir, project_dir) VALUES (?, ?, ?, ?, ?, ?)')
      .run('session-' + path.basename(repo), DESKTOP_VISIBLE_SESSION_SOURCES[0], 'archived', 'project', repo, repo);
    if (holds !== 'nothing') git('-C', repo, 'worktree', 'add', '--detach', checkout, 'main');
    if (holds === 'own') db.prepare('UPDATE sessions SET worktree_path = ?, working_dir = ?, project_dir = ? WHERE id = ?').run(checkout, checkout, repo, 'session-idle');
    if (holds === 'foreign') {
      const file = path.join(profile, 'worktrees.json.bak');
      const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
      registry.worktrees['session-c'] = { ...registry.worktrees['session-b'], sessionId: 'session-c', path: checkout, baseRepo: repo, quarantinePath: undefined };
      fs.writeFileSync(file, JSON.stringify(registry));
    }
    close(parent, holds === 'manual' ? 0o600 : 0);
    if (holds === 'two folders') close(path.join(repo, LEGACY_MANAGED_WORKTREE_DIR_NAME));
    const before = fingerprint(path.join(repo, '.git'));
    assert.deepEqual(await overview(repo), expected, holds);
    const candidates = await invoke('worktree:cleanup-candidates:v3', [{ baseRepo: repo, viewId: 'closed-candidates', forceRefresh: true }]);
    assert.equal(candidates.status, 200);
    assert.deepEqual(candidates.body.result.items, [], holds);
    assert.deepEqual(fingerprint(path.join(repo, '.git')), before);
  }
});

test('Host keeps healthy worktrees unchanged beside a managed folder it cannot enter', closedDirectories, async context => {
  const { repo, close, overview, invoke, read } = await closedParentFixture(context);
  await overview(repo);
  const open = await overview(repo);
  const candidates = scannedItems((await read('cleanup-candidates', { baseRepo: repo })).items);
  assert.equal(open.unavailableCount, undefined);
  assert.equal(open.repos[0].idleCount, 1);
  close(path.join(repo, LEGACY_MANAGED_WORKTREE_DIR_NAME));
  const closed = await overview(repo);
  assert.equal(closed.unavailableCount, 1);
  const counts = (item: Record<string, unknown>) => [item.baseRepo, item.idleCount, item.safeCount, item.activeCount, item.candidateCount, item.safePaths];
  assert.deepEqual(closed.repos.map(counts), open.repos.map(counts));
  assert.deepEqual(scannedItems((await read('cleanup-candidates', { baseRepo: repo })).items), candidates);
  for (const [channel, args] of [['worktree:storage-overview', []], ['worktree:storage-overview:v2', [true]]] as const) {
    const legacy = await invoke(channel, [...args]);
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    assert.equal(legacy.body.result.unavailableCount, 1, channel);
  }
});

test('Host does not mark an overview incomplete for other folders or for an unselected project', closedDirectories, async context => {
  const { root, project, close, overview } = await closedParentFixture(context);
  const states: Record<string, (repo: string, parent: string) => void> = {
    absent: () => {},
    open: (_repo, parent) => fs.mkdirSync(parent),
    file: (_repo, parent) => fs.writeFileSync(parent, '', { mode: 0 }),
    'link outside': (_repo, parent) => {
      close(path.join(root, 'closed-outside'));
      fs.symlinkSync(path.join(root, 'closed-outside'), parent);
    },
    'link inside': (repo, parent) => {
      close(path.join(repo, 'closed-inside'));
      fs.symlinkSync(path.join(repo, 'closed-inside'), parent);
    },
    'ordinary folder': repo => close(path.join(repo, 'private')),
    'nested folder': (_repo, parent) => close(path.join(parent, 'private')),
  };
  for (const [state, prepare] of Object.entries(states)) {
    const repo = await project('other-' + state.replace(' ', '-'));
    prepare(repo, path.join(repo, '.cindy-worktrees'));
    assert.equal((await overview(repo)).unavailableCount, undefined, state);
  }
  const unselected = await project('unselected');
  close(path.join(unselected, '.cindy-worktrees'));
  const selected = await project('selected');
  assert.equal((await overview(selected)).unavailableCount, undefined);
});

test('Host treats only a denied managed folder as unchecked and stops waiting when the view is cancelled', { timeout: 60_000, skip: process.platform === 'win32' }, async context => {
  const { t, project, overview, invoke } = await closedParentFixture(context);
  const repo = await project('simulated');
  const parent = path.join(repo, '.cindy-worktrees');
  fs.mkdirSync(parent);
  const lstat = fsp.lstat;
  let respond: () => Promise<never>;
  let checks = 0;
  const mock = context.mock.method(fsp, 'lstat', (target: fs.PathLike, ...rest: unknown[]) => {
    if (target !== parent + path.sep + '.') return Reflect.apply(lstat, fsp, [target, ...rest]);
    checks += 1;
    return respond();
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  for (const [code, count] of [['EACCES', 1], ['EPERM', 1], ['ENOENT', undefined], ['EIO', undefined], ['ETIMEDOUT', undefined]] as const) {
    respond = () => Promise.reject(Object.assign(new Error('synthetic'), { code }));
    checks = 0;
    assert.equal((await overview(repo)).unavailableCount, count, code);
    assert.equal(checks, 1, code);
  }
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<never>();
  t.after(() => release.reject(new Error('synthetic release')));
  respond = () => { started.resolve(); return release.promise; };
  const pending = overview(repo, 'cancelled-view');
  await started.promise;
  const cancelledAt = performance.now();
  assert.equal((await invoke('worktree:storage-overview:v3', [true, true, 'cancelled-view', repo])).status, 200);
  assert.deepEqual((await pending).repos, []);
  assert.ok(performance.now() - cancelledAt < 3_000);
});

const simulatedDirectories = { timeout: 60_000, skip: process.platform === 'win32' };

async function managedCheckFixture(context: TestContext) {
  const base = await closedParentFixture(context);
  const { t, root } = base;
  const lstat = fsp.lstat;
  const real = (target: fs.PathLike) => lstat.call(fsp, target) as Promise<fs.Stats>;
  const state = { calls: [] as string[], active: 0, peak: 0, respond: real };
  const mock = context.mock.method(fsp, 'lstat', async (target: fs.PathLike, ...rest: unknown[]) => {
    const parts = path.relative(root, String(target)).split(path.sep);
    if (parts.length !== 2 || !['.cindy-worktrees', LEGACY_MANAGED_WORKTREE_DIR_NAME].includes(parts[1])) {
      return Reflect.apply(lstat, fsp, [target, ...rest]);
    }
    state.calls.push(String(target));
    state.active += 1;
    state.peak = Math.max(state.peak, state.active);
    try { return await state.respond(target); } finally { state.active -= 1; }
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  let probes = 0;
  const unrelated = () => runBoundedWorkdirOperation(root, 'synthetic-unrelated-' + probes++, 400, async () => 'available');
  const allSlotsAvailable = async () => {
    const release = Promise.withResolvers<void>();
    const holders = [0, 1].map(index => {
      const started = Promise.withResolvers<void>();
      const finished = runBoundedWorkdirOperation(root, 'synthetic-holder-' + index, 5_000, () => {
        started.resolve();
        return release.promise;
      });
      return { finished, ready: Promise.race([started.promise, finished]) };
    });
    try { await Promise.all(holders.map(holder => holder.ready)); } finally { release.resolve(); }
    await Promise.all(holders.map(holder => holder.finished));
  };
  const twoFolders = async (name: string) => {
    const repo = await base.project(name);
    for (const folder of ['.cindy-worktrees', LEGACY_MANAGED_WORKTREE_DIR_NAME]) fs.mkdirSync(path.join(repo, folder));
    return repo;
  };
  return { ...base, state, real, unrelated, allSlotsAvailable, twoFolders };
}

for (const ending of ['timeout', 'cancellation'] as const) {
  test(`Host leaves room for other directory checks when both managed folders hang, and stops after ${ending}`, simulatedDirectories, async context => {
    const { t, state, real, unrelated, allSlotsAvailable, twoFolders, close, overview, invoke } = await managedCheckFixture(context);
    const repo = await twoFolders('hanging');
    const other = await twoFolders('hanging-other');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    state.respond = async target => { started.resolve(); await release.promise; return real(target); };
    const startedAt = performance.now();
    const pending = overview(repo, 'hanging-view');
    await started.promise;
    assert.equal(await unrelated(), 'available');
    if (ending === 'cancellation') {
      assert.equal((await invoke('worktree:storage-overview:v3', [true, true, 'hanging-view', repo])).status, 200);
      assert.deepEqual((await pending).repos, []);
    } else {
      const followers = await Promise.all([pending, overview(repo, 'same-project-view'), overview(other, 'other-project-view')]);
      assert.deepEqual(followers.map(item => item.unavailableCount), [undefined, undefined, undefined]);
      assert.ok(performance.now() - startedAt < 8_000);
      const later = performance.now();
      assert.equal((await overview(other, 'later-view')).unavailableCount, undefined);
      assert.ok(performance.now() - later < 3_000);
    }
    assert.equal(await unrelated(), 'available');
    assert.equal(state.calls.length, 1);
    state.respond = real;
    release.resolve();
    await allSlotsAvailable();
    assert.equal(state.calls.length, 1);
    close(path.join(other, LEGACY_MANAGED_WORKTREE_DIR_NAME));
    if (process.getuid?.() !== 0) assert.equal((await overview(other, 'recovered-view')).unavailableCount, 1);
    assert.equal(state.peak, 1);
  });
}

test('Host checks managed folders one at a time across concurrent overviews without mixing their results', closedDirectories, async context => {
  const { t, state, real, unrelated, twoFolders, close, overview, lifecycle } = await managedCheckFixture(context);
  const open = await twoFolders('concurrent-open');
  const denied = await twoFolders('concurrent-denied');
  close(path.join(denied, LEGACY_MANAGED_WORKTREE_DIR_NAME));
  const views = [open, denied, open, denied];
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = lifecycle.browse.storageOverview;
  let arrivals = 0;
  lifecycle.browse.storageOverview = (...args) => {
    arrivals += 1;
    if (arrivals === views.length) arrived.resolve();
    return original(...args);
  };
  t.after(() => { release.resolve(); lifecycle.browse.storageOverview = original; });
  state.respond = async target => {
    await release.promise;
    assert.equal(await unrelated(), 'available');
    return real(target);
  };
  const pending = Promise.all(views.map((repo, index) => overview(repo, 'concurrent-view-' + index)));
  await Promise.race([arrived.promise, pending]);
  assert.equal(arrivals, views.length);
  assert.equal(state.calls.length, 1);
  release.resolve();
  const results = await pending;
  assert.deepEqual(results.map(item => item.unavailableCount), [undefined, 1, undefined, 1]);
  assert.equal(state.peak, 1);
});

test('Host measures only the registered local session worktree and shares the size cache', { timeout: 15_000 }, async t => {
  const { db, foreign, invoke, priorityCommands } = await fixture(t);
  worktreeProbeMetrics.reset();
  const request = (sessionId: string, viewId: string) =>
    invoke('worktree:current-size:v1', [{ sessionId, viewId }]);
  for (const sessionId of ['session-b', 'missing', 'session-idle']) {
    const result = await request(sessionId, 'unauthorized-size');
    assert.equal(result.status, 200);
    assert.equal(result.body.result, null);
  }
  const responses = await Promise.all([request('session-a', 'own-size-one'), request('session-a', 'own-size-two')]);
  for (const result of responses) {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.result.bytes > 0);
  }
  assert.deepEqual(responses[0].body.result, responses[1].body.result);
  assert.deepEqual((await request('session-a', 'own-size-cached')).body.result, responses[0].body.result);
  assert.equal('approximate' in responses[0].body.result, false);
  const precise = await invoke('worktree:current-size:v2', [{ sessionId: 'session-a', viewId: 'own-size-v2' }]);
  assert.equal(precise.status, 200);
  assert.deepEqual(precise.body.result, { ...responses[0].body.result, approximate: false });
  assert.equal((await invoke('worktree:current-size:v2', [{ sessionId: 'session-a', viewId: 'with-path', path: foreign }])).status, 400);
  assert.deepEqual(worktreeProbeMetrics.snapshot().map(({ key, count }) => [key, count]),
    [[process.platform === 'win32' ? 'current-size:robocopy' : 'current-size:du', 1]]);
  if (process.platform === 'darwin') assert.deepEqual(priorityCommands, ['du']);
  db.prepare("UPDATE sessions SET remote_host_id = 'host-a' WHERE id = 'session-a'").run();
  assert.equal((await request('session-a', 'remote-size')).body.result, null);
  assert.equal((await invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId: 'with-path', path: foreign }])).status, 400);
});

test('unmerged status answers only for local tasks without a pull request and leaves the repository unchanged', { timeout: 20_000 }, async t => {
  const { db, git, repo, linked, idle, invoke } = await fixture(t);
  const read = async (...sessionIds: string[]) => {
    const response = await invoke('worktree:unmerged-status:v1', [{ sessionIds }]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return Object.fromEntries(response.body.result.items.map((item: { sessionId: string; state: string }) => [item.sessionId, item.state]));
  };
  assert.deepEqual(await read('session-a', 'session-idle', 'session-b', 'missing'),
    { 'session-a': 'none', 'session-idle': 'none', 'session-b': 'none', missing: 'none' });

  fs.writeFileSync(path.join(linked, 'feature.txt'), 'feature');
  git('-C', linked, 'add', 'feature.txt');
  const metadata = path.join(repo, '.git');
  const staged = fingerprint(metadata, true);
  assert.deepEqual(await read('session-a'), { 'session-a': 'uncommitted' });
  assert.deepEqual(fingerprint(metadata, true), staged);
  git('-C', linked, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'feature');
  const committed = fingerprint(metadata);
  assert.deepEqual(await read('session-a'), { 'session-a': 'unmerged' });
  assert.deepEqual(fingerprint(metadata), committed);

  worktreeProbeMetrics.reset();
  const addRef = db.prepare(`INSERT INTO session_pr_refs (id, session_id, provider, host, owner, repo, pr_number, url, association_source, removed_at)
    VALUES (?, ?, 'github', 'github.com', 'example', 'demo', ?, 'https://example.invalid/pr', ?, ?)`);
  addRef.run('legacy', 'session-a', 1, 'legacy', null);
  addRef.run('removed', 'session-a', 2, 'explicit', 1);
  assert.deepEqual(await read('session-a'), { 'session-a': 'unmerged' });
  addRef.run('shown', 'session-idle', 3, 'explicit', null);
  assert.deepEqual(await read('session-a'), { 'session-a': 'unmerged' });
  db.prepare("UPDATE sessions SET worktree_path = ? WHERE id = 'session-idle'").run(linked);
  assert.deepEqual(await read('session-a'), { 'session-a': 'none' });
  db.exec("DELETE FROM session_pr_refs; UPDATE sessions SET remote_host_id = 'host-a' WHERE id = 'session-a'");
  assert.deepEqual(await read('session-a'), { 'session-a': 'none' });
  assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
  assert.equal(fs.existsSync(idle), true);

  for (const input of [{ sessionIds: Array(9).fill('session-a') }, { sessionIds: [''] }, { sessionIds: ['session-a'], path: linked }]) {
    assert.equal((await invoke('worktree:unmerged-status:v1', [input])).status, 400);
  }
});

test('current size shares the registered checkout cache with a local borrower', { timeout: 15_000 }, async t => {
  const { db, linked, repo, idle, foreign, invoke, profile } = await fixture(t);
  const update = db.prepare("UPDATE sessions SET status = 'active', worktree_path = NULL, working_dir = ?, project_dir = ? WHERE id = 'session-idle'");
  const measure = (sessionId: string, viewId: string) => invoke('worktree:current-size:v1', [{ sessionId, viewId }]);
  update.run(linked, null);
  worktreeProbeMetrics.reset();
  const [borrowed, own] = await Promise.all([measure('session-idle', 'borrowed'), measure('session-a', 'own')]);
  assert.equal(borrowed.status, 200);
  assert.ok(borrowed.body.result.bytes > 0);
  assert.deepEqual(borrowed.body.result, own.body.result);
  for (const projectDir of [repo, linked]) {
    update.run(linked, projectDir);
    assert.deepEqual((await measure('session-idle', 'borrowed-with-project')).body.result, own.body.result);
  }
  for (const directory of [idle, foreign, path.join(linked, 'subdir')]) {
    update.run(directory, null);
    assert.equal((await measure('session-idle', 'borrowed-rejected')).body.result, null);
  }
  assert.deepEqual(worktreeProbeMetrics.snapshot().map(({ key, count }) => [key, count]),
    [[process.platform === 'win32' ? 'current-size:robocopy' : 'current-size:du', 1]]);

  update.run(linked, null);
  const registry = JSON.parse(fs.readFileSync(path.join(profile, 'worktrees.json.bak'), 'utf8'));
  const registration = registry.worktrees['session-a'];
  fs.writeFileSync(path.join(profile, 'worktrees.json'), JSON.stringify({ worktrees: {
    'session-a': { ...registration, quarantinePath: linked + '-quarantine' },
  } }));
  assert.equal((await measure('session-idle', 'borrowed-quarantined')).body.result, null);
  fs.writeFileSync(path.join(profile, 'worktrees.json'), JSON.stringify({ worktrees: {
    'session-a': { ...registration, ownerStamp: { dataOwnerId: 'synthetic-b' } },
  } }));
  assert.equal((await measure('session-idle', 'borrowed-cross-owner')).body.result, null);
  fs.writeFileSync(path.join(profile, 'worktrees.json'), JSON.stringify(registry));
  db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
  assert.equal((await measure('session-idle', 'borrowed-from-archived')).body.result, null);
});

test('current size accepts a subproject of the registered repository and rejects other checkouts', { timeout: 15_000 }, async t => {
  const { db, repo, linked, foreign, nested, outside, invoke } = await fixture(t);
  const project = path.join(repo, 'apps', 'first');
  fs.mkdirSync(project, { recursive: true });
  const setProject = db.prepare("UPDATE sessions SET project_dir = ? WHERE id = 'session-a'");
  const measure = async (dir: string) => {
    setProject.run(dir);
    const response = await invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId: 'subproject' }]);
    assert.equal(response.status, 200);
    return response.body.result;
  };
  assert.ok((await measure(project))?.bytes > 0);
  for (const dir of [
    outside, path.join(repo, 'directory-alias'), nested, path.join(foreign, 'subdir'),
    path.join(repo, 'missing'), path.join(repo, '.git', 'objects'), 'apps/first',
  ]) {
    assert.equal(await measure(dir), null, dir);
  }
  db.prepare("UPDATE sessions SET worktree_path = ? WHERE id = 'session-a'").run(foreign);
  assert.equal(await measure(project), null);
  db.prepare("UPDATE sessions SET worktree_path = ? WHERE id = 'session-a'").run(linked);
  db.exec("UPDATE sessions SET remote_host_id = 'remote' WHERE id = 'session-a'");
  assert.equal(await measure(project), null);
});

test('current size accepts a borrowed checkout for a subproject of the registered repository', { timeout: 15_000 }, async t => {
  const { db, repo, linked, invoke } = await fixture(t);
  const project = path.join(repo, 'apps', 'first');
  fs.mkdirSync(project, { recursive: true });
  const own = await invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId: 'borrowed-subproject-own' }]);
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.ok(own.body.result.bytes > 0);
  db.prepare("UPDATE sessions SET status = 'active', worktree_path = NULL, working_dir = ?, project_dir = ? WHERE id = 'session-idle'")
    .run(linked, project);
  const borrowed = await invoke('worktree:current-size:v1', [{ sessionId: 'session-idle', viewId: 'borrowed-subproject' }]);
  assert.equal(borrowed.status, 200, JSON.stringify(borrowed.body));
  assert.deepEqual(borrowed.body.result, own.body.result);
});

test('current size measures a registered local checkout without a project directory', { timeout: 15_000 }, async t => {
  const { db, invoke } = await fixture(t);
  db.exec("UPDATE sessions SET project_dir = NULL WHERE id = 'session-a'");
  worktreeProbeMetrics.reset();
  const measure = (viewId: string) => invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId }]);
  const response = await measure('no-project-directory');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.ok(response.body.result.bytes > 0);
  assert.deepEqual((await measure('no-project-directory-cached')).body.result, response.body.result);
  assert.deepEqual(worktreeProbeMetrics.snapshot().map(({ key, count }) => [key, count]),
    [[process.platform === 'win32' ? 'current-size:robocopy' : 'current-size:du', 1]]);
});

test('current size rejects mismatched checkout metadata without a project directory', { timeout: 15_000 }, async t => {
  const { db, git, repo, linked, idle, invoke } = await fixture(t);
  db.exec("UPDATE sessions SET project_dir = NULL WHERE id = 'session-a'");
  worktreeProbeMetrics.reset();
  const rejectMeasurement = async (viewId: string) => {
    const response = await invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId }]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.result, null);
    assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
  };

  const setCheckout = db.prepare("UPDATE sessions SET worktree_path = ? WHERE id = 'session-a'");
  setCheckout.run(idle);
  await rejectMeasurement('wrong-checkout-path');
  setCheckout.run(linked);

  const gitDir = git('-C', linked, 'rev-parse', '--absolute-git-dir').trim();
  const backlink = path.join(gitDir, 'gitdir');
  const originalBacklink = fs.readFileSync(backlink);
  fs.writeFileSync(backlink, path.join(idle, '.git') + '\n');
  await rejectMeasurement('wrong-backlink');
  fs.writeFileSync(backlink, originalBacklink);

  fs.writeFileSync(path.join(gitDir, 'commondir'), path.join(repo, '.git', 'worktrees') + '\n');
  await rejectMeasurement('wrong-common-directory');
});

function pauseSizeAdmission(t: TestContext, client: DbClient) {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const query = client.queryOne.bind(client);
  let reads = 0;
  t.mock.method(client, 'queryOne', async <T>(sql: string, params?: unknown[]) => {
    if (params?.[0] === 'session-a' && ++reads === 2) {
      ready.resolve();
      await release.promise;
    }
    return query<T>(sql, params);
  });
  t.after(() => release.resolve());
  return { ready, release };
}

test('current size rechecks the session before starting an admitted scan', { timeout: 15_000 }, async t => {
  const { db, client, invoke } = await fixture(t);
  worktreeProbeMetrics.reset();
  const { ready, release } = pauseSizeAdmission(t, client);
  const read = invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId: 'before-spawn' }]);
  await ready.promise;
  db.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'").run();
  release.resolve();
  const result = await read;
  assert.equal(result.status, 200);
  assert.equal(result.body.result, null);
  assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
});

test('current size does not start measuring a checkout replaced during session admission', { timeout: 15_000 }, async t => {
  const { db, client, invoke, linked } = await fixture(t);
  db.exec("UPDATE sessions SET project_dir = NULL WHERE id = 'session-a'");
  worktreeProbeMetrics.reset();
  const { ready, release } = pauseSizeAdmission(t, client);
  const read = invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId: 'replace-during-admission' }]);
  await ready.promise;
  const originalDirectory = linked + '-original';
  fs.renameSync(linked, originalDirectory);
  fs.mkdirSync(linked);
  fs.copyFileSync(path.join(originalDirectory, '.git'), path.join(linked, '.git'));
  release.resolve();
  const response = await read;
  assert.equal(response.status, 200);
  assert.equal(response.body.result, null);
  assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
});

for (const change of ['commondir', 'registration', 'borrower-directory', 'borrower-status'] as const) {
  test(`current size rechecks ${change} changed while queued`, { timeout: 15_000 }, async t => {
    const { db, invoke, git, profile, repo, linked, idle } = await fixture(t);
    db.exec("UPDATE sessions SET project_dir = NULL WHERE id = 'session-a'");
    const gitDir = git('-C', linked, 'rev-parse', '--absolute-git-dir').trim();
    worktreeProbeMetrics.reset();
    const release = Promise.withResolvers<void>();
    const blocker = worktreeProbeQueue.enqueue(() => release.promise);
    t.after(() => release.resolve());
    const queued = Promise.withResolvers<void>();
    const enqueue = worktreeProbeQueue.enqueue.bind(worktreeProbeQueue);
    t.mock.method(worktreeProbeQueue, 'enqueue', (probe: () => Promise<unknown>, signal?: AbortSignal) => {
      const result = enqueue(probe, signal);
      queued.resolve();
      return result;
    });
    const borrower = change === 'borrower-directory' || change === 'borrower-status';
    if (borrower) db.prepare("UPDATE sessions SET status = 'active', worktree_path = NULL, working_dir = ?, project_dir = NULL WHERE id = 'session-idle'").run(linked);
    const read = invoke('worktree:current-size:v1', [{ sessionId: borrower ? 'session-idle' : 'session-a', viewId: 'changed-while-queued' }]);
    await queued.promise;
    if (change === 'commondir') fs.writeFileSync(path.join(gitDir, 'commondir'), path.join(repo, '.git', 'worktrees') + '\n');
    else if (change === 'registration') fs.writeFileSync(path.join(profile, 'worktrees.json'), JSON.stringify({ worktrees: {} }));
    else if (change === 'borrower-directory') db.prepare("UPDATE sessions SET working_dir = ? WHERE id = 'session-idle'").run(idle);
    else db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-idle'");
    release.resolve();
    await blocker;
    const response = await read;
    assert.equal(response.status, 200);
    assert.equal(response.body.result, null);
    assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
  });
}

test('closing the IPC request aborts the current size subscriber', { timeout: 15_000 }, async t => {
  const { invoke, lifecycle } = await fixture(t);
  const ready = Promise.withResolvers<AbortSignal>();
  const cancelled = Promise.withResolvers<void>();
  const original = lifecycle.browse.currentSize;
  lifecycle.browse.currentSize = async (_sessionId, _input, signal) => {
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    ready.resolve(signal);
    await cancelled.promise;
    return null;
  };
  t.after(() => { cancelled.resolve(); lifecycle.browse.currentSize = original; });
  const controller = new AbortController();
  const read = invoke('worktree:current-size:v1', [{ sessionId: 'session-a', viewId: 'ipc-close' }], controller.signal);
  const signal = await ready.promise;
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  await cancelled.promise;
  assert.equal(signal.aborted, true);
});

test('Host checks managed worktrees whose file listing exceeds the regular Git read limit', { timeout: 90_000 }, async t => {
  const { repo, idle, invoke } = await fixture(t);
  const inIdle = (args: string[], input?: string) => execFileSync('git', args, { cwd: idle, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  const blob = inIdle(['hash-object', '-w', '--stdin'], '').trim();
  const folder = Array.from({ length: 4 }, () => 'n'.repeat(190)).join('/');
  const names = Array.from({ length: 5_600 }, (_, index) => folder + '/' + index);
  inIdle(['update-index', '--index-info'], names.map(name => `100644 ${blob}\t${name}\n`).join(''));
  inIdle(['update-index', '--skip-worktree', '--stdin'], names.join('\n') + '\n');
  inIdle(['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=', 'commit', '-qm', 'large']);
  assert.ok(inIdle(['ls-files', '-v', '-z']).length > 4 * 1024 * 1024);
  const response = await invoke('worktree:cleanup-candidates:v3', [{ baseRepo: repo, viewId: 'large-listing', currentPath: idle }]);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const candidate = response.body.result.items.find((item: { path: string }) => item.path === idle);
  assert.notEqual(candidate.protectedReason, 'check-unavailable');
  assert.equal(candidate.unchecked, undefined);
  assert.equal(candidate.dirtyFiles, 0);

  const size = await invoke('worktree:candidate-size:v1', [{ viewId: 'large-listing', path: idle }]);
  assert.equal(size.status, 200, JSON.stringify(size.body));
  assert.ok(size.body.result.bytes > 0);
  const unknownView = await invoke('worktree:candidate-size:v1', [{ viewId: 'other-view', path: idle }]);
  assert.equal(unknownView.body.result, null);
});

test('Host scope hides foreign registrations and the passive summary never browses checkouts', { timeout: 25_000 }, async t => {
  const { repo, idle, outside, foreign, invoke } = await fixture(t);
  const response = await invoke('worktree:cleanup-candidates:v3', [{ baseRepo: repo, viewId: 'scoped-clearance', currentPath: foreign }]);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const candidates = response.body.result;
  assert.equal(candidates.candidateCount, candidates.items.length);
  assert.ok(candidates.items.some((item: { path: string }) => item.path === idle));
  assert.ok(candidates.items.every((item: { path: string }) => item.path !== foreign && item.path !== outside));
  const legacy = await invoke('worktree:cleanup-candidates:v2', [{ baseRepo: repo }]);
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.ok(legacy.body.result.items.some((item: { path: string }) => item.path === idle));
  assert.ok(!legacy.body.result.items.some((item: { path: string }) => [foreign, outside].includes(item.path)));
  assert.equal(legacy.body.result.candidateCount, undefined);
  worktreeProbeMetrics.reset();
  const clutter = await invoke('worktree:workspace-clutter-summary:v3', [{ baseRepo: repo }]);
  assert.equal(clutter.status, 200);
  assert.equal(clutter.body.result.countsPartial, true);
  assert.ok(!clutter.body.result.protectedWorktreePaths.includes(foreign));
  assert.deepEqual(worktreeProbeMetrics.snapshot(), []);
});

test('Host Git navigation reads under hold without changing the profile, SQLite or Git', { timeout: 30_000 }, async t => {
  const { root, repo, linked, idle, foreign, quarantine, outside, nested, db, outcomes, invoke, read } =
    await fixture(t, { nonRepoRoots: 25 });
  const before = fingerprint(root);
  const changes = db.prepare('SELECT total_changes() AS count');
  const beforeChanges = changes.get();
  assert.deepEqual(await read('list-branches', { baseRepo: repo }), {
    branches: ['cindy/foreign', 'cindy/idle', 'cindy/linked', 'feature/one', 'main', 'outside'], current: 'main',
  });
  assert.match((await read('suggest-name', { baseRepo: repo })).name, /\S/);
  assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: false, state: 'clean' });
  assert.deepEqual(await read('removal-preview', 'session-b'), { hasWorktree: false, dirty: false });
  const candidates = await read('cleanup-candidates', { baseRepo: repo });
  assert.deepEqual(candidates.items.map((item: { path: string; protectedReason?: string }) =>
    [item.path, item.protectedReason]), [[idle, undefined], [linked, 'running-session']]);
  const clutter = await read('workspace-clutter-summary', { baseRepo: repo });
  assert.equal(clutter.worktreeCount, 2);
  assert.deepEqual(clutter.protectedWorktreePaths, [linked]);
  assert.equal(clutter.idleWorktreeCount, 1);
  const clutterV3 = await read('workspace-clutter-summary:v3', { baseRepo: repo });
  assert.equal(clutterV3.countsPartial, true);
  assert.ok(clutterV3.sizeMeasuredAt === undefined || Number.isFinite(clutterV3.sizeMeasuredAt));
  const storage = await read('storage-overview');
  assert.deepEqual(storage.repos.map((item: { baseRepo: string; idleCount: number; safePaths: string[] }) =>
    [item.baseRepo, item.idleCount, item.safePaths]), [[repo, 1, [idle]]]);
  assert.equal((await read('detect-cwd', { cwd: linked })).isInsideWorktree, true);
  assert.equal((await read('detect-cwd', { cwd: repo })).supportsCheckout, false);
  const policyRead = findHostIpcEntry('worktree:get-auto-cleanup-policy');
  const policyWrite = findHostIpcEntry('worktree:set-auto-cleanup-policy');
  assert.ok(policyRead && policyWrite, 'auto-cleanup policy GET and SET move together');
  for (const entry of [policyRead, policyWrite]) {
    assert.deepEqual([entry.audience, entry.sender, entry.nativeOnly, entry.documentScope],
      [['local'], 'trusted-app-renderer', true, 'connection'], entry.channel);
  }
  assert.deepEqual([policyRead.access, policyRead.awaitsAcceptedWork, policyRead.params],
    ['read', undefined, []]);
  assert.deepEqual([policyWrite.access, policyWrite.awaitsAcceptedWork, policyWrite.params.length],
    ['write', true, 1]);
  assert.deepEqual(policyWrite.result, policyRead.result);
  const provisioning = await read('provisioning:list');
  assert.deepEqual(provisioning.map((item: { sessionId: string; interruptedOnRestart?: boolean }) =>
    [item.sessionId, item.interruptedOnRestart]), [['session-a', true]]);

  for (const channel of ['list-branches', 'suggest-name', 'cleanup-candidates', 'workspace-clutter-summary']) {
    for (const baseRepo of [outside, foreign, path.join(quarantine, 'subdir')]) {
      const rejection = await invoke('worktree:' + channel, [{ baseRepo }]);
      assert.equal(rejection.status, 403, channel + ' ' + baseRepo);
      assert.equal(rejection.body.error.code, 'PERMISSION_DENIED');
    }
  }
  for (const cwd of [path.join(repo, 'directory-alias'), nested, foreign, quarantine,
    path.join(foreign, 'subdir'), path.join(quarantine, 'subdir')]) {
    const rejection = await invoke('worktree:detect-cwd', [{ cwd }]);
    assert.equal(rejection.status, 403, cwd);
  }
  assert.equal((await invoke('worktree:detect-cwd', [{ cwd: repo, other: 'unexpected' }])).status, 400);
  assert.equal(outcomes.includes('result_mismatch'), false);
  assert.deepEqual(changes.get(), beforeChanges);
  assert.deepEqual(fingerprint(root), before);
});

test('Host distinguishes unverified checkouts from missing managed Git registrations', { timeout: 30_000 }, async context => {
  const { root, repo, linked, idle, foreign, read } = await fixture(context);
  fs.rmSync(path.join(linked, '.git'));
  assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: true, state: 'check-failed' });

  for (const checkout of [linked, idle, foreign]) fs.rmSync(checkout, { recursive: true });
  const before = fingerprint(root);
  assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: false, dirty: false });
  assert.deepEqual(await read('removal-preview', 'session-b'), { hasWorktree: false, dirty: false });
  const candidates = await read('cleanup-candidates', { baseRepo: repo });
  assert.deepEqual(candidates.items.map((item: { path: string; category: string; protectedReason?: string; unchecked?: boolean }) =>
    [item.path, item.category, item.protectedReason, item.unchecked]), [
    [idle, 'caution', undefined, true], [linked, 'protected', 'running-session', undefined],
  ]);
  const storage = await read('storage-overview');
  assert.deepEqual(storage.repos.map((item: { baseRepo: string; safePaths: string[] }) =>
    [item.baseRepo, item.safePaths]), [[repo, []]]);
  assert.deepEqual(fingerprint(root), before);
});

const CLEANUP_READS = ['removal-preview', 'cleanup-candidates', 'storage-overview'] as const;
function cleanupRequest(channel: typeof CLEANUP_READS[number], repo: string) {
  if (channel === 'removal-preview') return ['session-a'];
  if (channel === 'cleanup-candidates') return [{ baseRepo: repo }];
  return [];
}

function gitReadFingerprint(repo: string, splitIndex: boolean) {
  return fingerprint(repo, true).map(entry =>
    splitIndex && /^\.git\/(?:worktrees\/[^/]+\/)?sharedindex\.[0-9a-f]+$/.test(entry.file)
      ? { ...entry, mtime: null } : entry);
}

for (const kind of ['lfs', 'split-index']) {
  test(`Host cleanup reads under hold preserve ${kind} user state and report unstaged edits`, { timeout: 30_000 }, async t => {
    const { db, git, profile, repo, linked, idle, read } = await fixture(t);
    db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
    const tracked = path.join(linked, 'tracked.bin');
    const inCheckout = (...args: string[]) => git('-C', linked, ...args);
    if (kind === 'lfs') {
      git('lfs', 'install', '--local', '--skip-repo');
      inCheckout('lfs', 'track', '*.bin');
      inCheckout('add', '.gitattributes');
    }
    fs.writeFileSync(tracked, 'initial');
    inCheckout('add', 'tracked.bin');
    inCheckout('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'tracked file');
    git('update-ref', 'refs/heads/main', inCheckout('rev-parse', 'HEAD').trim());
    if (kind === 'split-index') inCheckout('update-index', '--split-index');
    const gitDir = inCheckout('rev-parse', '--absolute-git-dir').trim();
    const sharedIndexes = fs.readdirSync(gitDir).filter(name => name.startsWith('sharedindex.'));
    assert.equal(sharedIndexes.length > 0, kind === 'split-index');
    const past = new Date(Date.now() - 86_400_000);
    const profileBefore = fingerprint(profile, true);

    if (kind === 'lfs') {
      fs.utimesSync(tracked, past, past);
      const before = gitReadFingerprint(repo, false);
      assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: true, state: 'dirty' });
      assert.deepEqual(gitReadFingerprint(repo, false), before);
      assert.deepEqual(fingerprint(profile, true), profileBefore);
    }

    for (const [i, channel] of CLEANUP_READS.entries()) {
      await t.test(channel, async () => {
        const content = 'edited' + i;
        fs.writeFileSync(tracked, content);
        fs.utimesSync(tracked, past, past);
        for (const name of sharedIndexes) fs.utimesSync(path.join(gitDir, name), past, past);
        const before = gitReadFingerprint(repo, kind === 'split-index');
        const result = await read(channel, ...cleanupRequest(channel, repo));
        assert.deepEqual(gitReadFingerprint(repo, kind === 'split-index'), before);
        assert.deepEqual(fingerprint(profile, true), profileBefore);
        if (channel === 'removal-preview') {
          assert.deepEqual(result, { hasWorktree: true, dirty: true, state: 'dirty' });
        } else if (channel === 'cleanup-candidates') {
          const item = result.items.find((entry: { path: string }) => entry.path === linked);
          assert.equal(item?.category, 'caution');
          assert.equal(item?.dirtyFiles, 1);
        } else {
          assert.equal(result.unavailableCount, undefined);
          assert.deepEqual(result.repos.map((item: { safePaths: string[] }) => item.safePaths), [[idle]]);
        }
      });
    }

  });
}

for (const config of ['explicit split-index false', 'global LFS']) {
  test(`ordinary checkouts stay clean with ${config}`, { timeout: 30_000 }, async t => {
    const { t: cleanup, root, db, git, repo, linked, idle, read } = await fixture(t);
    db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
    if (config === 'global LFS') {
      const previous = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'isolated.gitconfig');
      cleanup.after(() => {
        if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = previous;
      });
      git('lfs', 'install', '--skip-repo');
      assert.ok(git('config', '--global', '--get', 'filter.lfs.process').includes('git-lfs'));
    } else {
      git('config', '--local', 'core.splitIndex', 'false');
    }
    const before = fingerprint(root, true);
    assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: false, state: 'clean' });
    const candidates = await read('cleanup-candidates', { baseRepo: repo });
    assert.deepEqual(candidates.items.filter((item: { category: string }) => item.category === 'safe')
      .map((item: { path: string }) => item.path).sort(), [idle, linked].sort());
    const storage = await read('storage-overview');
    assert.equal(storage.unavailableCount, undefined);
    assert.deepEqual(storage.repos[0].safePaths.sort(), [idle, linked].sort());
    assert.deepEqual(fingerprint(root, true), before);
  });
}

test('Host status reads ignore a Python clean filter and leave the checkout and profile intact', { timeout: 30_000 }, async t => {
  const { root, db, git, profile, repo, linked, idle, read } = await fixture(t);
  db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
  const inCheckout = (...args: string[]) => git('-C', linked, ...args);
  const tracked = path.join(linked, 'tracked.txt');
  fs.writeFileSync(path.join(linked, '.gitattributes'), 'tracked.txt filter=normalize\n');
  fs.writeFileSync(tracked, 'initial\n');
  inCheckout('add', '.gitattributes', 'tracked.txt');
  inCheckout('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'track text');
  git('update-ref', 'refs/heads/main', inCheckout('rev-parse', 'HEAD').trim());
  git('config', 'extensions.worktreeConfig', 'true');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  inCheckout('config', '--worktree', 'filter.normalize.clean',
    `PYTHONPYCACHEPREFIX=.cache/pyc ${python} -c 'import sys; sys.stdout.buffer.write(sys.stdin.buffer.read().replace(bytes((13, 10)), bytes((10,))))'`);
  inCheckout('config', '--worktree', 'filter.normalize.required', 'true');
  fs.writeFileSync(tracked, 'edited!\n');
  const past = new Date(Date.now() - 86_400_000);
  fs.utimesSync(tracked, past, past);
  const cache = path.join(linked, '.cache');
  const profileBefore = fingerprint(profile, true);
  const before = fingerprint(root, true);

  for (const channel of CLEANUP_READS) {
    await t.test(channel, async () => {
      const result = await read(channel, ...cleanupRequest(channel, repo));
      try {
        assert.equal(fs.existsSync(cache), false, 'custom clean filter wrote a project cache');
        assert.deepEqual(fingerprint(root, true), before);
        assert.deepEqual(fingerprint(profile, true), profileBefore);
      } finally {
        fs.rmSync(cache, { recursive: true, force: true });
      }
      if (channel === 'removal-preview') {
        assert.deepEqual(result, { hasWorktree: true, dirty: true, state: 'dirty' });
      } else if (channel === 'cleanup-candidates') {
        const item = result.items.find((entry: { path: string }) => entry.path === linked);
        assert.equal(item?.category, 'caution');
        assert.equal(item?.dirtyFiles, 1);
      } else {
        assert.equal(result.unavailableCount, undefined);
        assert.deepEqual(result.repos[0].safePaths, [idle]);
      }
    });
  }
});

test('the shared status probe protects a checkout with a populated submodule', { timeout: 30_000 }, async t => {
  const { root, db, git, repo, linked, idle, read } = await fixture(t);
  db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
  const inCheckout = (...args: string[]) => git('-C', linked, ...args);
  const target = inCheckout('rev-parse', 'HEAD').trim();
  inCheckout('update-index', '--add', '--cacheinfo', '160000,' + target + ',child');
  inCheckout('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'reference submodule');
  fs.mkdirSync(path.join(linked, 'child'));
  assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: false, state: 'clean' });

  initTestRepo(path.join(linked, 'child'));
  const before = fingerprint(root, true);
  assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: true, state: 'check-failed' });
  const candidates = await read('cleanup-candidates', { baseRepo: repo });
  const candidate = candidates.items.find((item: { path: string }) => item.path === linked);
  assert.equal(candidate?.category, 'protected');
  assert.equal(candidate?.protectedReason, 'check-unavailable');
  const storage = await read('storage-overview');
  assert.equal(storage.unavailableCount, 1);
  assert.deepEqual(storage.repos[0].safePaths, [idle]);
  assert.equal(storage.totalIdleBytes, storage.safeReclaimableBytes);
  assert.deepEqual(fingerprint(root, true), before);
});

test('an unreadable checkout index is protected and excluded from reclaimable storage', { timeout: 30_000 }, async t => {
  const { root, db, git, repo, linked, idle, read } = await fixture(t);
  db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
  const index = git('-C', linked, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim();
  fs.writeFileSync(index, 'invalid index header');
  const before = fingerprint(root, true);

  assert.deepEqual(await read('removal-preview', 'session-a'), { hasWorktree: true, dirty: true, state: 'check-failed' });
  const candidates = await read('cleanup-candidates', { baseRepo: repo });
  const rejected = candidates.items.find((item: { path: string }) => item.path === linked);
  assert.equal(rejected?.category, 'protected');
  assert.equal(rejected?.protectedReason, 'check-unavailable');
  const sizeOf = async (directory: string) =>
    (await read('candidate-size:v1', { viewId: 'test-candidates', path: directory })).bytes;
  assert.ok(await sizeOf(rejected.path) > 0);
  const remainingBytes = await sizeOf(idle);
  assert.ok(remainingBytes > 0);
  const storage = await read('storage-overview');
  assert.equal(storage.unavailableCount, 1);
  assert.deepEqual(storage.repos[0].safePaths, [idle]);
  assert.equal(storage.totalIdleBytes, remainingBytes);
  assert.equal(storage.safeReclaimableBytes, remainingBytes);
  assert.deepEqual(fingerprint(root, true), before);
});

test('Host detect-cwd bounds linked checkout metadata and keeps normal results', { timeout: 30_000 }, async t => {
  const { linked, nested, git, invoke, read } = await fixture(t);
  const gitDir = git('-C', linked, 'rev-parse', '--absolute-git-dir').trim();
  const pointerPath = path.join(linked, '.git');
  const commonPath = path.join(gitDir, 'commondir');
  const headPath = path.join(gitDir, 'HEAD');
  const metadataPaths = [pointerPath, commonPath, headPath];
  const wholeReads: string[] = [];
  const readFile = fsp.readFile;
  t.mock.method(fsp, 'readFile', ((file, options) => {
    if (typeof file === 'string' && metadataPaths.includes(file)) wholeReads.push(file);
    return readFile(file, options);
  }) as typeof fsp.readFile);
  const detect = () => read('detect-cwd', { cwd: linked });
  const expected = {
    isGitRepo: true, isInsideWorktree: true, gitInstalled: true,
    supportsRecoveryKeyDiscard: true, supportsCheckout: false, repoRoot: linked, currentBranch: 'cindy/linked',
  };
  assert.deepEqual(await detect(), expected);
  assert.deepEqual(await detect(), expected);

  for (const file of metadataPaths) {
    const original = fs.readFileSync(file);
    try {
      replaceMetadata(file, Buffer.concat([original, Buffer.alloc(8192, 0x20)]));
      const response = await invoke('worktree:detect-cwd', [{ cwd: linked }]);
      assert.ok(response.status === 403 || (response.status === 200 && !response.body.result.currentBranch),
        path.basename(file) + ' ' + JSON.stringify(response));
    } finally {
      replaceMetadata(file, original);
    }
  }
  const pointer = fs.readFileSync(pointerPath);
  try {
    const foreignGitDir = git('-C', nested, 'rev-parse', '--absolute-git-dir').trim();
    replaceMetadata(pointerPath, 'gitdir: ' + foreignGitDir + '\n');
    assert.equal((await invoke('worktree:detect-cwd', [{ cwd: linked }])).status, 403);
  } finally {
    replaceMetadata(pointerPath, pointer);
  }
  assert.deepEqual(await detect(), expected);
  assert.deepEqual(wholeReads, [], 'Host must not read entire Git metadata files on normal or repeated requests');
});

test('Host detect-cwd reports when Git is not installed', {
  skip: process.platform === 'win32' && 'Windows searches system directories in addition to PATH', timeout: 15_000,
}, async t => {
  const { t: cleanup, root, repo, read } = await fixture(t);
  const previous = process.env.PATH;
  const empty = fs.mkdtempSync(path.join(root, 'empty-path-'));
  process.env.PATH = empty;
  cleanup.after(() => { process.env.PATH = previous; });
  const detected = await read('detect-cwd', { cwd: repo });
  assert.equal(detected.gitInstalled, false);
  assert.equal(detected.isGitRepo, false);
});

test('Host drops the result of a read admitted for a previous owner', { timeout: 15_000 }, async t => {
  const { repo, lifecycle, invoke, switchOwner } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const original = lifecycle.browse.listBranches;
  lifecycle.browse.listBranches = async (dir, budget) => {
    const result = await original(dir, budget);
    entered.resolve();
    await finish.promise;
    return result;
  };
  const pending = invoke('worktree:list-branches', [{ baseRepo: repo }]);
  await Promise.race([entered.promise, pending.then(() => assert.fail('Read returned before entering the handler'))]);
  switchOwner();
  finish.resolve();
  const stale = await pending;
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'owner_scope_changed');
});

test('Host branch list enforces the Git output and time ceilings', {
  skip: process.platform === 'win32' && 'POSIX executable fixture', timeout: 26_000,
}, async t => {
  const { t: cleanup, root, repo, invoke } = await fixture(t);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const shim = fs.mkdtempSync(path.join(root, 'git-shim-'));
  const modeFile = path.join(shim, 'mode');
  const timeoutCompleted = path.join(shim, 'timeout-completed');
  fs.writeFileSync(path.join(shim, 'git'), [
    '#!' + process.execPath,
    "const args = process.argv.slice(2);",
    "const fs = require('node:fs');",
    "const mode = fs.readFileSync(" + JSON.stringify(modeFile) + ", 'utf8');",
    "if (args.includes('--format=%(refname:short)')) {",
    "  if (mode === 'timeout') { setTimeout(() => {",
    "    fs.writeFileSync(" + JSON.stringify(timeoutCompleted) + ", 'completed');",
    "    process.stdout.write('main' + String.fromCharCode(10));",
    "  }, 13000); }",
    "  else { process.stdout.write('main\\n'); process.stderr.write(Buffer.alloc(5 * 1024 * 1024, 120)); }",
    "} else {",
    "  const git = require('node:child_process').spawnSync(" + JSON.stringify(realGit) + ", args, { stdio: 'inherit' });",
    "  process.exitCode = git.status ?? 1;",
    "}",
    "",
  ].join('\n'), { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = shim + path.delimiter + previous;
  cleanup.after(() => { process.env.PATH = previous; });
  for (const mode of ['overflow', 'timeout']) {
    fs.writeFileSync(modeFile, mode);
    const result = await invoke('worktree:list-branches', [{ baseRepo: repo }]);
    assert.equal(result.status, 500, mode);
    assert.equal(result.body.error.code, 'INTERNAL');
  }
  assert.equal(fs.existsSync(timeoutCompleted), false, 'the timed-out child was stopped');
});

test('Host worktree:list-sparse-profiles reads repo-configured profiles within read scope', { timeout: 15_000 }, async t => {
  const { repo, otherRepo, read, invoke } = await fixture(t);
  assert.deepEqual(await read('list-sparse-profiles', { baseRepo: repo }), {
    profiles: [],
  });
  fs.mkdirSync(path.join(repo, '.cindy'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.cindy', 'worktree-profiles.json'), JSON.stringify({
    schema_version: 1,
    default_profile: 'docs',
    profiles: {
      docs: { summary: 'Docs only', sparse_mode: 'cone', sparse_paths: ['docs'] },
    },
  }));
  const listed = await read('list-sparse-profiles', { baseRepo: repo });
  assert.equal(listed.defaultProfile, 'docs');
  assert.deepEqual(listed.profiles, [
    { id: 'docs', summary: 'Docs only', pathCount: 1 },
  ]);
  const denied = await invoke('worktree:list-sparse-profiles', [{ baseRepo: otherRepo }]);
  assert.equal(denied.status, 403);
});

test('Host cleanup reads never start fsmonitor and trip consecutive timeout circuit through boundedStatusGit', { timeout: 120_000 }, async t => {
  const { root, db, git, repo, linked, idle, lifecycle, read } = await fixture(t);
  db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'session-a'");
  const extraIdle: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const wt = path.join(repo, '.cindy-worktrees', `idle-extra-${i}`);
    git('worktree', 'add', '-b', `cindy/idle-extra-${i}`, wt, 'main');
    extraIdle.push(wt);
  }
  const allOwned = [linked, idle, ...extraIdle];
  const markerPath = path.join(root, 'host-fsmonitor-hook.marker');
  const hookScriptPath = path.join(root, 'host-fsmonitor-hook.cjs');

  const isDaemonRunning = (cwd: string): boolean => {
    try {
      git('-C', cwd, 'fsmonitor--daemon', 'status');
      return true;
    } catch {
      return false;
    }
  };
  const stopDaemonQuietly = (cwd: string): void => {
    try {
      git('-C', cwd, 'fsmonitor--daemon', 'stop');
    } catch {
    }
  };

  try {
    git('config', 'core.fsmonitor', 'true');
    const healthyCandidates = await read('cleanup-candidates', { baseRepo: repo });
    assert.equal(healthyCandidates.items.length, allOwned.length);
    assert.equal(healthyCandidates.items.every((item: { category: string }) => item.category === 'safe'), true);
    for (const wt of allOwned) assert.equal(isDaemonRunning(wt), false);

    fs.writeFileSync(
      hookScriptPath,
      `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\n`,
    );
    git('config', 'extensions.worktreeConfig', 'true');
    git('-C', idle, 'config', '--worktree', 'core.fsmonitor', `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScriptPath)}`);
    git('config', '--unset', 'core.fsmonitor');

    const hookChecked = await read('cleanup-candidates', { baseRepo: repo });
    assert.equal(hookChecked.items.length, allOwned.length);
    assert.equal(fs.existsSync(markerPath), false);

    const wrapForExpiredStatus = <T extends Parameters<typeof lifecycle.browse.cleanupCandidates>[1]>(input: T) => {
      let resolvedOwned = 0;
      let statusPhase = false;
      let expiredAt = 0;
      let deadlineReadsInStatusPhase = 0;
      const wrappedBudget = input.backgroundGitBudget?.() ?? { ...input.budget };
      Object.defineProperty(wrappedBudget, 'deadlineAtMs', {
        enumerable: true,
        configurable: true,
        get() {
          if (statusPhase) {
            deadlineReadsInStatusPhase += 1;
            return expiredAt;
          }
          return input.budget.deadlineAtMs;
        },
      });
      const wrapped: T = {
        ...input,
        backgroundGitBudget: () => wrappedBudget,
        resolveCheckout: async (candidate: string, signal?: AbortSignal) => {
          const checkout = await input.resolveCheckout(candidate, signal);
          if (checkout) {
            resolvedOwned += 1;
            if (resolvedOwned >= allOwned.length) {
              expiredAt = performance.now() - 1;
              statusPhase = true;
            }
          }
          return checkout;
        },
      };
      return { wrapped, getDeadlineReadsInStatusPhase: () => deadlineReadsInStatusPhase };
    };

    const originalCleanupCandidates = lifecycle.browse.cleanupCandidates;
    const candidateDeadlineCounters: Array<() => number> = [];
    lifecycle.browse.cleanupCandidates = async (dir, input, ...options) => {
      const { wrapped, getDeadlineReadsInStatusPhase } = wrapForExpiredStatus(input);
      try {
        return await originalCleanupCandidates(dir, wrapped, ...options);
      } finally {
        candidateDeadlineCounters.push(getDeadlineReadsInStatusPhase);
      }
    };
    try {
      const timedOutCandidates = await read('cleanup-candidates', { baseRepo: repo });
      assert.equal(timedOutCandidates.items.length, allOwned.length);
      assert.equal(
        timedOutCandidates.items.every(
          (item: { category: string; protectedReason?: string }) =>
            item.category === 'protected' && item.protectedReason === 'check-unavailable',
        ),
        true,
      );
      const candidateStatusDeadlineReads = candidateDeadlineCounters.reduce((sum, readCount) => sum + readCount(), 0);
      assert.ok(candidateStatusDeadlineReads > 0);
      assert.ok(candidateStatusDeadlineReads < allOwned.length * 2);
    } finally {
      lifecycle.browse.cleanupCandidates = originalCleanupCandidates;
    }

    const originalStorageOverview = lifecycle.browse.storageOverview;
    const overviewDeadlineCounters: Array<() => number> = [];
    lifecycle.browse.storageOverview = async (repos, ...options) => {
      const wrappedRepos = new Map(repos);
      const readers: Array<() => number> = [];
      for (const [key, scope] of repos) {
        const { wrapped, getDeadlineReadsInStatusPhase } = wrapForExpiredStatus(scope);
        wrappedRepos.set(key, wrapped);
        readers.push(getDeadlineReadsInStatusPhase);
      }
      try {
        return await originalStorageOverview(wrappedRepos, ...options);
      } finally {
        overviewDeadlineCounters.push(...readers);
      }
    };
    try {
      const cooled = await read('storage-overview');
      assert.equal(cooled.unavailableCount, 1);
      assert.deepEqual(cooled.repos, []);
      assert.equal(overviewDeadlineCounters.reduce((sum, count) => sum + count(), 0), 0);
      const realNow = Date.now;
      t.mock.method(Date, 'now', () => realNow() + 60_000);
      const overview = await read('storage-overview');
      assert.equal(overview.unavailableCount, allOwned.length);
      assert.equal(overview.repos[0].candidateCount, allOwned.length);
      assert.deepEqual(overview.repos[0].safePaths, []);
      const overviewStatusDeadlineReads = overviewDeadlineCounters.reduce((sum, readCount) => sum + readCount(), 0);
      assert.ok(overviewStatusDeadlineReads > 0);
      assert.ok(overviewStatusDeadlineReads < allOwned.length * 2);
    } finally {
      lifecycle.browse.storageOverview = originalStorageOverview;
    }
  } finally {
    for (const wt of [repo, ...allOwned]) stopDaemonQuietly(wt);
  }
});

for (const protection of ['none', 'locked', 'keep'] as const) {
  test(`Host reports a managed worktree with a symlinked .git as unchecked (${protection})`, { timeout: 30_000 }, async t => {
    const { root, repo, idle, git, read } = await fixture(t);
    const target = path.join(repo, '.cindy-worktrees', 'symlinked');
    const metadata = path.join(repo, '.git', 'worktrees', 'symlinked');
    for (const dir of [target, metadata]) fs.mkdirSync(dir);
    git('branch', 'cindy/symlinked', 'main');
    fs.writeFileSync(path.join(metadata, 'HEAD'), 'ref: refs/heads/cindy/symlinked\n');
    fs.writeFileSync(path.join(metadata, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(metadata, 'gitdir'), path.join(target, '.git').split(path.sep).join('/') + '\n');
    fs.symlinkSync(path.join(repo, '.git'), path.join(target, '.git'), 'junction');
    if (protection === 'locked') fs.writeFileSync(path.join(metadata, 'locked'), '');
    if (protection === 'keep') fs.writeFileSync(path.join(target, '.worktree-keep'), '');
    const before = fingerprint(root);
    const { items } = await read('cleanup-candidates', { baseRepo: repo });
    const find = (dir: string) => items.find((item: { path: string }) => item.path === dir);
    assert.equal(find(idle)?.category, 'safe');
    assert.deepEqual([find(target)?.category, find(target)?.protectedReason, find(target)?.unchecked],
      ['protected', 'check-unavailable', true]);
    const overview = await read('storage-overview');
    assert.deepEqual(overview.repos.flatMap((item: { safePaths: string[] }) => item.safePaths), [idle]);
    assert.equal(overview.unavailableCount, 1);
    assert.deepEqual(fingerprint(root), before);
  });
}
