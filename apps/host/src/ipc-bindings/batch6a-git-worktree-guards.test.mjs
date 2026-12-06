/*
 * 测试价值
 * - 生产入口：Desktop Host IPC proxy → 回环 HTTP → 通用 route → git-worktree 生产绑定、真实 git 仓库、
 *   真实 worktree 注册表/资料目录与临时 SQLite。
 * - 依据／缺口：6A 首轮复审发现 hold 下 Git 读会写仓库、资料读会恢复 .bak 并建目录、路径只做语法校验、
 *   注册表跨账号共享、取消后仍派发 Git；复审又发现 status 比较内容、递归子模块以及 merge-tree（自定义
 *   merge driver、renormalize）会运行可写仓库的外部程序。这里逐项给出可复现的反例。
 * - 最小失败输入：ahead/behind 各 1 的合成仓库、只有 worktrees.json.bak 的资料根、项目外的目录与
 *   symlink、另一位账号绑定的注册项、取消中的 check-ref-format、同长度改动的 filter 文件、只在子模块
 *   配置 filter 的已检出子模块、开启 merge.renormalize 或配置自定义 merge driver 且双方都改了同一文件的分叉。
 * - tier：进程内联调，临时目录/临时 SQLite/真实回环，无窗口、无真实资料。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../../desktop/src/shared/sessionSource.ts';
import { holdError } from '../agent/profile-hold.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createWebAuth } from '../web-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitWorktreeIpcBindings } from './git-worktree.ts';
import { assertReadOnlyGitReady, readOnlyGitExec, ReadOnlyGitUnavailableError } from '../../../desktop/src/main/worktree/readOnlyGit.ts';
import { workdirProbeHostClient } from '../../../desktop/src/main/workdir-probe-host/index.ts';
import { isWithinPhysicalRoot } from '../agent/worktree-read-scope.ts';

function execGit(cwd, args, input) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
}

function gitIn(cwd) {
  return (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Prepend a fake Git for one test. The shim reports a chosen version, can simulate an old Git
 * that ignores GIT_NO_LAZY_FETCH, and can fail the first config probe. POSIX only: execFile
 * cannot launch a .cmd fixture on Windows.
 */
function installGitShim(root, options = {}) {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' })
    .split(String.fromCharCode(10))
    .map(line => line.trim())
    .find(Boolean);
  const shimDir = fs.mkdtempSync(path.join(root, 'git-shim-'));
  const script = path.join(shimDir, 'git');
  const newline = String.fromCharCode(10);
  const body = [
    "const fs = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    'const args = process.argv.slice(2);',
    "if (args.includes('--version')) {",
    "  process.stdout.write('git version ' + process.env.SHIM_VERSION + String.fromCharCode(10));",
    '  process.exit(0);',
    '}',
    "if (process.env.SHIM_FAIL_ONCE && args.includes('config') && !fs.existsSync(process.env.SHIM_FAIL_ONCE)) {",
    "  fs.writeFileSync(process.env.SHIM_FAIL_ONCE, '1');",
    "  process.stderr.write('fatal: unable to read config file');",
    '  process.exit(128);',
    '}',
    'const env = { ...process.env };',
    "if (process.env.SHIM_STRIP_NO_LAZY === '1') delete env.GIT_NO_LAZY_FETCH;",
    "const result = spawnSync(process.env.SHIM_REAL_GIT, args, { stdio: 'inherit', env });",
    'process.exit(result.status === null ? 1 : result.status);',
  ].join(newline);
  fs.writeFileSync(script, '#' + '!' + process.execPath + newline + body, { mode: 0o755 });
  const names = ['PATH', 'SHIM_VERSION', 'SHIM_REAL_GIT', 'SHIM_STRIP_NO_LAZY', 'SHIM_FAIL_ONCE'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.PATH = shimDir + path.delimiter + (previous.PATH ?? '');
  process.env.SHIM_VERSION = options.version ?? '2.41.0';
  process.env.SHIM_REAL_GIT = realGit;
  if (options.stripNoLazyFetch) process.env.SHIM_STRIP_NO_LAZY = '1'; else delete process.env.SHIM_STRIP_NO_LAZY;
  if (options.failOnceMarker) process.env.SHIM_FAIL_ONCE = options.failOnceMarker; else delete process.env.SHIM_FAIL_ONCE;
  return {
    restore() {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    },
  };
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Loose objects and packs: the two places a merge-tree preflight would have written. */
function objectFingerprint(repo) {
  const objects = path.join(repo, '.git', 'objects');
  const loose = [];
  for (const entry of fs.readdirSync(objects)) {
    if (entry === 'pack' || entry === 'info') continue;
    for (const file of fs.readdirSync(path.join(objects, entry))) loose.push(entry + '/' + file);
  }
  const packDir = path.join(objects, 'pack');
  const packs = fs.existsSync(packDir) ? fs.readdirSync(packDir).sort() : [];
  return { loose: loose.sort(), packs };
}

async function hostHarness(context, prefix) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  let owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  let windowOwner = { ...owner };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  const lifecycle = createHostWorktreeLifecycle(profile);
  let held = false;
  const logs = [];
  const events = createEventHub();
  const webAuth = createWebAuth();
  const bindings = gitWorktreeIpcBindings({
    getWorktree: () => lifecycle,
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    isOwnerBoundaryPending: () => false,
  });
  const route = createHostIpcRoute({ instanceId: 'git-worktree-guards', readOwnerStamp: () => owner,
    entries: HOST_IPC_FAMILIES['git-worktree'], bindings,
    assertWritable: () => { if (held) throw holdError('Synthetic hold'); }, log: event => logs.push(event) });
  const token = 'synthetic-local-api-token';
  const server = createHostServer({ instanceId: 'git-worktree-guards', token, probe: () => ({}),
    isOwnerReady: () => true, ipcRoute: route, webAuth, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const proxy = createHostIpcProxy({ instanceId: 'git-worktree-guards', token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }), applyAuthState: state => { windowOwner = state; } });
  const invoke = (name, args, signal) => proxy.invoke(findHostIpcEntry(name), args,
    { id: 'doc', signal: signal ?? new AbortController().signal });
  return {
    t, root, profile, db, lifecycle, logs, invoke,
    setHeld: value => { held = value; },
    setDbOwner: userId => setCurrentDbClient(client, userId),
    insertSession: (id, workingDir, remoteHostId = null) => db.prepare(
      'INSERT INTO sessions (id, source, status, workspace_kind, working_dir, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, DESKTOP_VISIBLE_SESSION_SOURCES[0], 'active', 'project', workingDir, remoteHostId),
  };
}

test('host Git reads never modify the repository or the profile', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-guards-');
  const { root } = harness;
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  // Finish setup maintenance before taking object snapshots.
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('config', 'core.fsmonitor', 'true');
  const monitor = await readOnlyGitExec(['config', '--get', 'core.fsmonitor'], repo);
  assert.equal(monitor.stdout.trim(), 'false');
  assert.equal(git('config', '--get', 'core.fsmonitor').trim(), 'true');
  git('config', '--unset', 'core.fsmonitor');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  const base = git('rev-parse', 'HEAD').trim();
  // A local commit and an unrelated remote commit make the status diverged, which is the branch
  // that used to run merge-tree --write-tree and refresh the index.
  fs.writeFileSync(path.join(repo, 'local.txt'), 'local\n');
  git('add', 'local.txt');
  git('commit', '-m', 'local');
  // The remote commit adds a different file, so the merged tree is new and merge-tree must write it.
  const blob = execGit(repo, ['hash-object', '-w', '--stdin'], 'remote\\n').trim();
  const remoteIndex = path.join(root, 'remote-index');
  const remoteEnv = { ...process.env, GIT_INDEX_FILE: remoteIndex };
  execFileSync('git', ['read-tree', base + '^{tree}'], { cwd: repo, env: remoteEnv });
  execFileSync('git', ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',remote.txt'], { cwd: repo, env: remoteEnv });
  const tree = execFileSync('git', ['write-tree'], { cwd: repo, env: remoteEnv, encoding: 'utf8' }).trim();
  const remoteSha = git('commit-tree', tree, '-p', base, '-m', 'remote').trim();
  git('remote', 'add', 'origin', path.join(root, 'unused-remote'));
  git('update-ref', 'refs/remotes/origin/main', remoteSha);
  harness.insertSession('session-a', repo);

  const indexFile = path.join(repo, '.git', 'index');
  const before = { objects: objectFingerprint(repo), index: sha256(indexFile) };
  const tempBefore = new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('cindy-readonly-objects-')));
  harness.setHeld(true);
  try {
    const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
    assert.equal(status.ahead, 1);
    assert.equal(status.behind, 1);
    assert.equal(status.blocked, 'diverged');
  } finally { harness.setHeld(false); }
  assert.deepEqual(objectFingerprint(repo), before.objects, 'merge-tree must not add objects to the repository');
  assert.equal(sha256(indexFile), before.index, 'status must not refresh the index');
  const tempAfter = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('cindy-readonly-objects-'));
  assert.deepEqual(tempAfter.filter(name => !tempBefore.has(name)), [], 'temporary object stores are removed');

  // A profile that only has a backup still answers: the value comes from the backup without
  // restoring it, and the read creates no directory.
  const meta = { sessionId: 'session-a', name: 'linked', path: path.join(repo, '.cindy-worktrees', 'linked'),
    baseRepo: repo, branch: 'cindy/linked', sourceBranch: 'main', createdAt: '2026-12-06T00:00:00.000Z' };
  fs.writeFileSync(path.join(harness.profile, 'worktrees.json.bak'),
    JSON.stringify({ worktrees: { 'session-a': meta } }));
  assert.deepEqual(await harness.invoke('worktree:list-all', []), [meta]);
  assert.equal(fs.existsSync(path.join(harness.profile, 'worktrees.json')), false, 'a read must not restore the backup');
  assert.equal(fs.existsSync(path.join(harness.profile, 'worktrees.json.bak')), true);

  // Registry reads are projected onto the current account.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  // Another account works in its own project outside this one, and every writer stamps the owner.
  const other = { ...meta, sessionId: 'other-session', name: 'other', baseRepo: outside,
    path: path.join(outside, '.cindy-worktrees', 'other') };
  const stampedOther = { ...meta, sessionId: 'stamped-other', name: 'stamped-other',
    ownerStamp: { dataOwnerId: 'synthetic-b' } };
  harness.insertSession('stamped-other', repo);
  // Same repository as this account's project, but another account created it: the path must not
  // attribute it back to us.
  const otherSameRepo = { ...meta, sessionId: 'other-same-repo', name: 'shared-repo',
    path: path.join(repo, '.cindy-worktrees', 'shared-repo') };
  const stampedThis = { ...meta, sessionId: 'stamped-this', name: 'stamped-this',
    ownerStamp: { dataOwnerId: 'synthetic-a' } };
  const precreatedInScope = { ...meta, sessionId: 'precreated-in-scope', name: 'precreated',
    path: path.join(repo, '.cindy-worktrees', 'precreated'), ownerStamp: { dataOwnerId: 'synthetic-a' } };
  // A stamped record belongs to its owner even when the project is new to this account.
  const precreatedOutside = { ...precreatedInScope, sessionId: 'precreated-outside', baseRepo: outside,
    path: path.join(outside, 'precreated') };
  const unattributable = { sessionId: 'ghost', name: 'ghost', path: path.join(repo, '.cindy-worktrees', 'ghost'),
    branch: 'cindy/ghost', sourceBranch: 'main', createdAt: '2026-12-06T00:00:00.000Z' };
  fs.writeFileSync(path.join(harness.profile, 'worktrees.json'), JSON.stringify({ worktrees: {
    'session-a': meta,
    'other-session': other,
    'stamped-other': stampedOther,
    'other-same-repo': otherSameRepo,
    'stamped-this': stampedThis,
    'precreated-in-scope': precreatedInScope,
    'precreated-outside': precreatedOutside,
    ghost: unattributable,
  } }));
  const visible = await harness.invoke('worktree:list-all', []);
  assert.deepEqual(visible.map(entry => entry.sessionId).sort(),
    ['precreated-in-scope', 'precreated-outside', 'session-a', 'stamped-this']);
  assert.equal(await harness.invoke('worktree:get-for-session', ['other-session']), null);
  assert.equal(await harness.invoke('worktree:get-for-session', ['stamped-other']), null);
  assert.equal(await harness.invoke('worktree:get-for-session', ['other-same-repo']), null);
  const stampedVisible = await harness.invoke('worktree:get-for-session', ['stamped-this']);
  assert.equal(stampedVisible.sessionId, 'stamped-this');
  assert.equal(stampedVisible.ownerStamp?.dataOwnerId, 'synthetic-a');
  assert.equal(await harness.invoke('worktree:get-for-session', ['ghost']), null);

  // Path admission resolves symlinks physically and refuses anything outside the owner's projects.
  const escape = path.join(repo, '.cindy-worktrees', 'escape');
  fs.mkdirSync(path.dirname(escape), { recursive: true });
  fs.symlinkSync(outside, escape);
  for (const candidate of [outside, escape]) {
    await assert.rejects(harness.invoke('git-context:get', [candidate]), { code: 'PERMISSION_DENIED' },
      candidate);
  }
  // A sibling whose name merely starts with the project's name is not inside the project.
  const sibling = repo + '-escape';
  fs.mkdirSync(sibling);
  await assert.rejects(harness.invoke('git-context:get', [sibling]), { code: 'PERMISSION_DENIED' }, sibling);
  await assert.rejects(
    harness.invoke('worktree:branch-sync-status', [{ baseRepo: outside, branch: 'main' }]),
    { code: 'PERMISSION_DENIED' },
  );
  // Caller-supplied fallbacks are not authorization: the session row still decides the directory.
  const forSession = await harness.invoke('git-context:get-for-session',
    [{ sessionId: 'session-a', workingDir: outside, worktreePath: outside }]);
  assert.equal(forSession.workdir, repo);
  // A real linked worktree inside the project stays readable.
  const linked = path.join(repo, '.cindy-worktrees', 'real');
  git('worktree', 'add', '-b', 'cindy/real', linked, 'main');
  harness.insertSession('linked-session', linked);
  const linkedHead = await harness.invoke('git-context:get', [linked]);
  assert.equal(linkedHead.head.branch, 'cindy/real');
  harness.setDbOwner('synthetic-b');
  await assert.rejects(harness.invoke('worktree:list-all', []), { code: 'OWNER_CHANGED' });
  assert.deepEqual(harness.logs.filter(event => event.outcome === 'result_mismatch'), []);
});

// An empty driver name (`[filter ""]` selected by `filter=`) is valid Git config and runs too.
for (const driver of ['probe', '']) test(`the dirty-state read never runs a clean filter that writes into the repository (driver ${JSON.stringify(driver)})`, { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-filter-');
  const repo = path.join(harness.root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  // A detached maintenance process can leave maintenance.lock in the object snapshot.
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  // Like Git LFS, the clean filter stores the content in the repository and outputs a pointer.
  git('config', `filter.${driver}.clean`, 'git hash-object -w --stdin');
  git('config', `filter.${driver}.required`, 'true');
  fs.writeFileSync(path.join(repo, '.gitattributes'), `*.bin filter=${driver}\n`);
  const tracked = path.join(repo, 'data.bin');
  fs.writeFileSync(tracked, 'one\n');
  git('add', '.gitattributes', 'data.bin');
  git('commit', '-m', 'initial');
  harness.insertSession('session-a', repo);
  // Same size, older mtime: Git must compare content, which is where it would run the filter.
  fs.writeFileSync(tracked, 'two\n');
  fs.utimesSync(tracked, new Date(2_000_000_000), new Date(2_000_000_000));

  const indexFile = path.join(repo, '.git', 'index');
  const before = { objects: objectFingerprint(repo), index: sha256(indexFile) };
  harness.setHeld(true);
  try {
    const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
    assert.equal(status.dirtyFiles, 1);
  } finally { harness.setHeld(false); }
  assert.deepEqual(objectFingerprint(repo), before.objects, 'the clean filter must not run during a read');
  assert.equal(sha256(indexFile), before.index);
});

/** A filter or merge-driver command that leaves `marker` behind when Git runs it; no shell syntax. */
function recordingFilter(marker) {
  return 'git config --file "' + marker.split(path.sep).join('/') + '" probe.ran true';
}

test('a populated submodule with its own filter makes the dirty state unknown', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-submodule-');
  const repo = path.join(harness.root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub);
  const subGit = gitIn(sub);
  subGit('init', '-b', 'main');
  subGit('config', 'user.email', 'fixture@example.invalid');
  subGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(sub, '.gitattributes'), '*.bin filter=subonly\n');
  const tracked = path.join(sub, 'data.bin');
  fs.writeFileSync(tracked, 'one\n');
  subGit('add', '.gitattributes', 'data.bin');
  subGit('commit', '-m', 'sub');
  git('-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
  git('commit', '-m', 'add submodule');
  // Only the submodule knows this driver, so the parent cannot list or override it.
  const marker = path.join(sub, '.git', 'filter-ran');
  subGit('config', 'filter.subonly.clean', recordingFilter(marker));
  harness.insertSession('session-a', repo);
  fs.writeFileSync(tracked, 'two\n');
  fs.utimesSync(tracked, new Date(2_000_000_000), new Date(2_000_000_000));

  harness.setHeld(true);
  let status;
  try {
    status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
  } finally { harness.setHeld(false); }
  assert.equal(fs.existsSync(marker), false, 'the submodule filter must not run during a read');
  assert.equal(status.divergedConflict, true, 'a skipped submodule is unknown, not clean');
});

test('a renormalizing diverged preflight never runs filter programs', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-renormalize-');
  const repo = path.join(harness.root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=probe\n');
  const tracked = path.join(repo, 'data.bin');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\ne\n');
  git('add', '.gitattributes', 'data.bin');
  git('commit', '-m', 'initial');
  // Both sides edit the filtered file, so a renormalizing merge filters every version of it.
  git('checkout', '-b', 'remote');
  fs.writeFileSync(tracked, 'A\nb\nc\nd\ne\n');
  git('commit', '-am', 'remote');
  git('checkout', 'main');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\nE\n');
  git('commit', '-am', 'local');
  git('remote', 'add', 'origin', path.join(harness.root, 'unused-remote'));
  git('update-ref', 'refs/remotes/origin/main', 'remote');
  git('branch', '-D', 'remote');
  // The filter runs with the temporary object store's environment, so it records to a file.
  const marker = path.join(repo, '.git', 'filter-ran');
  git('config', 'filter.probe.clean', recordingFilter(marker));
  git('config', 'merge.renormalize', 'true');
  harness.insertSession('session-a', repo);

  harness.setHeld(true);
  let status;
  try {
    status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
  } finally { harness.setHeld(false); }
  assert.equal(fs.existsSync(marker), false, 'merge-tree must not run the clean filter during a read');
  assert.equal(status.blocked, 'diverged');
  assert.equal(status.divergedConflict, true, 'an unsafe preflight fails closed');
});

test('a diverged preflight never runs a custom merge driver', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-merge-driver-');
  const repo = path.join(harness.root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt merge=probe\n');
  const tracked = path.join(repo, 'data.txt');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\ne\n');
  git('add', '.gitattributes', 'data.txt');
  git('commit', '-m', 'initial');
  // Both sides edit the file, so merge-tree hands all three versions to the configured driver.
  git('checkout', '-b', 'remote');
  fs.writeFileSync(tracked, 'A\nb\nc\nd\ne\n');
  git('commit', '-am', 'remote');
  git('checkout', 'main');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\nE\n');
  git('commit', '-am', 'local');
  git('remote', 'add', 'origin', path.join(harness.root, 'unused-remote'));
  git('update-ref', 'refs/remotes/origin/main', 'remote');
  git('branch', '-D', 'remote');
  const marker = path.join(repo, '.git', 'merge-driver-ran');
  git('config', 'merge.probe.driver', recordingFilter(marker));
  harness.insertSession('session-a', repo);

  harness.setHeld(true);
  let status;
  try {
    status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
  } finally { harness.setHeld(false); }
  assert.equal(fs.existsSync(marker), false, 'merge-tree must not run the merge driver during a read');
  assert.equal(status.blocked, 'diverged');
  assert.equal(status.divergedConflict, true, 'an unsafe preflight fails closed');
});

test('cancelling a browse request stops dispatching Git children', { timeout: 20_000, skip: process.platform === 'win32' && 'a .cmd Git fixture cannot be started by execFile without a shell' }, async context => {
  const harness = await hostHarness(context, 'cindy-git-cancel-');
  const { root } = harness;
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  harness.insertSession('session-a', repo);

  // A Git shim records every dispatch; check-ref-format then stalls long enough to cancel.
  const realGit = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
    .trim().split(/\r?\n/)[0];
  const shimDir = path.join(root, 'shim');
  fs.mkdirSync(shimDir);
  const logFile = path.join(root, 'git-calls.log');
  const probeStarted = logFile + '.started';
  // A cross-platform fake Git: a Node script (shebang uses process.execPath, plus a .cmd shim on
  // Windows) that records each dispatch and stalls on the first repository read.
  const fakeGitScript = [
    "const fs = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    'const args = process.argv.slice(2);',
    'fs.appendFileSync(process.env.GIT_CALL_LOG, args.join(" ") + "\\n");',
    'if (args.join(" ").includes("--git-common-dir") || args.join(" ").includes("check-ref-format")) {',
    "  fs.writeFileSync(process.env.GIT_CALL_LOG + '.started', '');",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);',
    '}',
    'const result = spawnSync(process.env.GIT_REAL_BINARY, args, { stdio: "inherit" });',
    'process.exit(result.status === null ? 1 : result.status);',
    '',
  ].join('\n');
  const fakeGit = path.join(shimDir, 'git');
  fs.writeFileSync(fakeGit, '#' + '!' + process.execPath + '\n' + fakeGitScript, { mode: 0o755 });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(shimDir, 'git.cmd'),
      '@"' + process.execPath + '" "' + fakeGit + '" %*\r\n');
  }
  const originalPath = process.env.PATH;
  const controller = new AbortController();
  const watcher = fs.watch(root);
  process.env.GIT_CALL_LOG = logFile;
  process.env.GIT_REAL_BINARY = realGit;
  process.env.PATH = shimDir + path.delimiter + (originalPath ?? '');
  try {
    const probeSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    const waitForProbe = async () => {
      while (!fs.existsSync(probeStarted)) await once(watcher, 'change', { signal: probeSignal });
    };
    const pending = harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }], controller.signal);
    await Promise.race([waitForProbe(), pending.then(() => assert.fail('Git probe did not stall'))]);
    controller.abort(new Error('cancelled by the window'));
    await assert.rejects(pending);
    const callsAtCancel = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    // The cancelled client already rejected; wait past the shim's stall so a handler that kept
    // the child alive would dispatch its next Git command. The shim sleeps for five seconds, so
    // only a real wall-clock wait can distinguish "aborted" from "still running".
    // real-wait: the fake Git intentionally stalls for five seconds to model a hung child
    await new Promise(resolve => setTimeout(resolve, 6_000));
    const callsAfter = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(callsAtCancel.length, 1, JSON.stringify(callsAtCancel));
    assert.match(callsAtCancel[0], /--git-common-dir|check-ref-format/);
    assert.deepEqual(callsAfter, callsAtCancel, 'no Git child is dispatched after cancellation');
  } finally {
    controller.abort();
    watcher.close();
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    delete process.env.GIT_CALL_LOG;
    delete process.env.GIT_REAL_BINARY;
  }
});


test('a partial clone read never fetches objects', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-partial-');
  const { root } = harness;
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const sourceGit = gitIn(source);
  sourceGit('init', '-b', 'main');
  sourceGit('config', 'user.email', 'fixture@example.invalid');
  sourceGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(source, 'README.md'), 'fixture\n');
  fs.writeFileSync(path.join(source, 'second.txt'), 'second\n');
  sourceGit('add', '.');
  sourceGit('commit', '-m', 'initial');
  // file:// upload-pack refuses to filter unless the source allows it; without this the clone is
  // a full clone and the test would not prove anything about lazy fetch.
  sourceGit('config', 'uploadpack.allowFilter', 'true');
  sourceGit('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '--filter=tree:0', '--no-checkout', 'file://' + source, clone], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  harness.insertSession('session-a', clone);
  const packDir = path.join(clone, '.git', 'objects', 'pack');
  const packs = () => fs.readdirSync(packDir).sort()
    .map(name => name + ':' + sha256(path.join(packDir, name)));
  const before = packs();
  const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: clone, branch: 'main' }]);
  assert.deepEqual(packs(), before, 'a partial clone must not download objects for a read');
  assert.equal(status.branch, 'main');
});

test('old Git treats a promisor-only clone as partial and never fetches objects', { timeout: 60_000, skip: process.platform === 'win32' && 'PATH shims cannot be launched by execFile on Windows' }, async context => {
  const harness = await hostHarness(context, 'cindy-git-promisor-');
  const { root } = harness;
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const sourceGit = gitIn(source);
  sourceGit('init', '-b', 'main');
  sourceGit('config', 'user.email', 'fixture@example.invalid');
  sourceGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(source, 'README.md'), 'fixture\n');
  sourceGit('add', '.');
  sourceGit('commit', '-m', 'initial');
  sourceGit('config', 'uploadpack.allowFilter', 'true');
  sourceGit('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '--filter=tree:0', '--no-checkout', 'file://' + source, clone], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const cloneGit = gitIn(clone);
  // The reported shape: extensions.partialClone absent, remote.origin.promisor present.
  try { cloneGit('config', '--unset', 'extensions.partialClone'); } catch {}
  cloneGit('config', 'remote.origin.promisor', 'true');
  assert.throws(() => cloneGit('config', '--get', 'extensions.partialClone'));
  assert.equal(cloneGit('config', '--get', 'remote.origin.promisor').trim(), 'true');
  harness.insertSession('session-a', clone);

  // 2.44.x is the last release line that silently ignores GIT_NO_LAZY_FETCH (added in 2.45.0).
  const shim = installGitShim(root, { version: '2.44.4', stripNoLazyFetch: true });
  try {
    const packDir = path.join(clone, '.git', 'objects', 'pack');
    const packs = () => fs.readdirSync(packDir).sort().map(name => name + ':' + sha256(path.join(packDir, name)));
    const before = packs();
    const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: clone, branch: 'main' }]);
    assert.deepEqual(packs(), before, 'an old Git must not lazy-fetch a promisor-only clone');
    assert.equal(status.blocked, 'diverged');
    assert.equal(status.divergedConflict, true, 'an unprovable read stays unknown');
  } finally {
    shim.restore();
  }
});

test('an unprovable partial-clone probe is unknown and is not cached as complete', { timeout: 30_000, skip: process.platform === 'win32' && 'PATH shims cannot be launched by execFile on Windows' }, async context => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-probe-')));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');

  const marker = path.join(root, 'fail-once');
  const shim = installGitShim(root, { version: '2.41.0', failOnceMarker: marker });
  try {
    // The probe fails: the answer is unknown, not "complete".
    await assert.rejects(() => assertReadOnlyGitReady(repo, {}), error => error instanceof ReadOnlyGitUnavailableError);
    // A later probe must run again instead of trusting a cached negative.
    git('config', 'remote.origin.promisor', 'true');
    await assert.rejects(() => assertReadOnlyGitReady(repo, {}), error => error instanceof ReadOnlyGitUnavailableError);
  } finally {
    shim.restore();
  }
});

test('a warmed complete-repository read is re-probed after a filtered fetch', { timeout: 60_000, skip: process.platform === 'win32' && 'PATH shims cannot be launched by execFile on Windows' }, async context => {
  const harness = await hostHarness(context, 'cindy-git-warm-cache-');
  const { root } = harness;
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const sourceGit = gitIn(source);
  sourceGit('init', '-b', 'main');
  sourceGit('config', 'user.email', 'fixture@example.invalid');
  sourceGit('config', 'user.name', 'Fixture');
  sourceGit('config', 'uploadpack.allowFilter', 'true');
  sourceGit('config', 'uploadpack.allowAnySHA1InWant', 'true');
  fs.writeFileSync(path.join(source, 'README.md'), 'fixture\n');
  sourceGit('add', '.');
  sourceGit('commit', '-m', 'initial');

  const repo = path.join(root, 'repo');
  execFileSync('git', ['clone', 'file://' + source, repo], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  harness.insertSession('session-a', repo);
  const repoGit = gitIn(repo);

  const shim = installGitShim(root, { version: '2.41.0', stripNoLazyFetch: true });
  try {
    // 1) A complete repository answers normally and, in the old implementation, cached "complete".
    const warm = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
    assert.notEqual(warm.blocked, 'diverged', 'the warm read of a complete repository stays a real answer');

    // 2) The same repository becomes a promisor clone: the fetch stores only commits, so the
    //    commit main now points at has no trees in this repository.
    sourceGit('checkout', '-b', 'next');
    fs.writeFileSync(path.join(source, 'next.txt'), 'next\n');
    sourceGit('add', '.');
    sourceGit('commit', '-m', 'next');
    execFileSync('git', ['fetch', '--filter=tree:0', 'origin', 'main'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    repoGit('update-ref', 'refs/heads/main', 'FETCH_HEAD');
    assert.equal(repoGit('config', '--get', 'remote.origin.promisor').trim(), 'true');

    const packDir = path.join(repo, '.git', 'objects', 'pack');
    const packs = () => fs.readdirSync(packDir).sort().map(name => name + ':' + sha256(path.join(packDir, name)));
    const before = packs();
    // 3) Under hold the cached "complete" answer must not be reused: the read is unknown and the
    //    missing trees are never fetched into the user's repository.
    harness.setHeld(true);
    try {
      const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
      assert.deepEqual(packs(), before, 'a warmed read must not lazy-fetch after the repository turns into a promisor clone');
      assert.equal(status.blocked, 'diverged');
      assert.equal(status.divergedConflict, true, 'the repository can no longer be proven complete');
    } finally {
      harness.setHeld(false);
    }
  } finally {
    shim.restore();
  }
});

test('branch-sync-status refuses a repository whose common dir is outside the account', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-branch-scope-');
  const { root } = harness;
  const outside = path.join(root, 'outside-repo');
  fs.mkdirSync(outside);
  const outsideGit = gitIn(outside);
  outsideGit('init', '-b', 'main');
  outsideGit('config', 'user.email', 'fixture@example.invalid');
  outsideGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(outside, 'README.md'), 'outside\n');
  outsideGit('add', '.');
  outsideGit('commit', '-m', 'initial');
  // The in-scope directory is only a .git file pointing at another account's repository.
  const disguised = path.join(root, 'disguised');
  fs.mkdirSync(disguised);
  fs.writeFileSync(path.join(disguised, '.git'), 'gitdir: ' + path.join(outside, '.git') + '\n');
  harness.insertSession('session-a', disguised);
  await assert.rejects(
    harness.invoke('worktree:branch-sync-status', [{ baseRepo: disguised, branch: 'main' }]),
    { code: 'PERMISSION_DENIED' },
  );
});

test('a sibling directory named ..notes stays inside the authorized root', () => {
  const root = path.resolve('/tmp/cindy-scope-root');
  assert.equal(isWithinPhysicalRoot(path.join(root, '..notes'), root), true);
  assert.equal(isWithinPhysicalRoot(path.join(root, 'nested', 'file'), root), true);
  assert.equal(isWithinPhysicalRoot(path.join(root, '..'), root), false);
  assert.equal(isWithinPhysicalRoot(path.join(root, '..', 'other'), root), false);
});

test('SSH sessions do not authorize local paths, and repository identity is verified', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-scope-');
  const { root } = harness;
  const outside = path.join(root, 'remote-project');
  fs.mkdirSync(outside);
  gitIn(outside)('init', '-b', 'main');
  // The agent runs on another machine: its workingDir is a remote path, not local scope.
  harness.insertSession('ssh-session', outside, 'remote-host-1');
  await assert.rejects(harness.invoke('git-context:get', [outside]), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(await harness.invoke('git-context:get-for-session', [{ sessionId: 'ssh-session' }]),
    { workdir: null, head: null, source: null });
});

test('a repository path containing a colon still preflights diverged branches', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-colon-');
  const { root } = harness;
  // Windows forbids a colon in a file name, so the colon case only has meaning on POSIX.
  const repo = path.join(root, process.platform === 'win32' ? 'Packed-Colon' : 'Packed:Colon');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  const base = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo, 'local.txt'), 'local\n');
  git('add', '.');
  git('commit', '-m', 'local');
  const blob = execGit(repo, ['hash-object', '-w', '--stdin'], 'remote\n').trim();
  const remoteIndex = path.join(root, 'remote-index');
  const remoteEnv = { ...process.env, GIT_INDEX_FILE: remoteIndex };
  execFileSync('git', ['read-tree', base + '^{tree}'], { cwd: repo, env: remoteEnv });
  execFileSync('git', ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',remote.txt'], { cwd: repo, env: remoteEnv });
  const tree = execFileSync('git', ['write-tree'], { cwd: repo, env: remoteEnv, encoding: 'utf8' }).trim();
  const remoteSha = git('commit-tree', tree, '-p', base, '-m', 'remote').trim();
  git('update-ref', 'refs/remotes/origin/main', remoteSha);
  git('remote', 'add', 'origin', path.join(root, 'unused'));
  harness.insertSession('session-a', repo);
  const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
  assert.equal(status.blocked, 'diverged');
  assert.equal(status.divergedConflict, false, 'alternates must survive a colon in the object path');
});

test('a missing object is reported as unknown instead of internal', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-missing-');
  const { root } = harness;
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  const base = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo, 'local.txt'), 'local\n');
  git('add', '.');
  git('commit', '-m', 'local');
  const blob = execGit(repo, ['hash-object', '-w', '--stdin'], 'remote\n').trim();
  const remoteEnv = { ...process.env, GIT_INDEX_FILE: path.join(root, 'remote-index') };
  execFileSync('git', ['read-tree', base + '^{tree}'], { cwd: repo, env: remoteEnv });
  execFileSync('git', ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',remote.txt'], { cwd: repo, env: remoteEnv });
  const tree = execFileSync('git', ['write-tree'], { cwd: repo, env: remoteEnv, encoding: 'utf8' }).trim();
  const remoteSha = git('commit-tree', tree, '-p', base, '-m', 'remote').trim();
  git('update-ref', 'refs/remotes/origin/main', remoteSha);
  git('remote', 'add', 'origin', path.join(root, 'unused'));
  // The remote tree object disappears: merge-tree can no longer prove anything.
  const treePath = path.join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2));
  fs.renameSync(treePath, treePath + '.gone');
  harness.insertSession('session-a', repo);
  const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
  assert.equal(status.blocked, 'diverged');
  assert.equal(status.divergedConflict, true, 'a missing object is never reported as safe to update');
});

test('a .git file cannot hand this account another repository', { timeout: 20_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-gitfile-');
  const { root } = harness;
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const outsideGit = gitIn(outside);
  outsideGit('init', '-b', 'secret-work');
  outsideGit('config', 'user.email', 'fixture@example.invalid');
  outsideGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(outside, 'README.md'), 'outside\n');
  outsideGit('add', '.');
  outsideGit('commit', '-m', 'outside');
  // The authorized project folder is a plain directory whose .git file points at that repository.
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, '.git'), 'gitdir: ' + path.join(outside, '.git') + '\n');
  harness.insertSession('session-a', project);
  await assert.rejects(harness.invoke('git-context:get', [project]), { code: 'PERMISSION_DENIED' });
  const forSession = await harness.invoke('git-context:get-for-session', [{ sessionId: 'session-a' }]);
  assert.equal(forSession.head, null, 'the outside repository HEAD is never delivered');
  assert.notEqual(forSession.head?.branch, 'secret-work');
});

test('Host reads resolve paths off the request thread', { timeout: 20_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-async-recheck-');
  const { root } = harness;
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  const unrelated = path.join(root, 'unavailable-project');
  harness.insertSession('unavailable-session', unrelated);
  harness.insertSession('session-a', repo);
  const meta = { sessionId: 'session-a', name: 'linked', path: path.join(repo, '.cindy-worktrees', 'linked'),
    baseRepo: repo, branch: 'cindy/linked', sourceBranch: 'main', createdAt: '2026-12-06T00:00:00.000Z' };
  fs.writeFileSync(path.join(harness.profile, 'worktrees.json'), JSON.stringify({ worktrees: { 'session-a': meta } }));

  // A hundred sessions on one project must not turn into hundreds of blocking syscalls on the
  // Host thread: containment is decided by asynchronous realpath, so the sync form stays unused.
  for (let index = 0; index < 100; index += 1) harness.insertSession('bulk-' + index, repo);
  const syncCalls = [];
  const probes = [];
  const runBounded = workdirProbeHostClient.runBounded.bind(workdirProbeHostClient);
  context.mock.method(workdirProbeHostClient, 'runBounded', (directory, ...args) => {
    probes.push(directory);
    return runBounded(directory, ...args);
  });
  context.mock.method(fs, 'realpathSync', source => {
    syncCalls.push(String(source));
    throw new Error('synchronous realpath must not run on a Host read');
  });
  const read = await harness.invoke('git-context:get', [repo]);
  assert.equal(read.head.branch, 'main');
  const listed = await harness.invoke('worktree:list-all', []);
  assert.deepEqual(listed.map(entry => entry.sessionId), ['session-a']);
  assert.deepEqual(syncCalls, [], 'a read resolves paths asynchronously');
  assert.ok(!probes.includes(unrelated), 'an authorized project does not wait for unrelated roots');
  assert.deepEqual(harness.logs.filter(event => event.outcome === 'result_mismatch'), []);
});

test('a differently cased spelling of an authorized path is accepted', { timeout: 20_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-case-');
  const { root } = harness;
  const repo = path.join(root, 'Repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  harness.insertSession('session-a', repo);
  const upper = repo.toUpperCase();
  if (!fs.existsSync(upper)) return; // A case-sensitive volume keeps the spellings distinct.
  const read = await harness.invoke('git-context:get', [upper]);
  assert.equal(read.head.branch, 'main');
});
