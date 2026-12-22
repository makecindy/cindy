import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import {
  beginTurnChangeSet,
  clearPendingTurnChangeSets,
  finalizeTurnChangeSet,
  listTurnChangeSets,
  noteTurnDiffEvent,
  waitForTurnChangeSetPersistence,
} from '../../../../desktop/src/main/turn-change-set/store.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostWriteAdmission } from '../profile-hold.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { bindSessionRestoreAuthority, TURN_CHANGE_SET_APPLY } from './sessionRestoreAuthority.js';

const OWNER = 'synthetic-restore-a';
const DIFF = ['diff --git a/note.txt b/note.txt', 'index 1111111..2222222 100644', '--- a/note.txt', '+++ b/note.txt',
  '@@ -1 +1 @@', '-old', '+new', ''].join('\n');

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false',
    ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

interface LiveSession { id: string; workDir: string; remoteHostId: string | null; running: boolean; isTurnRunning(): boolean }

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-restore-authority-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const work = path.join(root, 'work');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(profile);
  fs.mkdirSync(work);
  fs.symlinkSync(work, alias);
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const insert = db.prepare(`INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, project_dir, remote_host_id,
    created_at, updated_at) VALUES (?, 'fixture', 'desktop', ?, ?, ?, ?, ?, 1, 1)`);
  insert.run('task', 'active', 'project', work, work, null);
  insert.run('peer', 'active', 'project', alias, alias, null);
  insert.run('ssh', 'active', 'project', '/srv/remote', '/srv/remote', 'ssh-fixture');
  db.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m1', 'user-1', 'task', 'user', '\"edit\"', 1)").run();

  git(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'note.txt'), 'old\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'seed');
  t.after(() => clearPendingTurnChangeSets('task'));
  await beginTurnChangeSet({ sessionId: 'task', anchorClientId: 'user-1', provider: 'codex', cwd: work });
  fs.writeFileSync(path.join(work, 'note.txt'), 'new\n');
  noteTurnDiffEvent('task', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-1', cwd: work, diff: DIFF } } as never);
  finalizeTurnChangeSet('task', 'turn-1', 'complete');
  await waitForTurnChangeSetPersistence();
  const [summary] = await listTurnChangeSets('task');
  assert.ok(summary);

  let hold: string | null = null;
  let holdGeneration = 0;
  const writeAdmission = createHostWriteAdmission(() => hold, () => false);
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (hold) throw new AdmissionError('WRITER_STILL_RUNNING'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const live = (id: string, workDir: string): LiveSession =>
    ({ id, workDir, remoteHostId: null, running: false, isTurnRunning() { return this.running; } });
  const sessions = { task: live('task', work), peer: live('peer', alias) };
  let maker: { listActiveSessions(): LiveSession[] } | null = { listActiveSessions: () => Object.values(sessions) };
  let admission: typeof occupancy.admission = occupancy.admission;
  const background = new Set<string>();
  let checks = 0;
  let observe: ((check: number) => void) | undefined;
  const authority = bindSessionRestoreAuthority(() => ({
    profile,
    admission,
    heldReason: writeAdmission.reason,
    holdGeneration: () => holdGeneration,
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    getMaker: () => maker,
    isTurnPendingCompletion: id => { if (id === 'task') observe?.(++checks); return false; },
    hasBackgroundActivity: id => background.has(id),
  }));
  const replies: Array<() => boolean> = [];
  let callerAuthorized = true;
  let controller = new AbortController();
  const apply = (action: 'undo' | 'reapply', sessionId = 'task') => {
    controller = new AbortController();
    return authority.handlers[TURN_CHANGE_SET_APPLY]([sessionId, summary.id, action], {
      caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: controller.signal,
      assertCallerAuthorized() { if (!callerAuthorized) throw Object.assign(new Error('[PERMISSION_DENIED] Caller revoked'), { code: 'PERMISSION_DENIED' }); },
      registerReplyCheck: check => { replies.push(check); },
    }) as Promise<{ action: string; changed: boolean; summary: { workspaceState: string } }>;
  };
  const note = () => fs.readFileSync(path.join(work, 'note.txt'), 'utf8');
  const state = async () => (await listTurnChangeSets('task'))[0]?.workspaceState;
  const database = () => [
    db.prepare('SELECT id, status, working_dir FROM sessions ORDER BY id').all(),
    db.prepare('SELECT id, client_id, rewind_at FROM messages ORDER BY id').all(),
  ];
  return {
    profile, work, alias, apply, note, state, database, replies, sessions, background, occupancy,
    observe(hook: ((check: number) => void) | undefined) { checks = 0; observe = hook; },
    retireMaker(next: typeof maker) { maker = next; },
    moveSession(nextDir: string) {
      db.prepare("UPDATE sessions SET working_dir = ?, project_dir = ? WHERE id = 'task'").run(nextDir, nextDir);
    },
    revoke() { occupancy.release(); },
    revokeCaller() { callerAuthorized = false; },
    abortCall() { controller.abort(); },
    replaceAdmission(next: typeof admission) { admission = next; },
    advanceHold() { hold = 'Desktop is using this profile'; holdGeneration++; hold = null; },
    setHold(value: string | null) { if (value) holdGeneration++; hold = value; },
    switchAccount() {
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-restore-b' });
      return () => { configureHostOwner({ userDataDir: profile, ownerId: OWNER }); setCurrentDbClient(client, OWNER); };
    },
  };
}

async function calibrate(context: TestContext) {
  const f = await fixture(context);
  let writtenAt = 0;
  f.observe(check => { if (!writtenAt && f.note() === 'old\n') writtenAt = check; });
  await f.apply('undo');
  f.observe(undefined);
  assert.ok(writtenAt > 2);
  return writtenAt;
}

test('undo and reapply rewrite only the recorded file and keep the session database intact', async t => {
  const f = await fixture(t);
  const database = f.database();
  const undone = await f.apply('undo');
  assert.deepEqual([undone.action, undone.changed, undone.summary.workspaceState], ['undo', true, 'undone']);
  assert.equal(f.note(), 'old\n');
  assert.equal(await f.state(), 'undone');
  const reapplied = await f.apply('reapply');
  assert.deepEqual([reapplied.changed, reapplied.summary.workspaceState], [true, 'applied']);
  assert.equal(f.note(), 'new\n');
  assert.equal(await f.state(), 'applied');
  assert.deepEqual(f.database(), database);
  assert.equal(f.replies.every(check => check()), true);
});

test('another session busy on the same physical root through a symlink blocks every rewrite', async t => {
  const writtenAt = await calibrate(t);
  for (const kind of ['entry', 'background', ...Array.from({ length: writtenAt - 1 }, (_, i) => i + 1)] as const) {
    const f = await fixture(t);
    if (kind === 'entry') f.sessions.peer.running = true;
    else if (kind === 'background') f.background.add('peer');
    else f.observe(check => { if (check === kind) f.sessions.peer.running = true; });
    await assert.rejects(f.apply('undo'), typeof kind === 'number' ? /SESSION_RUNNING|INTERNAL/ : /SESSION_RUNNING/, String(kind));
    assert.equal(f.note(), 'new\n', String(kind));
    assert.equal(await f.state(), 'applied', String(kind));
  }
});

test('an idle session sharing the physical root does not block the restore', async t => {
  const f = await fixture(t);
  await f.apply('undo');
  assert.equal(f.note(), 'old\n');
});

test('retiring the engine, revoking the lease or advancing the hold before the write leaves files and state untouched', async t => {
  const writtenAt = await calibrate(t);
  for (const kind of ['retire', 'null-engine', 'revoke', 'advance', 'held', 'account'] as const) {
    const f = await fixture(t);
    let restore = () => {};
    const at = kind === 'advance' ? 2 : writtenAt - 4;
    f.observe(check => {
      if (check !== at) return;
      if (kind === 'retire') f.retireMaker({ listActiveSessions: () => [] });
      if (kind === 'null-engine') f.retireMaker(null);
      if (kind === 'revoke') f.revoke();
      if (kind === 'advance') f.advanceHold();
      if (kind === 'held') f.setHold('Desktop is using this profile');
      if (kind === 'account') restore = f.switchAccount();
    });
    await assert.rejects(f.apply('undo'), Error, kind);
    restore();
    f.observe(undefined);
    assert.equal(f.note(), 'new\n', kind);
    assert.equal(await f.state(), 'applied', kind);
    assert.equal(f.replies.at(-1)!(), kind === 'retire' || kind === 'null-engine' || kind === 'advance' ? true : false, kind);
  }
});

test('after the rewrite lands a hold-only advance still delivers while account or lease loss refuses the receipt', async t => {
  for (const kind of ['advance', 'account', 'revoke'] as const) {
    const f = await fixture(t);
    let restore = () => {};
    let fired = false;
    f.observe(() => {
      if (fired || f.note() !== 'old\n') return;
      fired = true;
      if (kind === 'advance') f.advanceHold();
      if (kind === 'account') restore = f.switchAccount();
      if (kind === 'revoke') f.revoke();
    });
    const result = f.apply('undo');
    if (kind === 'advance') assert.equal((await result).summary.workspaceState, 'undone');
    else await assert.rejects(result, Error, kind);
    assert.equal(fired, true, kind);
    assert.equal(f.note(), 'old\n', kind);
    assert.equal(f.replies.at(-1)!(), kind === 'advance', kind);
    restore();
  }
});

test('a hold still active after the rewrite refuses the receipt and a retry reconciles without rewriting twice', async t => {
  const f = await fixture(t);
  let fired = false;
  f.observe(() => {
    if (fired || f.note() !== 'old\n') return;
    fired = true;
    f.setHold('Desktop is using this profile');
  });
  await assert.rejects(f.apply('undo'));
  assert.equal(f.note(), 'old\n');
  f.observe(undefined);
  f.setHold(null);
  const retried = await f.apply('undo');
  assert.equal(retried.changed, false);
  assert.equal(retried.summary.workspaceState, 'undone');
  assert.equal(f.note(), 'old\n');
  assert.equal(await f.state(), 'undone');
});

test('remote and unknown sessions are refused before touching the workspace', async t => {
  const f = await fixture(t);
  await assert.rejects(f.apply('undo', 'ssh'), /UNSUPPORTED_CAPABILITY/);
  await assert.rejects(f.apply('undo', 'missing'), /NOT_FOUND/);
  assert.equal(f.note(), 'new\n');
});

test('revoking caller authorization or aborting before the rewrite leaves files and state untouched', async t => {
  const writtenAt = await calibrate(t);
  for (const kind of ['caller', 'abort'] as const) {
    const f = await fixture(t);
    f.observe(check => {
      if (check !== writtenAt - 4) return;
      if (kind === 'caller') f.revokeCaller();
      else f.abortCall();
    });
    await assert.rejects(f.apply('undo'), kind === 'caller' ? /PERMISSION_DENIED/ : /AbortError|aborted/i, kind);
    f.observe(undefined);
    assert.equal(f.note(), 'new\n', kind);
    assert.equal(await f.state(), 'applied', kind);
    assert.equal(f.replies.at(-1)!(), false, kind);
  }
});

test('after the rewrite lands caller revocation or abort refuses the receipt', async t => {
  for (const kind of ['caller', 'abort'] as const) {
    const f = await fixture(t);
    let fired = false;
    f.observe(() => {
      if (fired || f.note() !== 'old\n') return;
      fired = true;
      if (kind === 'caller') f.revokeCaller();
      else f.abortCall();
    });
    await assert.rejects(f.apply('undo'), kind === 'caller' ? /PERMISSION_DENIED/ : /AbortError|aborted/i);
    assert.equal(fired, true, kind);
    assert.equal(f.note(), 'old\n', kind);
    assert.equal(f.replies.at(-1)!(), false, kind);
  }
});

test('moving an idle session to another workspace before the rewrite leaves files and state untouched', async t => {
  const writtenAt = await calibrate(t);
  const f = await fixture(t);
  const otherDir = path.join(path.dirname(f.work), 'moved-work');
  fs.mkdirSync(otherDir);
  f.observe(check => {
    if (check === writtenAt - 4) f.moveSession(otherDir);
  });
  await assert.rejects(f.apply('undo'), /PRECONDITION_FAILED/);
  f.observe(undefined);
  assert.equal(f.note(), 'new\n');
  assert.equal(await f.state(), 'applied');
});
