import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import type { ExecOpts, ExecResult } from '@cindy/maker-remote-ssh';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { readFileChunk, statEntry } from '../../../../packages/file-browser-core/src/scanner.ts';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.ts';
import {
  readReviewBranchDiff, readReviewCommitDiff, readReviewCommits, readReviewData, readReviewFileDiff,
  readReviewImagePreview, readReviewMarkdownPreview, readReviewSummary, resolveReviewOpenTarget,
} from '../../../desktop/src/main/git-review/readCore.ts';
import { defaultScopeResolverDeps, resolveReviewScope } from '../../../desktop/src/main/git-review/scopeResolver.ts';
import {
  createSshPreviewReaderDeps, withSessionReviewExecution, type SshReviewBackendDeps, type SshReviewHost,
} from '../../../desktop/src/main/git-review/sshReviewBackendCore.ts';
import { readStatus } from '../../../desktop/src/main/git-review/statusReader.ts';
import type { FileDiff, GitReviewDeps, ReviewScope } from '../../../desktop/src/main/git-review/types.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { GitReadAdmission } from '../agent/git-read-admission.ts';
import {
  buildRemoteFileCommand, createExecReviewFileBrowser, createHostSshReviewDeps, type GitReviewSshHost, type GitReviewSshPool,
} from '../agent/git-review-ssh.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitReviewIpcBindings } from './git-review.ts';

const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const HOST_ID = 'ssh-fixture';

const windowsLoopback = process.platform === 'win32';

function remoteFixturePath(localPath: string): string {
  if (!windowsLoopback) return localPath;
  return localPath.replace(/\\/g, '/').replace(/^([A-Z]):/i, (_, drive: string) => '/' + drive.toLowerCase());
}

const windowsGitLoopback = [
  'git() {',
  '  if [[ "\${*: -2}" == "rev-parse --show-toplevel" ]]; then',
  '    local root; root=$(command git "$@") || return',
  '    if [[ "$root" =~ ^([A-Za-z]):(/.*)$ ]]; then',
  '      printf "/%s%s\\n" "${BASH_REMATCH[1],,}" "${BASH_REMATCH[2]}"',
  '    else',
  '      return 1',
  '    fi',
  '  else',
  '    command git "$@"',
  '  fi',
  '}',
  'export -f git',
].join('\n');

function loopbackExec(home: string, env: Record<string, string> = {}) {
  const shell = windowsLoopback ? resolvePosixShell('bash') : '/bin/sh';
  assert.ok(shell, 'Git for Windows Bash is required for SSH loopback tests');
  const shellEnv = {
    ...(windowsLoopback ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: windowsLoopback
      ? [path.resolve(path.dirname(shell), '../usr/bin'), process.env.PATH].join(path.delimiter)
      : process.env.PATH ?? '/usr/bin:/bin',
    HOME: remoteFixturePath(home), LANG: windowsLoopback ? 'C.UTF-8' : 'C', ...env,
  };
  return (command: string, opts: ExecOpts = {}): Promise<ExecResult> => {
    opts.beforeDispatch?.();
    opts.signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn(shell, ['-c', windowsLoopback ? windowsGitLoopback + '\n' + command : command], {
        env: shellEnv,
        cwd: home,
        signal: opts.signal,
        timeout: opts.timeoutMs,
      });
      const limit = opts.maxOutputBytes ?? Number.POSITIVE_INFINITY;
      let stdout = '';
      let stderr = '';
      let truncated = false;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length + chunk.length > limit) {
          truncated = true;
          stdout += chunk.slice(0, Math.max(0, limit - stdout.length));
        } else stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ stdout, stderr, exitCode: code, signal, truncated }));
      child.stdin.on('error', reject);
      child.stdin.end(opts.input || undefined);
    });
  };
}

function createFakePool(home: string) {
  const state = {
    status: 'ready',
    held: false,
    failure: null as string | null,
    dials: 0,
    interactiveDials: 0,
    execs: [] as ExecOpts[],
    beforeExec: undefined as (() => void) | undefined,
    afterExec: undefined as (() => void) | undefined,
    onDial: undefined as (() => void) | undefined,
    exec: loopbackExec(home),
  };
  const host: GitReviewSshHost = {
    getStatus: () => state.status,
    async exec(command, opts = {}) {
      state.execs.push(opts);
      state.beforeExec?.();
      const result = await state.exec(command, opts);
      state.afterExec?.();
      return result;
    },
  };
  let current: GitReviewSshHost | undefined = host;
  const holdCheck = () => {
    if (state.held) throw createIpcError('PRECONDITION_FAILED', 'Profile is held');
  };
  const pool: GitReviewSshPool & { connect(): Promise<GitReviewSshHost> } = {
    get: id => (id === HOST_ID ? current : undefined),
    captureAdmission: () => { holdCheck(); return holdCheck; },
    async connectForCatalog(id, signal) {
      state.dials++;
      state.onDial?.();
      signal?.throwIfAborted();
      if (state.failure) throw createIpcError(state.failure as 'SSH_CONNECT_FAILED', `refused for ${home}`);
      if (id !== HOST_ID) throw createIpcError('SSH_HOST_NOT_FOUND', 'SSH alias was not found');
      return host;
    },
    async connect() {
      state.interactiveDials++;
      return host;
    },
  };
  return { pool, host, state, swap: () => { current = { ...host }; }, restore: () => { current = host; } };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-6k3-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => { const at = path.join(root, name); fs.mkdirSync(at, { recursive: true }); return at; };
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const home = dir('remote-home');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home } }).trim();

  const repo = dir('remote-repo');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', '--local', 'core.autocrlf', 'false');
  write(path.join(repo, 'tracked.txt'), 'one\ntwo\nthree\n');
  write(path.join(repo, 'docs/guide.md'), '# Guide\n\nhello\n');
  write(path.join(repo, 'logo.png'), Buffer.from(PNG_A, 'base64'));
  write(path.join(repo, 'old-name.txt'), 'rename me\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'initial');
  git(repo, 'switch', '-q', '-c', 'feature');
  write(path.join(repo, 'tracked.txt'), 'one\nTWO\nthree\n');
  git(repo, 'commit', '-q', '-am', 'feature change');
  const featureOid = git(repo, 'rev-parse', 'HEAD');
  write(path.join(repo, 'tracked.txt'), 'one\nTWO\nthree\nfour\n');
  git(repo, 'add', 'tracked.txt');
  write(path.join(repo, 'tracked.txt'), 'zero\none\nTWO\nthree\nfour\n');
  git(repo, 'mv', 'old-name.txt', 'new-name.txt');
  write(path.join(repo, 'docs/guide.md'), '# Guide\n\nhello  world\n');
  write(path.join(repo, 'logo.png'), Buffer.from(PNG_B, 'base64'));
  write(path.join(repo, 'untracked.txt'), 'new\n');
  write(path.join(repo, 'odd name \'$(touch pwned)\'.txt'), 'quoted\n');
  const plain = dir('remote-plain');

  const profile = dir('profile');
  configureUserDataDir(profile);
  configureAppDataDir(dir('app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const db = new Database(path.join(profile, 'owner-a.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const insert = db.prepare('INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)');
  const remoteRepo = remoteFixturePath(repo);
  const remotePlain = remoteFixturePath(plain);
  insert.run('session-ssh', 'idle', 'project', remoteRepo, remoteRepo, HOST_ID);
  insert.run('session-ssh-plain', 'idle', 'project', remotePlain, remotePlain, HOST_ID);
  insert.run('session-ssh-relative', 'idle', 'project', 'relative/dir', 'relative/dir', HOST_ID);
  const owner = { dataOwnerId: 'synthetic-a', ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));

  const fake = createFakePool(home);
  let ownerCurrent = true;
  let withPool = true;
  const bindings = gitReviewIpcBindings({
    getWorktree: () => ({ getForSession: async () => null }),
    getSshPool: () => (withPool ? fake.pool : null),
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => ownerCurrent && stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
  });
  const route = createHostIpcRoute({
    instanceId: 'host-6k3', entries: HOST_IPC_FAMILIES['git-review'], readOwnerStamp: () => owner, bindings,
    assertWritable: () => {}, log: () => {},
  });
  const call = async (channel: string, payload: unknown) => {
    const response = await route.handle({
      channel, caller: 'local-api:host-6k3', body: { args: [payload], owner: { ...owner } },
      headers: { 'x-cindy-host-instance': 'host-6k3', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) },
    });
    return response.body as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
  };
  const read = async (channel: string, payload: unknown) => {
    const body = await call(channel, payload);
    assert.equal(body.ok, true, `${channel} ${JSON.stringify(body.error)}`);
    return JSON.parse(JSON.stringify(body.result));
  };

  const directHost: SshReviewHost = { exec: loopbackExec(home) };
  const localWorkdirs = new Map([[remoteRepo, repo], [remotePlain, plain]]);
  const directDeps: SshReviewBackendDeps = {
    getSessionRow: defaultScopeResolverDeps().getSessionRow,
    ensureHostReady: async () => {},
    getHost: () => directHost,
    getFileBrowser: () => ({
      async request(_hostId, method, params) {
        const { workdir, relPath, offset, length } = params as { workdir: string; relPath: string; offset: number; length: number };
        const localWorkdir = localWorkdirs.get(workdir);
        assert.ok(localWorkdir, 'Unexpected loopback repository path');
        if (method === 'stat') return statEntry(localWorkdir, relPath);
        const chunk = await readFileChunk(localWorkdir, relPath, offset, length);
        return { dataBase64: chunk.data.toString('base64'), eof: chunk.eof, size: chunk.size, mtimeMs: chunk.mtimeMs };
      },
    }),
  };
  const panel: GitReviewDeps = {
    resolveScope: id => resolveReviewScope(id, defaultScopeResolverDeps(), 'git-and-svn'), readStatus, readDiffs,
  };
  const gitOnly = { resolveScope: (id: string) => resolveReviewScope(id) };
  const preview = { ...gitOnly, createRemotePreviewDeps: createSshPreviewReaderDeps };
  const direct = <T>(sessionId: string, task: () => Promise<T>) => withSessionReviewExecution(sessionId, task, directDeps);

  return {
    root, home, repo, remoteRepo, featureOid, fake, bindings, owner, call, read, panel, gitOnly, preview, direct,
    setOwnerCurrent: (value: boolean) => { ownerCurrent = value; },
    setWithPool: (value: boolean) => { withPool = value; },
  };
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value));

test('every panel read of an SSH session over the Host equals the direct SSH reader on the same repository', async t => {
  t.mock.method(performance, 'now', () => 0);
  const f = await fixture(t);
  const id = 'session-ssh';
  const cases: Array<[string, Record<string, unknown>, () => Promise<unknown>]> = [
    ['git-review:get', { sessionId: id }, () => readReviewData(id, { ignoreWhitespace: false }, f.panel)],
    ['git-review:get', { sessionId: id, ignoreWhitespace: true }, () => readReviewData(id, { ignoreWhitespace: true }, f.panel)],
    ['git-review:summary', { sessionId: id }, () => readReviewSummary(id, f.panel)],
    ['git-review:commits', { sessionId: id, baseRef: 'main' }, () => readReviewCommits(id, 'main', f.gitOnly)],
    ['git-review:commit-diff', { sessionId: id, oid: f.featureOid }, () => readReviewCommitDiff(id, f.featureOid, { ignoreWhitespace: false }, f.gitOnly)],
    ['git-review:branch-diff', { sessionId: id, baseRef: 'main' }, () => readReviewBranchDiff(id, 'main', { ignoreWhitespace: false }, f.gitOnly)],
    ['git-review:get', { sessionId: 'session-ssh-plain' }, () => readReviewData('session-ssh-plain', { ignoreWhitespace: false }, f.panel)],
    ['git-review:get', { sessionId: 'session-ssh-relative' }, () => readReviewData('session-ssh-relative', { ignoreWhitespace: false }, f.panel)],
    ...([
      { source: 'staged', path: 'tracked.txt' }, { source: 'unstaged', path: 'tracked.txt' },
      { source: 'unstaged', path: 'untracked.txt' }, { source: 'staged', path: 'new-name.txt', oldPath: 'old-name.txt' },
      { source: 'commit', path: 'tracked.txt', commitOid: f.featureOid }, { source: 'branch', path: 'tracked.txt', branchBaseRef: 'main' },
    ] as const).map(request => ['git-review:file-diff', { sessionId: id, ...request },
      () => readReviewFileDiff(id, { oldPath: null, commitOid: null, branchBaseRef: null, ignoreWhitespace: false, ...request }, f.panel)] as [string, Record<string, unknown>, () => Promise<unknown>]),
  ];
  for (const [channel, payload, read] of cases) {
    const sessionId = payload.sessionId as string;
    assert.deepEqual(await f.read(channel, payload), json(await f.direct(sessionId, read)), `${channel} ${JSON.stringify(payload)}`);
  }
  const data = await f.read('git-review:get', { sessionId: id });
  assert.equal(data.scope.source, 'remote');
  assert.equal(data.scope.disabledReason, null);
  assert.ok(data.diffs.unstaged.some((diff: FileDiff) => diff.path.startsWith('odd name')));
  const logo = data.diffs.unstaged.find((diff: FileDiff) => diff.path === 'logo.png');
  const image = await f.read('git-review:image-preview', { sessionId: id, diff: logo });
  assert.equal(image.new.present, true);
  assert.match(image.new.dataUrl, /^data:image\/png;base64,/);
  assert.deepEqual(image, json(await f.direct(id, () =>
    readReviewImagePreview(id, { diff: logo, commitOid: null, branchBaseRef: null }, f.preview))));
  const guide = data.diffs.unstaged.find((diff: FileDiff) => diff.path === 'docs/guide.md');
  const markdown = await f.read('git-review:markdown-preview', { sessionId: id, diff: guide });
  assert.equal(markdown.content, '# Guide\n\nhello  world\n');
  assert.equal(markdown.baseDir, null);
  assert.deepEqual(markdown, json(await f.direct(id, () =>
    readReviewMarkdownPreview(id, { diff: guide, commitOid: null, branchBaseRef: null }, f.preview))));

  assert.equal(f.fake.state.interactiveDials, 0);
  assert.ok(f.fake.state.dials > 0);
  assert.ok(f.fake.state.execs.length > 0);
  for (const opts of f.fake.state.execs) {
    assert.ok(opts.signal instanceof AbortSignal);
    assert.ok(opts.timeoutMs! > 0 && opts.timeoutMs! <= 10_000, `timeout ${opts.timeoutMs}`);
  }
  assert.equal(fs.existsSync(path.join(f.home, 'pwned')), false);
  assert.equal(fs.existsSync(path.join(f.repo, 'pwned')), false);
});

test('an SSH host that needs a fingerprint, a passphrase, the agent or a new key answers its own code and never prompts', async t => {
  const f = await fixture(t);
  for (const code of ['SSH_HOST_UNVERIFIED', 'SSH_PASSPHRASE_REQUIRED', 'SSH_AGENT_UNAVAILABLE', 'SSH_HOST_KEY_MISMATCH', 'SSH_AUTH_FAILED']) {
    f.fake.state.failure = code;
    f.fake.state.execs.length = 0;
    for (const channel of ['git-review:get', 'git-review:summary', 'git-review:commits']) {
      const body = await f.call(channel, { sessionId: 'session-ssh' });
      assert.equal(body.error?.code, code, `${code} ${channel}`);
      assert.doesNotMatch(JSON.stringify(body), new RegExp(f.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.equal(f.fake.state.execs.length, 0);
  }
  assert.equal(f.fake.state.interactiveDials, 0);
});

test('a profile hold, an account change or a missing SSH runtime stops the read before or right after the dial', async t => {
  const f = await fixture(t);
  f.fake.state.held = true;
  const held = await f.call('git-review:get', { sessionId: 'session-ssh' });
  assert.equal(held.error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.fake.state.dials, 0);
  f.fake.state.held = false;

  f.fake.state.onDial = () => f.setOwnerCurrent(false);
  const switched = await f.call('git-review:get', { sessionId: 'session-ssh' });
  assert.equal(switched.error?.code, 'OWNER_CHANGED');
  assert.equal(f.fake.state.execs.length, 0);
  f.fake.state.onDial = undefined;
  f.setOwnerCurrent(true);

  f.fake.state.onDial = () => { f.fake.state.held = true; };
  const heldDuringDial = await f.call('git-review:get', { sessionId: 'session-ssh' });
  assert.equal(heldDuringDial.error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.fake.state.execs.length, 0);
  f.fake.state.onDial = undefined;
  f.fake.state.held = false;

  f.setWithPool(false);
  const missing = await f.call('git-review:get', { sessionId: 'session-ssh' });
  assert.equal(missing.error?.code, 'SSH_NOT_CONNECTED');
  f.setWithPool(true);
  assert.equal((await f.read('git-review:get', { sessionId: 'session-ssh' })).scope.disabledReason, null);
});

test('a connection that drops, is replaced or changes account mid-read never returns a partial answer', async t => {
  const f = await fixture(t);
  let execs = 0;
  f.fake.state.beforeExec = () => { if (++execs === 3) f.fake.state.status = 'reconnecting'; };
  const dropped = await f.call('git-review:get', { sessionId: 'session-ssh' });
  assert.equal(dropped.error?.code, 'SSH_NOT_CONNECTED');
  f.fake.state.status = 'ready';

  execs = 0;
  f.fake.state.beforeExec = () => { if (++execs === 3) f.fake.swap(); };
  const replaced = await f.call('git-review:get', { sessionId: 'session-ssh' });
  assert.equal(replaced.error?.code, 'SSH_NOT_CONNECTED');
  f.fake.restore();

  for (const at of [1, 3, 6]) {
    execs = 0;
    f.fake.state.beforeExec = () => { if (++execs === at) f.setOwnerCurrent(false); };
    const late = await f.call('git-review:get', { sessionId: 'session-ssh' });
    assert.equal(late.error?.code, 'OWNER_CHANGED', `owner changed at exec ${at}`);
    assert.equal(late.result, undefined);
    assert.equal(execs, at, `no SSH command after the owner changed at exec ${at}`);
    f.setOwnerCurrent(true);
  }
  f.fake.state.beforeExec = undefined;
  assert.equal((await f.read('git-review:summary', { sessionId: 'session-ssh' })).disabledReason, null);
});

for (const batchFallback of [false, true]) test(`a connection replaced or an account changed while a dispatched command runs never delivers its answer${batchFallback ? ' after an optional batch query fails' : ''}`, async t => {
  t.mock.method(performance, 'now', () => 0);
  const f = await fixture(t);
  const liveExec = f.fake.state.exec;
  let fallbackInjected = false;
  for (const channel of ['git-review:summary', 'git-review:get']) {
    const replies = new Map<string, Promise<ExecResult>>();
    f.fake.state.exec = async (command, opts = {}) => {
      opts.beforeDispatch?.();
      opts.signal?.throwIfAborted();
      const key = JSON.stringify([command, opts.input ?? null]);
      let reply = replies.get(key);
      if (!reply) {
        if (batchFallback && !fallbackInjected && command.includes(`'${Buffer.from('--batch-check=%(objecttype) %(objectsize)').toString('base64')}'`)) {
          fallbackInjected = true;
          reply = Promise.resolve({ stdout: '', stderr: 'Optional batch query failed', exitCode: 1, signal: null });
        } else {
          reply = liveExec(command, opts);
        }
        replies.set(key, reply);
      }
      return { ...await reply };
    };
    f.fake.state.execs.length = 0;
    await f.read(channel, { sessionId: 'session-ssh' });
    const total = f.fake.state.execs.length;
    assert.ok(total > 1, channel);
    for (const at of [1, total]) {
      let execs = 0;
      f.fake.state.afterExec = () => { if (++execs === at) f.fake.swap(); };
      const replaced = await f.call(channel, { sessionId: 'session-ssh' });
      assert.equal(replaced.error?.code, 'SSH_NOT_CONNECTED', `${channel} replaced during exec ${at} of ${total}`);
      assert.equal(replaced.result, undefined);
      assert.equal(execs, at, `${channel} sent no command after the replacement at exec ${at}`);
      f.fake.restore();
    }
    let execs = 0;
    f.fake.state.afterExec = () => { if (++execs === total) f.setOwnerCurrent(false); };
    const late = await f.call(channel, { sessionId: 'session-ssh' });
    assert.equal(late.error?.code, 'OWNER_CHANGED', `${channel} owner changed during the last exec`);
    assert.equal(late.result, undefined);
    assert.equal(execs, total, `${channel} reached the last command before the account changed`);
    f.setOwnerCurrent(true);
  }
  assert.equal(fallbackInjected, batchFallback);
  f.fake.state.afterExec = undefined;
  f.fake.state.exec = liveExec;
  assert.equal((await f.read('git-review:summary', { sessionId: 'session-ssh' })).disabledReason, null);
});

test('open-target refuses an SSH session like the direct reader, before any dial or remote command', async t => {
  const f = await fixture(t);
  const direct = await f.direct('session-ssh', () => resolveReviewOpenTarget('session-ssh', 'tracked.txt', f.gitOnly))
    .catch((error: Error) => error.message);
  assert.match(String(direct), /^\[PRECONDITION_FAILED\] Opening files is unavailable for SSH workspace review/);
  for (const failure of [null, 'SSH_HOST_UNVERIFIED']) {
    f.fake.state.failure = failure;
    const dials = f.fake.state.dials;
    const execs = f.fake.state.execs.length;
    const body = await f.call('git-review:open-target', { sessionId: 'session-ssh', path: 'tracked.txt' });
    assert.equal(body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(body));
    assert.match(body.error!.message, /Opening files is unavailable for SSH workspace review/);
    assert.doesNotMatch(JSON.stringify(body), /remote-repo|ssh-fixture/);
    assert.equal(f.fake.state.dials, dials);
    assert.equal(f.fake.state.execs.length, execs);
  }
  f.fake.state.failure = null;
  assert.equal(f.fake.state.interactiveDials, 0);
});

test('the SSH read shares the request budget and stops issuing commands once the request is cancelled', async t => {
  const f = await fixture(t);
  const admission = { owner: f.owner, client: null, assertCurrent() {} } as unknown as GitReadAdmission;
  const row = { id: 'session-ssh', workingDir: f.remoteRepo, worktreePath: null, remoteHostId: HOST_ID };

  const controller = new AbortController();
  const session = createHostSshReviewDeps({
    pool: f.fake.pool, row, admission, signal: controller.signal, deadlineAtMs: performance.now() + 400,
  });
  await session.deps.ensureHostReady(HOST_ID);
  const host = session.deps.getHost(HOST_ID);
  f.fake.state.execs.length = 0;
  await host.exec('true', { timeoutMs: 30_000 });
  assert.ok(f.fake.state.execs[0]!.timeoutMs! <= 400);
  assert.equal(f.fake.state.execs[0]!.signal?.aborted, false);
  controller.abort();
  await assert.rejects(host.exec('true'));
  assert.equal(f.fake.state.execs.length, 1);

  let clock = performance.now();
  const exhausted = createHostSshReviewDeps({
    pool: f.fake.pool, row, admission, signal: new AbortController().signal, deadlineAtMs: clock + 1_000,
  });
  await exhausted.deps.ensureHostReady(HOST_ID);
  t.mock.method(performance, 'now', () => clock);
  clock += 1_001;
  await assert.rejects(exhausted.deps.getHost(HOST_ID).exec('true'), /time budget/);
  const dialsBefore = f.fake.state.dials;
  const late = createHostSshReviewDeps({
    pool: f.fake.pool, row, admission, signal: new AbortController().signal, deadlineAtMs: clock - 1,
  });
  await assert.rejects(late.deps.ensureHostReady(HOST_ID), /time budget/);
  assert.equal(f.fake.state.dials, dialsBefore);
  t.mock.restoreAll();
  assert.equal(f.fake.state.execs.length, 1);

  const cancelled = new AbortController();
  const ctx = { owner: f.owner, signal: cancelled.signal, caller: 'local' } as unknown as HostIpcHandlerContext;
  let seen = 0;
  f.fake.state.beforeExec = () => { if (++seen === 2) cancelled.abort(); };
  await assert.rejects(async () => f.bindings['git-review:get']!([{ sessionId: 'session-ssh' }], ctx));
  assert.equal(seen, 2);
});

test('SSH file stat and chunk commands anchor the basename to the validated working directory', () => {
  for (const mode of ['stat', 'chunk'] as const) {
    const relPath = 'docs/guide\n';
    const command = buildRemoteFileCommand(mode, '/repo', relPath, 0, 64);
    assert.match(command, /case "\$PWD\/" in [^\n]+\ntarget=\.\/\$base\n/);
    assert.ok(command.includes("'" + Buffer.from(relPath).toString('base64') + "'"));
  }
});

test('the one-shot SSH file read stays inside the repository and reads exact bytes', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside secret\n');
  const big = randomBytes(2 * 1024 * 1024 + 123);
  fs.writeFileSync(path.join(f.repo, 'blob.bin'), big);
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(f.repo, 'link-out.txt'));
  fs.symlinkSync('tracked.txt', path.join(f.repo, 'link-in.txt'));
  fs.symlinkSync(outside, path.join(f.repo, 'linked-dir'), 'dir');
  const names = ['quote \'it\'.txt', '$(touch pwned).txt', '-dash.txt', '空 格.txt'];
  if (!windowsLoopback) names.push('line\nbreak.txt', 'trailing\n');
  for (const name of names) fs.writeFileSync(path.join(f.repo, name), `content of ${JSON.stringify(name)}`);
  const browser = createExecReviewFileBrowser({ exec: loopbackExec(f.home) });
  const chunk = (relPath: string, offset = 0, length = 1024 * 1024) =>
    browser.request(HOST_ID, 'readFileChunk', { workdir: f.remoteRepo, relPath, offset, length }) as Promise<{ dataBase64: string; eof: boolean; size: number }>;

  assert.deepEqual(await browser.request(HOST_ID, 'stat', { workdir: f.remoteRepo, relPath: 'docs' }), {
    type: 'directory', size: 0, mtimeMs: Math.floor(fs.statSync(path.join(f.repo, 'docs')).mtimeMs / 1000) * 1000,
  });
  assert.deepEqual(
    Buffer.from((await chunk('docs/guide.md')).dataBase64, 'base64'),
    fs.readFileSync(path.join(f.repo, 'docs/guide.md')),
  );
  const parts: Buffer[] = [];
  for (let offset = 0, eof = false; !eof;) {
    const next = await chunk('blob.bin', offset);
    parts.push(Buffer.from(next.dataBase64, 'base64'));
    offset += Buffer.from(next.dataBase64, 'base64').length;
    eof = next.eof;
    assert.equal(next.size, big.length);
  }
  assert.equal(parts.length, 3);
  assert.deepEqual(Buffer.concat(parts), big);
  for (const name of names) {
    assert.equal(Buffer.from((await chunk(name)).dataBase64, 'base64').toString(), `content of ${JSON.stringify(name)}`, name);
  }
  assert.equal(fs.existsSync(path.join(f.repo, 'pwned')), false);
  assert.equal(fs.existsSync(path.join(f.home, 'pwned')), false);

  for (const [relPath, reason] of [
    ['../outside/secret.txt', /outside the repository/], ['docs/../../outside/secret.txt', /outside the repository/],
    [remoteFixturePath(path.join(outside, 'secret.txt')), /outside the repository/], ['linked-dir/secret.txt', /outside the repository/],
    ['link-out.txt', /symbolic link/], ['link-in.txt', /symbolic link/], ['docs', /directory/], ['missing.txt', /unavailable/],
    ['', /outside the repository/], ['docs/', /outside the repository/], ['./tracked.txt', /outside the repository/],
  ] as const) {
    await assert.rejects(chunk(relPath), reason, relPath);
  }
  await assert.rejects(browser.request(HOST_ID, 'stat', { workdir: f.remoteRepo, relPath: 'link-out.txt' }), /symbolic link/);
  await assert.rejects(chunk('tracked.txt', -1), /invalid/);
  await assert.rejects(browser.request(HOST_ID, 'stat', { workdir: f.remoteRepo, relPath: 7 }), /invalid/);

  const oversize = path.join(f.repo, 'oversize.md');
  fs.writeFileSync(oversize, Buffer.alloc(5 * 1024 * 1024 + 1, 0x61));
  const growing = path.join(f.repo, 'growing.md');
  fs.writeFileSync(growing, Buffer.alloc(1024 * 1024 + 10, 0x62));
  const scope = { source: 'remote', workingDir: f.remoteRepo, repoRoot: f.remoteRepo } as ReviewScope;
  let reads = 0;
  const viaHost = (filePath: string) => withSessionReviewExecution('session-ssh', async () =>
    createSshPreviewReaderDeps(scope).readFile(filePath), {
    getSessionRow: async () => ({ id: 'session-ssh', workingDir: f.remoteRepo, worktreePath: null, remoteHostId: HOST_ID }),
    ensureHostReady: async () => {},
    getHost: () => ({ exec: loopbackExec(f.home) }),
    getFileBrowser: () => createExecReviewFileBrowser({
      exec: async (command, opts) => {
        if (++reads === 2) fs.writeFileSync(growing, Buffer.alloc(6 * 1024 * 1024, 0x62));
        return loopbackExec(f.home)(command, opts);
      },
    }),
  });
  for (const [mode, params] of [
    ['stat', { workdir: f.remoteRepo, relPath: 'tracked.txt' }],
    ['readFileChunk', { workdir: f.remoteRepo, relPath: 'tracked.txt', offset: 0, length: 1024 }],
  ] as const) {
    const cut = createExecReviewFileBrowser({
      exec: async (command, opts) => ({ ...(await loopbackExec(f.home)(command, opts)), truncated: true }),
    });
    await assert.rejects(cut.request(HOST_ID, mode, params), /read failed/, mode);
  }

  const postOpenProbe = [
    '[() {\n',
    '  if [[ "$1" == -L ]] && { : <&3; } 2>/dev/null; then printf "%s\\n" post-open-check >&2; return 0; fi\n',
    '  builtin [ "$@"\n',
    '}\n',
  ].join('');
  let sawPostOpenCheck = false;
  const postOpen = createExecReviewFileBrowser({
    async exec(command, opts) {
      const prefix = "bash -c '";
      assert.ok(command.startsWith(prefix));
      const instrumented = prefix + postOpenProbe + command.slice(prefix.length);
      const result = await loopbackExec(f.home)(instrumented, opts);
      sawPostOpenCheck = result.stderr.includes('post-open-check');
      assert.equal(result.stdout, '');
      return result;
    },
  });
  await assert.rejects(
    postOpen.request(HOST_ID, 'readFileChunk', { workdir: f.remoteRepo, relPath: 'tracked.txt', offset: 0, length: 1024 }),
    /symbolic link/,
  );
  assert.equal(sawPostOpenCheck, true);

  await assert.rejects(viaHost(remoteFixturePath(oversize)), /exceeds the read limit/);
  reads = 0;
  await assert.rejects(viaHost(remoteFixturePath(growing)), /exceeds the read limit/);
  assert.deepEqual(await viaHost(path.posix.join(f.remoteRepo, 'blob.bin')), big);
});
