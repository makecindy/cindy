import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createCompanionHomeRegistry } from '../../../../desktop/src/main/companion-cloud/homes.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { dbSlimmingResultPath } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { requestWorkspaceMove } from '../../../../desktop/src/main/workspace-migration/service.js';
import {
  getWorkspaceMigrationStartupProgress, subscribeWorkspaceMigrationStartupProgress,
} from '../../../../desktop/src/main/workspace-migration/startupState.js';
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
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostWriteAdmission } from '../profile-hold.js';
import { TURN_CHANGE_SET_APPLY } from '../m10/sessionRestoreAuthority.js';
import { createHostServer } from '../../server.mjs';
import { createDbWorkspaceMaintenancePorts, createWave4MaintenanceRuntime, type MaintenanceRuntimePorts } from './maintenanceRuntime.js';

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
      cindyMemory: { getMaker: () => null, getManager: () => null, requestUtilityText: async () => ({ ok: false, reason: 'no_candidate', attempts: [] }) },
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
    profile, runtime, replies, apply, call, demoted, warnings, db, writeAdmission,
    lease: () => lease,
    holdGeneration: () => holdGeneration,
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

test('the runtime exposes only the restore, policy and authorized manual tidy surfaces and never startup or scan controls', async t => {
  const f = await fixture(t, { inspectModel: true });
  const commands = f.runtime.forCall(f.call());
  assert.deepEqual(Object.keys(f.runtime).sort(), ['forCall', 'handlers', 'retire', 'startTidy']);
  assert.deepEqual(Object.keys(f.runtime.handlers), [TURN_CHANGE_SET_APPLY]);
  assert.deepEqual(Object.keys(commands).sort(), ['cindyMemoryEnabled', 'cindyMemoryRun', 'cindyMemoryStatus', 'cindyMemoryUndo',
    'getPolicy', 'setPolicy', 'tidyCadence', 'tidyRun', 'tidyRunDetail', 'tidyRunUndo', 'tidyStatus']);
  await assert.rejects(commands.tidyRun(), /Memory tidy scheduler unavailable/);
  assert.equal(fs.existsSync(f.tidyFile), false);
  f.runtime.startTidy();
  assert.throws(() => f.runtime.forCall(f.call('retired-doc')), /Original document retired/);
  f.setHold('Desktop is using this profile');
  await assert.rejects(f.runtime.forCall(f.call()).tidyRun(), /WRITER_STILL_RUNNING/);
  assert.deepEqual([f.demoted.length, fs.existsSync(f.tidyFile)], [0, false]);
  f.setHold(null);
  const ran = await f.runtime.forCall(f.call()).tidyRun();
  assert.equal(ran.outcome, 'skipped');
  assert.deepEqual([f.demoted.length, fs.existsSync(f.tidyFile)], [1, true]);
  assert.equal(typeof JSON.parse(fs.readFileSync(f.tidyFile, 'utf8')).baselineAt, 'number');
  const stale = f.runtime.forCall(f.call());
  f.dropLease();
  assert.throws(() => f.runtime.forCall(f.call()), /retired/);
  await assert.rejects(stale.tidyRun(), /retired/);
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

type Fixture = Awaited<ReturnType<typeof fixture>>;
type StartupProgress = NonNullable<ReturnType<typeof getWorkspaceMigrationStartupProgress>>;
const BOT = 'bot-local';

function dbMaintenance(
  f: Fixture,
  ports: { queueBusy?(id: string): boolean; documentRole?(id: string): string | null; canSchedule?(): boolean } = {},
) {
  const homes = createCompanionHomeRegistry();
  const maker = { listActiveSessions: () => [] };
  const replies: Array<() => boolean> = [];
  const maintenance = createDbWorkspaceMaintenancePorts({
    profileDir: f.profile,
    lease: f.lease,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: f.holdGeneration, assertWritable: f.writeAdmission.assertWritable,
    },
    getMaker: () => maker,
    queueBusy: id => ports.queueBusy?.(id) ?? false,
    homes: () => homes,
    documentRole: id => ports.documentRole ? ports.documentRole(id) : id === 'main-doc' ? 'main' : null,
    canSchedule: ports.canSchedule,
  });
  const call = (document?: string) => ({ ...f.call(document), registerReplyCheck: (check: () => boolean) => { replies.push(check); } }) as never;
  return { maintenance, homes, replies, call, ownerRoot: ownerScopedPath(f.profile, OWNER) };
}

async function pendingMove(f: Fixture, ownerRoot: string) {
  const source = path.join(ownerRoot, 'bots', BOT, 'workspace');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'keep.txt'), 'original\n');
  f.db.prepare("INSERT OR IGNORE INTO bot_profiles (id, display_name, status, created_at, updated_at) VALUES (?, 'Buddy', 'active', 1, 1)").run(BOT);
  const target = path.join(path.dirname(path.dirname(f.profile)), 'moved', randomUUID());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await requestWorkspaceMove(ownerRoot, BOT, target, () => {});
  const phase = () => {
    const dir = path.join(ownerRoot, 'workspace-migrations');
    return fs.readdirSync(dir).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).phase as string).join();
  };
  return { source, target, phase };
}

test('the last maintenance result is read only for the original account and document', async t => {
  const f = await fixture(t);
  const { maintenance, call } = dbMaintenance(f);
  const result = { id: randomUUID(), status: 'completed', finishedAt: 5, archiveAgeMonths: 3, deletedTaskCount: 1,
    archivedTaskCount: 2, messageCount: 3, beforeBytes: 30, afterBytes: 20, reclaimedBytes: 10, backupCreated: true };
  assert.equal(await maintenance.lastResult(call()), null);
  fs.writeFileSync(dbSlimmingResultPath(f.profile), JSON.stringify({ ...result, ownerId: 'synthetic-maintenance-b' }));
  assert.equal(await maintenance.lastResult(call()), null);
  fs.writeFileSync(dbSlimmingResultPath(f.profile), JSON.stringify({ ...result, ownerId: OWNER }));
  assert.equal((await maintenance.lastResult(call()))?.id, result.id);
  await assert.rejects(maintenance.lastResult(call('other-doc')), /PERMISSION_DENIED/);
  const restore = f.switchAccount();
  await assert.rejects(maintenance.lastResult(call()));
  restore();
  f.dropLease();
  await assert.rejects(maintenance.lastResult(call()), /retired/);
});

test('idle worktree cleanup removes the idle checkout and keeps a queued or held checkout', async t => {
  const f = await fixture(t);
  const { maintenance, call } = dbMaintenance(f, { queueBusy: id => id === 'busy' });
  const repo = path.resolve(f.profile, '../../repo');
  const idle = path.join(repo, '.cindy-worktrees', 'idle'), queued = path.join(repo, '.cindy-worktrees', 'queued');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(f.profile, '.dev-instances'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '--allow-empty', '-qm', 'start');
  for (const tree of [idle, queued]) git(repo, 'worktree', 'add', '--detach', tree);
  const insert = f.db.prepare(`INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, project_dir,
    remote_host_id, created_at, updated_at) VALUES (?, 'tree', 'desktop', 'archived', 'project', ?, ?, NULL, 1, 1)`);
  insert.run('idle', idle, repo);
  insert.run('busy', queued, repo);
  const clean = () => maintenance.cleanupIdle(call(), { baseRepo: repo, paths: [idle, queued], force: true,
    allowUnpushed: true, deleteMergedBranches: false });
  f.setHold('maintenance hold');
  await assert.rejects(clean());
  f.setHold(null);
  assert.ok(fs.existsSync(idle) && fs.existsSync(queued));
  const done = await clean();
  assert.equal(done.removedCount, 1, JSON.stringify(done.results));
  assert.equal(fs.existsSync(idle), false);
  assert.ok(fs.existsSync(queued));
});

test('idle worktree cleanup accepts a symlinked userDataDir pointing to the active profile', async t => {
  const f = await fixture(t);
  const profileLink = path.join(path.dirname(f.profile), 'profile-link');
  fs.symlinkSync(f.profile, profileLink, 'junction');
  configureUserDataDir(profileLink);
  t.after(() => configureUserDataDir(f.profile));
  const { maintenance, call, replies } = dbMaintenance(f);
  const repo = path.resolve(f.profile, '../../repo');
  const idle = path.join(repo, '.cindy-worktrees', 'idle');
  const kept = path.join(repo, '.cindy-worktrees', 'kept');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(f.profile, '.dev-instances'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '--allow-empty', '-qm', 'start');
  for (const tree of [idle, kept]) git(repo, 'worktree', 'add', '--detach', tree);
  const insert = f.db.prepare(`INSERT INTO sessions (id, title, source, status, workspace_kind, working_dir, project_dir,
    remote_host_id, created_at, updated_at) VALUES (?, 'tree', 'desktop', 'archived', 'project', ?, ?, NULL, 1, 1)`);
  insert.run('idle', idle, repo);
  insert.run('kept', kept, repo);
  const done = await maintenance.cleanupIdle(call(), {
    baseRepo: repo, paths: [idle], force: true, allowUnpushed: true, deleteMergedBranches: false,
  });
  assert.equal(done.removedCount, 1, JSON.stringify(done.results));
  assert.equal(fs.existsSync(idle), false);
  const checkReply = replies.at(-1)!;
  assert.equal(checkReply(), true);
  const warn = t.mock.method(console, 'warn', () => {});
  const lookup = t.mock.method(fs.realpathSync, 'native', () => {
    throw Object.assign(new Error(profileLink), { code: 'EACCES' });
  });
  assert.equal(checkReply(), false);
  assert.equal(checkReply(), false);
  lookup.mock.restore();
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[worktree] Failed to resolve cleanup profile', { code: 'EACCES' }],
  ]);
  warn.mock.restore();
  const otherProfile = path.join(path.dirname(f.profile), 'other-profile');
  fs.mkdirSync(otherProfile, { recursive: true });
  configureUserDataDir(otherProfile);
  await assert.rejects(
    maintenance.cleanupIdle(call(), {
      baseRepo: repo, paths: [kept], force: true, allowUnpushed: true, deleteMergedBranches: false,
    }),
    /Worktree service changed/,
  );
  assert.ok(fs.existsSync(kept));
});

test('cancel marks the move cancelled through the local buddy check and keeps the original files', async t => {
  const f = await fixture(t);
  const { maintenance, homes, call, ownerRoot } = dbMaintenance(f);
  const move = await pendingMove(f, ownerRoot);
  assert.equal((await maintenance.status(call(), BOT)).phase, 'pending');
  homes.setPersistedShadows([BOT]);
  await assert.rejects(maintenance.cancel(call(), BOT), /ANOTHER_COMPUTER/);
  homes.setPersistedShadows([]);
  f.setHold('maintenance hold');
  await assert.rejects(maintenance.cancel(call(), BOT));
  f.setHold(null);
  assert.equal(move.phase(), 'pending');
  const status = await maintenance.cancel(call(), BOT);
  assert.equal(status.phase, 'cancelled');
  assert.equal(status.canSchedule, false);
  assert.equal(move.phase(), 'cancelled');
  assert.equal(fs.readFileSync(path.join(move.source, 'keep.txt'), 'utf8'), 'original\n');
  assert.equal(fs.lstatSync(move.source).isSymbolicLink(), false);
  assert.equal(fs.existsSync(move.target), false);
  assert.deepEqual(Object.keys(maintenance).sort(), ['cancel', 'cleanupIdle', 'lastResult', 'recycleControl', 'recycleList', 'status']);
});

test('status and cancel expose the injected canSchedule capability dynamically', async t => {
  const f = await fixture(t);
  let allowed = true;
  const { maintenance, call, ownerRoot } = dbMaintenance(f, { canSchedule: () => allowed });
  await pendingMove(f, ownerRoot);
  assert.equal((await maintenance.status(call(), BOT)).canSchedule, true);
  allowed = false;
  assert.equal((await maintenance.status(call(), BOT)).canSchedule, false);
  allowed = true;
  const cancelled = await maintenance.cancel(call(), BOT);
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal(cancelled.canSchedule, true);
});

test('after the cancel commits a same-account hold still delivers while account or writer loss refuses', async t => {
  for (const loss of ['hold', 'account', 'lease'] as const) {
    await t.test(loss, async t => {
      const f = await fixture(t);
      let move: Awaited<ReturnType<typeof pendingMove>> | undefined;
      let fired = 0;
      let restore = () => {};
      const { maintenance, call, ownerRoot } = dbMaintenance(f, {
        documentRole(id) {
          if (move?.phase() === 'cancelled' && !fired) {
            fired++;
            if (loss === 'hold') f.setHold('maintenance hold');
            if (loss === 'account') restore = f.switchAccount();
            if (loss === 'lease') f.dropLease();
          }
          return id === 'main-doc' ? 'main' : null;
        },
      });
      move = await pendingMove(f, ownerRoot);
      const cancel = maintenance.cancel(call(), BOT);
      if (loss === 'hold') assert.equal((await cancel).phase, 'cancelled');
      else await assert.rejects(cancel);
      restore();
      assert.equal(fired, 1);
      assert.equal(move.phase(), 'cancelled');
      assert.ok(fs.existsSync(path.join(move.source, 'keep.txt')));
    });
  }
});

test('workspace move progress during Host startup recovery is never readable over Host IPC', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-startup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const ownerRoot = ownerScopedPath(profile, OWNER);
  const source = path.join(ownerRoot, 'bots', BOT, 'workspace');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'keep.txt'), 'original\n');
  const target = path.join(root, 'moved', 'workspace');
  fs.mkdirSync(path.dirname(target));
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'const m = await import(process.argv[1]); await m.requestWorkspaceMove(process.argv[2], process.argv[3], process.argv[4], () => {});',
    new URL('../../../../desktop/src/main/workspace-migration/service.ts', import.meta.url).href, ownerRoot, BOT, target],
  { cwd: fileURLToPath(new URL('../../..', import.meta.url)), detached: true, timeout: 60_000, killSignal: 'SIGKILL',
    stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  assert.equal(await new Promise(resolve => child.on('exit', resolve)), 0, stderr);

  let ready = false;
  const gate: Array<StartupProgress | null> = [];
  const server = createHostServer({ token: 'startup-token', instanceId: 'host-a', probe: () => ({}),
    isOwnerReady: () => { gate.push(getWorkspaceMigrationStartupProgress(ownerRoot)); return ready; } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  let reply: Promise<{ status: number; body: unknown }> | undefined;
  let released!: () => void;
  const answered = new Promise<void>(resolve => { released = resolve; });
  const seen: StartupProgress[] = [];
  t.after(subscribeWorkspaceMigrationStartupProgress(progress => {
    if (!progress) return;
    seen.push(progress);
    reply ??= fetch(`http://127.0.0.1:${port}/api/ipc/${encodeURIComponent('local-db:bots:workspace-migration:startup-progress')}`, {
      method: 'POST', headers: { authorization: 'Bearer startup-token', 'x-cindy-host-instance': 'host-a', 'content-type': 'application/json' },
      body: JSON.stringify({ args: [] }), signal: AbortSignal.timeout(10_000),
    }).then(async response => ({ status: response.status, body: await response.json() as unknown }),
      (error: Error) => ({ status: 0, body: error.name })).finally(released);
  }));
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (getWorkspaceMigrationStartupProgress(ownerRoot)) await answered;
    return open(...args);
  });
  const layout = hostRuntimeLayout();
  const { db } = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath });
  db.close();
  t.mock.restoreAll();
  assert.ok(seen.length > 0 && seen[0].requestId);
  assert.ok(gate.some(progress => progress?.requestId === seen[0].requestId));
  assert.deepEqual(await reply, { status: 409, body: { error: 'owner_runtime_unavailable' } });
  assert.equal(getWorkspaceMigrationStartupProgress(ownerRoot), null);
  assert.equal(fs.readFileSync(path.join(source, 'keep.txt'), 'utf8'), 'original\n');
  assert.equal(fs.realpathSync(source), fs.realpathSync(target));
  ready = true;
});
