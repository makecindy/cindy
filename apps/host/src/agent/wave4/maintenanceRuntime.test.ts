import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { GLOBAL_MEMORY_TIDY_STATE_FILE } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { startIdleWorktreeMaintenance } from '../../../../desktop/src/main/mcp-integrations/idleImWorktrees.js';
import {
  beginTurnChangeSet,
  clearPendingTurnChangeSets,
  finalizeTurnChangeSet,
  listTurnChangeSets,
  noteTurnDiffEvent,
  waitForTurnChangeSetPersistence,
} from '../../../../desktop/src/main/turn-change-set/store.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostWriteAdmission } from '../profile-hold.js';
import { TURN_CHANGE_SET_APPLY } from '../m10/sessionRestoreAuthority.js';
import { createWave4MaintenanceRuntime, type MaintenanceRuntimePorts } from './maintenanceRuntime.js';

const OWNER = 'synthetic-maintenance-a';
const DIFF = ['diff --git a/note.txt b/note.txt', 'index 1111111..2222222 100644', '--- a/note.txt', '+++ b/note.txt',
  '@@ -1 +1 @@', '-old', '+new', ''].join('\n');

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

async function until(ready: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 10_000;
  while (!(await ready())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function fixture(context: TestContext, options: { inspectModel?: boolean } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-runtime-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  const work = path.join(root, 'work');
  for (const dir of [profile, source, work]) fs.mkdirSync(dir, { recursive: true });
  const savedAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (savedAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = savedAppData;
  });
  let hold: string | null = null;
  let holdGeneration = 0;
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async real => ({ profile: real, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => hold !== null);
  t.after(() => occupancy.release());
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
  db.prepare(`INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, project_dir, remote_host_id,
    created_at, updated_at) VALUES ('task', 'fixture', 'desktop', 'active', 'project', ?, ?, NULL, 1, 1)`).run(work, work);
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

  const writeAdmission = createHostWriteAdmission(() => hold, () => false);
  let lease: typeof occupancy.admission | null = occupancy.admission;
  let leaseReads = 0;
  let observe: ((check: number) => void) | undefined;
  let checks = 0;
  let idle: { rescan(): void } | null = null;
  let duringTidy: (() => void) | undefined;
  const demoted: string[] = [];
  const warnings: string[] = [];
  const agent = { listActiveSessions: () => [], getSession: () => undefined };
  const tidyFile = ownerScopedUserDataPath(GLOBAL_MEMORY_TIDY_STATE_FILE);
  const ports: MaintenanceRuntimePorts = {
    profile,
    lease: () => { leaseReads++; return lease; },
    heldReason: writeAdmission.reason,
    queue: {
      profileHoldGeneration: () => holdGeneration,
      isTurnRunning: id => { if (id === 'task') observe?.(++checks); return false; },
      isTurnRecovering: () => false,
    },
    agent: () => agent,
    hasBackgroundActivity: () => false,
    documentRole: id => id === 'main-doc' ? 'main' : null,
    idleMaintenance: () => idle,
    tidy: {
      getMaker: () => null,
      demotedBotIds: () => { demoted.push('read'); duringTidy?.(); return []; },
      sessionPatched() {},
      log: { info() {}, warn: (message, fields) => { warnings.push(`${message}: ${String(fields?.error)}`); } },
      ...(options.inspectModel ? { inspectModel: async () => ({ authenticated: false }) as never } : {}),
    },
  };
  const runtime = createWave4MaintenanceRuntime(ports);
  t.after(() => runtime.retire());
  const replies: Array<() => boolean> = [];
  const owner = getActiveDataOwnerPushStamp();
  const call = (document = 'main-doc') => ({
    caller: 'local' as const, callerDocument: document, owner, signal: new AbortController().signal,
    assertCallerAuthorized() {},
  });
  const apply = () => runtime.handlers[TURN_CHANGE_SET_APPLY](['task', summary.id, 'undo'], {
    ...call(), registerReplyCheck: (check: () => boolean) => { replies.push(check); },
  } as never) as Promise<{ changed: boolean; summary: { workspaceState: string } }>;
  return {
    profile, runtime, replies, apply, call, demoted, warnings,
    policyFile: path.join(profile, 'worktree-cleanup-policy.json'),
    tidyFile,
    note: () => fs.readFileSync(path.join(work, 'note.txt'), 'utf8'),
    state: async () => (await listTurnChangeSets('task'))[0]?.workspaceState,
    leaseReads: () => leaseReads,
    observe(hook: ((check: number) => void) | undefined) { checks = 0; observe = hook; },
    attachIdle(next: { rescan(): void } | null) { idle = next; },
    duringTidy(hook: (() => void) | undefined) { duringTidy = hook; },
    setHold(value: string | null) { if (value) holdGeneration++; hold = value; },
    dropLease() { lease = null; },
    renewSession() { configureHostOwner({ userDataDir: profile, ownerId: OWNER }); },
    switchAccount() {
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-maintenance-b' });
      return () => { configureHostOwner({ userDataDir: profile, ownerId: OWNER }); setCurrentDbClient(client, OWNER); };
    },
  };
}

test('undo through the production lease commits nothing when the profile is held before the write', async t => {
  const f = await fixture(t);
  f.setHold('Desktop is using this profile');
  await assert.rejects(f.apply());
  assert.equal(f.note(), 'new\n');
  assert.equal(await f.state(), 'applied');
  f.setHold(null);
  let fired = false;
  f.observe(() => { if (!fired) { fired = true; f.setHold('Desktop is using this profile'); } });
  await assert.rejects(f.apply(), /WRITER_STILL_RUNNING/);
  assert.equal(fired, true);
  assert.equal(f.note(), 'new\n');
  assert.equal(await f.state(), 'applied');
  assert.equal(f.replies.at(-1)!(), true);
});

test('after the last writer guard a same-account hold still delivers while account or writer loss refuses the receipt', async t => {
  const calibration = await fixture(t);
  let last = 0;
  calibration.observe(check => { last = check; });
  await calibration.apply();
  assert.ok(last > 2);
  for (const kind of ['hold', 'account', 'lease'] as const) {
    const f = await fixture(t);
    let restore = () => {};
    f.observe(check => {
      if (check !== last) return;
      assert.equal(f.note(), 'old\n', kind);
      if (kind === 'hold') f.setHold('Desktop is using this profile');
      if (kind === 'account') restore = f.switchAccount();
      if (kind === 'lease') f.dropLease();
    });
    const result = f.apply();
    if (kind === 'hold') assert.equal((await result).summary.workspaceState, 'undone');
    else await assert.rejects(result, Error, kind);
    assert.equal(f.replies.at(-1)!(), kind === 'hold', kind);
    restore();
    assert.deepEqual([f.note(), await f.state()], ['old\n', 'undone'], kind);
  }
});

test('policy reads and writes the profile policy file and reschedules the idle worktree scan', async t => {
  const f = await fixture(t);
  const commands = f.runtime.forCall(f.call());
  assert.deepEqual([commands.getPolicy().idleDays, commands.getPolicy().customized], [14, false]);
  await assert.rejects(commands.setPolicy({ idleDays: 7 }), /Idle worktree scheduler unavailable/);
  assert.equal(fs.existsSync(f.policyFile), false);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  let during: (() => void) | undefined;
  const maintenance = startIdleWorktreeMaintenance(() => { reads++; during?.(); return null; });
  t.after(() => maintenance());
  f.attachIdle(maintenance);
  assert.equal((await commands.setPolicy({ idleDays: 7 })).idleDays, 7);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.policyFile, 'utf8')).overrides, { idleDays: 7 });
  assert.deepEqual([commands.getPolicy().idleDays, commands.getPolicy().customized], [7, true]);
  t.mock.timers.tick(14_999);
  assert.equal(reads, 0);
  during = () => { during = undefined; maintenance.rescan(); };
  t.mock.timers.tick(1);
  assert.equal(reads, 1);
  t.mock.timers.tick(15_000);
  assert.equal(reads, 2);
  maintenance();
  maintenance.rescan();
  t.mock.timers.tick(7 * 60 * 60_000);
  assert.equal(reads, 2);
});

test('policy writes refuse a held profile, a retired document and a switched account without touching the file', async t => {
  const f = await fixture(t);
  let rescans = 0;
  f.attachIdle({ rescan() { rescans++; } });
  const held = f.runtime.forCall(f.call());
  f.setHold('Desktop is using this profile');
  await assert.rejects(held.setPolicy({ idleDays: 7 }), /WRITER_STILL_RUNNING/);
  assert.equal(held.getPolicy().idleDays, 14);
  f.setHold(null);
  await assert.rejects(held.setPolicy({ idleDays: 7 }), /Maintenance writer changed/);
  assert.equal(fs.existsSync(f.policyFile), false);
  assert.throws(() => f.runtime.forCall(f.call('retired-doc')), /Original document retired/);
  const commands = f.runtime.forCall(f.call());
  await commands.setPolicy({ enabled: true });
  const restore = f.switchAccount();
  await assert.rejects(commands.setPolicy({ idleDays: 30 }));
  assert.throws(() => commands.getPolicy(), /retired/);
  restore();
  assert.throws(() => f.runtime.forCall(f.call()), /retired/);
  assert.deepEqual([JSON.parse(fs.readFileSync(f.policyFile, 'utf8')).overrides, rescans], [{ enabled: true }, 1]);
});

test('tidy status reads cold, while cadence and the background scheduler refuse without model inspection', async t => {
  const f = await fixture(t);
  const commands = f.runtime.forCall(f.call());
  const status = await commands.tidyStatus();
  assert.deepEqual([status.cadence, status.running], ['weekly', false]);
  await assert.rejects(commands.tidyCadence('off'), /Memory tidy scheduler unavailable/);
  assert.throws(() => f.runtime.startTidy(), /Tidy model inspection unavailable/);
  await assert.rejects(commands.tidyCadence('off'), /Memory tidy scheduler unavailable/);
  assert.equal(fs.existsSync(f.tidyFile), false);
});

test('a started tidy scheduler persists cadence and stops ticking once the runtime retires', async t => {
  const f = await fixture(t, { inspectModel: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const intervals = t.mock.method(globalThis, 'setInterval');
  const cleared = t.mock.method(globalThis, 'clearInterval');
  f.runtime.startTidy();
  const commands = f.runtime.forCall(f.call());
  assert.equal((await commands.tidyCadence('monthly')).cadence, 'monthly');
  assert.equal(JSON.parse(fs.readFileSync(f.tidyFile, 'utf8')).cadenceOverride, 'monthly');
  let before = f.leaseReads();
  t.mock.timers.tick(5 * 60_000);
  assert.ok(f.leaseReads() > before);
  await until(async () => f.demoted.length > 0 && !(await commands.tidyStatus()).running, 'startup tidy run');
  assert.equal(f.demoted.length, 1);
  f.runtime.retire();
  const periodic = intervals.mock.calls.at(-1)!.result;
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === periodic));
  before = f.leaseReads();
  t.mock.timers.tick(7 * 60 * 60_000);
  assert.equal(f.leaseReads(), before);
  await assert.rejects(commands.tidyCadence('off'));
  assert.equal(JSON.parse(fs.readFileSync(f.tidyFile, 'utf8')).cadenceOverride, 'monthly');
});

test('background tidy ticks skip a held profile without a sticky refusal and resume on the next interval', async t => {
  const f = await fixture(t, { inspectModel: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  f.runtime.startTidy();
  f.setHold('Desktop is using this profile');
  t.mock.timers.tick(5 * 60_000);
  await until(() => f.warnings.length > 0, 'held tidy run');
  assert.match(f.warnings[0], /WRITER_STILL_RUNNING/);
  assert.deepEqual([f.demoted.length, fs.existsSync(f.tidyFile)], [0, false]);
  f.setHold(null);
  t.mock.timers.tick(6 * 60 * 60_000 - 5 * 60_000);
  const commands = f.runtime.forCall(f.call());
  await until(async () => f.demoted.length > 0 && !(await commands.tidyStatus()).running, 'resumed tidy run');
  assert.deepEqual([f.demoted.length, f.warnings.length, fs.existsSync(f.tidyFile)], [1, 1, true]);
});

test('a background tidy run that saw a hold come and go refuses its remaining writes while the next interval runs fresh', async t => {
  const f = await fixture(t, { inspectModel: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  f.runtime.startTidy();
  f.duringTidy(() => { f.setHold('Desktop is using this profile'); f.setHold(null); });
  t.mock.timers.tick(5 * 60_000);
  await until(() => f.warnings.length > 0, 'interrupted tidy run');
  assert.match(f.warnings[0], /Maintenance writer changed/);
  assert.equal(f.demoted.length, 1);
  f.duringTidy(undefined);
  t.mock.timers.tick(6 * 60 * 60_000 - 5 * 60_000);
  const commands = f.runtime.forCall(f.call());
  await until(async () => f.demoted.length > 1 && !(await commands.tidyStatus()).running, 'fresh tidy run');
  assert.deepEqual([f.demoted.length, f.warnings.length], [2, 1]);
});

test('the runtime exposes only the restore, policy and tidy surfaces and never the startup, scan or run controls', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.runtime).sort(), ['forCall', 'handlers', 'retire', 'startTidy']);
  assert.deepEqual(Object.keys(f.runtime.handlers), [TURN_CHANGE_SET_APPLY]);
  assert.deepEqual(Object.keys(f.runtime.forCall(f.call())).sort(), ['getPolicy', 'setPolicy', 'tidyCadence', 'tidyStatus']);
  f.dropLease();
  assert.throws(() => f.runtime.forCall(f.call()), /retired/);
});

test('a new sign-in generation for the same account retires the runtime before any policy write', async t => {
  const f = await fixture(t);
  let rescans = 0;
  f.attachIdle({ rescan() { rescans++; } });
  const commands = f.runtime.forCall(f.call());
  f.renewSession();
  assert.throws(() => commands.getPolicy(), /retired/);
  await assert.rejects(commands.setPolicy({ enabled: true }), /retired|account changed/);
  assert.deepEqual([fs.existsSync(f.policyFile), rescans], [false, 0]);
});
