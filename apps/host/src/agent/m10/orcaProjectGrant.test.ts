import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { getActiveDataOwnerPushStamp, commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { sessions, orcaTeams, orcaWorkers, orcaWorkerCreationReservations, botSessionLinks, botProfiles, messages } from '../../../../desktop/src/main/localDb/schema.js';
import { createOrGetTeamForLead, addOrUpdateWorker } from '../../../../desktop/src/main/localDb/orcaTeamStore.js';
import type { OrcaMemberCommandPorts } from '../../../../desktop/src/main/maker-ipc/orcaMemberCommandsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createOrcaProjectGrant } from './orcaProjectGrant.js';

const enable = 'maker:session:enable-orca';
const create = 'maker:worker:create';

async function setup(t: TestContext) {
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm10-project-')));
  const project = path.join(profileDir, 'selected');
  const history = path.join(profileDir, 'orca-worker-projects.json');
  fs.mkdirSync(project);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  const sql = new Database(path.join(profileDir, 'team.sqlite'));
  for (const table of [sessions, orcaTeams, orcaWorkers, orcaWorkerCreationReservations, botSessionLinks, botProfiles, messages]) {
    const fields = Object.values(getTableColumns(table)).map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    sql.exec('CREATE TABLE ' + getTableName(table) + '(' + fields.join(',') + ')');
  }
  sql.exec("CREATE UNIQUE INDEX active_team ON orca_teams (lead_session_id) WHERE status='active';" +
    'CREATE UNIQUE INDEX worker_session ON orca_workers (session_id)');
  const insert = sql.prepare("INSERT INTO sessions(id,working_dir,created_at,status,source,workspace_kind,agent_kind) VALUES(?,?,1,'active','desktop','project','codex')");
  insert.run('lead', profileDir);
  insert.run('worker', project);
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  t.after(() => {
    clearCurrentDbClient();
    sql.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  const state = { document: {}, hold: 1, lease: true, before: () => {}, after: () => {}, publish: () => {}, calls: 0 };
  const request: HostIpcHandlerContext = {
    caller: 'local', callerDocument: 'doc', nativeHostInstance: 'host', owner: getActiveDataOwnerPushStamp(),
    pickedProject: await captureProjectRoot(project), signal: new AbortController().signal,
  };
  const authority = createOrcaProjectGrant({
    profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(state.lease); },
    admission: () => ({ profile: profileDir, assertCurrent() { assert.ok(state.lease); } }),
    controller: () => null,
    document: handle => handle === request ? { connection: state.document, assertCurrent() { assert.ok(state.document); } } : null,
  });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === history) state.publish();
  });
  const body = { role: 'author', label: 'author', agent: 'codex', leadSessionId: 'lead', projectPath: project, workingDir: project };
  const actions = {
    async assertLead(id) {
      assert.equal(sql.prepare("SELECT id FROM sessions WHERE id=? AND status='active'").pluck().get(id), 'lead');
      state.before();
      return 'codex';
    },
    async enableOrca(leadSessionId, opts, check) {
      assert.equal(opts.workingDir, project);
      ++state.calls;
      const team = await createOrGetTeamForLead({ leadSessionId }, check);
      state.after();
      return team;
    },
    async createWorker(input, check) {
      assert.equal(input.workingDir, project);
      ++state.calls;
      const worker = await addOrUpdateWorker({
        id: 'member', leadSessionId: input.leadSessionId, sessionId: 'worker', label: input.label,
        role: input.role, worktreeBranch: input.worktree?.sourceBranch,
      }, check);
      state.after();
      return {
        ok: true, teamId: worker.teamId, workingDir: project, workerId: worker.id,
        workerSessionId: worker.sessionId, softLimitExceeded: false,
        resolved: { agent: 'codex', model: 'local', effort: null, fastMode: false, providerId: null, role: 'author', label: 'author' },
      };
    },
  } satisfies Pick<OrcaMemberCommandPorts, 'assertLead' | 'enableOrca' | 'createWorker'>;
  const grant = (channel: typeof enable | typeof create, overrides = {}) =>
    authority.authorize(request, channel, 'lead', { ...body, ...overrides });
  const count = () => sql.prepare('SELECT count(*) FROM orca_teams').pluck().get();
  const remembered = () => JSON.parse(fs.readFileSync(history, 'utf8')).byOwner;
  function replace(link = false) {
    rename(project, project + '-old');
    if (link) fs.symlinkSync(project + '-old', project, 'junction');
    else fs.mkdirSync(project);
  }
  return { db, sql, profileDir, project, history, remembered, count, replace, state, grant, actions: actions as OrcaMemberCommandPorts };
}

test('both explicit choices persist a real team, worker and a single owner project entry', async t => {
  const f = await setup(t);
  fs.writeFileSync(f.history, JSON.stringify({ byOwner: { B: [f.profileDir] } }));
  const start = await f.grant(enable);
  await start(f.actions);
  await assert.rejects(start(f.actions));
  assert.equal(f.count(), 1);
  assert.deepEqual(f.remembered(), { A: [f.project], B: [f.profileDir] });
  const worker = await f.grant(create);
  assert.partialDeepStrictEqual(await worker(f.actions), { workerSessionId: 'worker', workerId: 'member' });
  assert.equal(f.sql.prepare('SELECT session_id FROM orca_workers').pluck().get(), 'worker');
  assert.equal(f.count(), 1);
  assert.deepEqual(f.remembered(), { A: [f.project], B: [f.profileDir] });
});

test('explicit worktree selects a verified source branch in the picked repository', async t => {
  const f = await setup(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.project, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-s', '--allow-empty', '-m', 'fixture');
  await assert.rejects(f.grant(create, { worktree: { sourceBranch: 'missing' } }));
  assert.equal(f.count(), 0);
  const run = await f.grant(create, { worktree: { sourceBranch: 'main' } });
  await run(f.actions);
  assert.equal(f.sql.prepare('SELECT worktree_branch FROM orca_workers').pluck().get(), 'main');
  assert.deepEqual(f.remembered().A, [f.project]);
});

test('unselected project, mismatched lead or foreign execution target cannot be authorized', async t => {
  const f = await setup(t);
  for (const overrides of [{ projectPath: f.profileDir }, { workingDir: f.profileDir }, { leadSessionId: 'worker' },
    { executionDeviceId: 'elsewhere' }, { workerDialogue: true }]) {
    await assert.rejects(f.grant(create, overrides));
  }
  assert.equal(f.count(), 0);
  assert.equal(fs.existsSync(f.history), false);
});

for (const channel of [enable, create] as const) {
  for (const change of ['replace', 'symlink', 'navigation', 'account', 'lease', 'hold', 'reopen', 'task']) {
    test(channel + ' rejects an approved selection after ' + change, async t => {
      const f = await setup(t);
      const run = await f.grant(channel);
      if (change === 'replace' || change === 'symlink') f.replace(change === 'symlink');
      if (change === 'navigation') f.state.document = {};
      if (change === 'account') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'lease') f.state.lease = false;
      if (change === 'hold') ++f.state.hold;
      if (change === 'reopen') setCurrentDbClient(f.db, 'A');
      if (change === 'task') f.sql.exec("UPDATE sessions SET created_at=2 WHERE id='lead'");
      await assert.rejects(run(f.actions));
      assert.equal(f.state.calls, 0);
      assert.equal(f.count(), 0);
      assert.equal(fs.existsSync(f.history), false);
    });
  }
}

test('directory replacement during lead lookup cannot reach worker creation', async t => {
  const f = await setup(t);
  const run = await f.grant(create);
  f.state.before = () => f.replace();
  await assert.rejects(run(f.actions));
  assert.equal(f.state.calls, 0);
  assert.equal(f.count(), 0);
  assert.equal(fs.existsSync(f.history), false);
});

test('project history requires the same selection even after team creation', async t => {
  const f = await setup(t);
  const run = await f.grant(enable);
  f.state.after = () => f.replace();
  await assert.rejects(run(f.actions));
  assert.equal(f.count(), 1);
  assert.equal(fs.existsSync(f.history), false);
});

for (const change of ['hold', 'lease', 'account']) {
  test('project history delivery after ' + change, async t => {
    const f = await setup(t);
    const run = await f.grant(enable);
    f.state.publish = () => {
      if (change === 'hold') ++f.state.hold;
      if (change === 'lease') f.state.lease = false;
      if (change === 'account') commitVolatileAppSession('cloud', 'B', true);
    };
    if (change === 'hold') await run(f.actions);
    else await assert.rejects(run(f.actions));
    assert.equal(f.count(), 1);
    assert.deepEqual(f.remembered(), { A: [f.project] });
  });
}
