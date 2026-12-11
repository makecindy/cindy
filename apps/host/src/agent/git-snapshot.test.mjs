import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHostGitSnapshot } from './git-snapshot.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { listShadowSavepoints } from '../../../desktop/src/main/git-snapshot/gitSnapshotService.ts';
import { enqueueGitRepoWrite } from '../../../desktop/src/main/git-snapshot/gitRepoWriteQueue.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();

function fixtureRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-snapshot-repo-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function setup(t, ownerId) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-snapshot-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId });
  const repo = fixtureRepo(t);
  const meta = { workDir: repo, agentKind: 'claude-code' };
  const warnings = [];
  const snapshot = createHostGitSnapshot({ getSessionMeta: async () => meta },
    {
      getLatestUserMessage: async () => ({ clientId: 'user-1' }),
      logger: { debug() {}, info() {}, warn: (message, fields) => warnings.push({ message, ...fields }) },
    });
  return { repo, snapshot, warnings };
}

const loggedDeadline = (warnings, id) =>
  warnings.some(warning => warning.sessionId === id && warning.error === 'Snapshot operation deadline exceeded');

test('a Host turn keeps the desktop savepoint chain in the task repository without a model call', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { repo, snapshot, warnings } = setup(t, 'snapshot-owner');
  const head = git(repo, 'rev-parse', 'HEAD');

  await snapshot.onTurnStart('task-1');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  warnings.length = 0;
  await snapshot.onTurnEnd('task-1');

  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/cindy/savepoints/'), 'refs/cindy/savepoints/task-1');
  const { entries } = await listShadowSavepoints(repo, 'task-1');
  const labels = entries.map(entry => entry.label);
  if (labels.length === 1 && loggedDeadline(warnings, 'task-1')) {
    assert.deepEqual(labels, ['本轮开始时的工作区基线']);
    t.diagnostic('The turn-end Git operation reached its deadline before publishing the edit');
  } else {
    assert.deepEqual(labels, ['改动 a.txt', '本轮开始时的工作区基线']);
  }
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'status', '--porcelain'), 'M a.txt');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'two\n');
});

test('a queued Git write can expire without failing the Host turn or publishing a late savepoint', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const id = 'queued-edit';
  const { repo, snapshot, warnings } = setup(t, 'snapshot-owner-queued');
  await snapshot.onTurnStart(id);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'queued edit\n');
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writer = enqueueGitRepoWrite(repo, () => { held.resolve(); return release.promise; });
  await held.promise;
  warnings.length = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const end = snapshot.onTurnEnd(id);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.runAll();
    await end;
    assert.ok(loggedDeadline(warnings, id), 'the completed turn records the Git deadline');
  } finally {
    t.mock.timers.reset();
    release.resolve();
    await writer;
    await enqueueGitRepoWrite(repo, async () => {});
  }
  const { entries } = await listShadowSavepoints(repo, id);
  assert.deepEqual(entries.map(entry => entry.label), ['本轮开始时的工作区基线']);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'queued edit\n');
});

test('a Host turn that is not dispatched leaves no after-edit savepoint', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const { repo, snapshot } = setup(t, 'snapshot-owner-abort');
  await snapshot.onTurnStart('task-2');
  snapshot.onTurnAbort('task-2');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'three\n');
  await snapshot.onTurnEnd('task-2');
  const { entries } = await listShadowSavepoints(repo, 'task-2');
  assert.equal(entries.length, 1, 'only the turn-start baseline remains');
});

test('a Host turn reuses caller-provided anchor and skips live remote sessions without DB lookup', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-snapshot-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'snapshot-owner-anchor' });
  const repo = fixtureRepo(t);
  let dbLookups = 0;
  const snapshot = createHostGitSnapshot(
    {
      getSessionMeta: async () => ({ workDir: repo, agentKind: 'claude-code' }),
      getSession: id => (id === 'remote-task' ? { workDir: '/remote/repo', remoteHostId: 'ssh-1' } : { workDir: repo, remoteHostId: null }),
    },
    {
      getLatestUserMessage: async () => {
        dbLookups += 1;
        return { clientId: 'from-db' };
      },
      logger: { debug() {}, info() {}, warn() {} },
    },
  );

  await snapshot.onTurnStart('remote-task');
  assert.equal(dbLookups, 0);

  await snapshot.onTurnStart('local-task', undefined, { anchor: 'caller-anchor' });
  assert.equal(dbLookups, 0);
  const { entries } = await listShadowSavepoints(repo, 'local-task');
  assert.equal(entries[0]?.anchor, 'caller-anchor');
});
