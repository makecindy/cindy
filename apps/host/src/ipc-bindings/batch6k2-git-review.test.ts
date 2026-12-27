import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.ts';
import {
  readReviewBranchDiff, readReviewCommitDiff, readReviewCommits, readReviewData, readReviewFileDiff,
  readReviewImagePreview, readReviewMarkdownPreview, readReviewSummary, parseOpenFilePayload, resolveReviewOpenTarget,
} from '../../../desktop/src/main/git-review/readCore.ts';
import { defaultScopeResolverDeps, resolveReviewScope, withSessionReviewWorkspace } from '../../../desktop/src/main/git-review/scopeResolver.ts';
import { readStatus } from '../../../desktop/src/main/git-review/statusReader.ts';
import type { FileDiff, GitReviewDeps } from '../../../desktop/src/main/git-review/types.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { mediaRefs, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createGitReadAdmission, type GitReadAdmission } from '../agent/git-read-admission.ts';
import { createReadOnlyReviewBackend } from '../agent/git-review-backend.ts';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.ts';
import { hostBlobStore } from '../media-store.ts';
import { reviewPdfFixture } from '../../scripts/host-package-pdf.ts';
import { hostReviewPdf } from '../assembly/review/pdf.ts';
import { authorizeReviewExplicitArtifacts } from '../../../desktop/src/main/reviewer/reviewArtifactAuthorization.ts';
import { getLiveReviewOwner } from '../../../desktop/src/main/reviewer/reviewOwnerLiveness.ts';
import { createHostReviewEvidence } from '../assembly/review/evidence.ts';
import { prepareHostReview } from '../assembly/review/prepare.ts';
import { bindHostReview } from '../assembly/review/start.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitReviewIpcBindings } from './git-review.ts';

const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function digest(root: string) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const entry = fs.lstatSync(path.join(root, file));
    return [file, entry.isFile() ? createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex') : null];
  });
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-6k2-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => { const at = path.join(root, name); fs.mkdirSync(at, { recursive: true }); return at; };
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const init = (repo: string) => {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', '--local', 'core.autocrlf', 'false');
    git(repo, 'config', '--local', 'core.eol', 'lf');
  };
  const scratch = dir('tmp');
  const previousTemp = (['TMPDIR', 'TEMP', 'TMP'] as const).map(name => [name, process.env[name]] as const);
  for (const [name] of previousTemp) process.env[name] = scratch;
  t.after(() => {
    for (const [name, value] of previousTemp) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const profile = dir('profile');
  configureUserDataDir(profile);
  configureAppDataDir(dir('app-data'));

  const repo = dir('repo');
  init(repo);
  write(path.join(repo, 'tracked.txt'), 'one\ntwo\nthree\n');
  write(path.join(repo, 'docs/guide.md'), '# Guide\n\nhello\n');
  write(path.join(repo, 'old-name.txt'), 'rename me\n');
  write(path.join(repo, 'logo.png'), Buffer.from(PNG_A, 'base64'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'initial');
  git(repo, 'switch', '-q', '-c', 'feature');
  write(path.join(repo, 'tracked.txt'), 'one\nTWO\nthree\n');
  write(path.join(repo, 'logo.png'), Buffer.from(PNG_B, 'base64'));
  git(repo, 'commit', '-q', '-am', 'feature change');
  const featureOid = git(repo, 'rev-parse', 'HEAD');
  write(path.join(repo, 'bulk.txt'), Array.from({ length: 9_100 }, (_, i) => `line ${i}`).join('\n') + '\n');
  git(repo, 'add', 'bulk.txt');
  git(repo, 'commit', '-q', '-m', 'bulk');
  const bulkOid = git(repo, 'rev-parse', 'HEAD');
  write(path.join(repo, 'tracked.txt'), 'one\nTWO\nthree\nfour\n');
  git(repo, 'add', 'tracked.txt');
  write(path.join(repo, 'tracked.txt'), 'zero\none\nTWO\nthree\nfour\n');
  git(repo, 'mv', 'old-name.txt', 'new-name.txt');
  write(path.join(repo, 'docs/guide.md'), '# Guide\n\nhello  world\n');
  write(path.join(repo, 'untracked.txt'), 'new\n');

  const unborn = dir('unborn');
  init(unborn);
  write(path.join(unborn, 'a.txt'), 'a\n');
  const detached = dir('detached');
  init(detached);
  write(path.join(detached, 'd.txt'), 'd\n');
  git(detached, 'add', '-A');
  git(detached, 'commit', '-q', '-m', 'd');
  git(detached, 'checkout', '-q', '--detach');
  const conflict = dir('conflict');
  init(conflict);
  write(path.join(conflict, 'c.txt'), 'base\n');
  git(conflict, 'add', '-A');
  git(conflict, 'commit', '-q', '-m', 'base');
  git(conflict, 'switch', '-q', '-c', 'other');
  write(path.join(conflict, 'c.txt'), 'other\n');
  git(conflict, 'commit', '-q', '-am', 'other');
  git(conflict, 'switch', '-q', 'main');
  write(path.join(conflict, 'c.txt'), 'main\n');
  git(conflict, 'commit', '-q', '-am', 'main');
  assert.throws(() => git(conflict, 'merge', '-q', 'other'));

  const split = dir('split-index');
  init(split);
  git(split, 'config', 'core.splitIndex', 'true');
  git(split, 'config', 'splitIndex.maxPercentChange', '0');
  write(path.join(split, 's.txt'), 'split\n');
  write(path.join(split, 't.txt'), 'index\n');
  git(split, 'add', '-A');
  git(split, 'commit', '-q', '-m', 'split');
  write(path.join(split, 's.txt'), 'split changed\n');

  const outside = dir('outside');
  init(outside);
  write(path.join(outside, 'secret.txt'), 'outside secret\n');
  git(outside, 'add', '-A');
  git(outside, 'commit', '-q', '-m', 'outside');
  const gitfile = dir('escape-gitfile');
  write(path.join(gitfile, '.git'), `gitdir: ${path.join(outside, '.git')}\n`);
  const symlinked = dir('escape-symlink');
  fs.symlinkSync(path.join(outside, '.git'), path.join(symlinked, '.git'));
  const common = dir('escape-common');
  write(path.join(common, '.git/HEAD'), 'ref: refs/heads/main\n');
  write(path.join(common, '.git/commondir'), `${path.join(outside, '.git')}\n`);

  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  let owner = { dataOwnerId: 'synthetic-a', ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration };
  const openDb = (file: string) => {
    const db = new Database(path.join(profile, file));
    t.after(() => db.close());
    db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
    return { db, client: createDbClientForHandle({ db, drizzle: drizzle(db) }) };
  };
  const { db, client } = openDb('owner-a.db');
  const insert = db.prepare('INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [id, workdir] of [['session-a', repo], ['session-unborn', unborn], ['session-detached', detached],
    ['session-conflict', conflict], ['session-split', split], ['session-gitfile', gitfile], ['session-symlink', symlinked], ['session-common', common]]) {
    insert.run(id, 'idle', 'project', workdir, workdir, null);
  }
  insert.run('session-remote', 'idle', 'project', '/srv/remote-repo', '/srv/remote-repo', 'ssh-fixture');
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));

  let swaps = 0;
  let ownerChecks = 0;
  let flipAtCheck = 0;
  let beforeWorktree: (() => void) | undefined;
  const bindings = gitReviewIpcBindings({
    getWorktree: () => ({ getForSession: async () => { beforeWorktree?.(); return null; } }),
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => {
      ownerChecks++;
      if (ownerChecks === flipAtCheck) owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 };
      return stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration;
    },
  });
  const events: Array<{ channel: string; outcome: string; detail?: string }> = [];
  let held = false;
  const route = createHostIpcRoute({
    instanceId: 'host-6k2', entries: HOST_IPC_FAMILIES['git-review'], readOwnerStamp: () => owner, bindings,
    assertWritable: () => { if (held) throw Object.assign(new Error('[PRECONDITION_FAILED] held'), { code: 'PRECONDITION_FAILED' }); },
    log: (event: { channel: string; outcome: string; detail?: string }) => events.push(event),
  });
  const call = async (channel: string, payload: unknown) => {
    const response = await route.handle({
      channel, caller: 'local-api:host-6k2', body: { args: [payload], owner: { ...owner } },
      headers: { 'x-cindy-host-instance': 'host-6k2', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) },
    });
    return response.body as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
  };
  const read = async (channel: string, payload: unknown) => {
    const body = await call(channel, payload);
    assert.equal(body.ok, true, `${channel} ${JSON.stringify(body.error)}`);
    return JSON.parse(JSON.stringify(body.result));
  };
  const panel: GitReviewDeps = {
    resolveScope: id => resolveReviewScope(id, defaultScopeResolverDeps(), 'git-and-svn'), readStatus, readDiffs,
  };
  const gitOnly = { resolveScope: (id: string) => resolveReviewScope(id) };
  const preview = { ...gitOnly, createRemotePreviewDeps: () => { throw new Error('remote preview is out of scope'); } };
  return {
    db, root, scratch, profile, repo, split, detached, featureOid, bulkOid, events, read, call, panel, gitOnly, preview, openDb, git,
    owner: () => owner,
    setHeld: (value: boolean) => { held = value; },
    countOwnerChecks: () => ownerChecks,
    flipOwnerAt: (check: number) => { ownerChecks = 0; flipAtCheck = check; },
    resetOwner: () => { owner = { dataOwnerId: 'synthetic-a', ownerGeneration: owner.ownerGeneration }; flipAtCheck = 0; ownerChecks = 0; },
    beforeWorktree: (hook: (() => void) | undefined) => { beforeWorktree = hook; },
    swapClient: () => { const other = openDb(`owner-a-swap-${++swaps}.db`).client; setCurrentDbClient(other, 'synthetic-a'); return () => setCurrentDbClient(client, 'synthetic-a'); },
  };
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value));

test('every panel read over the Host route equals the direct Desktop reader on the same repository', async t => {
  const f = await fixture(t);
  const id = 'session-a';
  const cases: Array<[string, Record<string, unknown>, () => Promise<unknown>]> = [
    ['git-review:get', { sessionId: id }, () => readReviewData(id, { ignoreWhitespace: false }, f.panel)],
    ['git-review:get', { sessionId: id, ignoreWhitespace: true }, () => readReviewData(id, { ignoreWhitespace: true }, f.panel)],
    ['git-review:summary', { sessionId: id }, () => readReviewSummary(id, f.panel)],
    ['git-review:commits', { sessionId: id, baseRef: 'main' }, () => readReviewCommits(id, 'main', f.gitOnly)],
    ['git-review:commits', { sessionId: id }, () => readReviewCommits(id, null, f.gitOnly)],
    ['git-review:commit-diff', { sessionId: id, oid: f.featureOid }, () => readReviewCommitDiff(id, f.featureOid, { ignoreWhitespace: false }, f.gitOnly)],
    ['git-review:commit-diff', { sessionId: id, oid: f.bulkOid }, () => readReviewCommitDiff(id, f.bulkOid, { ignoreWhitespace: false }, f.gitOnly)],
    ['git-review:branch-diff', { sessionId: id, baseRef: 'main' }, () => readReviewBranchDiff(id, 'main', { ignoreWhitespace: false }, f.gitOnly)],
    ['git-review:branch-diff', { sessionId: id }, () => readReviewBranchDiff(id, null, { ignoreWhitespace: false }, f.gitOnly)],
    ...([
      { source: 'staged', path: 'tracked.txt' }, { source: 'unstaged', path: 'tracked.txt' },
      { source: 'unstaged', path: 'docs/guide.md', ignoreWhitespace: true }, { source: 'unstaged', path: 'untracked.txt' },
      { source: 'staged', path: 'new-name.txt', oldPath: 'old-name.txt' },
      { source: 'commit', path: 'tracked.txt', commitOid: f.featureOid }, { source: 'branch', path: 'tracked.txt', branchBaseRef: 'main' },
    ] as const).map(request => ['git-review:file-diff', { sessionId: id, ...request },
      () => readReviewFileDiff(id, { oldPath: null, commitOid: null, branchBaseRef: null, ignoreWhitespace: false, ...request }, f.panel)] as [string, Record<string, unknown>, () => Promise<unknown>]),
  ];
  for (const other of ['session-unborn', 'session-detached', 'session-conflict']) {
    cases.push(
      ['git-review:get', { sessionId: other }, () => readReviewData(other, { ignoreWhitespace: false }, f.panel)],
      ['git-review:commits', { sessionId: other }, () => readReviewCommits(other, null, f.gitOnly)],
      ['git-review:branch-diff', { sessionId: other }, () => readReviewBranchDiff(other, null, { ignoreWhitespace: false }, f.gitOnly)],
    );
  }
  for (const [channel, payload, direct] of cases) {
    assert.deepEqual(await f.read(channel, payload), json(await direct()), `${channel} ${JSON.stringify(payload)}`);
  }
  const commit = await f.read('git-review:commit-diff', { sessionId: id, oid: f.featureOid });
  const logo = commit.diffs.find((diff: FileDiff) => diff.path === 'logo.png');
  assert.deepEqual(await f.read('git-review:image-preview', { sessionId: id, diff: logo, commitOid: f.featureOid }),
    json(await readReviewImagePreview(id, { diff: logo, commitOid: f.featureOid, branchBaseRef: null }, f.preview)));
  const data = await f.read('git-review:get', { sessionId: id });
  const guide = data.diffs.unstaged.find((diff: FileDiff) => diff.path === 'docs/guide.md');
  const markdown = await f.read('git-review:markdown-preview', { sessionId: id, diff: guide });
  assert.equal(markdown.content, '# Guide\n\nhello  world\n');
  assert.deepEqual(markdown, json(await readReviewMarkdownPreview(id, { diff: guide, commitOid: null, branchBaseRef: null }, f.preview)));

  assert.ok(data.diffs.staged.some((diff: FileDiff) => diff.status === 'renamed'));
  assert.ok((await f.read('git-review:commit-diff', { sessionId: id, oid: f.bulkOid })).capped);
  assert.equal((await f.read('git-review:get', { sessionId: 'session-unborn' })).scope.isUnborn, true);
  assert.equal((await f.read('git-review:get', { sessionId: 'session-detached' })).scope.isDetached, true);
  assert.ok((await f.read('git-review:get', { sessionId: 'session-conflict' })).status.unmergedCount > 0);
  assert.deepEqual(f.events.filter(event => event.outcome !== 'ok'), []);
});

test('a session outside this account, or an SSH session on a Host without SSH, reveals no path and never dials', async t => {
  const f = await fixture(t);
  const missing = await f.read('git-review:get', { sessionId: 'session-of-another-account' });
  assert.equal(missing.scope.disabledReason, 'no-session');
  assert.doesNotMatch(JSON.stringify(missing), new RegExp(f.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const remote = await f.call('git-review:get', { sessionId: 'session-remote' });
  assert.equal(remote.error?.code, 'SSH_NOT_CONNECTED');
  assert.doesNotMatch(JSON.stringify(remote), /remote-repo|ssh-fixture/);
  const previewed = await f.call('git-review:markdown-preview', {
    sessionId: 'session-remote', diff: { id: 'unstaged:a.md', source: 'unstaged', path: 'a.md', index: {} },
  });
  assert.equal(previewed.error?.code, 'SSH_NOT_CONNECTED');
});

test('open-target answers the real path the direct reader would open and refuses what it refuses, without the path', async t => {
  const f = await fixture(t);
  fs.symlinkSync(path.join(f.root, 'outside', 'secret.txt'), path.join(f.repo, 'escape.txt'));
  fs.symlinkSync('tracked.txt', path.join(f.repo, 'alias.txt'));
  const codeOf = (error: unknown) => /^\[([A-Z_]+)\]/.exec((error as Error).message)?.[1];
  const direct = async (sessionId: string, gitPath: string) => {
    const parsed = parseOpenFilePayload({ sessionId, path: gitPath });
    return resolveReviewOpenTarget(parsed.sessionId, parsed.path, f.gitOnly);
  };
  const leaksRoot = (body: unknown) => [f.root, fs.realpathSync.native(f.root)]
    .some(root => JSON.stringify(body).includes(JSON.stringify(root).slice(1, -1)));
  const target = await f.read('git-review:open-target', { sessionId: 'session-a', path: 'docs/guide.md' });
  assert.deepEqual(target, { targetReal: await direct('session-a', 'docs/guide.md') });
  assert.ok(path.isAbsolute(target.targetReal) && target.targetReal.endsWith(path.join('docs', 'guide.md')), target.targetReal);
  assert.equal(fs.realpathSync.native(target.targetReal), fs.realpathSync.native(path.join(f.repo, 'docs', 'guide.md')));
  assert.deepEqual(await f.read('git-review:open-target', { sessionId: 'session-a', path: 'alias.txt' }),
    { targetReal: await direct('session-a', 'alias.txt') });
  for (const [sessionId, gitPath, code] of [
    ['session-a', 'docs', 'PRECONDITION_FAILED'],
    ['session-a', 'missing.txt', 'PRECONDITION_FAILED'],
    ['session-a', 'escape.txt', 'PRECONDITION_FAILED'],
    ['session-a', '../outside/secret.txt', 'INVALID_PARAMS'],
    ['session-of-another-account', 'tracked.txt', 'PRECONDITION_FAILED'],
  ] as const) {
    const body = await f.call('git-review:open-target', { sessionId, path: gitPath });
    assert.equal(body.error?.code, code, `${sessionId} ${gitPath} ${JSON.stringify(body)}`);
    assert.equal(codeOf(await direct(sessionId, gitPath).catch(error => error)), code, `${sessionId} ${gitPath} direct`);
    assert.equal(leaksRoot(body), false, `${sessionId} ${gitPath} leaks a path`);
  }
  assert.match((await f.call('git-review:open-target', { sessionId: 'session-a', path: 'docs' })).error!.message, /Path is not a file/);
  for (const sessionId of ['session-gitfile', 'session-symlink', 'session-common']) {
    const body = await f.call('git-review:open-target', { sessionId, path: 'secret.txt' });
    assert.equal(body.error?.code, 'PERMISSION_DENIED', sessionId);
  }

  f.flipOwnerAt(0);
  await f.read('git-review:open-target', { sessionId: 'session-a', path: 'tracked.txt' });
  const checks = f.countOwnerChecks();
  for (const at of [1, checks]) {
    f.resetOwner();
    f.flipOwnerAt(at);
    const body = await f.call('git-review:open-target', { sessionId: 'session-a', path: 'tracked.txt' });
    assert.match(body.error?.code ?? '', /^(OWNER_CHANGED|owner_scope_changed)$/, `owner flipped at check ${at} of ${checks}`);
    assert.equal(body.result, undefined);
  }
});

test('a gitfile, a symlinked .git or a common dir outside the account projects is refused, not shown as non-git', async t => {
  const f = await fixture(t);
  for (const sessionId of ['session-gitfile', 'session-symlink', 'session-common']) {
    for (const channel of ['git-review:get', 'git-review:summary', 'git-review:commits', 'git-review:branch-diff']) {
      const body = await f.call(channel, { sessionId });
      assert.equal(body.error?.code, 'PERMISSION_DENIED', `${sessionId} ${channel} ${JSON.stringify(body)}`);
      assert.doesNotMatch(JSON.stringify(body), /outside secret/);
    }
  }
});

test('a markdown preview whose working file turns into a symlink out of the repository reads nothing outside', async t => {
  const f = await fixture(t);
  const data = await f.read('git-review:get', { sessionId: 'session-a' });
  const guide = data.diffs.unstaged.find((diff: FileDiff) => diff.path === 'docs/guide.md');
  fs.rmSync(path.join(f.repo, 'docs/guide.md'));
  fs.symlinkSync(path.join(f.root, 'outside/secret.txt'), path.join(f.repo, 'docs/guide.md'));
  const body = await f.call('git-review:markdown-preview', { sessionId: 'session-a', diff: guide });
  assert.doesNotMatch(JSON.stringify(body), /outside secret/);
  assert.deepEqual(body.ok ? json(body.result) : body.error,
    json(await readReviewMarkdownPreview('session-a', { diff: guide, commitOid: null, branchBaseRef: null }, f.preview)
      .catch((error: Error) => ({ code: /^\[([A-Z_]+)\]/.exec(error.message)?.[1] ?? 'INTERNAL', message: error.message }))));
});

test('an owner change before git, between git calls or at the final check returns OWNER_CHANGED', async t => {
  const f = await fixture(t);
  f.flipOwnerAt(0);
  await f.read('git-review:get', { sessionId: 'session-a' });
  const checks = f.countOwnerChecks();
  assert.ok(checks > 6, `owner checked ${checks} times`);
  for (const at of [1, 2, 3, Math.floor(checks / 2), checks - 1, checks]) {
    f.resetOwner();
    f.flipOwnerAt(at);
    const body = await f.call('git-review:get', { sessionId: 'session-a' });
    assert.equal(body.ok, false, `owner flipped at check ${at} of ${checks}`);
    assert.match(body.error!.code, /^(OWNER_CHANGED|owner_scope_changed)$/);
    assert.equal(body.result, undefined);
  }
  f.resetOwner();
  let restore: (() => void) | undefined;
  f.beforeWorktree(() => { restore = f.swapClient(); });
  const swapped = await f.call('git-review:get', { sessionId: 'session-a' });
  restore?.();
  f.beforeWorktree(undefined);
  assert.equal(swapped.error?.code, 'OWNER_CHANGED');

  let generation = f.owner().ownerGeneration;
  const admit = createGitReadAdmission({ isOwnerCurrent: stamp => stamp.ownerGeneration === generation, isOwnerBoundaryPending: () => false });
  const ctx = { owner: { ...f.owner() }, signal: new AbortController().signal } as Parameters<typeof admit>[0];
  assert.equal(await admit(ctx, async () => 'current'), 'current');
  await assert.rejects(admit(ctx, async () => { generation++; return 'late'; }), /\[OWNER_CHANGED\]/);
  generation--;
  let undo: (() => void) | undefined;
  await assert.rejects(admit(ctx, async () => { undo = f.swapClient(); return 'late'; }), /\[OWNER_CHANGED\]/);
  undo?.();
});

test('reads answer during a profile hold and leave the index, the repository and the profile untouched', async t => {
  const f = await fixture(t);
  const index = path.join(f.repo, '.git/index');
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(f.repo, 'tracked.txt'), later, later);
  fs.utimesSync(path.join(f.repo, 'new-name.txt'), later, later);
  const before = { index: fs.readFileSync(index), mtime: fs.statSync(index).mtimeMs, git: digest(path.join(f.repo, '.git')), profile: digest(f.profile) };
  f.setHeld(true);
  const reads = Array.from({ length: 6 }, (_, i) => [
    f.read('git-review:get', { sessionId: 'session-a', ignoreWhitespace: i % 2 === 0 }),
    f.read('git-review:summary', { sessionId: 'session-a' }),
    f.read('git-review:file-diff', { sessionId: 'session-a', source: 'unstaged', path: 'tracked.txt' }),
    f.read('git-review:branch-diff', { sessionId: 'session-a', baseRef: 'main' }),
  ]).flat();
  const results = await Promise.all(reads);
  f.setHeld(false);
  assert.equal(results.length, 24);
  assert.ok(results.every(result => (result.scope ?? result).disabledReason === null));
  assert.deepEqual(fs.readFileSync(index), before.index);
  assert.equal(fs.statSync(index).mtimeMs, before.mtime);
  assert.deepEqual(digest(path.join(f.repo, '.git')), before.git);
  assert.deepEqual(digest(f.profile), before.profile);
  assert.deepEqual(fs.readdirSync(f.scratch), []);
});

test('a split index repository keeps every file under .git unchanged while the panel reads it', async t => {
  const f = await fixture(t);
  assert.ok(fs.readdirSync(path.join(f.split, '.git')).some(name => name.startsWith('sharedindex.')));
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(f.split, 's.txt'), later, later);
  fs.utimesSync(path.join(f.split, 't.txt'), later, later);
  const before = digest(path.join(f.split, '.git'));
  await f.read('git-review:get', { sessionId: 'session-split' });
  await f.read('git-review:summary', { sessionId: 'session-split' });
  await f.read('git-review:file-diff', { sessionId: 'session-split', source: 'unstaged', path: 's.txt' });
  assert.deepEqual(digest(path.join(f.split, '.git')), before);
  assert.deepEqual(fs.readdirSync(f.scratch), []);
});

function editInIndexSecond(f: Awaited<ReturnType<typeof fixture>>, at: Date) {
  const file = path.join(f.detached, 'd.txt');
  const index = path.join(f.detached, '.git/index');
  f.git(f.detached, 'config', 'core.trustctime', 'false');
  fs.utimesSync(file, at, at);
  f.git(f.detached, 'update-index', '--refresh');
  fs.writeFileSync(file, 'e\n');
  fs.utimesSync(file, at, at);
  fs.utimesSync(index, at, at);
  return index;
}

async function assertDetachedEditVisible(f: Awaited<ReturnType<typeof fixture>>) {
  const data = await f.read('git-review:get', { sessionId: 'session-detached' });
  assert.deepEqual(data.diffs.unstaged.map((diff: FileDiff) => diff.path), ['d.txt']);
  assert.match(data.diffs.unstaged[0].rawPatch, /\n-d\n\+e\n/);
  const single = await f.read('git-review:file-diff', { sessionId: 'session-detached', source: 'unstaged', path: 'd.txt' });
  assert.match(single.diff.rawPatch, /\n-d\n\+e\n/);
  assert.deepEqual(fs.readdirSync(f.scratch), []);
}

test('a same-size edit made in the second the index was written still shows its diff', async t => {
  const f = await fixture(t);
  const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  const index = editInIndexSecond(f, at);
  await assertDetachedEditVisible(f);
  assert.equal(fs.statSync(index).mtimeMs, at.getTime());
});

test('an index written in the last nanoseconds of a second keeps that second in its copy', async t => {
  const f = await fixture(t);
  const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  const index = editInIndexSecond(f, at);
  const lastNs = BigInt(at.getTime()) * 1_000_000n + 999_999_999n;
  const lastMs = Number(lastNs) / 1e6;
  assert.equal(lastMs, at.getTime() + 1000);
  const stat = fsp.stat;
  let reads = 0;
  const mocked = t.mock.method(fsp, 'stat', async (target: fs.PathLike, options?: fs.StatOptions) => {
    const result = await stat(target, options);
    if (!result || path.resolve(String(target)) !== index) return result;
    reads++;
    if (options?.bigint) return Object.assign(result, { mtimeNs: lastNs });
    return Object.assign(result, { mtimeMs: lastMs });
  });
  syncBuiltinESMExports();
  try {
    await assertDetachedEditVisible(f);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(reads > 0);
});

test('the Host backend disables external diff and text conversion for text and buffer reads', async t => {
  const f = await fixture(t);
  const gitDir = path.join(f.repo, '.git');
  fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), 'tracked.txt diff=fixture\n');
  f.git(f.repo, 'config', 'diff.external', 'false');
  f.git(f.repo, 'config', 'diff.fixture.binary', 'true');
  f.git(f.repo, 'config', 'diff.fixture.textconv', 'false');
  f.git(f.repo, 'config', 'diff.fixture.cachetextconv', 'true');
  const before = digest(gitDir);
  const admission = { owner: f.owner(), assertCurrent() {} } as unknown as GitReadAdmission;
  const backend = createReadOnlyReviewBackend(admission, new AbortController().signal, performance.now() + 10_000);
  try {
    const commands = [
      ['diff', '--cached', '--', 'tracked.txt'],
      ['diff-tree', '-r', '-p', f.featureOid, '--', 'tracked.txt'],
      ['log', '-1', '-p', f.featureOid, '--', 'tracked.txt'],
    ];
    for (const args of commands) {
      assert.match((await backend.run(args, { cwd: f.repo })).stdout, /Binary files .*tracked\.txt differ/);
      assert.match((await backend.runBuffer(args, { cwd: f.repo })).stdout.toString('utf8'), /Binary files .*tracked\.txt differ/);
    }
    assert.deepEqual(digest(gitDir), before);
  } finally {
    await backend.dispose();
  }
});

test('the index copy leaves nothing behind after a sibling git failure, a cancellation or an exhausted budget', async t => {
  const f = await fixture(t);
  const admission = { owner: f.owner(), assertCurrent() {} } as unknown as GitReadAdmission;
  const leftovers = () => fs.readdirSync(f.scratch);
  const diff = ['diff', '--name-only'];

  const failed = createReadOnlyReviewBackend(admission, new AbortController().signal, performance.now() + 10_000);
  const pending = failed.run(diff, { cwd: f.repo });
  await assert.rejects(Promise.all([pending, failed.run(['push'], { cwd: f.repo })]));
  await failed.dispose();
  await assert.rejects(pending, /\[INTERNAL\] Git review read already finished/);
  assert.deepEqual(leftovers(), []);

  const controller = new AbortController();
  const cancelled = createReadOnlyReviewBackend(admission, controller.signal, performance.now() + 10_000);
  await cancelled.run(diff, { cwd: f.repo });
  assert.equal(leftovers().length, 1);
  const interrupted = cancelled.run(diff, { cwd: f.detached });
  controller.abort();
  await assert.rejects(interrupted);
  await cancelled.dispose();
  assert.deepEqual(leftovers(), []);

  const deadline = performance.now() + 1_000;
  const exhausted = createReadOnlyReviewBackend(admission, new AbortController().signal, deadline);
  await exhausted.run(diff, { cwd: f.repo });
  assert.equal(leftovers().length, 1);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - performance.now()) + 5));
  await assert.rejects(exhausted.run(diff, { cwd: f.detached }), /time budget/);
  await exhausted.dispose();
  assert.deepEqual(leftovers(), []);
});


test('local review evidence binds conversation, workspace and media reads to the active source', async t => {
  const f = await fixture(t);
  f.db.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run('session-a');
  for (const table of [messages, mediaRefs]) {
    f.db.exec('CREATE TABLE ' + getTableName(table) + ' (' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType()).join(',') + ')');
  }
  f.db.prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('first', 'session-a', 'user', 'First request', 1);
  const reader = createHostReviewEvidence({
    isOwnerCurrent: stamp => stamp.ownerGeneration === f.owner().ownerGeneration,
    isOwnerBoundaryPending: () => false,
    getWorktree: () => ({ getForSession: async () => null }),
  });
  const ctx = { caller: 'local' as const, signal: new AbortController().signal, owner: f.owner() };
  const index = fs.readFileSync(path.join(f.repo, '.git/index'));
  await reader.withEvidence(ctx, 'session-a', async evidence => {
    const before = await evidence.readReviewContextFingerprint('session-a');
    f.db.prepare("UPDATE messages SET content = 'Changed request' WHERE id = 'first'").run();
    assert.notEqual(await evidence.readReviewContextFingerprint('session-a'), before);
    await assert.rejects(evidence.readReviewContextFingerprint('session-detached'), /PERMISSION_DENIED/);
    const snapshot = await evidence.readReviewWorkspaceSnapshot('session-a');
    assert.ok(snapshot?.workspace.dirty);
    assert.ok(snapshot.fingerprint);
    assert.ok(await evidence.reviewWorkspaceFingerprintIsCurrent('session-a', snapshot.fingerprint));
    assert.deepEqual(fs.readFileSync(path.join(f.repo, '.git/index')), index);
    const cache = createImageCacheStore(() => f.profile);
    for (const id of ['session-a', 'session-detached']) {
      fs.mkdirSync(cache.getSessionDir(id), { recursive: true });
      fs.writeFileSync(path.join(cache.getSessionDir(id), 'photo.png'), Buffer.from(PNG_A, 'base64'));
    }
    assert.equal((await evidence.resolveReviewArtifactPath('xdt-image://session-a/photo.png', f.repo))?.managed, true);
    assert.equal(await evidence.resolveReviewArtifactPath('xdt-image://session-detached/photo.png', f.repo), null);
    const hash = 'a'.repeat(64);
    const url = hostBlobStore.blobUrl(hash, '.png');
    const blob = hostBlobStore.resolveSafe(url);
    fs.mkdirSync(path.dirname(blob.absPath), { recursive: true });
    fs.writeFileSync(blob.absPath, Buffer.from(PNG_B, 'base64'));
    assert.equal(await evidence.resolveReviewArtifactPath(url, f.repo), null);
    f.db.prepare('INSERT INTO media_refs (hash, origin_session_id) VALUES (?, ?)').run(hash, 'session-a');
    assert.equal((await evidence.resolveReviewArtifactPath(url, f.repo))?.absPath, blob.absPath);
  });
  await assert.rejects(reader.withEvidence(ctx, 'session-remote', async () => assert.fail()), /NOT_FOUND/);
  await reader.withEvidence(ctx, 'session-a', async evidence => {
    const setRemote = f.db.prepare('UPDATE sessions SET remote_host_id = ? WHERE id = ?');
    setRemote.run('ssh-fixture', 'session-a');
    try {
      await assert.rejects(evidence.readReviewWorkspaceSnapshot('session-a'), /Review evidence requires a local source/);
    } finally {
      setRemote.run(null, 'session-a');
    }
  });
  let restore: (() => void) | undefined;
  try {
    await assert.rejects(reader.withEvidence(ctx, 'session-a', async evidence => {
      restore = f.swapClient();
      await evidence.readReviewContextFingerprint('session-a');
    }), /OWNER_CHANGED/);
  } finally { restore?.(); }
});

test('a saturated PDF queue keeps an authorized inline attachment encoded until admission', async t => {
  const f = await fixture(t);
  f.db.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run('session-a');
  f.db.exec('CREATE TABLE messages (' + Object.values(getTableColumns(messages))
    .map(column => column.name + ' ' + column.getSQLType()).join(',') + ')');
  const reader = createHostReviewEvidence({ isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false,
    getWorktree: () => ({ getForSession: async () => null }) });
  const ctx = { caller: 'local' as const, signal: new AbortController().signal, owner: f.owner() };
  const base64 = Buffer.from(reviewPdfFixture()).toString('base64');
  const attachments = [{ name: 'inline.pdf', category: 'pdf' as const, base64 }];
  const grant = await authorizeReviewExplicitArtifacts({ workingDir: f.repo, attachments,
    resolvePath: async () => null, confirm: async () => true });
  const load = () => reader.withEvidence(ctx, 'session-a', evidence => evidence.loadReviewEvidence({
    sourceSessionId: 'session-a', workingDir: f.repo, attachments, explicitArtifactGrant: grant,
  }));
  const decode = t.mock.method(Buffer, 'from');
  const decoded = () => decode.mock.calls.filter(call => call.arguments[0] === base64).length;
  const stop = new AbortController();
  const run = hostReviewPdf.extractor(stop.signal);
  const limits = { maxInputBytes: 1024, maxPages: 1, timeoutMs: 5000 };
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Uint8Array>();
  const active = assert.rejects(run(() => { entered.resolve(); return late.promise; }, 500, limits), /abort/i);
  await entered.promise;
  const queued = assert.rejects(run(async () => assert.fail('cancelled waiter read its snapshot'), 500, limits), /cancel/i);
  try {
    const busy = await load();
    assert.ok(busy.artifactWarnings.some(warning => warning.message.includes('busy')));
    assert.equal(decoded(), 0);
  } finally {
    stop.abort();
    late.resolve(reviewPdfFixture());
    await Promise.all([active, queued]);
  }
  const accepted = await load();
  assert.equal(decoded(), 1);
  assert.ok(accepted.artifactExcerpts.some(excerpt => excerpt.content.includes('Host PDF package')));
});

test('explicitly selected external review workspace is authorized only for that review operation', async t => {
  const f = await fixture(t);
  const nonGitDir = path.join(f.root, 'plain-dir');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const selectedRepo = path.join(f.root, 'selected-outside-repo');
  fs.mkdirSync(selectedRepo, { recursive: true });
  f.git(selectedRepo, 'init', '-q', '-b', 'main');
  f.git(selectedRepo, 'config', '--local', 'core.autocrlf', 'false');
  f.git(selectedRepo, 'config', '--local', 'core.eol', 'lf');
  fs.writeFileSync(path.join(selectedRepo, 'note.txt'), 'before\n');
  f.git(selectedRepo, 'add', 'note.txt');
  f.git(selectedRepo, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(selectedRepo, 'note.txt'), 'after\n');
  const unrelatedOutside = path.join(f.root, 'outside');
  const escapedSelection = path.join(f.root, 'escape-gitfile');
  f.db.prepare("INSERT INTO sessions (id, status, title, agent_kind, workspace_kind, working_dir, project_dir, remote_host_id, created_at, updated_at) VALUES (?, 'active', 'Plain', 'codex', 'project', ?, ?, NULL, 1, 1)")
    .run('session-nongit', nonGitDir, nonGitDir);
  for (const table of [messages, mediaRefs]) {
    f.db.exec('CREATE TABLE IF NOT EXISTS ' + getTableName(table) + ' (' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType()).join(',') + ')');
  }
  const reader = createHostReviewEvidence({
    isOwnerCurrent: stamp => stamp.ownerGeneration === f.owner().ownerGeneration,
    isOwnerBoundaryPending: () => false,
    getWorktree: () => ({ getForSession: async () => null }),
  });
  const ctx = { caller: 'local' as const, signal: new AbortController().signal, owner: f.owner() };
  await reader.withEvidence(ctx, 'session-nongit', async (evidence, authorizeWorkspace) => {
    await assert.rejects(
      withSessionReviewWorkspace('session-nongit', selectedRepo, () => evidence.readReviewWorkspaceSnapshot('session-nongit')),
      /PERMISSION_DENIED/,
    );
    authorizeWorkspace(selectedRepo);
    const snapshot = await withSessionReviewWorkspace('session-nongit', selectedRepo, () => evidence.readReviewWorkspaceSnapshot('session-nongit'));
    assert.equal(snapshot?.workspace.dirty, true);
    assert.ok(snapshot?.fingerprint);
    assert.equal(
      await withSessionReviewWorkspace('session-nongit', selectedRepo, () => evidence.reviewWorkspaceFingerprintIsCurrent('session-nongit', snapshot.fingerprint)),
      true,
    );
    await assert.rejects(
      withSessionReviewWorkspace('session-nongit', unrelatedOutside, () => evidence.readReviewWorkspaceSnapshot('session-nongit')),
      /PERMISSION_DENIED/,
    );
    authorizeWorkspace(escapedSelection);
    await assert.rejects(
      withSessionReviewWorkspace('session-nongit', escapedSelection, () => evidence.readReviewWorkspaceSnapshot('session-nongit')),
      /PERMISSION_DENIED/,
    );
  });
  await reader.withEvidence(ctx, 'session-nongit', async evidence => {
    await assert.rejects(
      withSessionReviewWorkspace('session-nongit', selectedRepo, () => evidence.readReviewWorkspaceSnapshot('session-nongit')),
      /PERMISSION_DENIED/,
    );
  });
  const basis = { version: 1 as const };
  const ports = {
    admission: { readOwnerStamp: f.owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {} },
    runtime: { getAgentGraph: () => null, serverDeps: { createSession: async () => ({ id: 'unused' }) }, isPiSelectionInvalid: () => false, assertProviderExecutionSupported() {}, admitLocalRoute: async () => {}, readStoredSession: async () => null },
    userDataDir: f.profile,
    processOwner: await getLiveReviewOwner(),
    currentSession: () => undefined,
    readResult: async () => '',
    drain: async () => {},
    warn() {},
  };
  const prepared = await reader.withEvidence(ctx, 'session-nongit', (evidence, authorizeWorkspace) =>
    prepareHostReview('session-nongit', 'child-selected', undefined, [], evidence, ports, () => {}, async method => {
      if (method === 'workspace') return selectedRepo;
      return true;
    }, basis, authorizeWorkspace));
  try {
    assert.equal(prepared.workspace?.workingDir, selectedRepo);
    assert.match(prepared.prompt, /after/);
    const launch = await prepared.prepareLaunch();
    assert.equal(await launch.verifyBeforeStart(), null);
    assert.equal(await launch.verifyBeforePublish(), null);
  } finally {
    await prepared.cleanup?.();
  }
});

test('host review describe omits sourceStamp for non-Codex or remote live sessions', async t => {
  const f = await fixture(t);
  f.db.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run('session-a');
  let liveSession: Record<string, unknown> | undefined = { id: 'session-a', agentKind: 'claude-code', sdkSessionId: 'cc-live-1' };
  const assembly = testAssemblyContext({
    profileDir: f.profile,
    localDbAdmission: { readOwnerStamp: f.owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {} },
    gitReview: { getWorktree: () => ({ getForSession: async () => null }) },
    reviewStart: {
      session: (id: string) => (id === 'session-a' ? liveSession : undefined) as never,
      queue: {} as never,
      send: (async () => ({ accepted: false })) as never,
      window: async () => true,
      warn() {},
    },
  });
  const invoke = bindHostReview(assembly);
  const caller = { caller: 'local' as const, callerDocument: 'doc-1', signal: new AbortController().signal, owner: f.owner() };
  const ccDesc = await invoke([{ step: 'describe', source: 'session-a' }], caller) as { sourceStamp: string | null };
  assert.equal(ccDesc.sourceStamp, null);
  liveSession = { id: 'session-a', agentKind: 'codex', sdkSessionId: 'codex-live-1', remoteHostId: 'ssh-1' };
  const remoteDesc = await invoke([{ step: 'describe', source: 'session-a' }], caller) as { sourceStamp: string | null };
  assert.equal(remoteDesc.sourceStamp, null);
  liveSession = { id: 'session-a', agentKind: 'codex', sdkSessionId: 'codex-live-1' };
  const codexDesc = await invoke([{ step: 'describe', source: 'session-a' }], caller) as { sourceStamp: string | null };
  assert.match(String(codexDesc.sourceStamp), /\/codex-live-1$/);
});
