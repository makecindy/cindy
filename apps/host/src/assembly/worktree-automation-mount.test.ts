import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { enqueueGitRepoWrite } from '../../../desktop/src/main/git-snapshot/gitRepoWriteQueue.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.js';
import { gitReviewIpcBindings } from '../ipc-bindings/git-review.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createSessionControlAdmission } from './wiring/services.js';
import { worktreeAutomationMountFamily, type WorktreeAutomationMountSources } from './worktree-automation-mount.js';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

const TOKEN = 'mount-test-token';
const FAMILY = HOST_IPC_FAMILIES['worktree-automation-mount'];
const LEDGER_FILE = ['remote-precreated-worktree-ledger', 'remote-precreated-worktree-ledger.json'] as const;
type Reply = { ok: boolean; result?: any; error?: { code: string; message: string } };

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const owner = () => {
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  return { dataOwnerId, ownerGeneration };
};

async function fixture(t: TestContext, options: { withoutAdmission?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mount-')));
  roots.push(root);
  const profile = path.join(root, 'profile');
  const repo = path.join(root, 'repo');
  const plain = path.join(root, 'plain');
  for (const dir of [profile, repo, plain, path.join(root, 'occupied')]) fs.mkdirSync(dir);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['core.autocrlf', 'false'], ['user.email', 'fixture@example.invalid'], ['user.name', 'fixture'],
    ['commit.gpgsign', 'false']]) git(repo, 'config', key, value);
  const file = path.join(repo, 'guide.md');
  fs.writeFileSync(file, '# Guide\none\ntwo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'seed');
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const occupancy = await acquireHostAdmission(path.join(root, 'occupied'), { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  t.after(() => occupancy.release());
  const control = options.withoutAdmission ? undefined : createSessionControlAdmission(occupancy.admission,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated);
  t.after(() => control?.dispose());
  const db = new Database(path.join(profile, 'owner-a.db'));
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  const insert = db.prepare('INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('task', 'idle', 'project', repo, repo, null);
  insert.run('plain', 'idle', 'project', plain, plain, null);
  insert.run('ssh', 'idle', 'project', '/srv/remote-repo', '/srv/remote-repo', 'ssh-fixture');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'owner-a');
  t.after(() => {
    clearCurrentDbClient(client);
    db.close();
  });

  const state = {
    held: null as string | null,
    holdGeneration: 0,
    running: false,
    managedWorktree: null as string | null,
    checks: 0,
    onRunningProbe: undefined as (() => void) | undefined,
    onRunningCheck: undefined as ((check: number) => void) | undefined,
  };
  const getWorktree = () => ({ getForSession: async () => state.managedWorktree ? { path: state.managedWorktree } as never : null });
  const sources: WorktreeAutomationMountSources = {
    sessionControl: control,
    heldReason: () => state.held,
    holdGeneration: () => state.holdGeneration,
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    ownerRoot: () => ownerScopedUserDataPath(),
    isTurnRunning: () => {
      const probe = state.onRunningProbe;
      if (probe) {
        state.onRunningProbe = undefined;
        probe();
      }
      state.onRunningCheck?.(++state.checks);
      return state.running;
    },
    getWorktree,
  };
  const mount = worktreeAutomationMountFamily.bind(testAssemblyContext({ worktreeAutomationMount: sources }));
  const invoked = new Map<string, number>();
  const bindings = Object.fromEntries(Object.entries({
    ...gitReviewIpcBindings({ getWorktree }), ...mount,
  }).map(([channel, bind]) => [channel, (args: readonly unknown[], ctx: any) => {
    invoked.set(channel, (invoked.get(channel) ?? 0) + 1);
    return bind(args, ctx);
  }]));
  const route = createHostIpcRoute({
    instanceId: 'host-m3', entries: [...HOST_IPC_FAMILIES['git-review'], ...FAMILY], readOwnerStamp: owner, bindings,
    assertWritable: () => { if (state.held) throw holdError(state.held); }, log: () => {},
  });
  const send = async (trustedNativeClient: boolean, channel: string, args: unknown[]) => route.handle({
    channel, caller: 'local-api:host-m3', trustedNativeClient, body: { args, owner: owner() },
    headers: { 'x-cindy-host-instance': 'host-m3', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) },
  });
  const call = async (channel: string, ...args: unknown[]): Promise<Reply> => (await send(true, channel, args)).body as Reply;
  const ok = async (channel: string, ...args: unknown[]) => {
    const reply = await call(channel, ...args);
    assert.equal(reply.ok, true, `${channel} ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const snapshot = () => [
    fs.readFileSync(file, 'utf8'), fs.readFileSync(path.join(repo, '.git/index')).toString('hex'),
    git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-list', '--count', 'HEAD'),
  ];
  const moveSession = (nextDir: string) => {
    db.prepare("UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = 'task'").run(nextDir, nextDir);
  };
  return { root, profile, repo, file, occupancy, state, route, send, call, ok, snapshot, invoked, moveSession };
}

const targets = (source: 'staged' | 'unstaged') => ({ sessionId: 'task', targets: [{ path: 'guide.md', oldPath: null, source }] });
const staged = (repo: string) => git(repo, 'diff', '--cached', '--name-only');

test('a valid writer lease stages, unstages and commits real Git changes through the Host route exactly once', async t => {
  const f = await fixture(t);
  fs.appendFileSync(f.file, 'three\n');
  const stage = await f.ok('git-review:stage-file', targets('unstaged'));
  assert.deepEqual(stage.operation, { action: 'stage', succeeded: ['guide.md'], failed: [], partial: false });
  assert.equal(staged(f.repo), 'guide.md');
  await f.ok('git-review:unstage-all', targets('staged'));
  assert.equal(staged(f.repo), '');
  const review = await f.ok('git-review:get', { sessionId: 'task' });
  await f.ok('git-review:stage-hunk', { sessionId: 'task', diff: review.diffs.unstaged[0], hunkIndex: 0 });
  assert.equal(staged(f.repo), 'guide.md');
  const after = await f.ok('git-review:get', { sessionId: 'task' });
  await f.ok('git-review:unstage-hunk', { sessionId: 'task', diff: after.diffs.staged[0], hunkIndex: 0 });
  assert.equal(staged(f.repo), '');
  await f.ok('git-review:stage-all', targets('unstaged'));
  await f.ok('git-review:unstage-file', targets('staged'));
  await f.ok('git-review:stage-file', targets('unstaged'));
  const commit = await f.ok('git-review:commit', { sessionId: 'task', message: 'mounted commit' });
  assert.equal(commit.commitOid, git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(git(f.repo, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(f.repo, 'log', '-1', '--format=%s'), 'mounted commit');
  assert.equal(f.invoked.get('git-review:commit'), 1);
  assert.equal(staged(f.repo), '');
});

test('a lease revoked by hold, hold generation, a running turn, an account switch or profile release writes nothing', async t => {
  const f = await fixture(t);
  fs.appendFileSync(f.file, 'pending\n');
  const cases: Array<[string, () => void, RegExp]> = [
    ['hold', () => { f.state.held = 'Desktop is switching accounts'; }, /PRECONDITION_FAILED/],
    ['hold generation', () => { f.state.holdGeneration++; }, /PRECONDITION_FAILED/],
    ['running turn', () => { f.state.running = true; }, /SESSION_RUNNING/],
    ['account switch', () => configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-b' }), /PRECONDITION_FAILED|OWNER_CHANGED|owner_scope_changed/],
    ['profile release', () => f.occupancy.release(), /PRECONDITION_FAILED|HANDOVER_UNVERIFIED/],
  ];
  for (const [label, revoke, refusal] of cases) {
    const before = f.snapshot();
    const gate = Promise.withResolvers<void>();
    const queue = enqueueGitRepoWrite(f.repo, () => gate.promise);
    const captured = Promise.withResolvers<void>();
    f.state.onRunningProbe = captured.resolve;
    const pending = f.call('git-review:stage-file', targets('unstaged'));
    await captured.promise;
    revoke();
    gate.resolve();
    await queue;
    const reply = await pending;
    assert.equal(reply.ok, false, label);
    assert.match(`${reply.error?.code} ${reply.error?.message}`, refusal, label);
    assert.deepEqual(f.snapshot(), before, label);
    f.state.held = null;
    f.state.running = false;
    if (label === 'account switch') configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-a' });
  }
  assert.equal(staged(f.repo), '');
});

test('non-native, SSH, non-Git and unadmitted callers are refused before any write', async t => {
  const f = await fixture(t);
  fs.appendFileSync(f.file, 'pending\n');
  const before = f.snapshot();
  for (const [channel, args] of [['git-review:stage-file', [targets('unstaged')]],
    ['remote-precreated-worktree-ledger:register', [{}]], ['remote-precreated-worktree-ledger:list', []]] as const) {
    assert.equal((await f.send(false, channel, [...args])).status, 403, channel);
  }
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.invoked.size, 0);
  assert.equal(fs.existsSync(ownerScopedUserDataPath(...LEDGER_FILE)), false);
  assert.match((await f.call('git-review:stage-file', { ...targets('unstaged'), sessionId: 'ssh' })).error!.message, /view-only/);
  const plain = await f.call('git-review:commit', { sessionId: 'plain', message: 'nothing' });
  assert.equal(plain.error?.code, 'PRECONDITION_FAILED');
  assert.doesNotMatch(plain.error!.message, /writer or repository changed/);
  assert.deepEqual(f.snapshot(), before);

  const bare = await fixture(t, { withoutAdmission: true });
  fs.appendFileSync(bare.file, 'pending\n');
  const untouched = bare.snapshot();
  const refused = await bare.call('git-review:stage-file', targets('unstaged'));
  assert.equal(refused.error?.code, 'PRECONDITION_FAILED');
  const ledger = await bare.call('remote-precreated-worktree-ledger:list');
  assert.equal(ledger.error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual(bare.snapshot(), untouched);
});

test('a committed write whose reply is lost reports an unknown result and is never replayed', async t => {
  const f = await fixture(t);
  fs.appendFileSync(f.file, 'three\n');
  await f.ok('git-review:stage-file', targets('unstaged'));
  const server = createHostServer({
    token: TOKEN, instanceId: 'host-m3', probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    ipcRoute: f.route, getAuthState: () => ({ ...owner(), canEnterApp: true }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const commitPath = hostIpcPath('git-review:commit');
  let delivered = 0;
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: TOKEN, instanceId: 'host-m3',
    readOwner: () => ({ ...owner(), canEnterApp: true }), applyAuthState: () => {},
    fetch: (async (url: string, init: RequestInit) => {
      const response = await fetch(url, init);
      if (new URL(url).pathname !== commitPath) return response;
      await response.text();
      delivered++;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    }) as typeof fetch,
  });
  await assert.rejects(proxy.invoke(findHostIpcEntry('git-review:commit')!, [{ sessionId: 'task', message: 'exactly once' }]),
    { code: 'RESULT_UNKNOWN' });
  assert.deepEqual((await proxy.invoke(findHostIpcEntry('remote-precreated-worktree-ledger:list')!, [])),
    { records: [], storageReadable: true });
  assert.equal(delivered, 1);
  assert.equal(f.invoked.get('git-review:commit'), 1);
  assert.equal(git(f.repo, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(f.repo, 'log', '-1', '--format=%s'), 'exactly once');
});

test('ledger writes land once in the active owner root and refused leases or stale owners write nothing', async t => {
  const f = await fixture(t);
  const record = {
    deviceId: 'device-1', sessionId: 'remote-task', createdAt: Date.now(), phase: 'precreated', dataOwnerId: 'owner-a', path: '/work/remote-task',
  };
  const ownerA = ownerScopedUserDataPath(...LEDGER_FILE);
  assert.deepEqual(await f.ok('remote-precreated-worktree-ledger:register', record), { persisted: true });
  const listed = await f.ok('remote-precreated-worktree-ledger:list');
  assert.deepEqual(listed, { records: [record], storageReadable: true });
  const stored = fs.readFileSync(ownerA, 'utf8');
  assert.equal(JSON.parse(stored).records.length, 1);

  const staleOwner = owner();
  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-b' });
  const ownerB = ownerScopedUserDataPath(...LEDGER_FILE);
  const stale = await f.route.handle({
    channel: 'remote-precreated-worktree-ledger:forget', caller: 'local-api:host-m3', trustedNativeClient: true,
    body: { args: [record], owner: staleOwner },
    headers: { 'x-cindy-host-instance': 'host-m3',
      'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry('remote-precreated-worktree-ledger:forget')!) },
  });
  assert.equal((stale.body as Reply).ok, false);
  assert.equal(fs.readFileSync(ownerA, 'utf8'), stored);
  assert.equal(fs.existsSync(ownerB), false);
  assert.deepEqual(await f.ok('remote-precreated-worktree-ledger:list'), { records: [], storageReadable: true });
  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-a' });

  f.occupancy.release();
  const released = await f.call('remote-precreated-worktree-ledger:forget', record);
  assert.equal(released.ok, false);
  assert.equal(fs.readFileSync(ownerA, 'utf8'), stored);
  assert.equal(f.invoked.get('remote-precreated-worktree-ledger:forget'), 1);
});

test('forgetting a ledger record removes it once for the owner that registered it', async t => {
  const f = await fixture(t);
  const record = {
    deviceId: 'device-1', sessionId: 'remote-task', createdAt: Date.now(), phase: 'reserved', dataOwnerId: 'owner-a', recoveryKey: 'recovery-key-0001',
  };
  assert.deepEqual(await f.ok('remote-precreated-worktree-ledger:register', { ...record, dataOwnerId: 'owner-b' }), { persisted: false });
  await f.ok('remote-precreated-worktree-ledger:register', record);
  assert.deepEqual(await f.ok('remote-precreated-worktree-ledger:forget', { deviceId: 'device-1', sessionId: 'remote-task', dataOwnerId: 'owner-a', recoveryKey: record.recoveryKey }),
    { persisted: true });
  assert.deepEqual(await f.ok('remote-precreated-worktree-ledger:list'), { records: [], storageReadable: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(ownerScopedUserDataPath(...LEDGER_FILE), 'utf8')).records, []);
  assert.equal((await f.call('remote-precreated-worktree-ledger:register', { ...record, phase: 'unknown' })).error?.code, 'INVALID_PARAMS');
});

test('rebinding a session directory or managed worktree while queued refuses stage and commit without mutating the old repo', async t => {
  for (const channel of ['git-review:stage-file', 'git-review:commit'] as const) {
    for (const kind of ['working-dir', 'worktree'] as const) {
      const f = await fixture(t);
      const nextWorktree = path.join(f.root, 'rebound-' + kind);
      fs.mkdirSync(nextWorktree, { recursive: true });
      fs.appendFileSync(f.file, `${channel}-${kind}\n`);
      if (channel === 'git-review:commit') git(f.repo, 'add', 'guide.md');
      const before = f.snapshot();
      const gate = Promise.withResolvers<void>();
      const queue = enqueueGitRepoWrite(f.repo, () => gate.promise);
      const captured = Promise.withResolvers<void>();
      f.state.onRunningProbe = captured.resolve;
      const pending = channel === 'git-review:commit'
        ? f.call('git-review:commit', { sessionId: 'task', message: 'stale-target commit' })
        : f.call('git-review:stage-file', targets('unstaged'));
      await captured.promise;
      if (kind === 'working-dir') f.moveSession(nextWorktree);
      else f.state.managedWorktree = nextWorktree;
      gate.resolve();
      await queue;
      const reply = await pending;
      assert.equal(reply.ok, false, `${channel} ${kind}`);
      assert.equal(reply.error?.code, 'PRECONDITION_FAILED', `${channel} ${kind}`);
      assert.deepEqual(f.snapshot(), before, `${channel} ${kind}`);
    }
  }
});

test('rebinding a session directory at the final commit dispatch boundary leaves the old repo unchanged', async t => {
  const f = await fixture(t);
  const nextWorktree = path.join(f.root, 'rebound-final');
  fs.mkdirSync(nextWorktree, { recursive: true });
  fs.appendFileSync(f.file, 'calibration\n');
  git(f.repo, 'add', 'guide.md');
  const headBeforeCalib = git(f.repo, 'rev-parse', 'HEAD');
  let committedAt = 0;
  f.state.checks = 0;
  f.state.onRunningCheck = check => {
    if (!committedAt && git(f.repo, 'rev-parse', 'HEAD') !== headBeforeCalib) committedAt = check;
  };
  await f.ok('git-review:commit', { sessionId: 'task', message: 'calibration' });
  f.state.onRunningCheck = undefined;
  assert.ok(committedAt > 1);

  fs.appendFileSync(f.file, 'must-not-commit\n');
  git(f.repo, 'add', 'guide.md');
  const before = f.snapshot();
  let moved = false;
  f.state.checks = 0;
  f.state.onRunningCheck = check => {
    if (check !== committedAt - 1) return;
    moved = true;
    f.moveSession(nextWorktree);
  };
  const reply = await f.call('git-review:commit', { sessionId: 'task', message: 'should-fail' });
  f.state.onRunningCheck = undefined;
  assert.equal(moved, true);
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual(f.snapshot(), before);
});

test('a pre-commit hook rejection propagates COMMIT_FAILED with stdout and stderr through Host and proxy', async t => {
  const f = await fixture(t);
  const hookDir = path.join(f.repo, '.git', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookPath = path.join(hookDir, 'pre-commit');
  fs.writeFileSync(hookPath, '#!/bin/sh\necho "checking staged files"\necho "lint failed in guide.md" >&2\nexit 1\n');
  fs.chmodSync(hookPath, 0o755);
  fs.appendFileSync(f.file, 'hook-rejected\n');
  await f.ok('git-review:stage-file', targets('unstaged'));

  const direct = await f.call('git-review:commit', { sessionId: 'task', message: 'rejected commit' });
  assert.equal(direct.ok, false);
  assert.equal(direct.error?.code, 'COMMIT_FAILED');
  assert.match(direct.error?.message ?? '', /checking staged files\r?\nlint failed in guide\.md/);

  const server = createHostServer({
    token: TOKEN, instanceId: 'host-m3', probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    ipcRoute: f.route, getAuthState: () => ({ ...owner(), canEnterApp: true }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: TOKEN, instanceId: 'host-m3',
    readOwner: () => ({ ...owner(), canEnterApp: true }), applyAuthState: () => {},
  });

  await assert.rejects(
    proxy.invoke(findHostIpcEntry('git-review:commit')!, [{ sessionId: 'task', message: 'rejected commit' }]),
    (err: unknown) => {
      const error = err as { code?: unknown; message?: unknown };
      assert.equal(error.code, 'COMMIT_FAILED');
      assert.match(String(error.message), /checking staged files\r?\nlint failed in guide\.md/);
      return true;
    },
  );
});
