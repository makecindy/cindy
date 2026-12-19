import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { sessions, schedules } from '../../../../desktop/src/main/localDb/schema.js';
import { configurePreRunNodeScriptSpawner, executePreRunHook } from '../../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createScheduleHookAuthority, matchesScheduleWorkingDir } from './scheduleHookAuthority.js';

const command = 'cindy-node-script "hook.cjs"';
const id = 'local-session';

configurePreRunNodeScriptSpawner((script, cwd, env) => spawn(process.execPath, [script], {
  cwd, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true, detached: process.platform !== 'win32',
}));

function setup(t: TestContext) {
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm10-hook-')));
  const cwd = path.join(profileDir, 'session');
  const other = path.join(profileDir, 'other');
  const script = path.join(cwd, 'hook.cjs');
  const marker = path.join(cwd, 'ran');
  fs.mkdirSync(cwd);
  fs.mkdirSync(other);
  fs.writeFileSync(script, "process.stdin.resume(); require('node:fs').writeFileSync('ran', process.cwd());");
  const sql = new Database(path.join(profileDir, 'hook.sqlite'));
  for (const table of [sessions, schedules]) {
    const fields = Object.values(getTableColumns(table)).map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    sql.exec('CREATE TABLE ' + getTableName(table) + '(' + fields.join(',') + ')');
  }
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  t.after(() => {
    clearCurrentDbClient();
    sql.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  const insert = sql.prepare("INSERT INTO sessions(id,working_dir,status,created_at) VALUES(?,?,'active',1)");
  insert.run(id, cwd);
  insert.run('other', other);
  sql.prepare("INSERT INTO schedules(id,target_session_id,working_dir,source,pre_run_hook_command) VALUES('task',?,?,'user',?)")
    .run(id, cwd, command);
  const state = { owner: { dataOwnerId: 'A', ownerGeneration: 3 }, document: {}, hold: 1, lease: true, approved: false };
  const abort = new AbortController();
  const request: HostIpcHandlerContext = {
    owner: { ...state.owner }, caller: 'local', callerDocument: 'doc', signal: abort.signal, nativeHostInstance: 'host',
  };
  const authority = createScheduleHookAuthority({
    profileDir, readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(state.lease); },
    admission: () => ({ profile: profileDir, assertCurrent() { assert.ok(state.lease); } }),
    controller: () => null,
    document: handle => handle === request ? { connection: state.document, assertCurrent() { assert.ok(state.document); } } : null,
    approvedHook: (handle, target, directory, cmd) =>
      state.approved && handle === request && target === id && directory === cwd && cmd === 'node hook.cjs'
        ? { scripts: ['hook.cjs'], assertApproved() { assert.ok(state.approved); } } : null,
  });
  const authorize = (cmd = command, workingDir = cwd, targetSessionId = id) =>
    authority.authorize(request, { command: cmd, workingDir, targetSessionId });
  const capture = (cmd = command) => authority.capture(request, id, cwd, cmd);
  return { state, request, authority, cwd, other, script, marker, authorize, capture, sql, db, abort };
}

test('session hook runs its approved node file once in the recorded physical cwd', async t => {
  const f = setup(t);
  await f.authorize();
  assert.equal(f.authority.capture({ ...f.request }, id, f.cwd, command), null);
  const hook = f.capture();
  assert.ok(hook);
  assert.deepEqual(hook.scripts, [f.script]);
  assert.equal(f.capture(), null);
  const result = await executePreRunHook({
    command: hook.command, cwd: hook.workingDir, assertCurrent: hook.assertCurrent, signal: f.request.signal,
    stdinPayload: { event: 'schedule-pre-run', scheduleId: 'task', runId: 'run', scheduleName: 'test', firedAt: Date.now() },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), f.cwd);
});

test('borrowed working directory, unrelated schedule and edited command have no executable grant', async t => {
  const f = setup(t);
  await assert.rejects(f.authorize(command, f.other));
  await assert.rejects(f.authorize(command, f.other, 'other'));
  await assert.rejects(f.authorize('node hook.cjs'));
  await assert.rejects(f.authorize('cindy-node-script "../elsewhere.cjs"'));
  await f.authorize();
  assert.equal(f.capture('node hook.cjs'), null);
  assert.equal(f.capture(), null);
  await f.authorize();
  assert.equal(f.authority.capture(f.request, 'other', f.cwd, command), null);
  assert.equal(fs.existsSync(f.marker), false);
});

test('fresh command approval names its script and can be revoked independently', async t => {
  const f = setup(t);
  f.state.approved = true;
  await f.authorize('node hook.cjs');
  const hook = f.capture('node hook.cjs');
  assert.deepEqual(hook?.scripts, [f.script]);
  f.state.approved = false;
  assert.throws(hook!.assertCurrent);
});

for (const change of ['navigation', 'session', 'db', 'account', 'hold', 'lease', 'cancel', 'schedule',
  'directory', 'replace', 'edit', 'symlink', 'hardlink']) {
  test('last hook check prevents execution after ' + change, async t => {
    const f = setup(t);
    await f.authorize();
    const hook = f.capture();
    assert.ok(hook);
    if (change === 'navigation') f.state.document = {};
    if (change === 'session') f.sql.prepare('UPDATE sessions SET working_dir=? WHERE id=?').run(f.other, id);
    if (change === 'db') setCurrentDbClient(f.db, 'A');
    if (change === 'account') ++f.state.owner.ownerGeneration;
    if (change === 'hold') ++f.state.hold;
    if (change === 'lease') f.state.lease = false;
    if (change === 'cancel') f.abort.abort();
    if (change === 'schedule') f.sql.exec("DELETE FROM schedules WHERE id='task'");
    if (change === 'directory') {
      fs.renameSync(f.cwd, f.cwd + '-old');
      fs.mkdirSync(f.cwd);
      fs.renameSync(path.join(f.cwd + '-old', 'hook.cjs'), f.script);
    }
    if (change === 'replace' || change === 'symlink') {
      fs.renameSync(f.script, f.script + '-old');
      if (change === 'replace') fs.copyFileSync(f.script + '-old', f.script);
      else fs.symlinkSync(f.script + '-old', f.script);
    }
    if (change === 'edit') fs.appendFileSync(f.script, '\n');
    if (change === 'hardlink') fs.linkSync(f.script, f.script + '-link');
    await assert.rejects(executePreRunHook({
      command: hook.command, cwd: hook.workingDir, assertCurrent: hook.assertCurrent,
      stdinPayload: { event: 'schedule-pre-run', scheduleId: 'task', runId: 'run', scheduleName: 'test', firedAt: Date.now() },
    }));
    assert.equal(fs.existsSync(f.marker), false);
  });
}

test('replacing a script while its directory is being resolved invalidates approval', async t => {
  const f = setup(t);
  const grant = f.authorize();
  fs.renameSync(f.script, f.script + '-old');
  fs.copyFileSync(f.script + '-old', f.script);
  await assert.rejects(grant);
  assert.equal(f.capture(), null);
  assert.equal(fs.existsSync(f.marker), false);
});

test('a newer rejected request also retires unfinished approval for the document', async t => {
  const f = setup(t);
  const first = f.authorize();
  await assert.rejects(f.authorize(command, f.other));
  await assert.rejects(first);
  assert.equal(f.capture(), null);
});

test('a recorded command outside the session requires separate explicit approval', async t => {
  const f = setup(t);
  const file = path.join(f.other, 'external.cjs');
  fs.copyFileSync(f.script, file);
  const outside = 'cindy-node-script "' + file + '"';
  f.sql.prepare("UPDATE schedules SET pre_run_hook_command=? WHERE id='task'").run(outside);
  await assert.rejects(f.authorize(outside));
  assert.equal(f.capture(outside), null);
});

test('working directory comparison normalizes Windows separators without case folding or loose matching', async t => {
  assert.equal(matchesScheduleWorkingDir('C:\\Users\\Alice\\Project', 'C:/Users/Alice/Project'), true);
  assert.equal(matchesScheduleWorkingDir('C:/Users/Alice/Project', 'C:\\Users\\Alice\\Project'), true);
  assert.equal(matchesScheduleWorkingDir('\\\\?\\C:\\Users\\Alice\\Project\\', 'C:/Users/Alice/Project'), true);
  assert.equal(matchesScheduleWorkingDir('\\\\server\\share\\proj', '//server/share/proj'), true);
  assert.equal(matchesScheduleWorkingDir(null, 'C:/Users/Alice/Project'), true);
  assert.equal(matchesScheduleWorkingDir('', 'C:/Users/Alice/Project'), false);
  assert.equal(matchesScheduleWorkingDir('   ', 'C:/Users/Alice/Project'), false);
  assert.equal(matchesScheduleWorkingDir('C:\\Users\\Alice\\project', 'C:/Users/Alice/Project'), false);
  assert.equal(matchesScheduleWorkingDir('C:\\Users\\Alice\\Other', 'C:/Users/Alice/Project'), false);
  assert.equal(matchesScheduleWorkingDir('C:\\Users\\Alice\\Other\\..\\Project', 'C:/Users/Alice/Project'), false);
  assert.equal(matchesScheduleWorkingDir('/tmp/alice\\project', '/tmp/alice/project'), false);

  const f = setup(t);
  const alternate = process.platform === 'win32' ? f.cwd.replace(/\\/g, '/') : `${f.cwd}/`;
  f.sql.prepare('UPDATE sessions SET working_dir=? WHERE id=?').run(alternate, id);
  await f.authorize(command, f.cwd);
  const hook = f.capture(command);
  assert.ok(hook);
  hook.assertCurrent();

  f.sql.prepare("UPDATE schedules SET working_dir=? WHERE id='task'").run(f.other);
  assert.throws(hook.assertCurrent);
  await assert.rejects(f.authorize(command, f.cwd));
  assert.equal(f.capture(command), null);
});
