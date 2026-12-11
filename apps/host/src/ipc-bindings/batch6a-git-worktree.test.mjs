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
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botSessionLinks, sessions, sessionPrRefs } from '../../../desktop/src/main/localDb/schema.ts';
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

function fingerprint(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const absolute = path.join(root, file);
    const entry = fs.lstatSync(absolute, { bigint: true });
    const value = entry.isDirectory() ? null : entry.isSymbolicLink() ? fs.readlinkSync(absolute)
      : createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
    return [file, value];
  });
}

test('local client reads Git and Worktree state over HTTP without writing', { timeout: 20_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-worktree-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '.cindy-worktrees/\n');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  const worktreeName = 'linked-one';
  const worktreePath = path.join(repo, '.cindy-worktrees', worktreeName);
  fs.mkdirSync(worktreePath, { recursive: true });
  fs.writeFileSync(path.join(worktreePath, 'README.md'), 'worktree\n');
  const meta = { sessionId: 'worktree-session', name: worktreeName, path: worktreePath, baseRepo: repo,
    branch: `cindy/${worktreeName}`, sourceBranch: 'main', createdAt: '2026-12-06T00:00:00.000Z' };
  fs.writeFileSync(path.join(profile, 'worktrees.json'), JSON.stringify({
    worktrees: { 'worktree-session': { ...meta, multiboxWarnings: ['Unity Client/Library/ skipped'] } },
  }));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));

  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  for (const table of [sessions, sessionPrRefs]) {
    db.exec('CREATE TABLE ' + getTableName(table) + ' (' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  db.prepare('INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES (?, ?, ?, ?, ?)')
    .run('session-a', DESKTOP_VISIBLE_SESSION_SOURCES[0], 'active', 'project', repo);
  db.prepare('INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES (?, ?, ?, ?, ?)')
    .run('worktree-session', DESKTOP_VISIBLE_SESSION_SOURCES[0], 'active', 'project', worktreePath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  let owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  let windowOwner = { ...owner };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  const lifecycle = createHostWorktreeLifecycle(profile);
  let held = false;
  let beforeGetForSession;
  const logs = [];
  const events = createEventHub();
  const webAuth = createWebAuth();
  const bindings = gitWorktreeIpcBindings({
    getWorktree: () => ({
      getForSession: (...args) => { beforeGetForSession?.(); return lifecycle.getForSession(...args); },
      listAll: (...args) => lifecycle.listAll(...args),
      restoreStatus: sessionId => lifecycle.restoreStatus(sessionId),
      branchSyncStatus: (request, options) => lifecycle.branchSyncStatus(request, options),
    }),
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    isOwnerBoundaryPending: () => false,
  });
  const route = createHostIpcRoute({ instanceId: 'git-worktree-fixture', readOwnerStamp: () => owner,
    entries: HOST_IPC_FAMILIES['git-worktree'], bindings,
    assertWritable: () => { if (held) throw holdError('Synthetic hold'); }, log: event => logs.push(event) });
  const token = 'synthetic-local-api-token';
  const server = createHostServer({ instanceId: 'git-worktree-fixture', token, probe: () => ({}),
    isOwnerReady: () => true, ipcRoute: route, webAuth, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const proxy = createHostIpcProxy({ instanceId: 'git-worktree-fixture', token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }), applyAuthState: state => { windowOwner = state; } });
  const invoke = (name, args) => proxy.invoke(findHostIpcEntry(name), args, { id: 'doc', signal: new AbortController().signal });

  assert.deepEqual(await invoke('git-context:get', [repo]), {
    workdir: repo, head: { kind: 'branch', branch: 'main', shortSha: null },
  });
  const forSession = await invoke('git-context:get-for-session', [{ sessionId: 'session-a', workingDir: repo }]);
  assert.equal(forSession.workdir, repo);
  assert.equal(forSession.source, 'workingDir');
  assert.equal(forSession.head.branch, 'main');
  assert.equal(await invoke('git-context:find-linked-worktree', [{ sessionId: 'session-a' }]), null);
  assert.deepEqual(await invoke('worktree:get-for-session', ['worktree-session']), meta);
  assert.deepEqual(await invoke('worktree:list-all', []), [meta]);
  const syncStatus = await invoke('worktree:branch-sync-status', [{ baseRepo: repo, branch: 'main' }]);
  assert.equal(syncStatus.branch, 'main');
  assert.equal(syncStatus.ahead, 0);
  assert.equal(syncStatus.behind, 0);
  assert.equal(syncStatus.dirtyFiles, 0);
  assert.equal(syncStatus.blocked, 'no-remote');
  await assert.rejects(invoke('worktree:branch-sync-status', [{ baseRepo: 'relative/path', branch: 'main' }]),
    { code: 'INVALID_PARAMS' });

  assert.deepEqual(await invoke('git-context:pr-refs:list', ['session-a']), []);
  assert.deepEqual(await invoke('git-context:pr-refs:list-all', []), []);
  db.prepare('INSERT INTO ' + getTableName(sessionPrRefs) + ' (id, session_id, provider, host, owner, repo, pr_number, url, association_source, first_seen_at, last_seen_at, priority, pinned)'
    + " VALUES ('ref-1', 'session-a', 'github', 'github.com', 'acme', 'widget', 7, 'https://github.com/acme/widget/pull/7', 'explicit', 1, 2, 0, 0)").run();
  const listed = await invoke('git-context:pr-refs:list', ['session-a']);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].prNumber, 7);
  assert.equal(listed[0].url, 'https://github.com/acme/widget/pull/7');
  assert.equal((await invoke('git-context:pr-refs:list-all', [])).length, 1);

  const beforeHold = fingerprint(profile);
  held = true;
  try {
    assert.equal((await invoke('git-context:get', [repo])).head.branch, 'main');
    assert.equal((await invoke('git-context:pr-refs:list-all', [])).length, 1);
    assert.equal((await invoke('worktree:list-all', [])).length, 1);
  } finally { held = false; }
  assert.deepEqual(fingerprint(profile), beforeHold);

  beforeGetForSession = () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; };
  const ownerFailure = await invoke('worktree:get-for-session', ['worktree-session'])
    .then(() => null, error => error.code);
  assert.equal(['OWNER_CHANGED', 'owner_scope_changed'].includes(ownerFailure), true, String(ownerFailure));
  assert.equal(['OWNER_CHANGED', 'owner_scope_changed'].includes(logs.at(-1).outcome), true, logs.at(-1).outcome);
  beforeGetForSession = undefined;
  windowOwner = owner;
  assert.deepEqual(logs.filter(event => event.outcome === 'result_mismatch'), []);
});

test('non-local git-context:pr-refs:list-all callers on Host use the filtered active-first query', async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-git-worktree-remote-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = new Database(path.join(root, 'fixture.sqlite'));
  t.after(() => db.close());
  for (const table of [sessions, sessionPrRefs, botProfiles, botSessionLinks]) {
    db.exec('CREATE TABLE ' + getTableName(table) + ' (' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  const insertSession = db.prepare('INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES (?, ?, ?, ?, ?)');
  insertSession.run('active-1', 'desktop', 'active', 'project', root);
  insertSession.run('archived-1', 'desktop', 'archived', 'project', root);
  insertSession.run('deleted-1', 'desktop', 'deleted', 'project', root);
  insertSession.run('review-1', 'review', 'active', 'project', root);
  const insertRef = db.prepare('INSERT INTO ' + getTableName(sessionPrRefs)
    + " (id, session_id, provider, host, owner, repo, pr_number, url, association_source, first_seen_at, last_seen_at, priority, pinned) VALUES (?, ?, 'github', 'github.com', 'acme', 'widget', ?, ?, 'explicit', 1, ?, 0, ?)");
  insertRef.run('ref-active', 'active-1', 1, 'https://github.com/acme/widget/pull/1', 1, 0);
  insertRef.run('ref-archived', 'archived-1', 2, 'https://github.com/acme/widget/pull/2', 99, 1);
  insertRef.run('ref-deleted', 'deleted-1', 3, 'https://github.com/acme/widget/pull/3', 100, 1);
  insertRef.run('ref-review', 'review-1', 4, 'https://github.com/acme/widget/pull/4', 101, 1);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  const bindings = gitWorktreeIpcBindings({
    getWorktree: () => { throw new Error('unexpected worktree read'); },
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
  });
  const callAs = caller => bindings['git-context:pr-refs:list-all']([], { caller, owner, signal: new AbortController().signal });
  assert.equal((await callAs('local')).length, 4);
  assert.deepEqual((await callAs('same-account')).map(row => row.id), ['ref-active', 'ref-archived']);
  const viaDeviceLink = await runDeviceLinkInvokeContext({ controllerDeviceId: 'ctrl-1', channel: 'git-context:pr-refs:list-all' }, () => callAs('local'));
  assert.deepEqual(viaDeviceLink.map(row => row.id), ['ref-active', 'ref-archived']);
});
