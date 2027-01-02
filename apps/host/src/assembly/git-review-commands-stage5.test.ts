import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { createReadOnlyReviewBackend } from '../agent/git-review-backend.js';
import type { GitReadAdmission } from '../agent/git-read-admission.js';
import type { GitReviewSshPool } from '../agent/git-review-ssh.js';
import { sharedTaskGuestPeer, GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { enqueueGitRepoWrite } from '../../../desktop/src/main/git-snapshot/gitRepoWriteQueue.js';
import { withGitExecutionBackend } from '../../../desktop/src/main/git-review/gitRunner.js';
import { readStatus } from '../../../desktop/src/main/git-review/statusReader.js';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.js';
import { discardTargetFromDiff } from '../../../desktop/src/shared/gitReviewDiscardSnapshot.js';
import type { FileDiff, ReviewScope } from '../../../desktop/src/main/git-review/types.js';
import {
  assembleDeviceGitReviewReads,
  assembleGitReviewWrites,
  type GitReviewWriter,
} from './git-review-commands-stage5.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'receive.autogc=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function stored(root: string) {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true })
      .map(String)
      .sort()
      .map((name) => {
        const file = path.join(root, name);
        const stat = fs.statSync(file, { bigint: true });
        const hash = stat.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
        return [name, [stat.ino, stat.mtimeNs, hash]];
      }),
  );
}

const escapeGitConfigValue = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
const gitSeedTemplates = new Map<boolean, { root: string; bare: string; oid: string }>();
after(() => {
  for (const seed of gitSeedTemplates.values()) {
    fs.rmSync(seed.root, { recursive: true, force: true });
  }
  gitSeedTemplates.clear();
});

async function ensureGitSeedTemplate(reflog: boolean) {
  const existing = gitSeedTemplates.get(reflog);
  if (existing) return existing;
  const seedRoot = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-review-writer-seed-')));
  const seedRepo = path.join(seedRoot, 'repo');
  const seedBare = path.join(seedRoot, 'remote.git');
  git(seedRoot, 'init', '-q', '-b', 'main', seedRepo);
  git(seedRoot, 'init', '--bare', '-q', '-b', 'main', seedBare);
  for (const repository of [seedRepo, seedBare]) {
    git(repository, 'config', 'gc.auto', '0');
    git(repository, 'config', 'maintenance.auto', 'false');
    git(repository, 'config', 'receive.autogc', 'false');
  }
  if (!reflog) git(seedRepo, 'config', 'core.logAllRefUpdates', 'false');
  git(seedRepo, 'config', 'core.autocrlf', 'false');
  git(seedRepo, 'config', 'user.email', 'fixture@example.invalid');
  git(seedRepo, 'config', 'user.name', 'fixture');
  git(seedRepo, 'config', 'commit.gpgsign', 'false');
  await fs.promises.writeFile(path.join(seedRepo, 'guide.md'), '# Guide\none\ntwo\n');
  await fs.promises.writeFile(
    path.join(seedRepo, 'logo.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  git(seedRepo, 'add', '.');
  git(seedRepo, 'commit', '-qm', 'seed');
  git(seedRepo, 'remote', 'add', 'origin', seedBare);
  git(seedRepo, 'push', '-qu', 'origin', 'main');
  const oid = git(seedRepo, 'rev-parse', 'HEAD');
  const created = { root: seedRoot, bare: seedBare, oid };
  gitSeedTemplates.set(reflog, created);
  return created;
}

async function fixture(t: TestContext, reflog = true) {
  const seed = await ensureGitSeedTemplate(reflog);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-review-writer-')));
  let connection: Database.Database | undefined;
  let currentDb: ReturnType<typeof createDbClientForHandle> | undefined;
  t.after(() => {
    if (currentDb) clearCurrentDbClient(currentDb);
    if (connection?.open) connection.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.cpSync(seed.root, root, { recursive: true, filter: () => true });
  const repo = path.join(root, 'repo'),
    bare = path.join(root, 'remote.git'),
    profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  configureUserDataDir(profile);
  const configPath = path.join(repo, '.git', 'config');
  fs.writeFileSync(
    configPath,
    fs.readFileSync(configPath, 'utf8').replaceAll(escapeGitConfigValue(seed.bare), escapeGitConfigValue(bare)),
  );
  const file = path.join(repo, 'guide.md');
  const oid = seed.oid;
  const sqlite = path.join(profile, 'session.sqlite');
  const init = new Database(sqlite);
  connection = init;
  init.exec(
    'CREATE TABLE sessions (' +
      Object.values(getTableColumns(sessions))
        .map((c) => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''))
        .join(',') +
      ')',
  );
  const insert = init.prepare(
    'INSERT INTO sessions(id,status,workspace_kind,working_dir,project_dir,remote_host_id,source) VALUES(?,?,?,?,?,?,?)',
  );
  insert.run('task', 'idle', 'project', repo, repo, null, 'desktop');
  insert.run('ssh', 'idle', 'project', '/srv/ssh', '/srv/ssh', 'ssh-fixture', 'desktop');
  init.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, hidden_at INTEGER)');
  init.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT)');
  init.exec('CREATE TABLE messages (session_id TEXT, role TEXT, rewind_at INTEGER, client_id TEXT)');
  init.exec("INSERT INTO messages VALUES ('task', 'user', NULL, 'anchor')");
  init.close();
  const handle = new Database(sqlite, { readonly: true });
  connection = handle;
  const db = createDbClientForHandle({ db: handle, drizzle: drizzle(handle) });
  currentDb = db;
  setCurrentDbClient(db, 'owner');
  const scope: ReviewScope = {
    sessionId: 'task',
    workingDir: repo,
    workdir: repo,
    worktreePath: null,
    repoRoot: repo,
    branch: 'main',
    headOid: oid,
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: 'origin/main', stale: false },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
  let denied = '';
  let valid = true;
  const writer: GitReviewWriter = {
    owner: 'owner',
    generation: 1,
    scope,
    gitDir: path.join(repo, '.git'),
    commonDir: path.join(repo, '.git'),
    running: false,
    lease: {
      assertCurrent(command) {
        if (command && denied === command) valid = false;
        if (!valid) throw new Error('[PRECONDITION_FAILED] lease retired');
      },
    },
    destination: { remote: 'origin', ref: 'refs/heads/main', fetchUrl: bare, pushUrl: bare },
  };
  const writes = assembleGitReviewWrites((id) => (id === 'task' ? writer : null));
  const snapshot = () => [
    fs.readFileSync(file, 'utf8'),
    fs.readFileSync(path.join(repo, '.git/index')).toString('hex'),
    git(repo, 'rev-parse', 'HEAD'),
    git(bare, 'rev-parse', 'main'),
  ];
  return {
    root,
    repo,
    bare,
    file,
    profile,
    db,
    writer,
    writes,
    oid,
    snapshot,
    deny(command: string) {
      denied = command;
      valid = true;
    },
  };
}

test('each queued writer retains the original database, session, branch and physical repository', async (t) => {
  const f = await fixture(t);
  await fs.promises.appendFile(f.file, 'pending\n');
  const targets = [{ path: 'guide.md', oldPath: null, source: 'unstaged' as const }];
  for (const kind of ['owner', 'running', 'ref', 'replace', 'revoke', 'drain']) {
    const release = Promise.withResolvers<void>(),
      queued = Promise.withResolvers<void>();
    const hold = enqueueGitRepoWrite(f.repo, () => release.promise);
    let checks = 0;
    let retired = false;
    f.writer.lease = {
      assertCurrent() {
        if (retired) throw new Error('[PRECONDITION_FAILED] retired while queued');
        if (++checks === 3) queued.resolve();
      },
    };
    const before = f.snapshot();
    const write = f.writes.write('git-review:stage-file', { sessionId: 'task', targets });
    await queued.promise;
    let restore = () => {};
    let drained: Promise<void> | undefined;
    if (kind === 'owner') {
      setCurrentDbClient(f.db, 'replacement');
      restore = () => setCurrentDbClient(f.db, 'owner');
    }
    if (kind === 'running') {
      f.writer.running = true;
      restore = () => {
        f.writer.running = false;
      };
    }
    if (kind === 'ref') {
      git(f.repo, 'symbolic-ref', 'HEAD', 'refs/heads/replacement');
      restore = () => {
        git(f.repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      };
    }
    if (kind === 'replace') {
      fs.renameSync(f.repo, f.repo + '-old');
      fs.cpSync(f.repo + '-old', f.repo, { recursive: true });
      restore = () => {
        fs.rmSync(f.repo + '-old', { recursive: true });
      };
    }
    if (kind === 'revoke') retired = true;
    if (kind === 'drain') drained = f.writes.drain();
    release.resolve();
    await hold;
    await assert.rejects(write);
    await drained;
    restore();
    assert.deepEqual(f.snapshot(), before, kind);
  }
});

test('local index, file, HEAD and bare remote change only on authorized dispatch', async (t) => {
  const f = await fixture(t);
  const targets = [{ path: 'guide.md', oldPath: null, source: 'unstaged' as const }];
  await fs.promises.appendFile(f.file, 'pending\n');
  const index = () => git(f.repo, 'ls-files', '--stage');
  const before = index();
  f.deny('add');
  await assert.rejects(f.writes.write('git-review:stage-file', { sessionId: 'task', targets }));
  assert.equal(index(), before);
  f.deny('');
  await f.writes.write('git-review:stage-file', { sessionId: 'task', targets });
  assert.notEqual(index(), before);
  f.deny('commit');
  await assert.rejects(f.writes.write('git-review:commit', { sessionId: 'task', message: 'authorized commit' }));
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.oid);
  f.deny('');
  await f.writes.write('git-review:commit', { sessionId: 'task', message: 'authorized commit' });
  const next = git(f.repo, 'rev-parse', 'HEAD');
  assert.notEqual(next, f.oid);
  f.deny('push');
  await assert.rejects(f.writes.write('git-review:push', { sessionId: 'task' }));
  assert.equal(git(f.bare, 'rev-parse', 'main'), f.oid);
  f.deny('');
  await f.writes.write('git-review:push', { sessionId: 'task' });
  assert.equal(git(f.bare, 'rev-parse', 'main'), next);
  const untracked = path.join(f.repo, 'pending.txt');
  await fs.promises.writeFile(untracked, 'keep');
  f.deny('discard-untracked');
  await assert.rejects(
    f.writes.write('git-review:discard-file', {
      sessionId: 'task',
      targets: [{ ...targets[0]!, path: 'pending.txt' }],
    }),
  );
  assert.equal(await fs.promises.readFile(untracked, 'utf8'), 'keep');
  f.deny('');
  await f.writes.write('git-review:discard-file', {
    sessionId: 'task',
    targets: [{ ...targets[0]!, path: 'pending.txt' }],
  });
  assert.equal(fs.existsSync(untracked), false);
});

test('a commit returns while a hook background process still holds the git pipes', async (t) => {
  const f = await fixture(t);
  const release = path.join(f.repo, '.git', 'hook-release');
  const finished = path.join(f.repo, '.git', 'hook-finished');
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'post-commit'), `#!/bin/sh
(i=0; while [ ! -f .git/hook-release ] && [ $i -lt 80 ]; do sleep 0.1; i=$((i+1)); done
echo background; touch .git/hook-finished) &
`, { mode: 0o755 });
  fs.writeFileSync(path.join(f.repo, 'guide.md'), '# Guide\nbackground\n');
  git(f.repo, 'add', 'guide.md');
  await f.writes.write('git-review:commit', { sessionId: 'task', message: 'background hook' });
  const returnedFirst = !fs.existsSync(finished);
  fs.writeFileSync(release, '');
  // real-wait: the hook's background shell touches hook-finished only after the release file appears; poll that real file.
  while (!fs.existsSync(finished)) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(returnedFirst, true);
  assert.equal(git(f.repo, 'log', '-1', '--format=%s'), 'background hook');
});

test('file, batch and hunk writes share the same target semantics as the desktop panel', async (t) => {
  const f = await fixture(t);
  const paths = ['guide.md', 'second.md'];
  const targets = (source: 'staged' | 'unstaged') => paths.map((path) => ({ path, oldPath: null, source }));
  const write = (name: string, input: object) => f.writes.write('git-review:' + name, { sessionId: 'task', ...input });
  const other = path.join(f.repo, paths[1]!);
  await fs.promises.writeFile(other, 'new file\n');
  await fs.promises.appendFile(f.file, 'edited\n');
  const staged = () => git(f.repo, 'diff', '--cached', '--name-only');
  await write('stage-file', { targets: targets('unstaged') });
  assert.equal(staged(), 'guide.md');
  await write('unstage-file', { targets: targets('staged') });
  assert.equal(staged(), '');
  await write('stage-all', { targets: targets('unstaged') });
  assert.equal(staged(), paths.join('\n'));
  await write('unstage-all', { targets: targets('staged') });
  assert.equal(staged(), '');
  for (const action of ['stage', 'unstage', 'discard'] as const) {
    const status = await readStatus(f.writer.scope);
    const source = action === 'unstage' ? 'staged' : 'unstaged';
    const diff = (await readDiffs(status.scope, status, {}))[source].find((entry) => entry.path === 'guide.md');
    assert.ok(diff?.hunks[0]);
    await write(action + '-hunk', { diff, hunkIndex: diff.hunks[0].index });
    assert.equal(staged(), action === 'stage' ? 'guide.md' : '');
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), '# Guide\none\ntwo\n');
  await fs.promises.appendFile(f.file, 'edited again\n');
  await write('discard-all', { targets: targets('unstaged') });
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
});

async function conflictingHistory(t: TestContext, reflog = true) {
  const f = await fixture(t, reflog);
  if (!reflog) assert.equal(fs.existsSync(path.join(f.repo, '.git/logs/HEAD')), false);
  git(f.repo, 'switch', '-qc', 'upstream-change');
  fs.appendFileSync(f.file, 'upstream\n');
  git(f.repo, 'commit', '-qam', 'upstream');
  git(f.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const upstream = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'switch', '-q', 'main');
  fs.appendFileSync(f.file, 'temporary local change\n');
  git(f.repo, 'commit', '-qam', 'intermediate conflict');
  fs.writeFileSync(f.file, git(f.repo, 'show', f.oid + ':guide.md') + '\n');
  git(f.repo, 'commit', '-qam', 'restore guide');
  const before = git(f.repo, 'rev-parse', 'HEAD');
  return { f, before, upstream };
}

for (const [backend, reflog] of [['merge', true], ['merge', false], ['apply', true]] as const) test('an intermediate rebase conflict restores the original branch with ' + backend + ' and reflog ' + reflog, async t => {
  const { f, before, upstream } = await conflictingHistory(t, reflog);
  git(f.repo, 'config', 'rebase.backend', backend);
  const result = await f.writes.write('git-review:push', { sessionId: 'task', syncBeforePush: true });
  assert.equal('kind' in result && result.kind, 'needs-force');
  assert.equal(git(f.repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before);
  assert.equal(git(f.bare, 'rev-parse', 'main'), upstream);
  const state = path.join(f.writer.gitDir, 'rebase-' + backend);
  assert.equal(fs.existsSync(state), false);
  let retired = false;
  f.writer.lease = { assertCurrent(command) {
    if (command === 'rebase' && fs.existsSync(state)) retired = true;
    if (retired) throw new Error('[PRECONDITION_FAILED] rebase lease retired');
  } };
  await assert.rejects(f.writes.write('git-review:push', { sessionId: 'task', syncBeforePush: true }));
  assert.equal(retired, true);
  assert.equal(fs.existsSync(state), true);
  git(f.repo, 'rebase', '--abort');
});

test('a quiet apply conflict restores the original branch and OID', async t => {
  const { f, before, upstream } = await conflictingHistory(t);
  git(f.repo, 'config', 'rebase.backend', 'apply');
  git(f.repo, 'config', 'merge.verbosity', '0');
  const result = await f.writes.write('git-review:push', { sessionId: 'task', syncBeforePush: true });
  assert.equal('kind' in result && result.kind, 'needs-force');
  assert.equal(git(f.repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before);
  assert.equal(git(f.bare, 'rev-parse', 'main'), upstream);
  assert.equal(git(f.repo, 'ls-files', '--unmerged'), '');
  assert.equal(fs.existsSync(path.join(f.writer.gitDir, 'rebase-apply')), false);
});

for (const [backend, reflog] of [['merge', true], ['apply', true], ['merge', false], ['apply', false]] as const) test('a signing failure during ' + backend + ' rebase restores the original branch with reflog ' + reflog, async t => {
  const f = await fixture(t, reflog);
  git(f.repo, 'switch', '-qc', 'upstream-change');
  fs.writeFileSync(path.join(f.repo, 'upstream.txt'), 'upstream only\n');
  git(f.repo, 'add', 'upstream.txt');
  git(f.repo, 'commit', '-qm', 'upstream');
  git(f.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const upstream = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'switch', '-q', 'main');
  fs.appendFileSync(f.file, 'local change\n');
  git(f.repo, 'commit', '-qam', 'local');
  const before = f.snapshot();
  git(f.repo, 'config', 'rebase.backend', backend);
  git(f.repo, 'config', 'core.logAllRefUpdates', String(reflog));
  git(f.repo, 'config', 'gpg.format', 'openpgp');
  git(f.repo, 'config', 'gpg.openpgp.program', path.join(f.root, 'missing-signer'));
  git(f.repo, 'config', 'commit.gpgsign', 'true');

  const result = await f.writes.write('git-review:push', { sessionId: 'task', syncBeforePush: true });
  assert.equal('kind' in result && result.kind, 'needs-force');
  assert.equal(git(f.repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before[2]);
  assert.equal(git(f.bare, 'rev-parse', 'main'), upstream);
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(f.file, 'utf8'), before[0]);
  assert.equal(fs.existsSync(path.join(f.writer.gitDir, 'rebase-' + backend)), false);
});

for (const backend of ['merge', 'apply']) test('preserves an external ' + backend + ' rebase racing Host dispatch', async t => {
  const { f } = await conflictingHistory(t);
  git(f.repo, 'config', 'rebase.backend', backend);
  const trace = path.join(f.root, 'git-events');
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => { if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = oldTrace; });
  const dir = path.join(f.writer.gitDir, 'rebase-' + backend);
  let checks = 0;
  let state: ReturnType<typeof stored> | undefined;
  let snapshot: ReturnType<typeof f.snapshot> | undefined;
  f.writer.lease = { assertCurrent(command) {
    if (command !== 'rebase' || ++checks !== 2) return;
    assert.throws(() => git(f.repo, 'rebase', 'refs/remotes/origin/main'));
    assert.ok(git(f.repo, 'ls-files', '--unmerged'));
    state = stored(dir);
    snapshot = f.snapshot();
  } };
  const result = await f.writes.write('git-review:push', { sessionId: 'task', syncBeforePush: true }).catch((error: unknown) => error);
  assert.ok(result instanceof Error || (result && typeof result === 'object' && 'kind' in result && result.kind === 'needs-force'));
  assert.ok(snapshot && state);
  const calls = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'start').map(event => event.argv as string[]);
  assert.ok(calls.some(args => args.includes('rebase') && args.includes('--no-autostash')));
  assert.equal(calls.filter(args => args.includes('rebase') && args.includes('--abort')).length, 0);
  assert.deepEqual(f.snapshot(), snapshot);
  assert.deepEqual(stored(dir), state);
});

test('an inherited alternate index does not redirect an authorized stage', async t => {
  const f = await fixture(t);
  const alternate = path.join(f.root, 'fixture.index');
  fs.copyFileSync(path.join(f.repo, '.git/index'), alternate);
  const before = fs.readFileSync(alternate);
  fs.appendFileSync(f.file, 'stage this change\n');
  const oldIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = alternate;
  try {
    await f.writes.write('git-review:stage-file', {
      sessionId: 'task', targets: [{ path: 'guide.md', oldPath: null, source: 'unstaged' }],
    });
  } finally {
    if (oldIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = oldIndex;
  }
  assert.deepEqual(fs.readFileSync(alternate), before);
  assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), 'guide.md');
});

test('only the requested branch reaches the bare remote on regular and leased pushes', async t => {
  const f = await fixture(t);
  git(f.repo, 'config', 'push.followTags', 'true');
  for (const kind of ['regular', 'leased']) {
    const old = git(f.bare, 'rev-parse', 'main');
    fs.appendFileSync(f.file, kind + '\n');
    git(f.repo, 'commit', '-qam', kind);
    git(f.repo, 'tag', '-a', kind, '-m', kind);
    await f.writes.write('git-review:push', { sessionId: 'task',
      ...(kind === 'leased' ? { confirmForce: { remoteRef: 'refs/heads/main', expectedOid: old } } : {}) });
    assert.equal(git(f.bare, 'rev-parse', 'main'), git(f.repo, 'rev-parse', 'HEAD'));
    assert.equal(git(f.bare, 'tag', '--list'), '');
  }
});

test('discard refuses a directory that takes the place of an untracked file', async t => {
  const f = await fixture(t);
  const target = path.join(f.repo, 'pending.md');
  fs.writeFileSync(target, 'original file');
  f.writer.lease = { assertCurrent(command) {
    if (command !== 'discard-untracked') return;
    fs.renameSync(target, target + '.saved');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep'), 'preserved');
  } };
  const result = await f.writes.write('git-review:discard-file', { sessionId: 'task',
    targets: [{ path: 'pending.md', oldPath: null, source: 'unstaged' }] });
  assert.equal(fs.readFileSync(path.join(target, 'keep'), 'utf8'), 'preserved');
  assert.ok('operation' in result && 'failed' in result.operation);
  assert.deepEqual(result.operation.succeeded, []);
  assert.deepEqual(result.operation.failed.map(entry => entry.path), ['pending.md']);
});

test('replacing the approved discard parent preserves the new directory entry', async t => {
  const f = await fixture(t);
  const parent = path.join(f.repo, 'nested');
  const file = path.join(parent, 'pending.md');
  fs.mkdirSync(parent);
  fs.writeFileSync(file, 'original');
  let replaced = false;
  f.writer.lease = { assertCurrent(command) {
    if (command !== 'discard-untracked' || replaced) return;
    replaced = true;
    try { fs.renameSync(parent, parent + '-original'); }
    catch (error) {
      if (process.platform === 'win32' && ['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw new Error('[PRECONDITION_FAILED] pinned parent resisted replacement');
      throw error;
    }
    fs.mkdirSync(parent);
    fs.writeFileSync(file, 'replacement');
  } };
  await f.writes.write('git-review:discard-file', { sessionId: 'task',
    targets: [{ path: 'nested/pending.md', oldPath: null, source: 'unstaged' }] }).catch(() => undefined);
  assert.equal(replaced, true);
  assert.equal(fs.readFileSync(file, 'utf8'), fs.existsSync(parent + '-original') ? 'replacement' : 'original');
});

test(
  'a lost push receipt is resolved against the original bare ref after one push',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t);
    await fs.promises.appendFile(f.file, 'ready\n');
    git(f.repo, 'commit', '-qam', 'ready');
    const oid = git(f.repo, 'rev-parse', 'HEAD');
    const bin = path.join(f.root, 'bin');
    await fs.promises.mkdir(bin);
    const trace = path.join(f.root, 'dispatches');
    const actualGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const script = [
      '#!/bin/sh',
      'case "$1" in',
      'push) echo push >> ' + quote(trace),
      quote(actualGit) + ' "$@" || exit $?',
      'kill -TERM $$;;',
      'ls-remote) echo ls-remote >> ' + quote(trace) + ';;',
      'esac',
      'exec ' + quote(actualGit) + ' "$@"',
    ].join('\n');
    await fs.promises.writeFile(path.join(bin, 'git'), script, { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + previousPath;
    try {
      await f.writes.write('git-review:push', { sessionId: 'task' });
      assert.equal(git(f.bare, 'rev-parse', 'main'), oid);
      assert.equal(fs.readFileSync(trace, 'utf8'), 'push\nls-remote\n');
    } finally {
      process.env.PATH = previousPath;
    }
  },
);

function deviceReviewFixture(getForSession: () => Promise<null> = async () => null, getSshPool?: () => GitReviewSshPool) {
  const peer = 'fixture-device';
  const guest = sharedTaskGuestPeer('share', 'member', 'guest-device');
  const state = { owner: 'owner', connection: {}, epoch: '1', enabled: true, paired: true,
    deviceGeneration: 0, remoteGeneration: 0, shareCurrent: true, fileRead: true };
  const read = assembleDeviceGitReviewReads({
    getWorktree: () => ({ getForSession }), getSshPool,
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => stamp.dataOwnerId === state.owner && stamp.ownerGeneration === 1,
  }, {
    dispatch: {
      captureInboundController(id) {
        const link = state.connection;
        return () => (id === peer || id === guest) && state.connection === link;
      },
      remoteInvokeEpoch: () => state.epoch,
    },
    access: {
      isControllerAccessAllowed: () => true,
      deviceAccessGeneration: () => state.deviceGeneration,
      remoteControlAccessGeneration: () => state.remoteGeneration,
    },
    controllerAllowed: id => id === peer && state.paired,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: state.enabled }),
  });
  const sharedTask = {
    author: { sharedTaskId: 'share', sessionId: 'task', memberId: 'member', accountId: 'guest-account', displayName: 'Guest' },
    isCurrent: () => state.shareCurrent,
    authorize: (operation: string) => operation === 'file.read' && state.fileRead,
  };
  const origin: DeviceLinkInvokeContext = { channel: GIT_REVIEW_REMOTE_OP_CHANNEL, controllerDeviceId: peer };
  const guestOrigin = { ...origin, controllerDeviceId: guest, sharedTask };
  const checks: Array<() => boolean> = [];
  const ctx = { owner: { dataOwnerId: 'owner', ownerGeneration: 1 }, controllerDeviceId: peer, caller: 'local' as const,
    signal: new AbortController().signal, registerReplyCheck: (check: () => boolean) => checks.push(check) };
  function invoke(op: string, payload: object, caller: DeviceLinkInvokeContext = origin) {
    return runDeviceLinkInvokeContext(caller, () => read({ op, payload }, { ...ctx, controllerDeviceId: caller.controllerDeviceId }));
  }
  return { read, ctx, state, origin, guestOrigin, checks, invoke };
}

test('authorized device reads all ten operations without changing tracked repository or session data', async (t) => {
  const f = await fixture(t);
  await fs.promises.appendFile(f.file, 'markdown change\n');
  await fs.promises.appendFile(path.join(f.repo, 'logo.png'), Buffer.from([0]));
  const history = path.join(f.profile, 'turn-change-sets', 'task');
  await fs.promises.mkdir(history, { recursive: true });
  const entries = [];
  for (const owner of ['owner', 'foreign']) {
    const id = 'change-' + owner;
    const files = [{ id: 'guide', path: 'guide.md', oldPath: null, status: 'modified', additions: 1, deletions: 1 }];
    const record = {
      id,
      sessionId: 'task',
      anchorClientId: 'anchor',
      provider: 'codex',
      providerTurnId: id,
      cwd: f.repo,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files,
    };
    entries.push({
      ...record,
      workspaceState: 'applied',
      isReversible: false,
      fileCount: 1,
      additions: 1,
      deletions: 1,
    });
    const unifiedDiff =
      'diff --git a/guide.md b/guide.md\n--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old\n+' + owner + '\n';
    await fs.promises.writeFile(
      path.join(history, id + '.json'),
      JSON.stringify({ ...record, version: 1, dataOwnerId: owner, unifiedDiff }),
    );
  }
  await fs.promises.writeFile(path.join(history, 'index.json'), JSON.stringify({ version: 3, entries }));
  const device = deviceReviewFixture();
  const preview = (name: string) =>
    ({ source: 'unstaged', id: name, path: name, oldPath: null, index: {} }) as FileDiff;
  const cases: Record<string, object> = {
    get: {},
    summary: {},
    commits: {},
    'branch-diff': { baseRef: 'main' },
    'commit-diff': { oid: f.oid },
    'file-diff': { source: 'unstaged', path: 'guide.md' },
    'markdown-preview': { diff: preview('guide.md') },
    'image-preview': { diff: preview('logo.png') },
    'turn-list': {},
    'turn-get': { ids: ['change-owner', 'change-foreign'] },
  };
  const modes = [
    f.repo,
    ...fs.readdirSync(f.repo, { recursive: true }).map((name) => path.join(f.repo, String(name))),
  ].map((name) => ({ name, mode: fs.statSync(name).mode }));
  try {
    if (process.platform !== 'win32') for (const { name, mode } of modes) fs.chmodSync(name, mode & ~0o222);
    const before = [stored(f.repo), stored(f.profile), stored(f.bare)];
    for (const [op, payload] of Object.entries(cases)) {
      const result = await device.invoke(op, { sessionId: 'task', ...payload });
      assert.ok(result.ok, JSON.stringify({ op, result }));
      if (op === 'turn-list' || op === 'turn-get') {
        assert.ok('result' in result && Array.isArray(result.result));
        assert.deepEqual(
          result.result.map((entry) => entry.id),
          ['change-owner'],
        );
      }
      assert.deepEqual([stored(f.repo), stored(f.profile), stored(f.bare)], before, op);
    }
  } finally {
    if (process.platform !== 'win32') for (const { name, mode } of modes) fs.chmodSync(name, mode);
  }
  assert.equal((await device.invoke('push', {})).ok, false);
  device.checks.length = 0;
  const queued = await device.invoke('file-diff', { sessionId: 'task', path: 'guide.md', source: 'unstaged' });
  assert.ok(queued.ok);
  assert.ok(device.checks.length && device.checks.every(check => check()));
  device.state.deviceGeneration++;
  assert.equal(device.checks.every(check => check()), false);
  for (const op of ['summary', 'turn-list', 'turn-get']) {
    await assert.rejects(device.invoke(op, { sessionId: 'ssh' }), { code: 'SSH_UNAVAILABLE' });
  }
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const witness = (globalThis as Record<symbol, { first: number[] }>)[Symbol.for('cindy.testSlowFs')];
    assert.ok(witness?.first.some((delay) => delay > 0));
    console.log('observed slow filesystem delays', witness.first.length);
  }
});

test('shared task Git reads require the original guest, session, file.read and a working tree diff', async t => {
  const f = await fixture(t);
  const d = deviceReviewFixture();
  const task = { sessionId: 'task' };
  await fs.promises.appendFile(f.file, 'guest-visible change');
  for (const source of ['staged', 'unstaged']) {
    assert.ok((await d.invoke('file-diff', { ...task, source, path: 'guide.md' }, d.guestOrigin)).ok);
  }
  assert.ok((await d.invoke('get', task, d.guestOrigin)).ok);
  for (const op of ['summary', 'commits', 'commit-diff', 'branch-diff', 'image-preview', 'markdown-preview',
    'turn-list', 'turn-get', 'stage-file']) {
    await assert.rejects(d.invoke(op, task, d.guestOrigin), /PERMISSION_DENIED/, op);
  }
  for (const source of ['commit', 'branch', undefined])
    await assert.rejects(d.invoke('file-diff', { ...task, path: 'guide.md', source }, d.guestOrigin), /PERMISSION_DENIED/);
  await assert.rejects(d.invoke('get', { sessionId: 'ssh' }, d.guestOrigin), /PERMISSION_DENIED/);
  await assert.rejects(d.invoke('get', task, { ...d.guestOrigin, sharedTask: undefined }), /PERMISSION_DENIED/);
  await assert.rejects(d.invoke('get', task, { ...d.origin, channel: 'other' }), /PERMISSION_DENIED/);
  await assert.rejects(d.read({ op: 'get', payload: task }, d.ctx), /PERMISSION_DENIED/);
  d.state.fileRead = false;
  for (const op of ['get', 'file-diff'])
    await assert.rejects(d.invoke(op, { ...task, path: 'guide.md', source: 'staged' }, d.guestOrigin), /PERMISSION_DENIED/);
  d.state.fileRead = true;
  d.state.shareCurrent = false;
  await assert.rejects(d.invoke('get', task, d.guestOrigin), /PERMISSION_DENIED/);
});

test('hidden Git review sessions match missing sessions and queued results respect later hiding', async t => {
  const f = await fixture(t);
  const d = deviceReviewFixture();
  const database = new Database(path.join(f.profile, 'session.sqlite'), { fileMustExist: true });
  try {
    const request = () => d.invoke('summary', { sessionId: 'task' });
    const missing = { code: 'NOT_FOUND', message: '[NOT_FOUND] Session does not exist' };
    await assert.rejects(d.invoke('summary', { sessionId: 'missing' }), missing);
    assert.ok((await request()).ok);
    assert.ok(d.checks.every(check => check()));
    database.prepare('UPDATE sessions SET hidden_at = 123 WHERE id = ?').run('task');
    assert.equal(d.checks.every(check => check()), false);
    await assert.rejects(request(), missing);
    database.exec("UPDATE sessions SET hidden_at = NULL, source = 'bot' WHERE id = 'task'");
    await assert.rejects(request(), missing);
    database.exec("INSERT INTO bot_session_links VALUES ('task','bot'); INSERT INTO bot_profiles VALUES ('bot','active',NULL)");
    assert.ok((await request()).ok);
    database.exec("UPDATE bot_profiles SET status = 'archived'");
    await assert.rejects(request(), missing);
  } finally {
    database.close();
  }
});

test('in-flight Git diff drops its payload when the original device or owner loses access', async t => {
  const f = await fixture(t);
  await fs.promises.appendFile(f.file, ' private draft');
  for (const change of ['owner', 'revoke', 'new-link', 'disconnect', 'disabled', 're-enabled', 'shared-permission'] as const) {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const d = deviceReviewFixture(async () => { entered.resolve(); await resume.promise; return null; });
    const result = d.invoke('file-diff', { sessionId: 'task', path: 'guide.md', source: 'unstaged' },
      change === 'shared-permission' ? d.guestOrigin : d.origin);
    await entered.promise;
    switch (change) {
      case 'owner': d.state.owner = 'other'; break;
      case 'revoke': d.state.deviceGeneration++; break;
      case 'new-link': d.state.connection = {}; break;
      case 'disconnect': d.state.epoch = '2'; break;
      case 'disabled': d.state.enabled = false; break;
      case 're-enabled': d.state.remoteGeneration++; break;
      case 'shared-permission': d.state.fileRead = false; break;
    }
    resume.resolve();
    await assert.rejects(result, change === 'owner' ? /OWNER_CHANGED/ : /PERMISSION_DENIED/, change);
    assert.equal(d.checks.every(check => check()), false, change);
  }
});

test('Host discard validation matches read-only preview isolation when a repository configures textconv', async t => {
  const f = await fixture(t);
  const extraFile = path.join(f.repo, 'notes.md');
  fs.writeFileSync(extraFile, 'notes base\n');
  git(f.repo, 'add', 'notes.md');
  git(f.repo, 'commit', '-qm', 'add notes');
  fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), '*.md diff=demo\n');
  git(f.repo, 'config', 'diff.demo.textconv', 'echo TEXTCONV_TRANSFORMED #');
  git(f.repo, 'config', 'diff.external', 'false');

  const previewDiffs = async () => {
    const admission = { owner: 'owner', assertCurrent() {} } as unknown as GitReadAdmission;
    const backend = createReadOnlyReviewBackend(admission, new AbortController().signal, performance.now() + 10_000);
    try {
      return await withGitExecutionBackend(backend, async () => {
        const status = await readStatus(f.writer.scope);
        return (await readDiffs(status.scope, status)).unstaged;
      });
    } finally {
      await backend.dispose();
    }
  };

  fs.appendFileSync(f.file, 'seen single edit\n');
  const singleDiff = (await previewDiffs()).find(item => item.path === 'guide.md');
  assert.ok(singleDiff);
  assert.doesNotMatch(singleDiff.rawPatch, /TEXTCONV_TRANSFORMED/);
  const singleResult = await f.writes.write('git-review:discard-file', {
    sessionId: 'task',
    targets: [discardTargetFromDiff(singleDiff)],
    expectedRepoRoot: f.repo,
  });
  assert.ok('operation' in singleResult && 'failed' in singleResult.operation);
  assert.deepEqual(singleResult.operation.failed, []);
  assert.deepEqual(singleResult.operation.succeeded, ['guide.md']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '# Guide\none\ntwo\n');

  fs.appendFileSync(f.file, 'seen batch edit\n');
  fs.appendFileSync(extraFile, 'seen notes edit\n');
  const batchDiffs = await previewDiffs();
  const batchTargets = batchDiffs
    .filter(item => item.path === 'guide.md' || item.path === 'notes.md')
    .map(discardTargetFromDiff);
  assert.equal(batchTargets.length, 2);

  fs.appendFileSync(f.file, 'unseen external edit\n');
  const partialResult = await f.writes.write('git-review:discard-all', {
    sessionId: 'task',
    targets: batchTargets,
    expectedRepoRoot: f.repo,
  });
  assert.ok('operation' in partialResult && 'failed' in partialResult.operation);
  assert.deepEqual(partialResult.operation.succeeded, ['notes.md']);
  assert.equal(partialResult.operation.failed.length, 1);
  assert.equal(partialResult.operation.failed[0]?.path, 'guide.md');
  assert.match(partialResult.operation.failed[0]?.error ?? '', /diff is stale/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '# Guide\none\ntwo\nseen batch edit\nunseen external edit\n');
  assert.equal(fs.readFileSync(extraFile, 'utf8'), 'notes base\n');

  fs.appendFileSync(extraFile, 'seen second batch edit\n');
  const cleanBatchDiffs = await previewDiffs();
  const cleanBatchTargets = cleanBatchDiffs
    .filter(item => item.path === 'guide.md' || item.path === 'notes.md')
    .map(discardTargetFromDiff);
  const cleanResult = await f.writes.write('git-review:discard-all', {
    sessionId: 'task',
    targets: cleanBatchTargets,
    expectedRepoRoot: f.repo,
  });
  assert.ok('operation' in cleanResult && 'failed' in cleanResult.operation);
  assert.deepEqual(cleanResult.operation.failed, []);
  assert.deepEqual(cleanResult.operation.succeeded.sort(), ['guide.md', 'notes.md']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '# Guide\none\ntwo\n');
  assert.equal(fs.readFileSync(extraFile, 'utf8'), 'notes base\n');
});

test('device reads refuse the execution row when a local session becomes SSH before dispatch', async t => {
  const f = await fixture(t);
  const database = new Database(path.join(f.profile, 'session.sqlite'), { fileMustExist: true });
  try {
    const calls: string[] = [];
    const host = { getStatus: () => 'ready', exec: async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null }) };
    const d = deviceReviewFixture(undefined, () => {
      calls.push('getSshPool');
      return {
        get() { calls.push('get'); return host; },
        captureAdmission() { calls.push('captureAdmission'); return () => {}; },
        async connectForCatalog() { calls.push('connectForCatalog'); return host; },
      };
    });
    const ctx = { ...d.ctx, registerReplyCheck(check: () => boolean) {
      assert.ok(check());
      assert.equal(database.prepare('UPDATE sessions SET remote_host_id = ? WHERE id = ? AND remote_host_id IS NULL')
        .run('ssh-fixture', 'task').changes, 1);
    } };
    const result = runDeviceLinkInvokeContext(d.origin, () => d.read({ op: 'summary', payload: { sessionId: 'task' } }, ctx));
    await assert.rejects(result, { code: 'SSH_UNAVAILABLE' });
    assert.deepEqual(calls, [], 'a device read must never reach the SSH pool');
  } finally {
    database.close();
  }
});
