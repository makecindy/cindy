import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { enqueueGitRepoWrite } from '../../../../desktop/src/main/git-snapshot/gitRepoWriteQueue.js';
import { readDiffs } from '../../../../desktop/src/main/git-review/diffReader.js';
import { resolveReviewScope } from '../../../../desktop/src/main/git-review/scopeResolver.js';
import { readStatus } from '../../../../desktop/src/main/git-review/statusReader.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostWriteAdmission } from '../profile-hold.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { bindGitReviewWriteSource, type GitReviewSourceWrite } from './gitReviewWriteSource.js';

const QUEUED_AT_CHECK = 4;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'receive.autogc=false',
    '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const escapeGitConfigValue = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
let gitSeedTemplate: { root: string; bare: string } | null = null;
after(() => {
  if (gitSeedTemplate) {
    fs.rmSync(gitSeedTemplate.root, { recursive: true, force: true });
    gitSeedTemplate = null;
  }
});

function ensureGitSeedTemplate() {
  if (gitSeedTemplate) return gitSeedTemplate;
  const seedRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-review-source-seed-')));
  const seedRepo = path.join(seedRoot, 'repo');
  const seedBare = path.join(seedRoot, 'remote.git');
  const seedOther = path.join(seedRoot, 'other.git');
  fs.mkdirSync(seedRepo, { recursive: true });
  git(seedRoot, 'init', '--bare', '-q', '-b', 'main', seedBare);
  git(seedRoot, 'init', '--bare', '-q', '-b', 'main', seedOther);
  git(seedRepo, 'init', '-q', '-b', 'main');
  for (const repository of [seedRepo, seedBare, seedOther]) {
    git(repository, 'config', 'gc.auto', '0');
    git(repository, 'config', 'maintenance.auto', 'false');
    git(repository, 'config', 'receive.autogc', 'false');
  }
  git(seedRepo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(seedRepo, 'guide.md'), '# Guide\none\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n');
  git(seedRepo, 'add', '-A');
  git(seedRepo, 'commit', '-qm', 'seed');
  git(seedRepo, 'remote', 'add', 'origin', seedBare);
  git(seedRepo, 'push', '-qu', 'origin', 'main');
  git(seedRepo, 'push', '-q', seedOther, 'main');
  gitSeedTemplate = { root: seedRoot, bare: seedBare };
  return gitSeedTemplate;
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const seed = ensureGitSeedTemplate();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-review-source-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(seed.root, root, { recursive: true, filter: () => true });
  const dir = (name: string) => { const at = path.join(root, name); fs.mkdirSync(at, { recursive: true }); return at; };
  const profile = dir('profile');
  configureUserDataDir(profile);
  configureAppDataDir(dir('app-data'));
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'remote.git');
  const other = path.join(root, 'other.git');
  const configPath = path.join(repo, '.git', 'config');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replaceAll(escapeGitConfigValue(seed.bare), escapeGitConfigValue(bare)),
  );

  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const openDb = (file: string) => {
    const db = new Database(path.join(profile, file));
    t.after(() => db.close());
    db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
    const insert = db.prepare('INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('task', 'idle', 'project', repo, repo, null);
    insert.run('ssh', 'idle', 'project', '/srv/remote-repo', '/srv/remote-repo', 'ssh-fixture');
    return createDbClientForHandle({ db, drizzle: drizzle(db) });
  };
  const client = openDb('owner-a.db');
  setCurrentDbClient(client, 'synthetic-a');
  t.after(() => clearCurrentDbClient(client));

  let hold: string | null = null;
  let holdGeneration = 0;
  const writeAdmission = createHostWriteAdmission(() => hold, () => false);
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (hold) throw new AdmissionError('WRITER_STILL_RUNNING'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;
  let running = false;
  let checks = 0;
  let observe: ((check: number) => void) | undefined;
  let managedWorktree: string | null = null;
  const source = bindGitReviewWriteSource(() => ({
    sessionControl: { profile: lease.profile, current: () => lease },
    heldReason: writeAdmission.reason,
    holdGeneration: () => holdGeneration,
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    isTurnRunning: () => { observe?.(++checks); return running; },
    getWorktree: () => ({ getForSession: async () => managedWorktree ? { path: managedWorktree } as never : null }),
  }));
  const replies: Array<() => boolean> = [];
  let callerAuthorized = true;
  let controller = new AbortController();
  const call = (channel: GitReviewSourceWrite, payload: object) => {
    controller = new AbortController();
    return source.handlers[channel]([payload], {
      caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: controller.signal,
      assertCallerAuthorized() { if (!callerAuthorized) throw Object.assign(new Error('[PERMISSION_DENIED] Caller revoked'), { code: 'PERMISSION_DENIED' }); },
      registerReplyCheck: check => { replies.push(check); },
    });
  };
  const blockQueue = () => {
    const release = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const held = enqueueGitRepoWrite(repo, () => release.promise);
    checks = 0;
    observe = check => { if (check === QUEUED_AT_CHECK) queued.resolve(); };
    return {
      queued: async () => {
        await queued.promise;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(checks, QUEUED_AT_CHECK);
      },
      async release() { observe = undefined; release.resolve(); await held; },
    };
  };
  const afterLanding = (landed: () => boolean, act: () => void) => {
    let done = false;
    observe = () => { if (!done && landed()) { done = true; act(); } };
    return () => { observe = undefined; return done; };
  };
  const observeChecks = (hook: (check: number) => void) => {
    checks = 0;
    observe = hook;
    return () => { observe = undefined; };
  };
  const bareRef = (at = bare) => fs.readFileSync(path.join(at, 'refs/heads/main'), 'utf8').trim();
  return {
    root, profile, repo, bare, other, call, replies, blockQueue, afterLanding, observeChecks, bareRef, openDb, client, lease,
    setRunning(value: boolean) { running = value; },
    moveSession(nextDir: string) {
      client.withMemberDatabase!(handle => handle.prepare("UPDATE sessions SET working_dir = ?, project_dir = ? WHERE id = 'task'").run(nextDir, nextDir));
    },
    setManagedWorktree(nextPath: string | null) { managedWorktree = nextPath; },
    revokeCaller() { callerAuthorized = false; },
    abortCall() { controller.abort(); },
    advanceHold() { hold = 'Desktop is using this profile'; holdGeneration++; hold = null; },
    setHold(value: string | null) { if (value) holdGeneration++; hold = value; },
    switchAccount() {
      const next = openDb('owner-b.db');
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-b' });
      setCurrentDbClient(next, 'synthetic-b');
      return () => {
        configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
        setCurrentDbClient(client, 'synthetic-a');
      };
    },
  };
}

const untracked = (name: string) => ({ sessionId: 'task', targets: [{ path: name, oldPath: null, source: 'unstaged' }] });

async function hunkPayload(repo: string) {
  const scope = await resolveReviewScope('task');
  assert.equal(fs.realpathSync.native(scope.repoRoot!), repo);
  const status = await readStatus(scope);
  const diff = (await readDiffs(status.scope, status, {})).unstaged.find(entry => entry.path === 'guide.md');
  assert.ok(diff?.hunks[0]);
  return { sessionId: 'task', diff, hunkIndex: diff.hunks[0].index };
}

test('authorized discards restore the real repository and push reaches only the captured destination', async t => {
  const f = await fixture(t);
  const guide = path.join(f.repo, 'guide.md');
  const scratch = path.join(f.repo, 'scratch.txt');
  fs.writeFileSync(scratch, 'scratch\n');
  await f.call('git-review:discard-file', untracked('scratch.txt'));
  assert.equal(fs.existsSync(scratch), false);
  fs.appendFileSync(guide, 'appended\n');
  fs.writeFileSync(guide, fs.readFileSync(guide, 'utf8').replace('one', 'ONE'));
  const hunk = await hunkPayload(f.repo);
  assert.equal(hunk.diff.hunks.length, 2);
  await f.call('git-review:discard-hunk', hunk);
  assert.equal(fs.readFileSync(guide, 'utf8').includes('ONE'), false);
  assert.equal(fs.readFileSync(guide, 'utf8').endsWith('appended\n'), true);
  fs.writeFileSync(scratch, 'again\n');
  await f.call('git-review:discard-all', { sessionId: 'task', targets: [
    { path: 'guide.md', oldPath: null, source: 'unstaged' }, { path: 'scratch.txt', oldPath: null, source: 'unstaged' }] });
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
  fs.appendFileSync(guide, 'shipped\n');
  git(f.repo, 'commit', '-qam', 'shipped');
  const other = f.bareRef(f.other);
  await f.call('git-review:push', { sessionId: 'task' });
  assert.equal(f.bareRef(), git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(f.bareRef(f.other), other);
  assert.equal(f.replies.every(check => check()), true);
});

test('a swapped or symlinked workspace receives zero deletes from a queued discard', async t => {
  for (const kind of ['swap', 'symlink'] as const) {
    const f = await fixture(t);
    fs.writeFileSync(path.join(f.repo, 'scratch.txt'), 'original\n');
    const moved = f.repo + '-' + kind;
    const queue = f.blockQueue();
    const write = f.call('git-review:discard-file', untracked('scratch.txt'));
    await queue.queued();
    fs.renameSync(f.repo, moved);
    if (kind === 'swap') fs.cpSync(moved, f.repo, { recursive: true });
    else {
      const clone = f.repo + '-clone';
      fs.cpSync(moved, clone, { recursive: true });
      fs.symlinkSync(clone, f.repo);
    }
    await queue.release();
    await assert.rejects(write, /changed/);
    assert.equal(fs.readFileSync(path.join(moved, 'scratch.txt'), 'utf8'), 'original\n', kind);
    assert.equal(fs.readFileSync(path.join(f.repo, 'scratch.txt'), 'utf8'), 'original\n', kind);
  }
});

test('a successor file in a replaced parent survives a discard at its final dispatch check', async t => {
  const f = await fixture(t);
  const parent = path.join(f.repo, 'nested');
  const file = path.join(parent, 'pending.md');
  fs.mkdirSync(parent);
  fs.writeFileSync(file, 'calibration');
  let unlinkedAt = 0;
  const calibrated = f.observeChecks(check => { if (!unlinkedAt && !fs.existsSync(file)) unlinkedAt = check; });
  await f.call('git-review:discard-file', untracked('nested/pending.md'));
  calibrated();
  assert.ok(unlinkedAt > 1);
  fs.writeFileSync(file, 'original');
  let replaced = false;
  const finish = f.observeChecks(check => {
    if (check !== unlinkedAt - 1) return;
    replaced = true;
    fs.renameSync(parent, parent + '-original');
    fs.mkdirSync(parent);
    fs.writeFileSync(file, 'successor');
  });
  const result = await f.call('git-review:discard-file', untracked('nested/pending.md')).catch(error => error);
  finish();
  assert.equal(replaced, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'successor');
  assert.equal(fs.readFileSync(path.join(parent + '-original', 'pending.md'), 'utf8'), 'original');
  if (!(result instanceof Error)) assert.deepEqual((result as { operation: { succeeded: string[] } }).operation.succeeded, []);
});

test('a HEAD switch or stale hunk while queued leaves the worktree unchanged', async t => {
  for (const kind of ['head', 'hunk'] as const) {
    const f = await fixture(t);
    const guide = path.join(f.repo, 'guide.md');
    fs.writeFileSync(guide, fs.readFileSync(guide, 'utf8').replace('one', 'ONE'));
    const payload = await hunkPayload(f.repo);
    const queue = f.blockQueue();
    const write = f.call('git-review:discard-hunk', payload);
    await queue.queued();
    if (kind === 'head') git(f.repo, 'symbolic-ref', 'HEAD', 'refs/heads/replacement');
    else fs.writeFileSync(guide, fs.readFileSync(guide, 'utf8').replace('ONE', 'UNO'));
    const expected = fs.readFileSync(guide, 'utf8');
    await queue.release();
    await assert.rejects(write);
    assert.equal(fs.readFileSync(guide, 'utf8'), expected, kind);
  }
});

test('a replaced remote URL or upstream refspec while queued pushes nothing', async t => {
  for (const kind of ['url', 'refspec'] as const) {
    const f = await fixture(t);
    fs.appendFileSync(path.join(f.repo, 'guide.md'), kind + '\n');
    git(f.repo, 'commit', '-qam', kind);
    const [origin, other] = [f.bareRef(), f.bareRef(f.other)];
    const queue = f.blockQueue();
    const write = f.call('git-review:push', { sessionId: 'task' });
    await queue.queued();
    if (kind === 'url') git(f.repo, 'remote', 'set-url', 'origin', f.other);
    else git(f.repo, 'config', 'branch.main.merge', 'refs/heads/elsewhere');
    await queue.release();
    await assert.rejects(write);
    assert.deepEqual([f.bareRef(), f.bareRef(f.other)], [origin, other], kind);
    assert.equal(fs.existsSync(path.join(f.bare, 'refs/heads/elsewhere')), false);
  }
});

test('a revoked lease, held profile or advanced hold before the write causes zero writes', async t => {
  for (const kind of ['revoke', 'held', 'advance'] as const) {
    const f = await fixture(t);
    const scratch = path.join(f.repo, 'scratch.txt');
    fs.writeFileSync(scratch, 'keep\n');
    const queue = f.blockQueue();
    const write = f.call('git-review:discard-file', untracked('scratch.txt'));
    await queue.queued();
    if (kind === 'revoke') f.lease.release();
    if (kind === 'held') f.setHold('Desktop is using this profile');
    if (kind === 'advance') f.advanceHold();
    await queue.release();
    await assert.rejects(write);
    assert.equal(fs.readFileSync(scratch, 'utf8'), 'keep\n', kind);
  }
});

test('after a discard or push lands a hold-only advance still delivers while account or lease loss refuses', async t => {
  for (const channel of ['git-review:discard-file', 'git-review:push'] as const) {
    for (const kind of ['advance', 'account', 'revoke'] as const) {
      const f = await fixture(t);
      const scratch = path.join(f.repo, 'scratch.txt');
      let payload: object = untracked('scratch.txt');
      let landed = () => !fs.existsSync(scratch);
      if (channel === 'git-review:push') {
        fs.appendFileSync(path.join(f.repo, 'guide.md'), kind + '\n');
        git(f.repo, 'commit', '-qam', kind);
        const head = git(f.repo, 'rev-parse', 'HEAD');
        payload = { sessionId: 'task' };
        landed = () => f.bareRef() === head;
      } else fs.writeFileSync(scratch, 'landing\n');
      let restore = () => {};
      const finish = f.afterLanding(landed, () => {
        if (kind === 'advance') f.advanceHold();
        if (kind === 'account') restore = f.switchAccount();
        if (kind === 'revoke') f.lease.release();
      });
      const result = f.call(channel, payload);
      if (kind === 'advance') await result;
      else await assert.rejects(result, kind === 'account' ? /OWNER_CHANGED|changed/ : /HANDOVER_UNVERIFIED|changed/);
      assert.equal(finish(), true, channel + ' ' + kind);
      assert.equal(landed(), true);
      assert.equal(f.replies.at(-1)!(), kind === 'advance', channel + ' ' + kind);
      restore();
    }
  }
});

test('SSH workspaces and running sessions stay read-only', async t => {
  const f = await fixture(t);
  const scratch = path.join(f.repo, 'scratch.txt');
  fs.writeFileSync(scratch, 'keep\n');
  for (const channel of ['git-review:discard-all', 'git-review:discard-file', 'git-review:discard-hunk', 'git-review:push'] as const)
    await assert.rejects(f.call(channel, { ...untracked('scratch.txt'), sessionId: 'ssh' }), /view-only/);
  f.setRunning(true);
  await assert.rejects(f.call('git-review:discard-file', untracked('scratch.txt')), /SESSION_RUNNING/);
  assert.equal(fs.readFileSync(scratch, 'utf8'), 'keep\n');
});

test('a revoked caller or aborted request while queued causes zero writes and fails reply checks', async t => {
  for (const channel of ['git-review:discard-file', 'git-review:push'] as const) {
    for (const kind of ['caller', 'abort'] as const) {
      const f = await fixture(t);
      const scratch = path.join(f.repo, 'scratch.txt');
      let payload: object = untracked('scratch.txt');
      const originBefore = f.bareRef();
      if (channel === 'git-review:push') {
        fs.appendFileSync(path.join(f.repo, 'guide.md'), kind + '\n');
        git(f.repo, 'commit', '-qam', kind);
        payload = { sessionId: 'task' };
      } else fs.writeFileSync(scratch, 'keep\n');
      const queue = f.blockQueue();
      const write = f.call(channel, payload);
      await queue.queued();
      if (kind === 'caller') f.revokeCaller();
      else f.abortCall();
      await queue.release();
      await assert.rejects(write, kind === 'caller' ? /PERMISSION_DENIED/ : /AbortError|aborted/i);
      if (channel === 'git-review:push') assert.equal(f.bareRef(), originBefore, kind);
      else assert.equal(fs.readFileSync(scratch, 'utf8'), 'keep\n', kind);
      assert.equal(f.replies.at(-1)!(), false, channel + ' ' + kind);
    }
  }
});

test('after a discard or push lands caller revocation or abort refuses delivery', async t => {
  for (const channel of ['git-review:discard-file', 'git-review:push'] as const) {
    for (const kind of ['caller', 'abort'] as const) {
      const f = await fixture(t);
      const scratch = path.join(f.repo, 'scratch.txt');
      let payload: object = untracked('scratch.txt');
      let landed = () => !fs.existsSync(scratch);
      if (channel === 'git-review:push') {
        fs.appendFileSync(path.join(f.repo, 'guide.md'), kind + '-after\n');
        git(f.repo, 'commit', '-qam', kind + '-after');
        const head = git(f.repo, 'rev-parse', 'HEAD');
        payload = { sessionId: 'task' };
        landed = () => f.bareRef() === head;
      } else fs.writeFileSync(scratch, 'landing\n');
      const finish = f.afterLanding(landed, () => {
        if (kind === 'caller') f.revokeCaller();
        else f.abortCall();
      });
      await assert.rejects(f.call(channel, payload), kind === 'caller' ? /PERMISSION_DENIED/ : /AbortError|aborted/i);
      assert.equal(finish(), true, channel + ' ' + kind);
      assert.equal(landed(), true, channel + ' ' + kind);
      assert.equal(f.replies.at(-1)!(), false, channel + ' ' + kind);
    }
  }
});

test('moving an idle session to another workspace or worktree while queued causes zero writes', async t => {
  for (const channel of ['git-review:discard-file', 'git-review:push'] as const) {
    for (const kind of ['working-dir', 'worktree'] as const) {
      const f = await fixture(t);
      const otherProject = path.join(f.root, 'other-project-' + kind);
      fs.mkdirSync(otherProject, { recursive: true });
      const scratch = path.join(f.repo, 'scratch.txt');
      let payload: object = untracked('scratch.txt');
      const originBefore = f.bareRef();
      if (channel === 'git-review:push') {
        fs.appendFileSync(path.join(f.repo, 'guide.md'), kind + '\n');
        git(f.repo, 'commit', '-qam', kind);
        payload = { sessionId: 'task' };
      } else fs.writeFileSync(scratch, 'keep\n');
      const queue = f.blockQueue();
      const write = f.call(channel, payload);
      await queue.queued();
      if (kind === 'working-dir') f.moveSession(otherProject);
      else f.setManagedWorktree(otherProject);
      await queue.release();
      await assert.rejects(write, /changed/);
      if (channel === 'git-review:push') assert.equal(f.bareRef(), originBefore, kind);
      else assert.equal(fs.readFileSync(scratch, 'utf8'), 'keep\n', kind);
    }
  }
});

test('moving an idle session at the final discard dispatch boundary leaves the former repo untouched', async t => {
  const f = await fixture(t);
  const otherProject = path.join(f.root, 'moved-project');
  fs.mkdirSync(otherProject, { recursive: true });
  const scratch = path.join(f.repo, 'pending-move.md');
  fs.writeFileSync(scratch, 'calibration');
  let unlinkedAt = 0;
  const calibrated = f.observeChecks(check => { if (!unlinkedAt && !fs.existsSync(scratch)) unlinkedAt = check; });
  await f.call('git-review:discard-file', untracked('pending-move.md'));
  calibrated();
  assert.ok(unlinkedAt > 1);
  fs.writeFileSync(scratch, 'keep-in-old-repo');
  let moved = false;
  const finish = f.observeChecks(check => {
    if (check !== unlinkedAt - 1) return;
    moved = true;
    f.moveSession(otherProject);
  });
  await assert.rejects(f.call('git-review:discard-file', untracked('pending-move.md')), /changed/);
  finish();
  assert.equal(moved, true);
  assert.equal(fs.readFileSync(scratch, 'utf8'), 'keep-in-old-repo');
});
