import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { ChildProcess, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { Scheduler } from '@cindy/maker-scheduler';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { forgetProjectRoot, forgetProjectRootIdentity, recordProjectRoot, setProjectDirectories } from '../../../../desktop/src/main/projectDirectoryStore.js';
import { DrizzleScheduleStorage } from '../../../../desktop/src/main/scheduler-host/storage.js';
import { assertScheduleWriteAdmitted, guardDrizzleWriteSession, noteScheduleMutationAccepted } from '../scheduler-call-context.js';
import { runRegisteredProject } from '../import-project-dispatch.js';
import { createProjectOperationRuntime } from './projectOperationRuntime.js';

const config = { id: 'daily', name: 'Daily', prompt: 'test', manual: true, cronExpr: '0 1 * * *' };

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-operations-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = {
    held: false, busy: '', workDir: undefined as string | undefined, committed: () => false, validate: async (): Promise<void> => {},
    generation: 0, authorized: true, current: true,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current, 'cutover'); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held || state.committed());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const db = new Database(path.join(ownerDir, 'test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  const ports = { profile, admission: () => lease, captureDocument: registry.capture,
    profileHoldGeneration: () => state.generation, assertWritable: () => lease.assertCurrent() };
  function window(document = 'main') {
    const lifetime = new AbortController();
    const registration = { owner, connection: Symbol(), document, signal: lifetime.signal };
    function call() {
      const request = new AbortController();
      const checks: Array<() => boolean> = [];
      const finished: Array<() => void> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: document, signal: request.signal, owner,
        assertCallerAuthorized: () => assert.ok(state.authorized, 'revoked'),
        registerReplyCheck: fn => checks.push(fn), onReplyFinished: fn => finished.push(fn),
      };
      registry.bindAuthenticatedRequest(ctx, registration);
      return { ctx, request, reply: () => checks.length > 0 && checks.every(fn => fn()), finish: () => finished.forEach(fn => fn()) };
    }
    return { call, retire: () => lifetime.abort() };
  }
  const primary = window();
  const ctx = () => primary.call().ctx;
  const hold = () => { state.held = true; state.generation++; };
  for (const table of [schema.sessions, schema.botProfiles, schema.schedules, schema.scheduleRuns,
    schema.scheduleSessionLatestRuns, schema.projectAutomationConsents]) {
    const columns = Object.values(getTableColumns(table)).map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns.join(',') + ')');
  }
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  await recordProjectRoot(await captureProjectRoot(repo), lease.assertCurrent);
  db.prepare("INSERT INTO sessions (id,working_dir) VALUES ('session',?)").run(repo);
  const storage = new DrizzleScheduleStorage(() => guardDrizzleWriteSession(client.drizzle, assertScheduleWriteAdmitted),
    () => {}, undefined, assertScheduleWriteAdmitted);
  const scheduler = new Scheduler({
    storage, runner: { async fire() { throw Error('Unexpected scheduled execution'); } },
    assertMutationAdmitted: assertScheduleWriteAdmitted, noteMutationCommitted: noteScheduleMutationAccepted,
  });
  await scheduler.start();
  cleanups.push(() => scheduler.stop());
  const services = {
    ...ports, logger: {}, supportsDesktopNotification: false, getScheduler: (): Scheduler | null => scheduler,
    validateSchedule: () => state.validate(),
    listActiveSessions: () => [{ id: 'session', workDir: state.workDir ?? repo,
      isTurnRunning: () => state.busy === 'turn', listBackgroundTasks: () => state.busy === 'background' ? ['task'] : [] }],
    getSessionMeta: async () => ({ title: 'active' }), isSessionInTurn: () => state.busy === 'controller',
    hasPendingQueuedWork: () => state.busy === 'queued', getClaudeSessionBackgroundActivity: () => state.busy === 'claude',
  };
  const runtime = createProjectOperationRuntime(services);
  cleanups.push(runtime.retire);
  const file = path.join(repo, '.cindy', 'automations', 'schedules.json');
  const count = () => db.prepare('SELECT count(*) FROM schedules').pluck().get();
  const consents = () => db.prepare('SELECT count(*) FROM project_automation_consents').pluck().get();
  const upsert = () => runtime.upsertSchedule(ctx(), { workingDir: repo, config });
  return { runtime, scheduler, services, root, repo, file, ctx, window, primary, state, hold, client, db, occupancy,
    ownerDir, lease, count, consents, upsert };
}

function repository(t: TestContext, repo: string) {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const commit = (cwd: string) => git(cwd, '-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
  const origin = repo + '-origin';
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo);
  git(repo, 'branch', 'feature');
  git(repo, 'clone', '--quiet', '--local', repo, origin);
  commit(origin);
  const next = git(origin, 'rev-parse', 'HEAD');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'update-ref', 'refs/remotes/origin/main', git(repo, 'rev-parse', 'HEAD'));
  const spawned = t.mock.method(ChildProcess.prototype as ChildProcess & { spawn(options: { file: string }): number }, 'spawn');
  const calls = () => spawned.mock.calls.filter(call => /git(?:\.exe)?$/.test(path.basename(call.arguments[0].file))).length;
  const read = (file: string) => fs.readFileSync(path.join(repo, '.git', file), 'utf8').trim();
  return { calls, git, origin, switched: () => read('HEAD') === 'ref: refs/heads/feature', synced: () => read('refs/heads/main') === next };
}

for (const kind of ['checkout', 'syncBranch'] as const) {
  test(kind + ' rechecks the original request and local activity under the physical project lock before spawning git', async t => {
    const { runtime, ctx, repo, ownerDir, state, services, scheduler } = await fixture(t);
    const git = repository(t, repo);
    const base = { baseRepo: repo, branch: 'feature' };
    const before = await runtime.checkout(ctx(), { ...base, action: 'status' });
    assert.ok('status' in before);
    const dispatched = git.calls();
    const run = () => kind === 'checkout'
      ? runtime.checkout(ctx(), { ...base, action: 'switch', strategy: 'carry', operationId: randomUUID(),
        expected: before.status.current, fingerprint: before.status.fingerprint })
      : runtime.syncBranch(ctx(), { baseRepo: repo, branch: 'main', waitForResult: true });
    const { dev, ino } = fs.statSync(repo, { bigint: true });
    const key = createHash('sha256').update(dev + ':' + ino).digest('hex');
    for (const change of ['turn', 'controller', 'queued', 'background', 'claude', 'auth', 'generation', 'scheduler', 'hold']) {
      state.busy = '';
      state.authorized = true;
      state.held = false;
      services.getScheduler = () => scheduler;
      let rejected: Promise<void> | undefined;
      await withCrossProcessLock(path.join(ownerDir, 'project-operation-locks', key + '.lock'), { label: 'project-operation' }, async lock => {
        assert.ok(lock.held);
        rejected = assert.rejects(run());
        if (change === 'auth') state.authorized = false;
        else if (change === 'generation') state.generation++;
        else if (change === 'scheduler') services.getScheduler = () => null;
        else if (change === 'hold') state.held = true;
        else state.busy = change;
      });
      await rejected;
      assert.equal(git.calls(), dispatched, change);
    }
    state.held = false;
    fs.renameSync(repo, repo + '.old');
    fs.mkdirSync(repo);
    await assert.rejects(run());
    assert.equal(git.calls(), dispatched);
  });
}

test('checkout status reports busy without granting a switch or bypassing hold', async t => {
  const { runtime, repo, ctx, state, hold } = await fixture(t);
  const git = repository(t, repo);
  state.busy = 'queued';
  const status = () => runtime.checkout(ctx(), { baseRepo: repo, action: 'status' });
  const reply = await status();
  assert.ok('status' in reply);
  assert.equal(reply.status.blocked, 'busy');
  assert.equal(reply.status.sessions[0].running, true);
  const calls = git.calls();
  assert.ok(calls > 0);
  hold();
  await assert.rejects(status());
  assert.equal(git.calls(), calls);
});

test('syncBranch ignores an empty workDir even when the host cwd is the project', async t => {
  const { runtime, repo, ctx, state, services } = await fixture(t);
  const git = repository(t, repo);
  t.mock.method(process, 'cwd', () => repo);
  const activity = t.mock.method(services, 'isSessionInTurn');
  state.busy = 'queued';
  state.workDir = '';
  const result = await runtime.syncBranch(ctx(), { baseRepo: repo, branch: 'main' });
  assert.ok('updated' in result && result.updated === 1 && git.synced());
  assert.equal(activity.mock.callCount(), 0);
});

test('checkout separates the active managed worktree from the main tree and unoccupied branches', async t => {
  const { runtime, repo, ctx, state } = await fixture(t);
  const { git, calls, origin } = repository(t, repo);
  const linked = path.join(repo, '.cindy-worktrees', 'linked');
  git(repo, 'worktree', 'add', '-q', '-b', 'other', linked);
  git(origin, 'branch', '-f', 'feature', 'main');
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n.cindy-worktrees/\n');
  state.workDir = path.join(linked, 'src');
  fs.mkdirSync(state.workDir);
  state.busy = 'background';
  const sync = (branch: string) => runtime.syncBranch(ctx(), { baseRepo: repo, branch });
  const initial = calls();
  await assert.rejects(sync('other'));
  state.workDir = path.join(repo, '.cindy-worktrees', 'plain');
  fs.mkdirSync(state.workDir);
  await assert.rejects(sync('main'));
  state.workDir = path.join(linked, 'src');
  assert.equal(calls(), initial);
  const main = await sync('main');
  assert.ok('updated' in main && main.updated === 1);
  state.workDir = repo;
  const free = await sync('feature');
  assert.ok('updated' in free && free.updated === 1);
  state.workDir = linked;
  const base = { baseRepo: repo, branch: 'feature' };
  const before = await runtime.checkout(ctx(), { ...base, action: 'status' });
  assert.ok('status' in before);
  assert.equal(before.status.sessions.length, 0);
  assert.equal(before.status.linkedWorktrees?.find(tree => tree.branch === 'other')?.sessions[0].running, true);
  const operationId = randomUUID();
  let result = await runtime.checkout(ctx(), { ...base, action: 'switch', strategy: 'carry', operationId,
    expected: before.status.current, fingerprint: before.status.fingerprint });
  while ('pending' in result) result = await runtime.checkout(ctx(), { ...base, action: 'result', operationId });
  assert.equal(result.receipt?.to, 'feature');
});

test('checkout binds the receipt to the registered window across hold and refuses a retired document', async t => {
  const { runtime, repo, ctx, primary, window, state } = await fixture(t);
  const git = repository(t, repo);
  const base = { baseRepo: repo, branch: 'feature' };
  const before = await runtime.checkout(ctx(), { ...base, action: 'status' });
  assert.ok('status' in before);
  assert.ok(git.calls() > 0);
  state.committed = git.switched;
  const call = primary.call();
  const operationId = randomUUID();
  let result = await runtime.checkout(call.ctx, { ...base, action: 'switch', operationId,
    strategy: 'carry', expected: before.status.current, fingerprint: before.status.fingerprint });
  const lookup = { ...base, action: 'result', operationId };
  while ('pending' in result) result = await runtime.checkout(ctx(), lookup);
  assert.ok(git.switched());
  assert.equal(result.receipt?.to, 'feature');
  assert.ok(call.reply());
  call.finish();
  await assert.rejects(runtime.checkout(window().call().ctx, lookup));
  assert.deepEqual(await runtime.checkout(ctx(), lookup), result);
  primary.retire();
  await assert.rejects(runtime.checkout(ctx(), lookup));
});

test('branch sync delivers the committed local fast-forward through hold but not a released lease', async t => {
  const { runtime, repo, primary, ctx, state, occupancy } = await fixture(t);
  const git = repository(t, repo);
  state.committed = git.synced;
  const call = primary.call();
  const req = { baseRepo: repo, branch: 'main', waitForResult: true };
  let result = await runtime.syncBranch(call.ctx, req);
  while ('pending' in result) result = await runtime.syncBranch(ctx(), { ...req, operationId: result.operationId });
  assert.equal(result.updated, 1);
  assert.ok(git.synced() && call.reply());
  occupancy.release();
  assert.equal(call.reply(), false);
});

for (const kind of ['pendingImports', 'reconcile', 'upsertSchedule', 'removeSchedule'] as const) {
  test(kind + ' cannot write after revocation and delivers only to the original owner after commit', async t => {
    const { runtime, repo, file, state, primary, count, consents, upsert, scheduler, client, db, hold } = await fixture(t);
    if (kind === 'removeSchedule' || kind === 'pendingImports') assert.equal((await upsert()).inserted, 1);
    let approvedHash: string | undefined;
    if (kind === 'reconcile') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: [config] }));
      const [pending] = await runtime.pendingImports(primary.call().ctx);
      assert.ok(pending);
      approvedHash = pending.configHash;
      assert.equal(count(), 0);
    }
    const run = (context: HostIpcHandlerContext) =>
      runtime[kind](context, { workingDir: repo, config, approvedHash, id: config.id });
    const snapshot = () => ({
      file: fs.existsSync(file) ? fs.readFileSync(file) : null,
      changes: db.prepare('SELECT total_changes()').pluck().get(), schedules: count(), consents: consents(),
    });
    const original = snapshot();
    for (const change of ['hold', 'authority', 'abort']) {
      const call = primary.call();
      const result = run(call.ctx);
      if (change === 'hold') hold();
      else if (change === 'authority') state.authorized = false;
      else call.request.abort();
      await assert.rejects(result);
      assert.deepEqual(snapshot(), original);
      state.held = false;
      state.authorized = true;
    }
    assert.equal((await scheduler.list()).length, count());
    state.committed = () => kind === 'upsertSchedule' ? count() === 1 : kind === 'removeSchedule' ? count() === 0 : consents() === 1;
    const call = primary.call();
    const answer = await run(call.ctx);
    assert.ok(state.committed());
    assert.ok(call.reply());
    if (kind === 'pendingImports') assert.deepEqual(answer, []);
    else {
      assert.ok(!Array.isArray(answer));
      assert.equal(kind === 'removeSchedule' ? answer.deleted : answer.inserted, 1);
    }
    assert.equal(count(), kind === 'removeSchedule' ? 0 : 1);
    if (kind === 'upsertSchedule') clearCurrentDbClient(client);
    if (kind === 'removeSchedule') commitVolatileAppSession('cloud', 'B', true);
    if (kind === 'pendingImports') primary.retire();
    if (kind === 'reconcile') state.current = false;
    assert.equal(call.reply(), false);
  });
}

for (const migration of [false, true]) {
  test('rejects unreadable project schedules before writing (migration=' + migration + ')', async t => {
    const { repo, file, upsert, count, consents } = await fixture(t);
    const legacy = path.join(repo, '.xdmaker', 'automations', 'schedules.json');
    const original = Buffer.from(migration ? JSON.stringify({ version: 1, schedules: [{ ...config, id: 'old' }] }) : '{');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, original);
    if (migration) {
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.writeFileSync(legacy, 'legacy');
    }
    const kind = migration ? 'migration-incomplete' : 'parse-error';
    await assert.rejects(upsert(), {
      code: 'PRECONDITION_FAILED',
      message: `Project schedules could not be read (${kind}). This change was not saved, and the existing file was left unchanged.`,
    });
    assert.deepEqual(fs.readFileSync(file), original);
    if (migration) assert.equal(fs.readFileSync(legacy, 'utf8'), 'legacy');
    assert.equal(count(), 0);
    assert.equal(consents(), 0);
  });
}

test('model validation and in-flight retirement precede file publication and scheduler mutation', async t => {
  const { services, state, upsert, count, file, runtime } = await fixture(t);
  assert.throws(() => createProjectOperationRuntime(services));
  state.validate = async () => { throw Error('model unavailable'); };
  await assert.rejects(upsert(), /model unavailable/);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  state.validate = async () => { entered.resolve(); await release.promise; };
  const operation = assert.rejects(upsert());
  await entered.promise;
  let drained = false;
  const retiring = runtime.retire().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  assert.throws(() => createProjectOperationRuntime(services));
  release.resolve();
  await Promise.all([operation, retiring]);
  assert.equal(count(), 0);
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(upsert());
  const next = createProjectOperationRuntime(services);
  await next.retire();
});

test('scheduler checks the original project after asynchronous dispatch confirmation and unbinds at retirement', async t => {
  const { runtime, scheduler, repo, upsert, hold, state } = await fixture(t);
  await upsert();
  const [schedule] = await scheduler.list();
  let sent = 0;
  const fire = (change: () => unknown) => runRegisteredProject(scheduler, {
    async fire(_schedule, ctx) {
      if (await ctx.confirmDispatch?.()) {
        ctx.assertFireContext?.();
        sent++;
      }
      return { sessionId: 'session' };
    },
  }, schedule, { runId: randomUUID(), firedAt: Date.now(), signal: new AbortController().signal,
    async confirmDispatch() { await change(); return true; } });
  await fire(() => true);
  assert.equal(sent, 1);
  await fire(hold);
  state.held = false;
  await fire(() => forgetProjectRootIdentity(repo, () => {}));
  assert.equal(sent, 1);
  await assert.rejects(upsert());
  await runtime.retire();
  assert.equal(fire(() => true), null);
});

test('a superseded project request cannot publish after asynchronous model validation', async t => {
  const { state, upsert, count, file, hold, repo } = await fixture(t);
  for (const revoke of [hold, () => { state.authorized = false; }, () => forgetProjectRootIdentity(repo, () => {})]) {
    state.validate = async () => { await revoke(); };
    await assert.rejects(upsert());
    assert.equal(count(), 0);
    assert.equal(fs.existsSync(file), false);
    state.authorized = true;
    state.held = false;
  }
});

test('pendingImports skips forgotten, unregistered, attachment-only, and concurrently removed projects', async t => {
  const { runtime, root, repo, ctx, db, lease, ownerDir, state, hold } = await fixture(t);
  const removed = path.join(root, 'removed');
  const attached = path.join(root, 'attached');
  const second = path.join(root, 'second');
  const concurrent = path.join(root, 'concurrent');
  for (const dir of [removed, attached, second, concurrent]) {
    fs.mkdirSync(path.join(dir, '.cindy', 'automations'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cindy', 'automations', 'schedules.json'), JSON.stringify({ version: 1, schedules: [config] }));
  }
  await recordProjectRoot(await captureProjectRoot(removed), lease.assertCurrent);
  await forgetProjectRoot(removed, lease.assertCurrent);
  await setProjectDirectories('local:' + repo, [{ path: attached, access: 'write' }], lease.assertCurrent);
  await recordProjectRoot(await captureProjectRoot(second), lease.assertCurrent);
  db.prepare("INSERT INTO sessions (id,working_dir) VALUES ('removed-session',?),('attached-session',?),('second-session',?)")
    .run(removed, attached, second);
  const firstPass = await runtime.pendingImports(ctx());
  assert.deepEqual(firstPass.map(item => item.workingDir), [second]);

  await recordProjectRoot(await captureProjectRoot(concurrent), lease.assertCurrent);
  db.prepare("INSERT INTO sessions (id,working_dir) VALUES ('concurrent-session',?)").run(concurrent);
  const { dev, ino } = fs.statSync(concurrent, { bigint: true });
  const key = createHash('sha256').update(dev + ':' + ino).digest('hex');
  const lockFile = path.join(ownerDir, 'project-operation-locks', key + '.lock');
  let scan: ReturnType<typeof runtime.pendingImports> | undefined;
  await withCrossProcessLock(lockFile, { label: 'project-operation' }, async lock => {
    assert.ok(lock.held);
    const contending = Promise.withResolvers<void>();
    const open = fs.promises.open.bind(fs.promises);
    const spy = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
      if (String(args[0]) === lockFile) contending.resolve();
      return open(...args);
    });
    try {
      scan = runtime.pendingImports(ctx());
      await contending.promise;
    } finally { spy.mock.restore(); }
    await forgetProjectRoot(concurrent, lease.assertCurrent);
  });
  const secondPass = await scan!;
  assert.deepEqual(secondPass.map(item => item.workingDir), [second]);

  const { dev: sDev, ino: sIno } = fs.statSync(second, { bigint: true });
  const secondKey = createHash('sha256').update(sDev + ':' + sIno).digest('hex');
  const secondLockFile = path.join(ownerDir, 'project-operation-locks', secondKey + '.lock');
  for (const change of ['hold', 'authority'] as const) {
    state.held = false;
    state.authorized = true;
    let rejected: Promise<void> | undefined;
    await withCrossProcessLock(secondLockFile, { label: 'project-operation' }, async lock => {
      assert.ok(lock.held);
      const contending = Promise.withResolvers<void>();
      const open = fs.promises.open.bind(fs.promises);
      const spy = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
        if (String(args[0]) === secondLockFile) contending.resolve();
        return open(...args);
      });
      try {
        rejected = assert.rejects(runtime.pendingImports(ctx()));
        await contending.promise;
      } finally { spy.mock.restore(); }
      if (change === 'hold') hold();
      else state.authorized = false;
    });
    await rejected;
  }
});

test('syncBranch supports a separately registered linked worktree as baseRepo', async t => {
  const { runtime, root, repo, ctx, state, lease } = await fixture(t);
  const { git, calls, origin } = repository(t, repo);
  const linked = path.join(root, 'linked-base');
  git(repo, 'worktree', 'add', '-q', '-b', 'other', linked);
  await recordProjectRoot(await captureProjectRoot(linked), lease.assertCurrent);
  git(origin, 'branch', '-f', 'feature', 'main');
  git(origin, 'branch', '-f', 'other', 'main');
  const nested = path.join(linked, '.cindy-worktrees', 'nested');
  git(linked, 'worktree', 'add', '-q', '-b', 'nested-branch', nested);
  const nestedSub = path.join(nested, 'pkg');
  const linkedSub = path.join(linked, 'src');
  fs.mkdirSync(nestedSub);
  fs.mkdirSync(linkedSub);
  state.busy = 'turn';
  const sync = (branch: string) => runtime.syncBranch(ctx(), { baseRepo: linked, branch });
  const initial = calls();

  state.workDir = linked;
  await assert.rejects(sync('other'));
  state.workDir = linkedSub;
  await assert.rejects(sync('other'));
  assert.equal(calls(), initial);

  const feature = await sync('feature');
  assert.ok('updated' in feature && feature.updated === 1);

  state.workDir = nestedSub;
  const beforeNested = calls();
  await assert.rejects(sync('nested-branch'));
  assert.equal(calls(), beforeNested);

  const other = await sync('other');
  assert.ok('updated' in other && other.updated === 1);
  assert.equal(git(linked, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'other'));
});

test('non-pending syncBranch releases the project lock before resolving so checkout does not hit busy', async t => {
  const { runtime, repo, ctx } = await fixture(t);
  repository(t, repo);
  const realRename = fs.promises.rename.bind(fs.promises);
  const releaseEntered = Promise.withResolvers<void>();
  const allowRelease = Promise.withResolvers<void>();
  let paused = false;
  const mock = t.mock.method(fs.promises, 'rename', (async (from: string | URL, to: string | URL) => {
    if (!paused && String(to).includes('.lock.release-')) {
      paused = true;
      releaseEntered.resolve();
      await allowRelease.promise;
    }
    return realRename(from, to);
  }) as typeof fs.promises.rename);
  try {
    let syncSettled = false;
    const syncing = runtime.syncBranch(ctx(), { baseRepo: repo, branch: 'main' })
      .then(result => { syncSettled = true; return result; });
    await releaseEntered.promise;
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const earlyLockState = syncSettled
      ? await runtime.checkout(ctx(), { baseRepo: repo, branch: 'feature', action: 'status' })
        .then(() => 'not-busy', (error: unknown) => error instanceof Error ? error.message : String(error))
      : 'waited-for-release';
    assert.equal(earlyLockState, 'waited-for-release');
    allowRelease.resolve();
    const result = await syncing;
    assert.ok('updated' in result && result.updated === 1);
    const status = await runtime.checkout(ctx(), { baseRepo: repo, branch: 'feature', action: 'status' });
    assert.ok('status' in status);
  } finally {
    allowRelease.resolve();
    mock.mock.restore();
  }
});

for (const scenario of ['retry', 'revoked'] as const) {
  test('a polled branch sync result waits for project lock release: ' + scenario, { timeout: 20_000 }, async t => {
    const { runtime, repo, ctx, primary, window, state } = await fixture(t);
    const git = repository(t, repo);
    const releaseEntered = Promise.withResolvers<void>();
    const allowRelease = Promise.withResolvers<void>();
    const realRename = fs.promises.rename.bind(fs.promises);
    const rename = t.mock.method(fs.promises, 'rename', (async (from: string | URL, to: string | URL) => {
      if (String(to).includes('.lock.release-')) {
        releaseEntered.resolve();
        await allowRelease.promise;
      }
      return realRename(from, to);
    }) as typeof fs.promises.rename);
    async function expireNextWait(sync: () => ReturnType<typeof runtime.syncBranch>) {
      const originalTimeout = globalThis.setTimeout;
      let shorten = true;
      const timer = t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (shorten && delay === 10_000) { shorten = false; delay = 0; }
        return originalTimeout(callback, delay, ...args);
      });
      try { return await sync(); }
      finally { timer.mock.restore(); }
    }
    try {
      const request = { baseRepo: repo, branch: 'main', waitForResult: true };
      const first = primary.call();
      const accepted = await expireNextWait(() => runtime.syncBranch(first.ctx, request));
      assert.ok('pending' in accepted);
      assert.ok(first.reply());
      first.finish();

      const lookup = { ...request, operationId: accepted.operationId };
      const call = primary.call();
      const polling = runtime.syncBranch(call.ctx, lookup);
      await Promise.race([releaseEntered.promise, polling.then(() => releaseEntered.promise)]);
      assert.ok(git.synced());
      const deliveredBeforeRelease = await Promise.race([
        polling.then(() => true),
        new Promise<false>(resolve => setImmediate(() => resolve(false))),
      ]);
      assert.equal(deliveredBeforeRelease, false);

      if (scenario === 'revoked') {
        state.authorized = false;
        const rejected = assert.rejects(polling, /revoked/);
        allowRelease.resolve();
        await rejected;
        assert.equal(call.reply(), false);
        await assert.rejects(runtime.syncBranch(ctx(), lookup), /\[PRECONDITION_FAILED\] Original account, document or profile writer is unavailable/);
        return;
      }

      await assert.rejects(runtime.syncBranch(window().call().ctx, lookup), /branch-sync:changed/);
      assert.deepEqual(await expireNextWait(() => runtime.syncBranch(ctx(), lookup)), accepted);
      allowRelease.resolve();
      const result = await polling;
      assert.ok(call.reply());
      assert.ok('updated' in result && result.updated === 1);
      const launches = git.calls();
      assert.deepEqual(await runtime.syncBranch(ctx(), lookup), result);
      assert.equal(git.calls(), launches);
      assert.ok('status' in await runtime.checkout(ctx(), { baseRepo: repo, branch: 'feature', action: 'status' }));
    } finally {
      allowRelease.resolve();
      rename.mock.restore();
    }
  });
}

for (const scenario of ['retry', 'revoked'] as const) {
  test('a polled failed branch sync waits for project lock release: ' + scenario, { timeout: 20_000 }, async t => {
    const { runtime, repo, ctx, primary, state } = await fixture(t);
    repository(t, repo);
    execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', path.join(repo, '.missing-origin')]);
    const releaseEntered = Promise.withResolvers<void>();
    const allowRelease = Promise.withResolvers<void>();
    const realRename = fs.promises.rename.bind(fs.promises);
    const rename = t.mock.method(fs.promises, 'rename', (async (from: string | URL, to: string | URL) => {
      if (String(to).includes('.lock.release-')) {
        releaseEntered.resolve();
        await allowRelease.promise;
      }
      return realRename(from, to);
    }) as typeof fs.promises.rename);
    async function expireNextWait(sync: () => ReturnType<typeof runtime.syncBranch>) {
      const originalTimeout = globalThis.setTimeout;
      let shorten = true;
      const timer = t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (shorten && delay === 10_000) { shorten = false; delay = 0; }
        return originalTimeout(callback, delay, ...args);
      });
      try { return await sync(); }
      finally { timer.mock.restore(); }
    }
    try {
      const request = { baseRepo: repo, branch: 'main', waitForResult: true };
      const first = primary.call();
      const accepted = await expireNextWait(() => runtime.syncBranch(first.ctx, request));
      assert.ok('pending' in accepted);
      first.finish();

      const lookup = { ...request, operationId: accepted.operationId };
      const call = primary.call();
      let settled = false;
      const polling = runtime.syncBranch(call.ctx, lookup).finally(() => { settled = true; });
      polling.catch(() => {});
      await Promise.race([releaseEntered.promise, polling.then(() => releaseEntered.promise, () => releaseEntered.promise)]);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const earlyState = settled
        ? await runtime.checkout(ctx(), { baseRepo: repo, branch: 'feature', action: 'status' })
          .then(() => 'not-busy', (error: unknown) => error instanceof Error ? error.message : String(error))
        : 'waited-for-release';
      assert.equal(earlyState, 'waited-for-release');

      if (scenario === 'revoked') {
        state.authorized = false;
        const rejected = assert.rejects(polling, /revoked/);
        allowRelease.resolve();
        await rejected;
        assert.equal(call.reply(), false);
        await assert.rejects(runtime.syncBranch(ctx(), lookup), /\[PRECONDITION_FAILED\] Original account, document or profile writer is unavailable/);
        return;
      }

      const rejected = assert.rejects(polling, /branch-sync:/);
      allowRelease.resolve();
      await rejected;
      assert.ok(call.reply());
      assert.ok('status' in await runtime.checkout(ctx(), { baseRepo: repo, branch: 'feature', action: 'status' }));
    } finally {
      allowRelease.resolve();
      rename.mock.restore();
    }
  });
}

for (const outcome of ['success', 'failure'] as const) {
  for (const revoke of ['never', 'before-timeout', 'after-pending'] as const) {
    test('the first branch sync wait covers project lock release: ' + outcome + ', revoked ' + revoke, { timeout: 20_000 }, async t => {
      const { runtime, repo, ctx, primary, state } = await fixture(t);
      const git = repository(t, repo);
      const origin = git.git(repo, 'remote', 'get-url', 'origin');
      if (outcome === 'failure') git.git(repo, 'remote', 'set-url', 'origin', path.join(repo, '.missing-origin'));
      const releaseEntered = Promise.withResolvers<void>();
      const allowRelease = Promise.withResolvers<void>();
      const realRename = fs.promises.rename.bind(fs.promises);
      const rename = t.mock.method(fs.promises, 'rename', (async (from: string | URL, to: string | URL) => {
        if (String(to).includes('.lock.release-')) {
          releaseEntered.resolve();
          await allowRelease.promise;
        }
        return realRename(from, to);
      }) as typeof fs.promises.rename);
      const originalTimeout = globalThis.setTimeout;
      const waits: Array<() => void> = [];
      const timer = t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (delay === 10_000) waits.push(() => callback(...args));
        return originalTimeout(callback, delay, ...args);
      });
      const settledNow = <T>(reply: Promise<T>) => Promise.race([
        reply, new Promise<'blocked'>(resolve => setImmediate(() => resolve('blocked'))),
      ]);
      try {
        const request = { baseRepo: repo, branch: 'main', waitForResult: true };
        const call = primary.call();
        const first = runtime.syncBranch(call.ctx, request);
        first.catch(() => {});
        await releaseEntered.promise;
        assert.equal(git.synced(), outcome === 'success');
        assert.equal(await settledNow(first), 'blocked');
        const launches = git.calls();
        if (revoke === 'before-timeout') state.authorized = false;
        assert.equal(waits.length, 1);
        waits[0]();
        if (revoke === 'before-timeout') {
          await assert.rejects(settledNow(first), /revoked/);
          assert.equal(call.reply(), false);
          return;
        }
        const accepted = await settledNow(first);
        assert.ok(accepted !== 'blocked' && 'pending' in accepted);
        assert.ok(call.reply());
        call.finish();

        const lookup = { ...request, operationId: accepted.operationId };
        const before = waits.length;
        const again = runtime.syncBranch(ctx(), lookup);
        assert.equal(waits.length, before + 1);
        waits[before]();
        assert.deepEqual(await settledNow(again), accepted);

        const polling = runtime.syncBranch(ctx(), lookup);
        polling.catch(() => {});
        if (revoke === 'after-pending') {
          state.authorized = false;
          allowRelease.resolve();
          await assert.rejects(polling, /revoked/);
          await assert.rejects(runtime.syncBranch(ctx(), lookup), /PRECONDITION_FAILED/);
          assert.equal(git.calls(), launches);
          return;
        }
        allowRelease.resolve();
        if (outcome === 'success') {
          const result = await polling;
          assert.ok('updated' in result && result.updated === 1);
          assert.deepEqual(await runtime.syncBranch(ctx(), lookup), result);
        } else {
          await assert.rejects(polling, /branch-sync:git/);
          await assert.rejects(runtime.syncBranch(ctx(), lookup), /branch-sync:git/);
          git.git(repo, 'remote', 'set-url', 'origin', origin);
        }
        assert.equal(git.calls(), launches);
        const retried = await runtime.syncBranch(ctx(), request);
        assert.ok('updated' in retried && retried.updated === (outcome === 'success' ? 0 : 1));
        assert.ok(git.synced() && git.calls() > launches);
        assert.ok('status' in await runtime.checkout(ctx(), { baseRepo: repo, branch: 'feature', action: 'status' }));
      } finally {
        allowRelease.resolve();
        timer.mock.restore();
        rename.mock.restore();
      }
    });
  }
}

test('preserves the original save failure when rollback path verification fails after root revocation', async t => {
  const { scheduler, repo, upsert, count, file } = await fixture(t);
  const realCreate = scheduler.create.bind(scheduler);
  const createMock = t.mock.method(scheduler, 'create', async (input: Parameters<typeof realCreate>[0]) => {
    assert.equal(fs.existsSync(file), true);
    await forgetProjectRootIdentity(repo, () => {});
    throw new Error('scheduler create failed');
  });
  try {
    await assert.rejects(upsert(), /scheduler create failed/);
    assert.equal(count(), 0);
  } finally {
    createMock.mock.restore();
  }
});
