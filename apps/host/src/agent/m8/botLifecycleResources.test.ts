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
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { withSessionRouteLocks } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { normalizeWorkingDirForStorage } from '../../../../desktop/src/shared/workingDir.js';
import { requestWorkspaceMove, workspaceMoveStatus } from '../../../../desktop/src/main/workspace-migration/service.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { createSlackHookStore } from '../../../../desktop/src/main/hook-control/store.js';
import { createMaintenanceServices } from '../../assembly/maintenance-services.js';
import { wireWave4BotRecords } from '../../assembly/wiring/wave4-bot-records.js';
import { createHostScheduler } from '../scheduler.js';
import { createHostBotLifecycleResources } from './botLifecycleResources.js';
import { createCompanionImCleanup } from '../companionImCleanupCore.js';
import { captureCompanionOfficialAssignments, type CompanionAssignmentSource } from './companionOfficialAssignmentsCore.js';

interface Connections {
  preflight(check: () => void): Promise<void>;
  cleanup(check: () => void): Promise<void>;
}
type CaptureConnections = (botId: string) => Connections;

async function fixture(t: TestContext, options: {
  scheduler?: 'started' | 'idle'; official?: () => CompanionAssignmentSource; connections?: CaptureConnections;
} = {}) {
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
  const { botProfiles, botSessionLinks, botLifecycleEvents, botProfileVersions, sessions } = schema;
  for (const table of [botProfiles, botProfileVersions, botSessionLinks, botLifecycleEvents, sessions, schema.schedules,
    schema.scheduleRuns, schema.scheduleSessionLatestRuns, schema.projectAutomationConsents, schema.recentWorkdirs, schema.messages]) {
    const columns = Object.values(getTableColumns(table)).map(c => {
      const strict = table === schema.schedules && c.notNull, value = c.default;
      const fallback = typeof value === 'string' ? " DEFAULT '" + value + "'"
        : typeof value === 'number' || typeof value === 'boolean' ? ' DEFAULT ' + Number(value) : '';
      return '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : '') + (strict ? ' NOT NULL' + fallback : '');
    });
    db.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns.join(',') + ')');
  }
  db.exec(`CREATE TABLE mcp_app_view_states(session_id TEXT);
    INSERT INTO bot_profiles(id,status,created_at,display_name,current_version) VALUES ('bot','archived',1,'Test',1);
    INSERT INTO sessions(id,status,source) VALUES ('s','archived','bot');
    INSERT INTO bot_session_links(bot_id,role,session_id) VALUES ('bot','history','s')`);
  setCurrentDbClient(client, 'A');
  const effects: string[] = [];
  const recycled: string[] = [];
  const state = { hold: 1, sends: 0, commits: 0, beforeSend: () => {}, committed: () => {}, schedulerHold: null as string | null,
    detached: (_key: string) => {}, suspended: 0, settled: (): void | Promise<void> => {}, finish: (check: () => void): void | Promise<void> => { check(); } };
  const txs: string[] = [];
  const tx = client.tx.bind(client);
  client.tx = (async (name: string, args: unknown, transfers?: unknown[], check?: () => void) => {
    txs.push(name);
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
    state.detached(key);
  };
  const im = { generation: 1, captured: 0, choice: 'bot' as string | null, preflight: (_check: () => void): void | Promise<void> => {},
    settle: (): void | Promise<void> => {} };
  const caller = { abort: new AbortController(), role: 'main' as 'main' | null };
  const controllable: CaptureConnections = id => {
    assert.equal(id, 'bot');
    im.captured++;
    const assertCurrent = () => { if (im.generation !== 1) throwIpcError('PRECONDITION_FAILED', 'IM writer changed'); };
    assertCurrent();
    return {
      async preflight(guard) { guard(); assertCurrent(); await im.preflight(guard); },
      async cleanup(guard) {
        guard();
        assertCurrent();
        im.choice = null;
        effects.push('im');
        await im.settle();
        state.detached('im');
      },
    };
  };
  const official: CaptureConnections = id => {
    const source = options.official!();
    const cleanup = createCompanionImCleanup({ profileDir: root, ownerId: () => 'A', ownerRoot: () => ownerScopedUserDataPath(),
      credentials: { encrypt: value => value, decrypt: value => value }, archiveLanes: async () => [], log: { warn() {} },
      captureOfficialAssignments: () => source.admission() && source.settings() ? captureCompanionOfficialAssignments(source, { warn() {} }) : null,
      hasOfficialAssignment: botId => Object.values(source.settings()?.store.get().companionBotIds ?? {}).includes(botId) });
    return { async preflight(check) { check(); cleanup.assertCleanable(id); }, cleanup: check => cleanup.cleanupForBot(id, check) };
  };
  const connections = options.connections ?? (options.official ? official : controllable);
  const warns: string[] = [];
  const host = createHostScheduler({ profileHold: () => state.schedulerHold, profileHoldGeneration: () => state.hold,
    logger: {}, publish: () => {}, teammateProjects: { captureHome: async () => null, readModelChain: () => assert.fail() },
    agents: () => ['claude-code'], listProviders: async () => [], workingDirectory: {}, quietArchive: {}, schedulerQueue: () => ({}),
    scriptBroker: {}, modelGroupStart: {}, agentHandoffPending: {}, onSilentStopSettled: () => () => {} } as never);
  const maintenance = createMaintenanceServices({ current: () => lease, scheduler: host, holdGeneration: () => state.hold,
    receiver: () => null, provisioning: () => null, assertWritable: () => lease.assertCurrent() });
  const writer = wireWave4BotRecords({ captureMaintenance: maintenance.capture, admission: lease, agentGraph: null,
    inputQueue: {} as never, hostLog: createLogger('bot-lifecycle-resources-test'), captureWave4: () => null,
    eventHub: { publish() {} } as never, servicePath: Promise.resolve(), companionAssembly: null,
    hostCompanionImCleanup: { assertCleanable: () => assert.fail('the fixture supplies its own connections'), cleanupForBot: () => assert.fail('the fixture supplies its own connections') } }).botRecordsWriter;
  if (options.scheduler === 'started') await host.start({ maker: {} as never, getDb: () => client.drizzle as never });
  t.after(async () => { await maintenance.retire(); await host.stop(); });
  const finishEnvironment = async (_root: string, id: string, check: () => void) => {
    assert.equal(id, 'bot');
    await state.finish(check);
    effects.push('environment');
  };
  const fakeSchedules = {
    assertCurrent() {},
    assertMovable: async () => assert.fail('unexpected keep check'),
    async remove(dir: string, cleanup: { assertCurrent(): void; finish(check: () => void): Promise<void> }) {
      assert.equal(dir, workspace);
      cleanup.assertCurrent();
      effects.push('schedules');
      await cleanup.finish(cleanup.assertCurrent);
    },
    migrate: async () => assert.fail('unexpected migration'),
  };
  const bindings = createHostBotLifecycleResources({
    profileDir: root, admission: () => lease, documentRole: () => caller.role, readOwnerStamp: getActiveDataOwnerPushStamp,
    profileHoldGeneration: () => state.hold, assertWritable: () => lease.assertCurrent(), isOwnerBoundaryPending: () => false,
    stopTask: async id => effects.push('stop-' + id), closeTask: async id => effects.push('close-' + id),
    restartRuntime: async (id, check) => { check(); effects.push('restart-' + id); },
    async withTaskInputSuspended(_ids, run) {
      state.suspended++;
      try { return await run(); } finally { state.suspended--; }
    },
    tasksChanged: rows => effects.push('tasks-' + rows[0]?.status),
    captureConnections: connections, prepareImportDeletion: detach('import'),
    closeMemory(directory) {
      assert.equal(directory, home);
      effects.push(fs.existsSync(home) ? 'memory' : 'memory-too-late');
    },
    async finishRemovedTasks(rows, recycle, check) {
      check();
      effects.push('finish-' + rows.map(row => row.id + ':' + row.status).sort().join(','));
      if (recycle) recycled.push(rows.filter(row => row.status === 'deleted').map(row => row.id).sort().join(','));
      await state.settled();
    },
    async retireCompanion(id, _check, opts) { effects.push(opts?.keepLocalProject ? 'retire-keep-' + id : 'retire-' + id); },
    captureSchedules: () => options.scheduler ? writer.lifecycle.captureSchedules() : fakeSchedules,
    finishEnvironmentRemoval: finishEnvironment,
    async removeRecentProject() { effects.push('recent'); },
    async notifyRecentProjectChanged(dir) { assert.ok(dir); effects.push('notify-recent'); },
    async removeWallpaper() { effects.push('wallpaper'); },
    broadcastBotLifecycleChanged: payload => effects.push(payload.action),
    broadcastBotRemoteResourceChanged: id => effects.push('notify-' + id), log: { warn: message => { warns.push(message); } },
  });
  const run = async (action = 'delete', extra: object = {}) => bindings['maker:bot-lifecycle:action']([{ botId: 'bot', action, confirmName: 'Test', ...extra }], {
    caller: 'local', callerDocument: 'main', owner: getActiveDataOwnerPushStamp(), signal: caller.abort.signal,
    assertCallerAuthorized() {},
  }) as Promise<{ status: string; warnings?: string[] }>;
  const statuses = () => ['bot_profiles', 'sessions'].map(table => db.prepare('SELECT status FROM ' + table).pluck().get());
  const other = path.join(root, 'other-project');
  const addSchedules = () => {
    const add = db.prepare(`INSERT INTO schedules (id, name, prompt, status, source, working_dir, cron_expr, timezone, agent_kind,
      notify_desktop, created_at, updated_at) VALUES (?, ?, 'check', 'paused', ?, ?, '0 9 * * *', 'UTC', 'claude-code', 0, 1, 1)`);
    add.run('own', 'companion', 'project', workspace);
    add.run('manual', 'manual', 'user', workspace);
    add.run('peer', 'other', 'project', other);
  };
  const schedules = () => db.prepare('SELECT id, working_dir AS dir FROM schedules ORDER BY id').all() as Array<{ id: string; dir: string }>;
  return { run, db, lease, root, home, workspace, other, host, state, effects, txs, statuses, addSchedules, schedules, im, warns, caller, recycled };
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
    assert.deepEqual(f.effects, ['stop-s', 'close-s', 'im', 'import', 'memory']);
    if (cut === 'release') return;
    f.state.beforeSend = () => {};
    assert.equal((await f.run()).status, 'deleted', 'deleting it again finishes');
    assert.equal(fs.existsSync(f.home), false);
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
    assert.deepEqual(f.effects.slice(0, 5), ['stop-s', 'close-s', 'im', 'import', 'memory']);
    if (cut === 'valid') {
      assert.equal(fs.existsSync(f.workspace), false);
      assert.deepEqual(f.effects.slice(5), ['tasks-deleted', 'finish-s:deleted', 'retire-bot', 'schedules', 'environment', 'memory', 'recent', 'wallpaper', 'delete', 'notify-bot']);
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
  assert.equal(f.im.captured, 0);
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

test('an offline delete removes only its project schedules and finishes the environment inside that project lock', async t => {
  const f = await fixture(t, { scheduler: 'started' });
  f.addSchedules();
  let guarded = 0, waited = false;
  let concurrent: Promise<unknown> | undefined;
  f.state.finish = async check => {
    check();
    guarded++;
    assert.deepEqual(f.schedules().map(row => row.id), ['manual', 'peer'], 'finishes after its project schedules are gone');
    concurrent = f.host.deleteCompanionProjectSchedules(f.workspace).finally(() => { waited = true; });
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(waited, false, 'another change to this project waits for the finish');
  };
  assert.equal((await f.run()).status, 'deleted');
  await concurrent;
  assert.equal(guarded, 1);
  assert.deepEqual(f.schedules(), [{ id: 'manual', dir: f.workspace }, { id: 'peer', dir: f.other }]);
  assert.deepEqual(f.effects.slice(5), ['tasks-deleted', 'finish-s:deleted', 'retire-bot', 'environment', 'memory', 'recent', 'wallpaper', 'delete', 'notify-bot']);
  assert.equal(fs.existsSync(f.workspace), false);
});

for (const cut of ['not started', 'held']) {
  test('delete is refused before preparing, stopping or detaching anything when the scheduler is ' + cut, async t => {
    const f = await fixture(t, { scheduler: cut === 'held' ? 'started' : 'idle' });
    f.addSchedules();
    if (cut === 'held') f.state.schedulerHold = 'importing a profile';
    await assert.rejects(f.run(), /PRECONDITION_FAILED/);
    assert.deepEqual(f.txs, []);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.equal(f.schedules().length, 3);
    assert.ok(fs.existsSync(f.workspace));
  });
}

for (const cut of ['scheduler stop', 'hold', 'owner switch']) {
  test('a ' + cut + ' after the bots are disconnected but before the commit never commits and keeps every schedule and file', async t => {
    const f = await fixture(t, { scheduler: 'started' });
    f.addSchedules();
    f.state.detached = key => {
      if (key !== 'import') return;
      if (cut === 'scheduler stop') f.host.beginStop();
      else if (cut === 'hold') f.state.hold++;
      else commitVolatileAppSession('cloud', 'B', true);
    };
    await assert.rejects(f.run());
    assert.equal(f.txs.includes('bots.deleteProfile'), false);
    assert.equal(f.state.sends, 0);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.equal(f.schedules().length, 3);
    assert.ok(fs.existsSync(f.workspace));
    assert.deepEqual(f.effects, ['stop-s', 'close-s', 'im', 'import']);
    assert.equal(f.im.choice, null);
    assert.deepEqual(f.warns, []);
  });
}

test('keeping the local project moves its schedules with the project and deletes none of them', async t => {
  const f = await fixture(t, { scheduler: 'started' });
  const retained = path.join(f.root, 'retained');
  fs.writeFileSync(path.join(f.home, '.cindy-retained-project'), retained);
  f.addSchedules();
  const result = await f.run('delete', { keepLocalProject: true });
  assert.equal(result.status, 'deleted', JSON.stringify(result));
  const moved = normalizeWorkingDirForStorage(retained);
  assert.deepEqual(f.schedules(), [{ id: 'manual', dir: moved }, { id: 'own', dir: moved }, { id: 'peer', dir: f.other }]);
  assert.ok(fs.existsSync(retained));
  assert.equal(f.effects.includes('schedules'), false);
  assert.equal(f.effects.filter(effect => effect === 'environment').length, 1);
});

test('a failed environment finish after its schedules are removed is reported as pending cleanup, not hidden', async t => {
  const f = await fixture(t, { scheduler: 'started' });
  f.addSchedules();
  f.state.finish = () => { throw new Error('environment busy'); };
  const result = await f.run();
  assert.equal(result.status, 'deleted');
  assert.ok(result.warnings?.includes('IMPORTED_ENVIRONMENT_CLEANUP_PENDING'), JSON.stringify(result));
  assert.deepEqual(f.schedules().map(row => row.id), ['manual', 'peer']);
  assert.deepEqual(f.effects.slice(5), ['tasks-deleted', 'finish-s:deleted', 'retire-bot', 'memory', 'recent', 'wallpaper', 'delete', 'notify-bot']);
});

for (const cut of ['hold', 'owner switch']) {
  test('a ' + cut + ' right after the commit leaves the schedules for later cleanup instead of removing them under another writer', async t => {
    const f = await fixture(t, { scheduler: 'started' });
    f.addSchedules();
    f.state.committed = () => {
      if (cut === 'hold') f.state.hold++;
      else commitVolatileAppSession('cloud', 'B', true);
    };
    if (cut === 'hold') {
      const result = await f.run();
      assert.equal(result.status, 'deleted');
      assert.ok(result.warnings?.includes('IMPORTED_ENVIRONMENT_CLEANUP_PENDING'), JSON.stringify(result));
    } else await assert.rejects(f.run(), /OWNER_CHANGED/);
    assert.equal(f.state.commits, 1);
    assert.equal(f.schedules().length, 3);
    assert.equal(f.effects.includes('environment'), false);
  });
}

test('a scheduler stop during the environment finish fails the check that finish was handed', async t => {
  const f = await fixture(t, { scheduler: 'started' });
  f.addSchedules();
  let refused = false;
  f.state.finish = check => {
    f.host.beginStop();
    assert.throws(check, /PRECONDITION_FAILED/);
    refused = true;
    throw new Error('scheduler stopped');
  };
  const result = await f.run();
  assert.equal(refused, true);
  assert.equal(result.status, 'deleted');
  assert.ok(result.warnings?.includes('IMPORTED_ENVIRONMENT_CLEANUP_PENDING'), JSON.stringify(result));
});

type Trait = 'desktop' | 'pull-request' | 'plugin-account';

async function keepingProject(t: TestContext, rows: Array<[string, string, Trait?]>, active = false) {
  const f = await fixture(t, { scheduler: 'started' });
  if (active)
    f.db.exec("UPDATE bot_profiles SET status='active',canonical_session_id='s'; UPDATE sessions SET status='active'; UPDATE bot_session_links SET role='canonical'");
  const retained = path.join(f.root, 'retained');
  fs.writeFileSync(path.join(f.home, '.cindy-retained-project'), retained);
  fs.writeFileSync(path.join(f.workspace, 'memory.md'), 'notes');
  const add = f.db.prepare(`INSERT INTO schedules (id, name, prompt, status, source, working_dir, cron_expr, timezone, agent_kind,
    notify_desktop, pr_trigger, primary_host_key, created_at, updated_at) VALUES (?, ?, 'check', 'paused', ?, ?, '0 9 * * *', 'UTC', 'claude-code', ?, ?, ?, ?, ?)`);
  rows.forEach(([id, source, trait], index) => add.run(id, id, source, f.workspace,
    Number(trait === 'desktop'), trait === 'pull-request' ? JSON.stringify({ url: 'https://github.com/fixture/repo/pull/1', change: 'merged' }) : null,
    trait === 'plugin-account' ? 'account' : null, index + 1, index + 1));
  const moved = normalizeWorkingDirForStorage(retained);
  const placed = () => f.schedules().map(row => [row.id, row.dir === moved ? 'retained' : row.dir === f.workspace ? 'workspace' : row.dir]);
  const untouched = () => {
    assert.deepEqual(f.txs, []);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(fs.readdirSync(f.workspace), ['memory.md']);
    assert.equal(fs.existsSync(retained), false);
    assert.deepEqual(placed(), rows.map(([id]) => [id, 'workspace']));
  };
  return { ...f, retained, placed, untouched };
}

const keepMixes: Record<string, Array<[string, string, Trait?]>> = {
  'a personal schedule with a plugin account': [['a-personal', 'user', 'plugin-account']],
  'a project schedule ahead of a personal one with a plugin account': [['a-project', 'project'], ['b-personal', 'user', 'plugin-account']],
  'a personal schedule with a plugin account ahead of a project one': [['a-personal', 'user', 'plugin-account'], ['b-project', 'project']],
  'a personal schedule with desktop notifications ahead of a project one': [['a-personal', 'user', 'desktop'], ['b-project', 'project']],
  'a personal schedule that follows a pull request ahead of a project one': [['a-personal', 'user', 'pull-request'], ['b-project', 'project']],
  'a project schedule with desktop notifications': [['a-project', 'project', 'desktop']],
  'a project schedule with desktop notifications ahead of a plain personal one': [['a-project', 'project', 'desktop'], ['b-personal', 'user']],
};

for (const [mix, rows] of Object.entries(keepMixes)) {
  const blocked = rows.find(([, , trait]) => trait === 'plugin-account')?.[0];
  test('keeping the local project with ' + mix + (blocked
    ? ' is refused before anything moves, and the same request succeeds once that schedule can move'
    : ' moves every schedule and the files with the project'), async t => {
    const f = await keepingProject(t, rows);
    if (blocked) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(f.run('delete', { keepLocalProject: true }), /SCHEDULE_UNSUPPORTED:plugin-account/);
        f.untouched();
        assert.deepEqual(f.statuses(), ['archived', 'archived']);
      }
      f.db.prepare('UPDATE schedules SET primary_host_key = NULL WHERE id = ?').run(blocked);
    }
    assert.equal((await f.run('delete', { keepLocalProject: true })).status, 'deleted');
    assert.deepEqual(f.placed(), rows.map(([id]) => [id, 'retained']));
    assert.deepEqual(fs.readdirSync(f.retained), ['memory.md']);
    assert.equal(fs.existsSync(f.workspace), false);
  });
}

test('an active companion whose project cannot carry a personal schedule stays active, in place and usable', async t => {
  const f = await keepingProject(t, [['a-project', 'project'], ['b-personal', 'user', 'plugin-account']], true);
  await assert.rejects(f.run('delete', { keepLocalProject: true }), /SCHEDULE_UNSUPPORTED:plugin-account/);
  f.untouched();
  assert.deepEqual(f.statuses(), ['active', 'active']);
  assert.equal((await f.run('pause')).status, 'paused');
});

test('deleting without keeping after that refusal removes the files as chosen and hides nothing elsewhere', async t => {
  const f = await keepingProject(t, [['a-project', 'project'], ['b-personal', 'user', 'plugin-account']]);
  await assert.rejects(f.run('delete', { keepLocalProject: true }), /SCHEDULE_UNSUPPORTED:plugin-account/);
  assert.equal((await f.run()).status, 'deleted');
  assert.equal(fs.existsSync(f.home), false);
  assert.equal(fs.existsSync(f.retained), false);
  assert.deepEqual(f.placed(), [['b-personal', 'workspace']]);
});

function officialSettings(root: string, onAdmit: () => void = () => {}) {
  const open = () => createSlackHookStore({ filePath: path.join(root, 'slack-hook.json'), defaultUrl: () => '',
    getAccountFingerprint: () => 'account-first-1', log: { info() {}, warn() {} } });
  const store = open(), seed = open();
  const state = { lease: { assertCurrent() {} } as { assertCurrent(): void } | null, broadcasts: 0 };
  const settings = { store, manager: { snapshot: () => store.get() as never }, assertCurrent() {} };
  const source = { admission: () => state.lease, settings: () => { onAdmit(); return settings; }, broadcast: () => { state.broadcasts++; } };
  const read = () => ({ x: seed.get().companionBotIds?.x, slack: seed.get().companionBotIds?.slack, telegram: seed.get().companionBotIds?.telegram });
  seed.setCompanionBotId('x', 'bot');
  seed.setCompanionBotId('slack', 'bot');
  seed.setCompanionBotId('telegram', 'other');
  return { state, source, read, store: seed };
}

test('delete clears the companion from its official channels and leaves other companions assigned', async t => {
  let official!: ReturnType<typeof officialSettings>;
  const f = await fixture(t, { official: () => official.source });
  official = officialSettings(f.root);
  assert.equal((await f.run()).status, 'deleted');
  assert.deepEqual(official.read(), { x: null, slack: null, telegram: 'other' });
  assert.equal(official.state.broadcasts, 1);
  assert.deepEqual(f.effects.slice(0, 4), ['stop-s', 'close-s', 'import', 'memory']);
});

test('a failure before the commit leaves its channels cleared, and deleting it again keeps a choice made in between', async t => {
  let official!: ReturnType<typeof officialSettings>;
  const f = await fixture(t, { official: () => official.source });
  official = officialSettings(f.root);
  f.state.detached = key => { if (key === 'import') official.store.setCompanionBotId('slack', 'newer'); };
  f.state.beforeSend = () => { throw new Error('send failed'); };
  await assert.rejects(f.run(), /send failed/);
  assert.equal(f.state.commits, 0);
  assert.deepEqual(official.read(), { x: null, slack: 'newer', telegram: 'other' });
  assert.deepEqual(f.effects, ['stop-s', 'close-s', 'import', 'memory']);
  f.state.beforeSend = () => {};
  assert.equal((await f.run()).status, 'deleted');
  assert.deepEqual(official.read(), { x: null, slack: 'newer', telegram: 'other' });
});

test('without the IM writer lease the delete is refused before preparing, stopping or detaching anything', async t => {
  let official!: ReturnType<typeof officialSettings>;
  const f = await fixture(t, { official: () => official.source });
  official = officialSettings(f.root);
  official.state.lease = null;
  await assert.rejects(f.run(), /OFFICIAL_IM_CLEANUP_UNAVAILABLE/);
  assert.deepEqual(f.txs, []);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.statuses(), ['archived', 'archived']);
  assert.deepEqual(official.read(), { x: 'bot', slack: 'bot', telegram: 'other' });
});

test('a scheduler stop part way through clearing never commits and touches no other companion', async t => {
  let official!: ReturnType<typeof officialSettings>;
  const f = await fixture(t, { scheduler: 'started', official: () => official.source });
  official = officialSettings(f.root, () => { if (official.read().slack === null) f.host.beginStop(); });
  await assert.rejects(f.run(), /PRECONDITION_FAILED/);
  assert.equal(f.state.sends, 0);
  assert.deepEqual(official.read(), { x: 'bot', slack: null, telegram: 'other' });
  assert.deepEqual(f.statuses(), ['archived', 'archived']);
  assert.deepEqual(f.effects, ['stop-s', 'close-s']);
});

test('delete takes its connections port before its first wait and preflights it before anything changes', async t => {
  const f = await fixture(t);
  let seen: string[] | undefined;
  f.im.preflight = () => { seen = [...f.txs, ...f.effects]; };
  const pending = f.run();
  assert.equal(f.im.captured, 1);
  assert.equal((await pending).status, 'deleted');
  assert.deepEqual(seen, []);
  assert.equal(f.im.choice, null);
});

for (const cut of ['refused', 'stale writer']) {
  test('delete with a ' + cut + ' connections port is refused before preparing, stopping or detaching anything', async t => {
    const f = await fixture(t, cut === 'refused' ? { connections: () => throwIpcError('UNSUPPORTED_CAPABILITY', 'IM writer unavailable') } : {});
    if (cut === 'stale writer') f.im.generation = 2;
    await assert.rejects(f.run(), cut === 'stale writer' ? /IM writer changed/ : /UNSUPPORTED_CAPABILITY/);
    assert.deepEqual(f.txs, []);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.ok(fs.existsSync(f.workspace));
    assert.equal(f.im.choice, 'bot');
  });
}

for (const cut of ['refused', 'followed by a handover']) {
  test('a preflight ' + cut + ' leaves the companion, its pending move and its connections untouched', async t => {
    const f = await fixture(t);
    const owner = ownerScopedUserDataPath();
    const target = path.join(path.dirname(path.dirname(owner)), 'destination');
    assert.equal((await requestWorkspaceMove(owner, 'bot', target, () => f.lease.assertCurrent())).phase, 'pending');
    f.txs.length = 0;
    f.im.preflight = () => {
      if (cut === 'refused') throw new Error('IM preflight refused');
      f.state.hold++;
    };
    await assert.rejects(f.run(), cut === 'refused' ? /IM preflight refused/ : /PRECONDITION_FAILED/);
    assert.deepEqual(f.txs, []);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.equal((await workspaceMoveStatus(owner, 'bot')).phase, 'pending');
    assert.ok(fs.existsSync(f.workspace));
    assert.equal(f.im.choice, 'bot');
  });
}

for (const cut of ['after the bots are disconnected', 'at the SQLite send']) {
  test('a handover ' + cut + ' never commits, and deleting it again finishes', async t => {
    const f = await fixture(t);
    if (cut === 'at the SQLite send') f.state.beforeSend = () => { f.state.hold++; };
    else f.state.detached = key => { if (key === 'im') f.state.hold++; };
    await assert.rejects(f.run(), /PRECONDITION_FAILED/);
    assert.equal(f.state.commits, 0);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.ok(fs.existsSync(f.workspace));
    assert.deepEqual(f.effects.slice(2), cut === 'at the SQLite send' ? ['im', 'import', 'memory'] : ['im']);
    assert.deepEqual(f.warns, []);
    f.state.beforeSend = () => {};
    f.state.detached = () => {};
    assert.equal((await f.run()).status, 'deleted');
    assert.equal(fs.existsSync(f.home), false);
  });
}

for (const step of ['im', 'import']) {
  test('a failure in the ' + step + ' step starts no later step, and deleting it again repeats the earlier ones', async t => {
    const f = await fixture(t);
    f.state.detached = key => { if (key === step) throw new Error(step + ' refused'); };
    await assert.rejects(f.run(), new RegExp(step + ' refused'));
    assert.equal(f.state.sends, 0);
    assert.deepEqual(f.effects.slice(2), step === 'im' ? ['im'] : ['im', 'import']);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.ok(fs.existsSync(f.workspace));
    f.state.detached = () => {};
    f.effects.length = 0;
    assert.equal((await f.run()).status, 'deleted');
    assert.deepEqual(f.effects.slice(0, 5), ['stop-s', 'close-s', 'im', 'import', 'memory']);
  });
}

test('a SQLite failure starts no cleanup, and a bot connected in between is disconnected by the next delete', async t => {
  const f = await fixture(t);
  f.state.detached = key => { if (key === 'import') f.im.choice = 'newer'; };
  f.state.beforeSend = () => { throw new Error('send failed'); };
  await assert.rejects(f.run(), /send failed/);
  assert.deepEqual(f.effects.slice(2), ['im', 'import', 'memory']);
  assert.equal(f.im.choice, 'newer');
  f.state.detached = () => {};
  f.state.beforeSend = () => {};
  assert.equal((await f.run()).status, 'deleted');
  assert.equal(f.im.choice, null);
});

for (const cut of ['an aborted request', 'a closed window']) {
  test(cut + ' after the bots are disconnected never commits, and deleting it from a new window finishes', async t => {
    const f = await fixture(t);
    f.state.detached = key => {
      if (key !== 'import') return;
      if (cut === 'an aborted request') f.caller.abort.abort();
      else f.caller.role = null;
    };
    await assert.rejects(f.run());
    assert.equal(f.state.sends, 0);
    assert.deepEqual(f.statuses(), ['archived', 'archived']);
    assert.deepEqual(f.effects, ['stop-s', 'close-s', 'im', 'import']);
    assert.ok(fs.existsSync(f.workspace));
    f.state.detached = () => {};
    f.caller.abort = new AbortController();
    f.caller.role = 'main';
    assert.equal((await f.run()).status, 'deleted');
    assert.equal(fs.existsSync(f.home), false);
  });
}

test('a delete that fails before its commit holds the companion until its disconnect has settled', async t => {
  const f = await fixture(t);
  let reached!: () => void;
  let release!: () => void;
  const atCleanup = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.im.settle = () => { reached(); return gate; };
  f.state.beforeSend = () => { throw new Error('send failed'); };
  const first = f.run();
  await atCleanup;
  const next = withBotProfileLocks(['bot'], async () => { f.effects.push('next holder'); });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.effects.slice(2), ['im']);
  release();
  await assert.rejects(first, /send failed/);
  await next;
  assert.deepEqual(f.effects.slice(2), ['im', 'import', 'memory', 'next holder']);
  f.state.beforeSend = () => {};
  assert.equal((await f.run()).status, 'deleted');
  assert.equal(f.im.choice, null);
});

test('task cleanup runs after the commit with the tasks already unlocked, and its failure is only logged', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  let unlocked = false;
  f.state.settled = async () => {
    assert.equal(f.state.commits, 1);
    assert.equal(f.state.suspended, 0);
    await withSessionRouteLocks(['s'], async () => { unlocked = true; });
    throw new Error('cleanup refused');
  };
  assert.equal((await f.run()).status, 'deleted');
  assert.equal(unlocked, true);
  assert.deepEqual(f.warns, ['Companion removed task cleanup pending']);
  assert.equal(fs.existsSync(f.home), false);
});

test('a committed delete whose receipt is lost is settled from the row and repeats no step', async t => {
  const f = await fixture(t);
  f.state.committed = () => { throw new Error('receipt lost'); };
  const result = await f.run();
  assert.equal(result.status, 'deleted');
  assert.ok(result.warnings?.includes('DELETED_BOT_TASK_CLEANUP_PENDING'), JSON.stringify(result));
  assert.deepEqual(f.statuses(), [undefined, 'deleted']);
  assert.equal(f.im.choice, null);
  assert.equal(f.effects.filter(effect => effect === 'im').length, 1);
  assert.equal(f.effects.filter(effect => effect === 'import').length, 1);
});

test('a lost receipt whose outcome cannot be read is not reported as deleted and starts no later step', async t => {
  const f = await fixture(t);
  const prepare = f.db.prepare;
  f.state.committed = () => {
    f.db.prepare = (() => { throw new Error('database unreadable'); }) as never;
    throw new Error('receipt lost');
  };
  await assert.rejects(f.run(), /database unreadable|receipt lost/);
  f.db.prepare = prepare;
  assert.equal(f.state.commits, 1);
  assert.deepEqual(f.statuses(), [undefined, 'deleted']);
  assert.equal(f.im.choice, null);
  assert.deepEqual(f.effects, ['stop-s', 'close-s', 'im', 'import', 'memory']);
  assert.ok(f.warns.includes('Companion delete outcome unknown'), JSON.stringify(f.warns));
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
  const f = await fixture(t, { scheduler: 'started' });
  f.addSchedules();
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
  assert.ok(f.effects.includes('retire-keep-bot'));
  assert.ok(f.effects.includes('notify-recent'));
  assert.equal(f.effects.includes('schedules'), false);
  assert.equal(f.effects.includes('recent'), false);
  const projRow = f.db.prepare("SELECT status, working_dir FROM sessions WHERE id='proj-1'").get() as { status: string; working_dir: string };
  assert.equal(projRow.status, 'active');
  assert.notEqual(projRow.working_dir, f.workspace);
  assert.equal(fs.existsSync(path.join(projRow.working_dir, 'README.md')), true);
  assert.deepEqual(f.schedules(), [{ id: 'manual', dir: projRow.working_dir }, { id: 'own', dir: projRow.working_dir }, { id: 'peer', dir: f.other }]);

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
