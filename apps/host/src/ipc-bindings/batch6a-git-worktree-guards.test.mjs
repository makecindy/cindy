import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
    t, root, profile, db, lifecycle, logs, invoke, route,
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
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('config', 'core.fsmonitor', 'true');
  const monitor = await readOnlyGitExec(['config', '--get', 'core.fsmonitor'], repo);
  const builtinMonitor = await readOnlyGitExec(['config', '--get', 'core.useBuiltinFSMonitor'], repo);
  assert.equal(monitor.stdout.trim(), '');
  assert.equal(builtinMonitor.stdout.trim(), 'false');
  assert.equal(git('config', '--get', 'core.fsmonitor').trim(), 'true');
  git('config', '--unset', 'core.fsmonitor');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  const base = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo, 'local.txt'), 'local\n');
  git('add', 'local.txt');
  git('commit', '-m', 'local');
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
  const mkdtemp = context.mock.method(fs.promises, 'mkdtemp');
  syncBuiltinESMExports();
  harness.setHeld(true);
  try {
    const status = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
    assert.equal(status.ahead, 1);
    assert.equal(status.behind, 1);
    assert.equal(status.blocked, 'diverged');
  } finally {
    harness.setHeld(false);
    mkdtemp.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(objectFingerprint(repo), before.objects, 'merge-tree must not add objects to the repository');
  assert.equal(sha256(indexFile), before.index, 'status must not refresh the index');
  const objectStores = (await Promise.all(mkdtemp.mock.calls.map(call => call.result)))
    .filter(directory => path.basename(directory).startsWith('cindy-readonly-objects-'));
  assert.notEqual(objectStores.length, 0, 'the status read uses a temporary object store');
  assert.deepEqual(objectStores.filter(directory => fs.existsSync(directory)), [], 'temporary object stores are removed');

  const meta = { sessionId: 'session-a', name: 'linked', path: path.join(repo, '.cindy-worktrees', 'linked'),
    baseRepo: repo, branch: 'cindy/linked', sourceBranch: 'main', createdAt: '2026-12-06T00:00:00.000Z' };
  fs.writeFileSync(path.join(harness.profile, 'worktrees.json.bak'),
    JSON.stringify({ worktrees: { 'session-a': meta } }));
  assert.deepEqual(await harness.invoke('worktree:list-all', []), [meta]);
  assert.equal(fs.existsSync(path.join(harness.profile, 'worktrees.json')), false, 'a read must not restore the backup');
  assert.equal(fs.existsSync(path.join(harness.profile, 'worktrees.json.bak')), true);

  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const other = { ...meta, sessionId: 'other-session', name: 'other', baseRepo: outside,
    path: path.join(outside, '.cindy-worktrees', 'other') };
  const stampedOther = { ...meta, sessionId: 'stamped-other', name: 'stamped-other',
    ownerStamp: { dataOwnerId: 'synthetic-b' } };
  harness.insertSession('stamped-other', repo);
  const otherSameRepo = { ...meta, sessionId: 'other-same-repo', name: 'shared-repo',
    path: path.join(repo, '.cindy-worktrees', 'shared-repo') };
  const stampedThis = { ...meta, sessionId: 'stamped-this', name: 'stamped-this',
    ownerStamp: { dataOwnerId: 'synthetic-a' } };
  const precreatedInScope = { ...meta, sessionId: 'precreated-in-scope', name: 'precreated',
    path: path.join(repo, '.cindy-worktrees', 'precreated'), ownerStamp: { dataOwnerId: 'synthetic-a' } };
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

  const escape = path.join(repo, '.cindy-worktrees', 'escape');
  fs.mkdirSync(path.dirname(escape), { recursive: true });
  fs.symlinkSync(outside, escape);
  for (const candidate of [outside, escape]) {
    await assert.rejects(harness.invoke('git-context:get', [candidate]), { code: 'PERMISSION_DENIED' },
      candidate);
  }
  const sibling = repo + '-escape';
  fs.mkdirSync(sibling);
  await assert.rejects(harness.invoke('git-context:get', [sibling]), { code: 'PERMISSION_DENIED' }, sibling);
  await assert.rejects(
    harness.invoke('worktree:branch-sync-status', [{ baseRepo: outside, branch: 'main' }]),
    { code: 'PERMISSION_DENIED' },
  );
  const forSession = await harness.invoke('git-context:get-for-session',
    [{ sessionId: 'session-a', workingDir: outside, worktreePath: outside }]);
  assert.equal(forSession.workdir, repo);
  const linked = path.join(repo, '.cindy-worktrees', 'real');
  git('worktree', 'add', '-b', 'cindy/real', linked, 'main');
  harness.insertSession('linked-session', linked);
  const linkedHead = await harness.invoke('git-context:get', [linked]);
  assert.equal(linkedHead.head.branch, 'cindy/real');
  harness.setDbOwner('synthetic-b');
  await assert.rejects(harness.invoke('worktree:list-all', []), { code: 'OWNER_CHANGED' });
  assert.deepEqual(harness.logs.filter(event => event.outcome === 'result_mismatch'), []);
});

for (const driver of ['probe', '']) test(`the dirty-state read never runs a clean filter that writes into the repository (driver ${JSON.stringify(driver)})`, { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-filter-');
  const repo = path.join(harness.root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('config', `filter.${driver}.clean`, 'git hash-object -w --stdin');
  git('config', `filter.${driver}.required`, 'true');
  fs.writeFileSync(path.join(repo, '.gitattributes'), `*.bin filter=${driver}\n`);
  const tracked = path.join(repo, 'data.bin');
  fs.writeFileSync(tracked, 'one\n');
  git('add', '.gitattributes', 'data.bin');
  git('commit', '-m', 'initial');
  harness.insertSession('session-a', repo);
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

function recordingFilter(marker) {
  return 'git config --file "' + marker.split(path.sep).join('/') + '" probe.ran true';
}

test('a populated submodule with its own filter makes the dirty state unknown', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-submodule-');
  const repo = path.join(harness.root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub);
  const subGit = gitIn(sub);
  subGit('init', '-b', 'main');
  subGit('config', 'maintenance.autoDetach', 'false');
  subGit('config', 'user.email', 'fixture@example.invalid');
  subGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(sub, '.gitattributes'), '*.bin filter=subonly\n');
  const tracked = path.join(sub, 'data.bin');
  fs.writeFileSync(tracked, 'one\n');
  subGit('add', '.gitattributes', 'data.bin');
  subGit('commit', '-m', 'sub');
  git('-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
  git('commit', '-m', 'add submodule');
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
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=probe\n');
  const tracked = path.join(repo, 'data.bin');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\ne\n');
  git('add', '.gitattributes', 'data.bin');
  git('commit', '-m', 'initial');
  git('checkout', '-b', 'remote');
  fs.writeFileSync(tracked, 'A\nb\nc\nd\ne\n');
  git('commit', '-am', 'remote');
  git('checkout', 'main');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\nE\n');
  git('commit', '-am', 'local');
  git('remote', 'add', 'origin', path.join(harness.root, 'unused-remote'));
  git('update-ref', 'refs/remotes/origin/main', 'remote');
  git('branch', '-D', 'remote');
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
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt merge=probe\n');
  const tracked = path.join(repo, 'data.txt');
  fs.writeFileSync(tracked, 'a\nb\nc\nd\ne\n');
  git('add', '.gitattributes', 'data.txt');
  git('commit', '-m', 'initial');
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

test('cancelling a browse request stops dispatching Git children', { timeout: 20_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-cancel-');
  const { root } = harness;
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  harness.insertSession('session-a', repo);

  const probe = path.join(root, 'git-probe.cjs');
  fs.writeFileSync(probe, [
    "process.stdin.on('end', () => process.exit(0));",
    'process.stdin.resume();',
    "process.stdout.write('ready');",
  ].join('\n'));

  const handle = context.mock.method(harness.route, 'handle');
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const launches = [];
  const substituteGit = launch => (file, args, ...options) => {
    if (path.basename(file) !== 'git') return launch(file, args, ...options);
    const child = launch(process.execPath, [probe, ...args], ...options);
    launches.push(child);
    child.stdout.once('data', () => started.resolve(child));
    return child;
  };
  const spawn = context.mock.method(childProcess, 'spawn', substituteGit(childProcess.spawn));
  const execFile = context.mock.method(childProcess, 'execFile', substituteGit(childProcess.execFile));
  syncBuiltinESMExports();
  try {
    const pending = harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }], controller.signal);
    const child = await Promise.race([started.promise, pending.then(() => assert.fail('Git probe did not start'))]);
    assert.equal(launches.length, 1);
    assert.ok(child.spawnargs.includes('--git-common-dir'));
    const [request] = handle.mock.calls[0].arguments;
    const cancelled = Promise.all([
      assert.rejects(pending),
      once(request.signal, 'abort', { signal: context.signal }),
      once(child, 'close', { signal: context.signal }),
    ]);
    controller.abort(new Error('cancelled by the window'));
    const [, , [exitCode, signal]] = await cancelled;
    if (process.platform === 'win32' && signal === null) {
      assert.equal(exitCode, 1, 'taskkill must terminate the probe before its input is released');
    } else {
      assert.equal(exitCode, null, 'the running Git must be terminated before its input is released');
      assert.ok(signal === 'SIGTERM' || signal === 'SIGKILL');
    }
    const reply = await handle.mock.calls[0].result;
    assert.equal(reply.status, 499);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(launches.length, 1, 'no further Git child was dispatched before the Host handler finished');
  } finally {
    controller.abort();
    for (const child of launches) child.stdin.destroy();
    spawn.mock.restore();
    execFile.mock.restore();
    syncBuiltinESMExports();
  }
});


test('a partial clone read never fetches objects', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-partial-');
  const { root } = harness;
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const sourceGit = gitIn(source);
  sourceGit('init', '-b', 'main');
  sourceGit('config', 'maintenance.autoDetach', 'false');
  sourceGit('config', 'user.email', 'fixture@example.invalid');
  sourceGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(source, 'README.md'), 'fixture\n');
  fs.writeFileSync(path.join(source, 'second.txt'), 'second\n');
  sourceGit('add', '.');
  sourceGit('commit', '-m', 'initial');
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
  sourceGit('config', 'maintenance.autoDetach', 'false');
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
  try { cloneGit('config', '--unset', 'extensions.partialClone'); } catch {}
  cloneGit('config', 'remote.origin.promisor', 'true');
  assert.throws(() => cloneGit('config', '--get', 'extensions.partialClone'));
  assert.equal(cloneGit('config', '--get', 'remote.origin.promisor').trim(), 'true');
  harness.insertSession('session-a', clone);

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
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');

  const marker = path.join(root, 'fail-once');
  const shim = installGitShim(root, { version: '2.41.0', failOnceMarker: marker });
  try {
    await assert.rejects(() => assertReadOnlyGitReady(repo, {}), error => error instanceof ReadOnlyGitUnavailableError);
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
  sourceGit('config', 'maintenance.autoDetach', 'false');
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
  repoGit('config', 'maintenance.autoDetach', 'false');

  const shim = installGitShim(root, { version: '2.41.0', stripNoLazyFetch: true });
  try {
    const warm = await harness.invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
    assert.notEqual(warm.blocked, 'diverged', 'the warm read of a complete repository stays a real answer');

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
  outsideGit('config', 'maintenance.autoDetach', 'false');
  outsideGit('config', 'user.email', 'fixture@example.invalid');
  outsideGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(outside, 'README.md'), 'outside\n');
  outsideGit('add', '.');
  outsideGit('commit', '-m', 'initial');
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
  gitIn(outside)('config', 'maintenance.autoDetach', 'false');
  harness.insertSession('ssh-session', outside, 'remote-host-1');
  await assert.rejects(harness.invoke('git-context:get', [outside]), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(await harness.invoke('git-context:get-for-session', [{ sessionId: 'ssh-session' }]),
    { workdir: null, head: null, source: null });
});

test('a repository path containing a colon still preflights diverged branches', { timeout: 30_000 }, async context => {
  const harness = await hostHarness(context, 'cindy-git-colon-');
  const { root } = harness;
  const repo = path.join(root, process.platform === 'win32' ? 'Packed-Colon' : 'Packed:Colon');
  fs.mkdirSync(repo);
  const git = gitIn(repo);
  git('init', '-b', 'main');
  git('config', 'maintenance.autoDetach', 'false');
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
  git('config', 'maintenance.autoDetach', 'false');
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
  outsideGit('config', 'maintenance.autoDetach', 'false');
  outsideGit('config', 'user.email', 'fixture@example.invalid');
  outsideGit('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(outside, 'README.md'), 'outside\n');
  outsideGit('add', '.');
  outsideGit('commit', '-m', 'outside');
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
  git('config', 'maintenance.autoDetach', 'false');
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
  git('config', 'maintenance.autoDetach', 'false');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  harness.insertSession('session-a', repo);
  const upper = repo.toUpperCase();
  if (!fs.existsSync(upper)) return;
  const read = await harness.invoke('git-context:get', [upper]);
  assert.equal(read.head.branch, 'main');
});
