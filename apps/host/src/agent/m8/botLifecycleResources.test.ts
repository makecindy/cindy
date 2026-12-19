import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { requestWorkspaceMove, workspaceMoveStatus } from '../../../../desktop/src/main/workspace-migration/service.js';
import { createHostBotLifecycleResources } from './botLifecycleResources.js';

async function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm8-action-')));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'A', true);
  const home = botProfileDir(ownerScopedUserDataPath(), 'bot');
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  const lease = occupancy.admission!;
  const db = new Database(ownerScopedUserDataPath('bots.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  t.after(() => {
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { botProfiles, botSessionLinks, botLifecycleEvents, botProfileVersions, sessions, messages } = schema;
  for (const table of [botProfiles, botProfileVersions, botSessionLinks, botLifecycleEvents, sessions, messages]) {
    const columns = Object.values(getTableColumns(table)).map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns.join(',') + ')');
  }
  db.exec(`CREATE TABLE mcp_app_view_states(session_id TEXT);
    INSERT INTO bot_profiles(id,status,created_at,display_name,current_version) VALUES ('bot','archived',1,'Test',1);
    INSERT INTO sessions(id,status,source) VALUES ('s','archived','bot');
    INSERT INTO bot_session_links(bot_id,role,session_id) VALUES ('bot','history','s')`);
  setCurrentDbClient(client, 'A');
  const effects: string[] = [];
  const recycled: string[] = [];
  const state = { hold: 1, sends: 0, commits: 0, beforeSend: () => {}, committed: () => {} };
  const tx = client.tx.bind(client);
  client.tx = (async (name: string, args: unknown, transfers?: unknown[], check?: () => void) => {
    if (name === 'bots.deleteProfile') {
      state.sends++;
      state.beforeSend();
    }
    const result = await tx(name, args, transfers, check);
    if (name === 'bots.deleteProfile' || name === 'bots.resumeLifecycle') {
      state.commits++;
      state.committed();
    }
    return result;
  }) as typeof client.tx;
  const detach = (key: string) => async (id: string, check: () => void) => {
    check();
    assert.equal(id, 'bot');
    effects.push(key);
    return async (admit: () => void) => { admit(); effects.push('undo-' + key); };
  };
  const bindings = createHostBotLifecycleResources({
    profileDir: root, admission: () => lease, documentRole: () => 'main', readOwnerStamp: getActiveDataOwnerPushStamp,
    profileHoldGeneration: () => state.hold, assertWritable: () => lease.assertCurrent(), isOwnerBoundaryPending: () => false,
    stopTask: async id => effects.push('stop-' + id), closeTask: async id => effects.push('close-' + id),
    restartRuntime: async (id, check) => { check(); effects.push('restart-' + id); },
    withTaskInputSuspended: (_ids, run) => run(), tasksChanged: rows => effects.push('tasks-' + rows[0]?.status),
    recycleSessionWorktrees: async (rows, check) => { check(); recycled.push(rows.map(r => r.id).sort().join(',')); },
    detachConnections: detach('im'), clearAssignments: detach('assignments'), prepareImportDeletion: detach('import'),
    async retireCompanion(id, _check, opts) { effects.push(opts?.keepLocalProject ? 'retire-keep-' + id : 'retire-' + id); },
    async deleteProjectSchedules(dir) { assert.equal(dir, workspace); effects.push('schedules'); },
    async migrateProjectSchedules(from, to, check) { check(); assert.equal(from, workspace); assert.ok(to); effects.push('migrate-schedules'); },
    async finishEnvironmentRemoval() { effects.push('environment'); },
    async removeRecentProject() { effects.push('recent'); },
    async notifyRecentProjectChanged(dir) { assert.ok(dir); effects.push('notify-recent'); },
    async removeWallpaper() { effects.push('wallpaper'); },
    broadcastBotLifecycleChanged: payload => effects.push(payload.action),
    broadcastBotRemoteResourceChanged: id => effects.push('notify-' + id), log: { warn() {} },
  });
  const run = async (action = 'delete', extra: Record<string, unknown> = {}) => bindings['maker:bot-lifecycle:action']([{
    botId: 'bot', action, confirmName: 'Test', ...extra,
  }], {
    caller: 'local', callerDocument: 'main', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal,
    assertCallerAuthorized() {},
  }) as Promise<{ status: string; warnings?: string[] }>;
  const statuses = () => ['bot_profiles', 'sessions'].map(table => db.prepare('SELECT status FROM ' + table).pluck().get());
  return { run, db, lease, root, workspace, state, effects, recycled, statuses };
}

for (const cut of ['hold', 'release', 'failure']) {
  test('delete rechecks at actual SQLite send and preserves archived data on ' + cut, async t => {
    const f = await fixture(t);
    f.state.beforeSend = () => {
      if (cut === 'release') f.lease.release();
      else if (cut === 'hold') f.state.hold++;
      else throw new Error('send failed');
    };
    await assert.rejects(f.run(), /HANDOVER_UNVERIFIED|PRECONDITION_FAILED|send failed/);
    assert.equal(f.state.sends, 1);
    assert.equal(f.state.commits, 0);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.ok(fs.existsSync(f.workspace));
    assert.deepEqual(f.effects.slice(5), cut === 'failure' ? ['undo-import', 'undo-assignments', 'undo-im'] : []);
  });
}

for (const cut of ['valid', 'hold', 'release', 'owner']) {
  test('delete settles the committed profile and session on ' + cut, async t => {
    const f = await fixture(t);
    f.state.committed = () => {
      if (cut === 'hold') f.state.hold++;
      if (cut === 'release') f.lease.release();
      if (cut === 'owner') commitVolatileAppSession('cloud', 'B', true);
    };
    if (cut === 'release' || cut === 'owner') await assert.rejects(f.run(), /HANDOVER_UNVERIFIED|OWNER_CHANGED/);
    else assert.equal((await f.run()).status, 'deleted');
    assert.deepEqual(f.statuses(), [undefined, 'deleted']);
    assert.equal(f.state.commits, 1);
    assert.deepEqual(f.effects.slice(0, 5), ['stop-s', 'close-s', 'im', 'assignments', 'import']);
    if (cut === 'valid') {
      assert.equal(fs.existsSync(f.workspace), false);
      assert.deepEqual(f.effects.slice(5), ['tasks-deleted', 'retire-bot', 'schedules', 'environment', 'recent', 'wallpaper', 'delete', 'notify-bot']);
    } else assert.deepEqual(f.effects.slice(5), cut === 'hold' ? ['tasks-deleted', 'delete', 'notify-bot'] : []);
  });
}

test('pause stops the canonical runtime and resume and restart deliver across committed hold', async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE bot_profiles SET status='active',canonical_session_id='s'; UPDATE bot_session_links SET role='canonical'");
  assert.equal((await f.run('pause')).status, 'paused');
  f.state.committed = () => { f.state.hold++; };
  assert.equal((await f.run('resume')).status, 'active');
  assert.equal((await f.run('restart')).status, 'active');
  assert.deepEqual(f.effects, ['stop-s', 'close-s', 'pause', 'notify-bot', 'resume', 'notify-bot', 'restart-s', 'restart', 'notify-bot']);
});

test('delete of an active companion proceeds past its own archive of the canonical session', async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE bot_profiles SET status='active',canonical_session_id='s'; UPDATE sessions SET status='active'; UPDATE bot_session_links SET role='canonical'");
  assert.equal((await f.run()).status, 'deleted');
  assert.deepEqual(f.statuses(), [undefined, 'deleted']);
  assert.equal(f.state.commits, 1);
  assert.equal(fs.existsSync(f.workspace), false);
});

for (const swap of ['directory', 'workspace', 'bot']) {
  test('lifecycle refuses a replaced ' + swap + ' before stopping or detaching', async t => {
    const f = await fixture(t);
    const result = f.run();
    if (swap === 'bot') f.db.exec('UPDATE bot_profiles SET created_at=2');
    else {
      const target = swap === 'workspace' ? f.workspace : path.dirname(f.workspace);
      fs.renameSync(target, target + '-old');
      fs.mkdirSync(f.workspace, { recursive: true });
    }
    await assert.rejects(result);
    assert.deepEqual(f.effects, []);
    assert.equal(f.state.sends, 0);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
  });
}

test('deletion cancels only the pending workspace move of the committed companion', async t => {
  const f = await fixture(t);
  const owner = ownerScopedUserDataPath();
  const target = path.join(path.dirname(path.dirname(owner)), 'destination');
  const planned = await requestWorkspaceMove(owner, 'bot', target, () => f.lease.assertCurrent());
  assert.equal(planned.phase, 'pending');
  assert.equal((await f.run()).status, 'deleted');
  assert.equal((await workspaceMoveStatus(owner, 'bot')).phase, 'cancelled');
  assert.equal(fs.existsSync(target), false);
});

test('delete with DM threads distinguishes keepTaskHistory and worktreeDisposition recycle vs retain', async t => {
  const f = await fixture(t);
  f.db.exec(`
    UPDATE bot_profiles SET status='active',canonical_session_id='s';
    UPDATE sessions SET status='active';
    UPDATE bot_session_links SET role='canonical';
    INSERT INTO sessions(id,status,source) VALUES ('dm-1','active','bot');
    INSERT INTO bot_session_links(bot_id,role,session_id) VALUES ('bot','dm_thread','dm-1');
  `);
  const result = await f.run('delete', { keepTaskHistory: false, worktreeDisposition: 'recycle' });
  assert.equal(result.status, 'deleted');
  assert.ok(f.effects.includes('stop-dm-1'));
  assert.ok(f.effects.includes('close-dm-1'));
  assert.deepEqual(f.recycled, ['dm-1,s']);
  const sessionStatuses = f.db.prepare('SELECT id, status FROM sessions ORDER BY id').all() as Array<{ id: string; status: string }>;
  assert.deepEqual(sessionStatuses, [{ id: 'dm-1', status: 'deleted' }, { id: 's', status: 'deleted' }]);

  const fKeep = await fixture(t);
  fKeep.db.exec(`
    UPDATE bot_profiles SET status='active',canonical_session_id='s';
    UPDATE sessions SET status='active',user_send_at=100;
    UPDATE bot_session_links SET role='canonical';
    INSERT INTO sessions(id,status,source,user_send_at) VALUES ('dm-1','active','bot',200);
    INSERT INTO bot_session_links(bot_id,role,session_id) VALUES ('bot','dm_thread','dm-1');
  `);
  const kept = await fKeep.run('delete', { keepTaskHistory: true, worktreeDisposition: 'retain' });
  assert.equal(kept.status, 'deleted');
  assert.deepEqual(fKeep.recycled, []);
  const keptStatuses = fKeep.db.prepare('SELECT id, status, source FROM sessions ORDER BY id').all() as Array<{ id: string; status: string; source: string }>;
  assert.deepEqual(keptStatuses, [
    { id: 'dm-1', status: 'archived', source: 'desktop' },
    { id: 's', status: 'archived', source: 'desktop' },
  ]);
});

test('delete with keepLocalProject promotes workspace, migrates schedules, preserves project sessions, and skips schedule deletion', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'retained project\n');
  for (const table of [schema.recentWorkdirs, schema.projectAliases]) {
    const columns = Object.values(getTableColumns(table)).map(c => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`);
    f.db.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns.join(',')})`);
  }
  f.db.exec(`
    UPDATE bot_profiles SET status='active',canonical_session_id='s';
    UPDATE sessions SET status='active';
    UPDATE bot_session_links SET role='canonical';
  `);
  f.db.prepare("INSERT INTO sessions(id,status,source,working_dir) VALUES ('proj-1','active','desktop',?)").run(f.workspace);
  const result = await f.run('delete', { keepLocalProject: true, keepTaskHistory: false });
  assert.equal(result.status, 'deleted');
  assert.equal(fs.existsSync(f.workspace), false);
  assert.ok(f.effects.includes('migrate-schedules'));
  assert.ok(f.effects.includes('retire-keep-bot'));
  assert.ok(f.effects.includes('notify-recent'));
  assert.equal(f.effects.includes('schedules'), false);
  assert.equal(f.effects.includes('recent'), false);
  const projRow = f.db.prepare("SELECT status, working_dir FROM sessions WHERE id='proj-1'").get() as { status: string; working_dir: string };
  assert.equal(projRow.status, 'active');
  assert.notEqual(projRow.working_dir, f.workspace);
  assert.equal(fs.existsSync(path.join(projRow.working_dir, 'README.md')), true);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0), 'expected positive slow-fs delay');
    t.diagnostic(`slow-fs bot-lifecycle ops=${trace.first.length} max=${Math.max(...trace.first)}ms`);
  }
});

test('deleting status blocks all lifecycle actions and ownership switch during restart is rejected before commit', async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE bot_profiles SET status='deleting'");
  for (const action of ['pause', 'resume', 'restart', 'delete'] as const) {
    await assert.rejects(f.run(action), /PRECONDITION_FAILED|deleting|永久删除/);
  }
  assert.equal(f.state.sends, 0);

  const fOwner = await fixture(t);
  fOwner.db.exec("UPDATE bot_profiles SET status='active',canonical_session_id='s'; UPDATE bot_session_links SET role='canonical'");
  const origTx = fOwner.db.prepare('SELECT status FROM bot_profiles WHERE id=?');
  commitVolatileAppSession('cloud', 'B', true);
  await assert.rejects(fOwner.run('restart'), /OWNER_CHANGED|PRECONDITION_FAILED/);
  assert.equal((origTx.get('bot') as { status: string }).status, 'active');
});
