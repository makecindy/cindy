import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_FAMILIES, checkHostIpcArgs, findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { bindGitReviewWriteSource } from '../agent/m10/gitReviewWriteSource.js';
import { createHostWriteAdmission, holdError } from '../agent/profile-hold.js';
import { worktreeAutomationMountFamily, type WorktreeAutomationMountSources } from '../assembly/worktree-automation-mount.js';
import { createSessionControlAdmission } from '../assembly/wiring/services.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitReviewIpcBindings } from './git-review.js';

type Reply = { ok: boolean; result?: any; error?: { code: string; message: string } };

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '--no-optional-locks', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'receive.autogc=false',
    '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function initRepo(dir: string, branch: string, fileName: string, content: string, remoteBare?: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', '--local', 'gc.auto', '0');
  git(dir, 'config', '--local', 'maintenance.auto', 'false');
  git(dir, 'config', '--local', 'core.autocrlf', 'false');
  git(dir, 'config', '--local', 'core.eol', 'lf');
  git(dir, 'config', '--local', 'user.email', 'fixture@example.invalid');
  git(dir, 'config', '--local', 'user.name', 'Fixture');
  git(dir, 'config', '--local', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, fileName), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'initial');
  if (remoteBare) {
    git(path.dirname(remoteBare), 'init', '--bare', '-q', '-b', branch, remoteBare);
    git(remoteBare, 'config', '--local', 'gc.auto', '0');
    git(remoteBare, 'config', '--local', 'maintenance.auto', 'false');
    git(remoteBare, 'config', '--local', 'receive.autogc', 'false');
    git(dir, 'remote', 'add', 'origin', remoteBare);
    git(dir, 'push', '-qu', 'origin', branch);
  }
}

const owner = () => {
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  return { dataOwnerId, ownerGeneration };
};

async function createMultiRepoFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-multi-repo-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  const workspace = path.join(root, 'workspace');
  const outsideRepo = path.join(root, 'outside-repo');
  const occupied = path.join(root, 'occupied');
  for (const dir of [profile, appData, workspace, occupied]) fs.mkdirSync(dir, { recursive: true });

  const alphaBare = path.join(root, 'alpha.git');
  const betaBare = path.join(root, 'beta.git');
  const alpha = path.join(workspace, 'alpha');
  const beta = path.join(workspace, 'beta');
  const nestedGamma = path.join(workspace, 'nested', 'gamma');
  const deepTooFar = path.join(workspace, 'deep', 'l2', 'l3');
  const hiddenRepo = path.join(workspace, '.hidden-repo');
  const plainDir = path.join(workspace, 'plain-dir');
  fs.mkdirSync(plainDir, { recursive: true });

  initRepo(alpha, 'alpha-main', 'alpha.txt', 'a1\na2\na3\na4\na5\n', alphaBare);
  initRepo(beta, 'beta-main', 'beta.txt', 'b1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9\nb10\nb11\nb12\n', betaBare);
  initRepo(nestedGamma, 'gamma-main', 'gamma.txt', 'g1\n');
  initRepo(deepTooFar, 'deep-main', 'deep.txt', 'd1\n');
  initRepo(hiddenRepo, 'hidden-main', 'hidden.txt', 'h1\n');
  initRepo(outsideRepo, 'outside-main', 'outside.txt', 'o1\n');

  let symlinkPath: string | null = null;
  try {
    symlinkPath = path.join(workspace, 'escape-link');
    fs.symlinkSync(outsideRepo, symlinkPath, 'dir');
  } catch {
    symlinkPath = null;
  }

  fs.writeFileSync(path.join(alpha, 'alpha.txt'), 'a1-dirty\na2\na3\na4\na5\n');
  fs.writeFileSync(path.join(beta, 'beta.txt'), 'b1-dirty\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9\nb10\nb11\nb12-dirty\n');
  fs.writeFileSync(path.join(beta, 'extra.txt'), 'untracked-beta\n');

  configureUserDataDir(profile);
  configureAppDataDir(appData);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-mr' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const db = new Database(path.join(profile, 'owner-mr.db'));
  db.exec(
    'CREATE TABLE ' + getTableName(sessions) + ' (' +
    Object.values(getTableColumns(sessions))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : ''))
      .join(',') + ')',
  );
  const insert = db.prepare(
    'INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insert.run('multi', 'idle', 'project', workspace, workspace, null);
  insert.run('single', 'idle', 'project', alpha, alpha, null);
  insert.run('ssh', 'idle', 'project', '/srv/remote-workspace', '/srv/remote-workspace', 'ssh-box');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'owner-mr');
  t.after(() => {
    clearCurrentDbClient(client);
    db.close();
  });

  const state = { held: null as string | null, holdGeneration: 0, running: false };
  const writeAdmission = createHostWriteAdmission(() => state.held, () => false);
  const occupancy = await acquireHostAdmission(occupied, {
    assertWritable() { if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING'); },
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;
  const control = createSessionControlAdmission(
    lease,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    onAppSessionInvalidated,
  );
  assert.ok(control);
  t.after(() => control.dispose());

  const getWorktree = () => ({ getForSession: async () => null });
  const mountSources: WorktreeAutomationMountSources = {
    sessionControl: control,
    heldReason: () => state.held,
    holdGeneration: () => state.holdGeneration,
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    ownerRoot: () => ownerScopedUserDataPath(),
    isTurnRunning: () => state.running,
    getWorktree,
  };
  const mount = worktreeAutomationMountFamily.bind(testAssemblyContext({ worktreeAutomationMount: mountSources }));
  const writeSource = bindGitReviewWriteSource(() => ({
    sessionControl: { profile: lease.profile, current: () => lease },
    heldReason: writeAdmission.reason,
    holdGeneration: () => state.holdGeneration,
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    isTurnRunning: () => state.running,
    getWorktree,
  }));

  const entries = [
    ...HOST_IPC_FAMILIES['git-review'],
    ...HOST_IPC_FAMILIES['worktree-automation-mount'],
    ...HOST_IPC_FAMILIES['wave4-worker-lifecycle'].filter(entry => entry.channel.startsWith('git-review:')),
  ];
  const bindings = {
    ...gitReviewIpcBindings({ getWorktree }),
    ...mount,
    ...writeSource.handlers,
    'git-review:discard-all:v2': writeSource.handlers['git-review:discard-all'],
    'git-review:discard-file:v2': writeSource.handlers['git-review:discard-file'],
  };
  const route = createHostIpcRoute({
    instanceId: 'host-mr',
    entries,
    readOwnerStamp: owner,
    bindings,
    assertWritable: () => { if (state.held) throw holdError(state.held); },
    log: () => {},
  });

  const call = async (channel: string, ...args: unknown[]): Promise<Reply> => {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, `missing host ipc entry for ${channel}`);
    const response = await route.handle({
      channel,
      caller: 'local-api:host-mr',
      trustedNativeClient: true,
      body: { args, owner: owner() },
      headers: {
        'x-cindy-host-instance': 'host-mr',
        'x-cindy-ipc-contract': hostIpcFingerprint(entry),
      },
    });
    return response.body as Reply;
  };
  const ok = async (channel: string, ...args: unknown[]) => {
    const reply = await call(channel, ...args);
    assert.equal(reply.ok, true, `${channel} failed: ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const callWriteSource = async (channel: string, payload: object): Promise<Reply> => {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, `missing host ipc entry for ${channel}`);
    const problem = checkHostIpcArgs(entry, [payload]);
    if (problem) return { ok: false, error: { code: 'INVALID_PARAMS', message: problem } };
    const handler = bindings[channel as keyof typeof bindings];
    assert.ok(handler, `missing binding for ${channel}`);
    try {
      const result = await handler([payload], {
        caller: 'local',
        owner: owner(),
        signal: new AbortController().signal,
        assertCallerAuthorized() {},
        registerReplyCheck() {},
      });
      return { ok: true, result };
    } catch (error) {
      const err = error as { code?: string; message?: string };
      return { ok: false, error: { code: err.code ?? 'INTERNAL', message: err.message ?? String(error) } };
    }
  };
  const okWriteSource = async (channel: string, payload: object) => {
    const reply = await callWriteSource(channel, payload);
    assert.equal(reply.ok, true, `${channel} failed: ${JSON.stringify(reply.error)}`);
    return reply.result;
  };
  const snapshotAlpha = () => ({
    file: fs.readFileSync(path.join(alpha, 'alpha.txt'), 'utf8'),
    index: fs.readFileSync(path.join(alpha, '.git', 'index')).toString('hex'),
    head: git(alpha, 'rev-parse', 'HEAD'),
    status: git(alpha, 'status', '--porcelain'),
    remoteHead: git(alphaBare, 'rev-parse', 'refs/heads/alpha-main'),
  });

  return {
    root, workspace, alpha, beta, alphaBare, betaBare, symlinkPath, state,
    call, ok, callWriteSource, okWriteSource, snapshotAlpha, writeSource,
  };
}

test('Host git-review:repos discovers child repos and refuses single-repo, SSH, and device-link scopes', async t => {
  const f = await createMultiRepoFixture(t);

  const discovered = await f.ok('git-review:repos', { sessionId: 'multi' });
  assert.equal(discovered.eligible, true);
  assert.equal(discovered.truncated, false);
  assert.deepEqual(
    discovered.repos.map((r: { relativePath: string; branch: string | null }) => [r.relativePath, r.branch]),
    [
      ['alpha', 'alpha-main'],
      ['beta', 'beta-main'],
      ['nested/gamma', 'gamma-main'],
    ],
  );
  const betaEntry = discovered.repos.find((r: { relativePath: string }) => r.relativePath === 'beta');
  assert.equal(betaEntry.changedFiles, 2);

  const single = await f.ok('git-review:repos', { sessionId: 'single' });
  assert.equal(single.eligible, false);
  assert.deepEqual(single.repos, []);

  const ssh = await f.ok('git-review:repos', { sessionId: 'ssh' });
  assert.equal(ssh.eligible, false);
  assert.deepEqual(ssh.repos, []);

  const deviceLink = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer-1', channel: 'git-review:repos' },
    () => f.ok('git-review:repos', { sessionId: 'multi' }),
  );
  assert.equal(deviceLink.eligible, false);
  assert.deepEqual(deviceLink.repos, []);
});

test('Host v2 reads target only the selected repo while v1 stays unchanged and rejects repoPath', async t => {
  const f = await createMultiRepoFixture(t);

  const betaGet = await f.ok('git-review:get:v2', { sessionId: 'multi', repoPath: 'beta' });
  assert.equal(betaGet.scope.branch, 'beta-main');
  assert.equal(betaGet.scope.repoRoot, f.beta);
  assert.ok(betaGet.status.files.some((file: { path: string }) => file.path === 'beta.txt'));
  assert.ok(!betaGet.status.files.some((file: { path: string }) => file.path === 'alpha.txt'));

  const betaSummary = await f.ok('git-review:summary:v2', { sessionId: 'multi', repoPath: 'beta' });
  assert.equal(betaSummary.totalFiles, 2);
  assert.equal(betaSummary.dirty, true);

  const betaCommits = await f.ok('git-review:commits:v2', { sessionId: 'multi', repoPath: 'beta' });
  assert.equal(betaCommits.scope.branch, 'beta-main');
  assert.equal(betaCommits.scope.repoRoot, f.beta);

  const betaBranchDiff = await f.ok('git-review:branch-diff:v2', { sessionId: 'multi', repoPath: 'beta' });
  assert.equal(betaBranchDiff.scope.branch, 'beta-main');
  assert.equal(betaBranchDiff.scope.repoRoot, f.beta);

  const betaHeadOid = git(f.beta, 'rev-parse', 'HEAD');
  const betaCommitDiff = await f.ok('git-review:commit-diff:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    oid: betaHeadOid,
  });
  assert.equal(betaCommitDiff.scope.repoRoot, f.beta);
  assert.ok(betaCommitDiff.diffs.some((diff: { path: string }) => diff.path === 'beta.txt'));

  const betaOpen = await f.ok('git-review:open-target:v2', { sessionId: 'multi', path: 'beta.txt', repoPath: 'beta' });
  assert.equal(betaOpen.targetReal, path.join(f.beta, 'beta.txt'));

  const singleV1 = await f.ok('git-review:get', { sessionId: 'single' });
  assert.equal(singleV1.scope.branch, 'alpha-main');
  assert.equal(singleV1.scope.repoRoot, f.alpha);

  const v1WithRepo = await f.call('git-review:get', { sessionId: 'multi', repoPath: 'beta' });
  assert.equal(v1WithRepo.ok, false);
  assert.equal(v1WithRepo.error?.code, 'INVALID_PARAMS');

  for (const badRepo of ['../outside-repo', '/tmp', 'plain-dir', 'deep/l2/l3', '.hidden-repo', ...(f.symlinkPath ? ['escape-link'] : [])]) {
    const res = await f.call('git-review:get:v2', { sessionId: 'multi', repoPath: badRepo });
    assert.equal(res.ok, false, `expected rejection for repoPath=${badRepo}`);
  }

  const sshRead = await f.call('git-review:get:v2', { sessionId: 'ssh', repoPath: 'beta' });
  assert.equal(sshRead.ok, false);

  const deviceLinkRead = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer-1', channel: 'git-review:get:v2' },
    () => f.call('git-review:get:v2', { sessionId: 'multi', repoPath: 'beta' }),
  );
  assert.equal(deviceLinkRead.ok, false);
});

test('Host v2/v3 writes mutate only selected repo B and leave repo A completely untouched', async t => {
  const f = await createMultiRepoFixture(t);
  const alphaBefore = f.snapshotAlpha();

  await f.ok('git-review:stage-file:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    targets: [{ path: 'extra.txt', oldPath: null, source: 'unstaged' }],
  });
  assert.match(git(f.beta, 'status', '--porcelain'), /^A\s+extra\.txt/m);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  await f.ok('git-review:unstage-file:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    targets: [{ path: 'extra.txt', oldPath: null, source: 'staged' }],
  });
  assert.match(git(f.beta, 'status', '--porcelain'), /^\?\?\s+extra\.txt/m);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  const betaDiff = await f.ok('git-review:file-diff:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    path: 'beta.txt',
    source: 'unstaged',
  });
  const firstHunk = betaDiff.diff.hunks[0];
  assert.ok(firstHunk);

  await f.ok('git-review:stage-hunk:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    diff: betaDiff.diff,
    hunkIndex: 0,
  });
  assert.match(git(f.beta, 'status', '--porcelain'), /^MM\s+beta\.txt/m);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  const stagedDiff = await f.ok('git-review:file-diff:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    path: 'beta.txt',
    source: 'staged',
  });
  await f.ok('git-review:unstage-hunk:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    diff: stagedDiff.diff,
    hunkIndex: 0,
  });
  assert.match(git(f.beta, 'status', '--porcelain'), /^\sM\s+beta\.txt/m);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  await f.ok('git-review:stage-all:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    targets: [
      { path: 'beta.txt', oldPath: null, source: 'unstaged' },
      { path: 'extra.txt', oldPath: null, source: 'unstaged' },
    ],
  });
  assert.match(git(f.beta, 'status', '--porcelain'), /^M\s+beta\.txt/m);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  await f.ok('git-review:unstage-all:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    targets: [
      { path: 'beta.txt', oldPath: null, source: 'staged' },
      { path: 'extra.txt', oldPath: null, source: 'staged' },
    ],
  });
  assert.match(git(f.beta, 'status', '--porcelain'), /^\sM\s+beta\.txt/m);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  await f.ok('git-review:stage-file:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    targets: [{ path: 'extra.txt', oldPath: null, source: 'unstaged' }],
  });
  const commitRes = await f.ok('git-review:commit:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    message: 'commit beta only',
  });
  assert.ok(commitRes.commitOid);
  assert.equal(git(f.beta, 'rev-parse', 'HEAD'), commitRes.commitOid);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  const pushRes = await f.okWriteSource('git-review:push:v2', { sessionId: 'multi', repoPath: 'beta' });
  assert.equal(pushRes.kind, 'pushed');
  assert.equal(git(f.betaBare, 'rev-parse', 'refs/heads/beta-main'), commitRes.commitOid);
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  const betaDiffBeforeDiscard = await f.ok('git-review:file-diff:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    path: 'beta.txt',
    source: 'unstaged',
  });
  await f.okWriteSource('git-review:discard-hunk:v2', {
    sessionId: 'multi',
    repoPath: 'beta',
    diff: betaDiffBeforeDiscard.diff,
    hunkIndex: 0,
  });
  assert.equal(fs.readFileSync(path.join(f.beta, 'beta.txt'), 'utf8'), 'b1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9\nb10\nb11\nb12-dirty\n');
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  await f.okWriteSource('git-review:discard-file:v3', {
    sessionId: 'multi',
    repoPath: 'beta',
    expectedRepoRoot: f.beta,
    targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
  });
  assert.equal(fs.readFileSync(path.join(f.beta, 'beta.txt'), 'utf8'), 'b1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9\nb10\nb11\nb12\n');
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);

  fs.writeFileSync(path.join(f.beta, 'beta.txt'), 'discard-all-target\n');
  await f.okWriteSource('git-review:discard-all:v3', {
    sessionId: 'multi',
    repoPath: 'beta',
    expectedRepoRoot: f.beta,
    targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
  });
  assert.equal(git(f.beta, 'status', '--porcelain'), '');
  assert.deepEqual(f.snapshotAlpha(), alphaBefore);
});

test('Host refuses v1 repoPath, traversal, symlinks, SSH, and running-turn writes without touching any repo', async t => {
  const f = await createMultiRepoFixture(t);
  const alphaBefore = f.snapshotAlpha();
  const betaBefore = fs.readFileSync(path.join(f.beta, 'beta.txt'), 'utf8');

  for (const [channel, payload] of [
    ['git-review:stage-all', { sessionId: 'multi', targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }], repoPath: 'beta' }],
    ['git-review:commit', { sessionId: 'multi', message: 'no', repoPath: 'beta' }],
  ] as const) {
    const res = await f.call(channel, payload);
    assert.equal(res.ok, false, `v1/legacy channel ${channel} must reject repoPath`);
    assert.equal(res.error?.code, 'INVALID_PARAMS', `v1/legacy channel ${channel} must return INVALID_PARAMS`);
  }
  for (const [channel, payload] of [
    ['git-review:discard-all', { sessionId: 'multi', targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }], repoPath: 'beta' }],
    ['git-review:discard-all:v2', { sessionId: 'multi', targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }], repoPath: 'beta' }],
    ['git-review:push', { sessionId: 'multi', repoPath: 'beta' }],
  ] as const) {
    const res = await f.callWriteSource(channel, payload);
    assert.equal(res.ok, false, `v1/legacy channel ${channel} must reject repoPath`);
    assert.equal(res.error?.code, 'INVALID_PARAMS', `v1/legacy channel ${channel} must return INVALID_PARAMS`);
  }

  for (const badRepo of ['../outside-repo', 'plain-dir', ...(f.symlinkPath ? ['escape-link'] : [])]) {
    const stageBad = await f.call('git-review:stage-all:v2', {
      sessionId: 'multi',
      targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
      repoPath: badRepo,
    });
    assert.equal(stageBad.ok, false, `stage-all:v2 must reject ${badRepo}`);
    const discardBad = await f.callWriteSource('git-review:discard-all:v3', {
      sessionId: 'multi',
      targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
      repoPath: badRepo,
    });
    assert.equal(discardBad.ok, false, `discard-all:v3 must reject ${badRepo}`);
  }

  const sshWrite = await f.call('git-review:stage-all:v2', {
    sessionId: 'ssh',
    targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
    repoPath: 'beta',
  });
  assert.equal(sshWrite.ok, false);

  f.state.running = true;
  const runningStage = await f.call('git-review:stage-all:v2', {
    sessionId: 'multi',
    targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
    repoPath: 'beta',
  });
  assert.equal(runningStage.ok, false);
  const runningDiscard = await f.callWriteSource('git-review:discard-all:v3', {
    sessionId: 'multi',
    targets: [{ path: 'beta.txt', oldPath: null, source: 'unstaged' }],
    repoPath: 'beta',
  });
  assert.equal(runningDiscard.ok, false);
  f.state.running = false;

  assert.deepEqual(f.snapshotAlpha(), alphaBefore);
  assert.equal(fs.readFileSync(path.join(f.beta, 'beta.txt'), 'utf8'), betaBefore);
});

test('Host git-review:repos omits repos whose git metadata lies outside authorized scope while listing normal repos and in-scope worktrees', async t => {
  const f = await createMultiRepoFixture(t);
  const outsideRepo = path.join(f.root, 'outside-repo');
  const inScopeWt = path.join(f.workspace, 'in-scope-wt');
  const foreignWt = path.join(f.workspace, 'foreign-wt');
  git(f.alpha, 'worktree', 'add', '-b', 'in-scope-wt-branch', inScopeWt);
  git(outsideRepo, 'worktree', 'add', '-b', 'foreign-wt-branch', foreignWt);

  const discovered = await f.ok('git-review:repos', { sessionId: 'multi' });
  assert.equal(discovered.eligible, true);
  const listedPaths = discovered.repos.map((r: { relativePath: string }) => r.relativePath);
  assert.ok(listedPaths.includes('alpha'));
  assert.ok(listedPaths.includes('beta'));
  assert.ok(listedPaths.includes('nested/gamma'));
  assert.ok(listedPaths.includes('in-scope-wt'));
  assert.ok(!listedPaths.includes('foreign-wt'));
});
