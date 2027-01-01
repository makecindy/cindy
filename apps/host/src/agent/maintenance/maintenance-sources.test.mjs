import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Maker } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as schema from '../../../../desktop/src/main/localDb/schema.ts';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.ts';
import { createCompanionHomeRegistry } from '../../../../desktop/src/main/companion-cloud/homes.ts';
import { configureUserDataDir, configureAppDataDir } from '../../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.ts';
import { beginWorkspaceMigrationStartupProgress } from '../../../../desktop/src/main/workspace-migration/startupState.ts';
import { captureMaintenanceRequest, captureDbWorkspaceMaintenance } from './db-workspace-maintenance-sources.ts';
import { createWorktreeMaintenanceSources } from './worktree-maintenance-sources.ts';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-maintenance-source-')));
  const db = new Database(path.join(root, 'cindy-alice.db'));
  t.after(async () => { clearCurrentDbClient(); db.close(); await fs.rm(root, { recursive: true, force: true }); });
  for (const table of [schema.sessions, schema.botProfiles]) {
    const { name, columns } = getTableConfig(table);
    db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  setCurrentDbClient(createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }), 'alice');
  configureUserDataDir(root);
  configureAppDataDir(root);
  const state = { generation: 1, hold: 0, occupied: true };
  const owner = { dataOwnerId: 'alice', ownerGeneration: 1 };
  const replies = [];
  const args = [root, { profile: root, assertCurrent() { assert.ok(state.occupied, 'lease lost'); } }, {
    readOwnerStamp: () => ({ ...owner, ownerGeneration: state.generation }), isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertWritable() { state.beforeWrite?.(); assert.equal(state.hold, 0, 'writer held'); },
  }, { caller: 'local', signal: new AbortController().signal, owner, assertCallerAuthorized() {},
    registerReplyCheck(check) { replies.push(check); } }];
  return { root, db, state, args, replies };
}

test('workspace and maintenance reads use the original SQLite profile and current local buddy home', async t => {
  const { root, db, state, args, replies } = await fixture(t);
  const sources = captureDbWorkspaceMaintenance(...args);
  const homes = createCompanionHomeRegistry();
  const id = 'bot-local';
  db.prepare('INSERT INTO bot_profiles(id,status) VALUES (?,?)').run(id, 'active');
  const ownerRoot = ownerScopedPath(root, 'alice');
  await fs.mkdir(path.join(ownerRoot, 'bots', id, 'workspace'), { recursive: true });
  const before = await fs.readdir(ownerRoot);
  assert.equal(await sources.lastResult(), null);
  assert.equal(await sources.startupProgress(), null);
  const progress = beginWorkspaceMigrationStartupProgress(id, 7, Date.now, ownerRoot);
  try { assert.equal((await sources.startupProgress()).requestId, id); } finally { progress.finish(); }
  const read = () => sources.status(id, () => homes);
  const status = await read();
  assert.equal(status.phase, 'none');
  assert.equal(status.canSchedule, false);
  let schedulable = true;
  assert.equal((await sources.status(id, () => homes, () => schedulable)).canSchedule, true);
  schedulable = false;
  assert.equal((await sources.status(id, () => homes, () => schedulable)).canSchedule, false);
  assert.deepEqual(await fs.readdir(ownerRoot), before);
  assert.ok(replies.every(check => check()));
  homes.setPersistedShadows([id]);
  assert.ok(replies.some(check => !check()));
  await assert.rejects(read(), /ANOTHER_COMPUTER/);
  state.generation++;
  await assert.rejects(sources.startupProgress());
  await assert.rejects(sources.lastResult());
});

test('worktree cleanup removes one original idle checkout and preserves a busy or retired checkout', async t => {
  const { root, db, state, args } = await fixture(t);
  const repo = path.join(root, 'repo'), tree = path.join(repo, '.cindy-worktrees', 'idle');
  await fs.mkdir(repo);
  await fs.mkdir(path.join(root, '.dev-instances'));
  const git = (...cmd) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
    '-c', 'user.name=Maintenance', '-c', 'user.email=maintenance@example.invalid', '-C', repo, ...cmd], { stdio: 'pipe' });
  git('init', '-q'); git('commit', '--allow-empty', '-qm', 'start');
  git('worktree', 'add', '--detach', tree);
  db.prepare('INSERT INTO sessions(id,status,working_dir,project_dir) VALUES (?,?,?,?)').run('s', 'archived', tree, repo);
  let busy = true;
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: getDbClient }), logger: { info() {} } });
  let duringRead;
  const resources = () => createWorktreeMaintenanceSources(captureMaintenanceRequest(...args), () => maker, id => {
    if (id === 's' && duringRead) duringRead();
    return id === 's' && busy;
  });
  const ops = resources();
  const file = path.join(root, 'worktree-cleanup-policy.json');
  await fs.writeFile(file + '.bak', JSON.stringify({ overrides: { enabled: false, idleDays: 14 } }));
  assert.equal((await ops.getAutoCleanupPolicy()).idleDays, 14);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  const clean = async () => resources().cleanupIdle({ baseRepo: repo, paths: [tree], force: true, allowUnpushed: true, deleteMergedBranches: false });
  assert.equal((await clean()).removedCount, 0);
  await fs.access(tree);
  busy = false;
  state.occupied = false;
  await assert.rejects(clean(), /lease lost/);
  await fs.access(tree);
  state.occupied = true;
  for (const loss of ['hold', 'account', 'lease']) {
    let reached = 0;
    duringRead = () => {
      reached++;
      if (loss === 'hold') state.hold = 1;
      if (loss === 'account') state.generation = 2;
      if (loss === 'lease') state.occupied = false;
    };
    await assert.rejects(clean());
    assert.ok(reached);
    await fs.access(tree);
    assert.equal(db.prepare('SELECT status FROM sessions WHERE id=?').get('s').status, 'archived');
    Object.assign(state, { occupied: true, hold: 0, generation: 1 });
  }
  duringRead = undefined;
  state.beforeWrite = () => { if (!existsSync(tree)) state.hold = 1; };
  const done = await clean();
  assert.equal(done.removedCount, 1, JSON.stringify(done.results));
  await assert.rejects(fs.access(tree), { code: 'ENOENT' });
});

test('batch worktree cleanup stops after same-account hold and preserves completed results', async t => {
  const { root, db, state, args } = await fixture(t);
  const repo = path.join(root, 'repo');
  const first = path.join(repo, '.cindy-worktrees', 'first');
  const second = path.join(repo, '.cindy-worktrees', 'second');
  const third = path.join(repo, '.cindy-worktrees', 'third');
  await fs.mkdir(repo);
  await fs.mkdir(path.join(root, '.dev-instances'));
  const git = (...cmd) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
    '-c', 'user.name=Maintenance', '-c', 'user.email=maintenance@example.invalid', '-C', repo, ...cmd], { stdio: 'pipe' });
  git('init', '-q'); git('commit', '--allow-empty', '-qm', 'start');
  git('worktree', 'add', '--detach', first);
  git('worktree', 'add', '--detach', second);
  git('worktree', 'add', '--detach', third);
  db.prepare('INSERT INTO sessions(id,status,working_dir,project_dir) VALUES (?,?,?,?)').run('s1', 'archived', first, repo);
  db.prepare('INSERT INTO sessions(id,status,working_dir,project_dir) VALUES (?,?,?,?)').run('s2', 'archived', second, repo);
  db.prepare('INSERT INTO sessions(id,status,working_dir,project_dir) VALUES (?,?,?,?)').run('s3', 'archived', third, repo);
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: getDbClient }), logger: { info() {} } });
  const resources = () => createWorktreeMaintenanceSources(captureMaintenanceRequest(...args), () => maker, () => false);
  state.beforeWrite = () => { if (!existsSync(first)) state.hold = 1; };
  const done = await resources().cleanupIdle({
    baseRepo: repo, paths: [first, second], force: true, allowUnpushed: true, deleteMergedBranches: false,
  });
  assert.equal(done.removedCount, 1, JSON.stringify(done.results));
  assert.equal(done.results.length, 2, JSON.stringify(done.results));
  assert.equal(done.results[0].ok, true);
  assert.equal(done.results[1].ok, false);
  assert.equal(done.results[1].skippedReason, 'failed');
  await assert.rejects(fs.access(first), { code: 'ENOENT' });
  await fs.access(second);
  state.hold = 0;
  state.beforeWrite = () => { if (!existsSync(second)) state.generation = 2; };
  await assert.rejects(resources().cleanupIdle({
    baseRepo: repo, paths: [second, third], force: true, allowUnpushed: true, deleteMergedBranches: false,
  }));
  await assert.rejects(fs.access(second), { code: 'ENOENT' });
  await fs.access(third);
});
