import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import readline from 'node:readline';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { Session, type AgentSessionHandle } from '@cindy/maker-core';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { recentWorkdirs, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { holdError } from '../agent/profile-hold.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createHostMakerLifecycleHooks, LOGGER } from '../agent/runtime.ts';
import {
  _resetInMemoryBackgroundCheckoutStateForTests, awaitBackgroundCheckout, createWorktree, getForSession,
} from '../../../desktop/src/main/worktree/WorktreeManager.ts';
import {
  HOST_FAMILY_ASSEMBLY, HOST_INLINE_REPLY_SCOPES, assembleHostFamilies, createHostReplyScopes,
} from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitWorktreeIpcBindings } from './git-worktree.ts';
import { matchesPhysicalProjectSuffix } from './worktree-lifecycle.ts';
import { removeWorktreeDependencyPrep } from '../../../desktop/src/main/worktree/dependencyPrepCore.ts';
import type { WorktreeDependencyStatus } from '../../../desktop/src/shared/worktreeDependencies.ts';
import { parseReleasedRemoteWorktreeCreateResult } from '../../../desktop/src/renderer/features/cc-agent/__tests__/releasedRemoteWorktreeCreateParser.ts';
import { parseReleasedMobileWorktreeCreateResult } from '../../../mobile/src/__tests__/releasedMobileWorktreeCreateParser.ts';

function fingerprint(root: string) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const absolute = path.join(root, file);
    const entry = fs.lstatSync(absolute);
    const value = entry.isDirectory() ? null : entry.isSymbolicLink() ? fs.readlinkSync(absolute)
      : createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
    return { file: file.split(path.sep).join('/'), value };
  });
}

function checkedOutText(file: string) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-life-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockDir = path.join(root, 'tmp');
  fs.mkdirSync(lockDir);
  const previousTemp = (['TMPDIR', 'TEMP', 'TMP'] as const).map(name => [name, process.env[name]] as const);
  for (const [name] of previousTemp) process.env[name] = lockDir;
  t.after(() => {
    for (const [name, value] of previousTemp) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(lockDir, { recursive: true, force: true });
  });
  const profile = path.join(root, 'profile');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(profile);
  fs.mkdirSync(repo);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const commit = (dir: string) => {
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'fixture\n');
    git('-C', dir, 'add', 'tracked.txt');
    git('-C', dir, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'initial');
  };
  git('init', '-b', 'main');
  git('config', 'maintenance.autoDetach', 'false');
  commit(repo);
  const linked = path.join(repo, '.cindy-worktrees', 'linked');
  git('worktree', 'add', '-b', 'cindy/linked', linked, 'main');
  const outside = path.join(root, 'outside');
  git('worktree', 'add', '-b', 'outside', outside, 'main');
  const otherRepo = path.join(root, 'other-repo');
  fs.mkdirSync(otherRepo);
  git('-C', otherRepo, 'init', '-b', 'main');
  git('-C', otherRepo, 'config', 'maintenance.autoDetach', 'false');
  commit(otherRepo);

  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  let owner = { dataOwnerId: 'synthetic-a', ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration };

  const db = new Database(path.join(profile, 'cindy-fixture.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  db.exec('CREATE TABLE ' + getTableName(recentWorkdirs) + ' (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
  db.prepare("INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, worktree_path) VALUES ('session-a', 'running', 'project', ?, ?, ?)")
    .run(linked, repo, linked);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));

  const trail: string[] = [];
  let afterLifecycle: (() => void) | undefined;
  let beforeLifecycle: (() => void) | undefined;
  const hostLifecycle = createHostWorktreeLifecycle(profile);
  const lifecycle = new Proxy(hostLifecycle, { get(target, key, receiver) {
    const value: unknown = Reflect.get(target, key, receiver);
    if (typeof value !== 'function' || !/^(create|cancel|discard)/.test(String(key))) return value;
    return async (...args: unknown[]) => {
      beforeLifecycle?.();
      const started = performance.now();
      const note = (outcome: string) => trail.push(`${String(key)} ${Math.round(performance.now() - started)}ms ${outcome}`);
      try {
        const result: unknown = await value.apply(target, args);
        note(JSON.stringify(result));
        afterLifecycle?.();
        return result;
      } catch (error) {
        note(`threw ${error instanceof Error ? error.stack : String(error)}`);
        throw error;
      }
    };
  } });
  const explain = (value: unknown) => `${JSON.stringify(value)}\nHost lifecycle calls:\n${trail.join('\n')}`;
  let held = false;
  let holdGeneration = 0;
  const assertWritable = () => { if (held) throw holdError('Synthetic hold'); };
  const ctx = testAssemblyContext({
    profileDir: profile, assertWritable,
    worktreeWrites: {
      readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => holdGeneration, assertWritable,
      getLifecycle: () => lifecycle, hasLiveSession: () => false,
    },
  });
  const instanceId = 'worktree-lifecycle-6c1a';
  const token = 'synthetic-local-api-token';
  const route = createHostIpcRoute({ instanceId, readOwnerStamp: () => owner,
    entries: [...HOST_IPC_FAMILIES['git-worktree'], ...HOST_IPC_FAMILIES['worktree-lifecycle']],
    bindings: {
      ...gitWorktreeIpcBindings({ getWorktree: () => lifecycle, isOwnerBoundaryPending: () => false,
        assertWritable, profileHoldGeneration: () => holdGeneration,
        isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration }),
      ...Object.fromEntries(Object.entries(assembleHostFamilies(HOST_FAMILY_ASSEMBLY, ctx)['worktree-lifecycle'])
        .map(([channel, binding]) => [channel, async (...args: Parameters<typeof binding>) => {
          try {
            return await binding(...args);
          } catch (error) {
            trail.push(`${channel} threw ${error instanceof Error ? error.stack : String(error)}`);
            throw error;
          }
        }])),
    },
    captureReplyScope: createHostReplyScopes(ctx),
    assertWritable });
  let afterRoute: (() => void) | undefined;
  const ipcRoute = { ...route, async handle(request: unknown) {
    const routed = await route.handle(request);
    afterRoute?.();
    return routed;
  } };
  const server = createHostServer({ instanceId, token, probe: () => ({}), isOwnerReady: () => true,
    ipcRoute, webAuth: createWebAuth(), events: createEventHub(),
    getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId,
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
  });
  async function invoke(channel: string, args: unknown[]) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry);
    const response = await fetch(baseUrl + hostIpcPath(channel), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-cindy-host-instance': instanceId, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
      body: JSON.stringify({ owner, args }),
    });
    return { status: response.status, body: await response.json() };
  }
  const read = async (channel: string, ...args: unknown[]) => {
    const { status, body } = await invoke('worktree:' + channel, args);
    assert.equal(status, 200, explain(body));
    return body.result;
  };
  return { root, profile, repo, linked, outside, otherRepo, db, proxy, invoke, read, explain,
    afterRoute(run: (() => void) | undefined) { afterRoute = run; },
    afterLifecycle(run: (() => void) | undefined) { afterLifecycle = run; },
    beforeLifecycle(run: (() => void) | undefined) { beforeLifecycle = run; },
    setHeld(next: boolean) { held = next; holdGeneration++; },
    switchOwner(id = 'synthetic-b') {
      configureHostOwner({ userDataDir: profile, ownerId: id });
      setCurrentDbClient(client, id);
      owner = { dataOwnerId: id, ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration };
    },
    dropDb() { clearCurrentDbClient(client); },
    swapDb() {
      const other = new Database(path.join(profile, 'cindy-fixture-other.db'));
      t.after(() => other.close());
      setCurrentDbClient(createDbClientForHandle({ db: other, drizzle: drizzle(other) }), owner.dataOwnerId);
    },
    restoreDb() { setCurrentDbClient(client, owner.dataOwnerId); },
  };
}

function creation(repo: string, name = 'new-tree') {
  return { baseRepo: repo, sessionId: 'precreated-fixture', name, sourceBranch: 'main',
    recoveryKey: 'fixture-recovery-key-0001' };
}

test('the lifecycle channels are registered once, with the worktree-lifecycle reply scope', () => {
  const channels = HOST_IPC_FAMILIES['worktree-lifecycle'].map(entry => entry.channel).sort();
  assert.deepEqual(channels, ['worktree:cancel-precreated', 'worktree:create',
    'worktree:dependencies:control', 'worktree:dependencies:status', 'worktree:discard-precreated']);
  const family = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'worktree-lifecycle')!;
  assert.deepEqual([...family.replyChannels ?? []].sort(), channels);
  const claims = [...HOST_FAMILY_ASSEMBLY, ...HOST_INLINE_REPLY_SCOPES].flatMap(claim => claim.replyChannels ?? []);
  for (const channel of channels) assert.equal(claims.filter(claimed => claimed === channel).length, 1, channel);
  const scopes = createHostReplyScopes(testAssemblyContext());
  for (const channel of channels) assert.equal(typeof scopes(channel), 'function', channel);
  assert.throws(() => createHostReplyScopes(testAssemblyContext(), [...HOST_FAMILY_ASSEMBLY, family]), /two reply scopes/);
});

test('Host creates a checkout for a registered project before its first task', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const request = creation(f.otherRepo);
  const before = fingerprint(f.root);
  assert.equal((await f.invoke('worktree:create', [request])).status, 403);
  assert.deepEqual(fingerprint(f.root), before);
  await drizzle(f.db).insert(recentWorkdirs).values({ path: f.otherRepo, lastUsedAt: 1 });
  const receipt = await f.read('create', request);
  assert.equal(receipt.ok, true, f.explain(receipt));
  assert.equal(receipt.meta.baseRepo, f.otherRepo);
});

test('Host asks before installing dependencies in a new checkout and refuses an approval for other input', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  await drizzle(f.db).insert(recentWorkdirs).values({ path: f.otherRepo, lastUsedAt: 1 });
  fs.writeFileSync(path.join(f.otherRepo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(f.otherRepo, 'package.json'), JSON.stringify({ scripts: { postinstall: 'node setup.js' } }));
  fs.writeFileSync(path.join(f.otherRepo, 'package-lock.json'), '{}');
  execFileSync('git', ['-C', f.otherRepo, 'add', '.']);
  execFileSync('git', ['-C', f.otherRepo, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'manifest']);
  const request = creation(f.otherRepo);
  const receipt = await f.read('create', request);
  assert.equal(receipt.ok, true, f.explain(receipt));
  t.after(() => removeWorktreeDependencyPrep(receipt.meta.path));
  assert.deepEqual(await f.read('dependencies:status', request.sessionId), { state: 'checking' });

  f.db.prepare("INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir, worktree_path) VALUES (?, 'active', 'project', ?, ?, ?)")
    .run(request.sessionId, receipt.meta.path, f.otherRepo, receipt.meta.path);
  let status = { state: 'checking' } as WorktreeDependencyStatus;
  for (const deadline = Date.now() + 30_000; status.state === 'checking' && Date.now() < deadline;) {
    // real-wait: 真实 Host 在后台读取 Git 工作区，状态只能经真实 IPC 查询
    await delay(100);
    status = await f.read('dependencies:status', request.sessionId);
  }
  assert.equal(status.state, 'needs-approval');
  assert.equal(status.command, 'npm ci');
  assert.deepEqual(status.scripts, ['package.json · postinstall: node setup.js']);

  const invalid = await f.invoke('worktree:dependencies:control', [{ sessionId: request.sessionId, action: 'approve' }]);
  assert.notEqual(invalid.status, 200);
  const unchanged = await f.read('dependencies:control', {
    sessionId: request.sessionId, action: 'approve', fingerprint: '0'.repeat(64),
  });
  assert.equal(unchanged.state, 'needs-approval');
  assert.equal(fs.existsSync(path.join(receipt.meta.path, 'node_modules')), false);
  assert.deepEqual(await f.read('dependencies:control', { sessionId: request.sessionId, action: 'skip' }), { state: 'none' });
});

const HOLD_REGISTRY_LOCK = `
const os = await import('node:os');
const path = await import('node:path');
const lockModule = await import(process.env.CINDY_LOCK_MODULE);
const { withCrossProcessLock } = lockModule.withCrossProcessLock ? lockModule : lockModule.default;
const lockPath = path.join(os.tmpdir(), 'cindy-worktree-registry-' + (process.getuid?.() ?? 0) + '.lock');
await withCrossProcessLock(lockPath, { label: 'worktree-registry' }, async status => {
  process.stdout.write((status.held ? 'held ' : 'busy ') + lockPath + '\\n');
  if (status.held) await new Promise(resolve => process.stdin.once('data', resolve));
});
process.stdout.write('released\\n');
`;

test('a create waits for the registry lock another process holds under the same TMPDIR', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const lockPath = path.join(os.tmpdir(), `cindy-worktree-registry-${process.getuid?.() ?? 0}.lock`);
  assert.ok(lockPath.startsWith(f.root + path.sep));
  const lockModule = pathToFileURL(path.resolve(import.meta.dirname, '../../../desktop/src/main/device-link/crossProcessLock.ts')).href;
  const holder = childProcess.spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', HOLD_REGISTRY_LOCK], {
    env: { ...process.env, CINDY_LOCK_MODULE: lockModule }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => { if (holder.exitCode === null) holder.kill(); });
  const lines = readline.createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'held ' + lockPath);

  let contended!: () => void;
  const busy = new Promise<void>(resolve => { contended = resolve; });
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    try {
      return await open(...args);
    } catch (error) {
      if (args[0] === lockPath && (error as NodeJS.ErrnoException).code === 'EEXIST') contended();
      throw error;
    }
  });
  const request = creation(f.repo);
  let settled = false;
  const pending = f.read('create', request).finally(() => { settled = true; });
  await busy;
  assert.equal(settled, false);
  holder.stdin.end('release\n');
  assert.equal((await lines.next()).value, 'released');
  const receipt = await pending;
  assert.equal(receipt.ok, true, f.explain(receipt));
  assert.ok(fs.existsSync(path.join(receipt.meta.path, '.git')));
  assert.equal((await f.read('get-for-session', request.sessionId)).generation, receipt.meta.generation);
});

function addLocalRecoveryMetadata(profile: string, sessionId: string) {
  const registry = path.join(profile, 'worktrees.json');
  const stored = JSON.parse(fs.readFileSync(registry, 'utf8'));
  const meta = stored.worktrees[sessionId];
  meta.longPathRecovery = { generation: meta.generation, head: 'a'.repeat(40) };
  meta.checkoutTimeoutRecovery = { generation: meta.generation, head: 'b'.repeat(40), checkoutFlag: '1', retryBlocked: true };
  fs.writeFileSync(registry, JSON.stringify(stored));
}

test('Host keeps local recovery metadata out of replayed receipts and registry reads', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  const created = await f.read('create', request);
  assert.equal(created.ok, true, f.explain(created));
  const visible = await f.read('get-for-session', request.sessionId);
  const listed = await f.read('list-all');
  addLocalRecoveryMetadata(f.profile, request.sessionId);
  assert.deepEqual(await f.read('get-for-session', request.sessionId), visible);
  assert.deepEqual(await f.read('list-all'), listed);
  assert.deepEqual(await f.read('create', request), created);
});

test('Host refuses a project alias before creating a worktree', { timeout: 30_000 }, async context => {
  const fixtureData = await fixture(context);
  const project = path.join(fixtureData.repo, 'group', 'app');
  fs.mkdirSync(project, { recursive: true });
  const alias = path.join(fixtureData.repo, 'alias');
  fs.writeFileSync(path.join(project, 'entry.txt'), 'nested');
  const git = (...args: string[]) => execFileSync('git', ['-C', fixtureData.repo, ...args]);
  git('add', 'group/app');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'nested');
  fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const onDemand of [false, true]) {
    const request = { ...creation(alias), agentKind: 'codex', onDemand };
    const response = await fixtureData.invoke('worktree:create', [request]);
    assert.equal(response.status, 403, fixtureData.explain(response));
    assert.equal(fs.existsSync(path.join(fixtureData.repo, '.cindy-worktrees', request.name)), false);
  }
});

test('matchesPhysicalProjectSuffix normalizes Windows casing while rejecting symlink aliases', () => {
  assert.equal(matchesPhysicalProjectSuffix('C:\\Repo', 'C:/Repo/group/app', 'C:\\Repo\\Group\\App', 'win32'), true);
  assert.equal(matchesPhysicalProjectSuffix('C:\\Repo', 'c:\\repo\\group\\app\\', 'C:\\Repo\\Group\\App', 'win32'), true);
  assert.equal(matchesPhysicalProjectSuffix('C:\\Repo', 'C:/Repo', 'C:\\Repo', 'win32'), true);
  assert.equal(matchesPhysicalProjectSuffix('\\\\server\\share\\Repo', '\\\\SERVER\\share\\repo\\group\\app', '\\\\server\\share\\Repo\\Group\\App', 'win32'), true);
  assert.equal(matchesPhysicalProjectSuffix('C:\\Repo', 'C:\\Repo\\alias', 'C:\\Repo\\Group\\App', 'win32'), false);
  assert.equal(matchesPhysicalProjectSuffix('C:\\Repo', 'C:\\Other\\link', 'C:\\Repo\\Group\\App', 'win32'), false);
  assert.equal(matchesPhysicalProjectSuffix('C:\\Repo', 'D:\\Link', 'C:\\Repo\\Group\\App', 'win32'), false);
  assert.equal(matchesPhysicalProjectSuffix('/repo', '/repo/group/app', '/repo/group/app', 'linux'), true);
  assert.equal(matchesPhysicalProjectSuffix('/repo', '/repo/group/app', '/repo/Group/App', 'linux'), false);
  assert.equal(matchesPhysicalProjectSuffix('/repo', '/repo/group/app', '/repo/Group/App', 'darwin'), false);
  assert.equal(matchesPhysicalProjectSuffix('/repo', '/repo/alias', '/repo/group/app', 'linux'), false);
});

test('Host preserves the selected subproject in a reservation without extending the wire result', { timeout: 30_000 }, async context => {
  const fixtureData = await fixture(context);
  const project = path.join(fixtureData.repo, 'Group', 'App');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'entry.txt'), 'nested');
  const git = (...args: string[]) => execFileSync('git', ['-C', fixtureData.repo, ...args]);
  git('add', 'Group/App');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'nested');
  const requested = process.platform === 'win32'
    ? project.replace(/Group[\\/]App$/, 'group/app').replaceAll('\\', '/')
    : project;
  const request = { ...creation(requested), agentKind: 'codex', onDemand: true };
  const created = await fixtureData.read('create', request);
  assert.equal(created.ok, true);
  assert.equal(created.meta.baseRepo, fixtureData.repo);
  assert.equal('projectSubdir' in created.meta, false);
  assert.deepEqual(fs.readdirSync(path.join(created.meta.path, 'Group', 'App')), []);
  assert.deepEqual(await fixtureData.read('create', request), created);
});

test('Host creates one receipt and discards an unclaimed checkout by the original recovery key', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const entry = findHostIpcEntry('worktree:create')!;
  const request = creation(f.repo);
  const hook = path.join(f.repo, '.git', 'hooks', 'post-checkout');
  const trace = path.join(f.root, 'ordinary-checkout.trace');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const create = async (params: typeof request) => {
    const previousTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try {
      return await f.proxy.invoke(entry, [params]);
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousTrace;
    }
  };
  const created = await create(request) as { ok: true; meta: { path: string; generation: string } };
  assert.equal(created.ok, true, f.explain(created));
  const commands = fs.readFileSync(trace, 'utf8');
  assert.match(commands, /built-in: git checkout /);
  assert.match(commands, /run_command: .*post-checkout/);
  assert.doesNotMatch(commands, /--list-cmds=builtins|built-in: git hook run/);
  assert.equal(created.meta.path, path.join(f.repo, '.cindy-worktrees', request.name));
  assert.ok(fs.existsSync(path.join(created.meta.path, '.git')));
  assert.deepEqual(await f.proxy.invoke(entry, [request]), created);
  assert.equal((await f.read('get-for-session', request.sessionId)).generation, created.meta.generation);
  assert.equal(f.db.prepare('SELECT count(*) FROM sessions WHERE id = ?').pluck().get(request.sessionId), 0);

  const registered = await f.invoke('worktree:discard-precreated', [{ sessionId: request.sessionId, path: f.linked }]);
  assert.equal(registered.body.error.code, 'PERMISSION_DENIED');
  const removed = await f.invoke('worktree:discard-precreated', [{
    sessionId: request.sessionId, recoveryKey: request.recoveryKey,
  }]);
  assert.equal(removed.status, 200, f.explain(removed.body));
  assert.deepEqual(removed.body.result, { discarded: true, branchDeleted: true });
  assert.equal(fs.existsSync(created.meta.path), false);
  assert.equal(await f.read('get-for-session', request.sessionId), null);
});

const RECLAIM_ASSET = 'expanded: fixture\n';
const RECLAIM_PAYLOAD = 'payload kept outside the blob\n';

function commitReclaimFixture(repo: string, filtered: boolean) {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tracked = ['asset.txt', 'payload.bin'];
  if (filtered) {
    git('config', 'filter.synthetic.clean', 'sed s/^expanded:/stored:/');
    git('config', 'filter.synthetic.smudge', 'sed s/^stored:/expanded:/');
    git('config', 'filter.pointer.clean', 'printf "oid %s\\n" "$(git hash-object -w --stdin)"');
    git('config', 'filter.pointer.smudge', 'read -r _ oid && git cat-file blob "$oid"');
    git('config', 'filter.pointer.required', 'true');
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'asset.txt filter=synthetic\npayload.bin filter=pointer -text\n');
    tracked.push('.gitattributes');
  }
  fs.writeFileSync(path.join(repo, 'asset.txt'), RECLAIM_ASSET);
  fs.writeFileSync(path.join(repo, 'payload.bin'), RECLAIM_PAYLOAD);
  git('add', ...tracked);
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'reclaim fixture');
  if (filtered) {
    assert.equal(git('cat-file', 'blob', 'HEAD:asset.txt'), 'stored: fixture\n');
    assert.match(git('cat-file', 'blob', 'HEAD:payload.bin'), /^oid [0-9a-f]{40,64}\n$/);
  }
}

for (const filtered of [true, false]) {
  const kind = filtered ? 'a clean/smudge and pointer filtered' : 'an unfiltered';
  test(`Host reclaims ${kind} precreated checkout by discard and cancel, and keeps a real edit`, { timeout: 60_000 }, async t => {
    const f = await fixture(t);
    commitReclaimFixture(f.repo, filtered);
    for (const [index, channel] of (['discard-precreated', 'cancel-precreated'] as const).entries()) {
      const create = async (label: string) => {
        const request = { ...creation(f.repo, `${label}-${index}`),
          sessionId: `precreated-${label}-${index}`, recoveryKey: `fixture-recovery-${label}-${index}` };
        const created = await f.read('create', request);
        assert.equal(created.ok, true, f.explain(created));
        assert.notEqual(created.meta.backgroundCheckoutPending, true);
        const checkout: string = created.meta.path;
        assert.equal(checkedOutText(path.join(checkout, 'asset.txt')), RECLAIM_ASSET);
        assert.equal(checkedOutText(path.join(checkout, 'payload.bin')), RECLAIM_PAYLOAD);
        return { checkout, sessionId: request.sessionId, locator: { sessionId: request.sessionId, recoveryKey: request.recoveryKey } };
      };
      const reclaim = async (target: Awaited<ReturnType<typeof create>>) => {
        const reply = await f.invoke('worktree:' + channel, [target.locator]);
        assert.equal(reply.status, 200, f.explain(reply.body));
        assert.deepEqual(reply.body.result, { discarded: true, branchDeleted: true });
        assert.equal(fs.existsSync(target.checkout), false);
        assert.equal(await f.read('get-for-session', target.sessionId), null);
      };
      await reclaim(await create('fresh'));
      const edited = await create('edited');
      const file = path.join(edited.checkout, index === 0 ? 'asset.txt' : 'payload.bin');
      const original = fs.readFileSync(file);
      fs.writeFileSync(file, 'edited by the user\n');
      const refused = await f.invoke('worktree:' + channel, [edited.locator]);
      assert.equal(refused.status, 409, f.explain(refused.body));
      assert.match(refused.body.error.message, /WORKTREE_PRECREATED_PRESERVED:dirty/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'edited by the user\n');
      assert.equal((await f.read('get-for-session', edited.sessionId)).path, edited.checkout);
      fs.writeFileSync(file, original);
      await reclaim(edited);
    }
  });
}

test('held and invalid Worktree mutations leave the profile, Git and DB unchanged', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const before = fingerprint(f.root);
  const changes = f.db.prepare('SELECT total_changes()').pluck();
  const priorChanges = changes.get();
  const request = creation(f.repo);
  f.setHeld(true);
  for (const [channel, args] of [
    ['worktree:create', [request]],
    ['worktree:cancel-precreated', [{ sessionId: request.sessionId, recoveryKey: request.recoveryKey }]],
    ['worktree:discard-precreated', [{ sessionId: request.sessionId, path: f.linked }]],
  ] as const) {
    assert.equal((await f.invoke(channel, [...args])).status, 409);
  }
  f.setHeld(false);
  assert.equal((await f.invoke('worktree:create', [{ ...request, name: '../outside' }])).status, 400);
  assert.equal((await f.invoke('worktree:create', [{ ...request, baseRepo: f.outside }])).status, 403);
  assert.equal((await f.invoke('worktree:create', [{ ...request, baseRepo: f.linked }])).status, 403);
  assert.equal((await f.invoke('worktree:cancel-precreated', [{ sessionId: request.sessionId,
    path: f.linked, recoveryKey: request.recoveryKey }])).status, 400);
  assert.deepEqual(fingerprint(f.root), before);
  assert.equal(changes.get(), priorChanges);
});

test('A to B to A during guarded lease publication leaves an original-owner receipt and refuses success', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const request = creation(f.repo, 'interrupted');
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const leaseWrites = t.mock.method(fsp, 'writeFile');
  const mkdir = fsp.mkdir.bind(fsp);
  t.mock.method(fsp, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    if (args[0] === path.join(f.profile, 'worktree-runtime-leases')) {
      started.resolve();
      await resume.promise;
    }
    return mkdir(...args);
  });
  const pending = f.invoke('worktree:create', [request]);
  await Promise.race([
    started.promise,
    pending.then(reply => { throw new Error(`Expected a lease publication, received ${JSON.stringify(reply)}`); }),
  ]);
  f.switchOwner();
  f.switchOwner('synthetic-a');
  resume.resolve();
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'owner_scope_changed');
  const receipt = await f.read('get-for-session', request.sessionId);
  assert.deepEqual(receipt.ownerStamp, { dataOwnerId: 'synthetic-a' });
  assert.equal(receipt.backgroundCheckoutPending, true);
  assert.equal(leaseWrites.mock.calls.filter(call => String(call.arguments[0])
    .startsWith(path.join(f.profile, 'worktree-runtime-leases') + path.sep)).length, 0);
  assert.equal(f.db.prepare('SELECT count(*) FROM sessions WHERE id = ?').pluck().get(request.sessionId), 0);
  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0], {});
  const turn = (agentKind: string, workDir: string) => hooks.beforeTurn!(
    { id: request.sessionId, agentKind, workDir } as unknown as Parameters<NonNullable<typeof hooks.beforeTurn>>[0]);
  await assert.rejects(turn('acp', receipt.path), /did not complete/);
  await assert.rejects(turn('pi', receipt.path), /工作区检出未完成/);
  await turn('pi', f.repo);
});

test('hold after the quarantine receipt does not start a Git move, then cancel resumes for the owner', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  const created = await f.read('create', request);
  assert.equal(created.ok, true, f.explain(created));
  const rename = fs.renameSync.bind(fs);
  const registry = path.join(f.profile, 'worktrees.json');
  let heldAtCommit = false;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === registry && !heldAtCommit && fs.readFileSync(registry, 'utf8').includes('xdt-removing-')) {
      heldAtCommit = true;
      f.setHeld(true);
    }
  });
  const locator = { sessionId: request.sessionId, recoveryKey: request.recoveryKey };
  const spawn = t.mock.method(childProcess, 'spawn');
  const execFile = t.mock.method(childProcess, 'execFile');
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); execFile.mock.restore(); syncBuiltinESMExports(); });
  const refusal = await f.invoke('worktree:cancel-precreated', [locator]);
  assert.equal(refusal.status, 409, f.explain(refusal.body));
  assert.equal(heldAtCommit, true);
  const commands = [...spawn.mock.calls, ...execFile.mock.calls].map(call => call.arguments[1]);
  assert.equal(commands.some(args => Array.isArray(args) && args.includes('worktree') && args.includes('move')), false);
  assert.ok(fs.existsSync(created.meta.path), 'the checkout moved after hold');
  assert.equal((await f.read('get-for-session', request.sessionId)).path, created.meta.path);
  f.setHeld(false);
  assert.deepEqual(await f.read('cancel-precreated', locator), { discarded: true, branchDeleted: true });
  assert.equal(fs.existsSync(created.meta.path), false);
});

test('hold after registration refuses a late SQLite binding on the original DB', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  f.db.prepare(`INSERT INTO sessions (id, status, working_dir, project_dir)
    VALUES (?, 'active', ?, ?)`).run(request.sessionId, f.repo, f.repo);
  const changes = f.db.prepare('SELECT total_changes()').pluck();
  const before = changes.get();
  const rename = fs.renameSync.bind(fs);
  const registry = path.join(f.profile, 'worktrees.json');
  let heldAtCommit = false;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to !== registry || heldAtCommit) return;
    const receipt = JSON.parse(fs.readFileSync(registry, 'utf8')).worktrees[request.sessionId];
    if (receipt && !receipt.backgroundCheckoutPending) {
      heldAtCommit = true;
      f.setHeld(true);
    }
  });
  const refusal = await f.invoke('worktree:create', [request]);
  assert.equal(heldAtCommit, true);
  assert.equal(refusal.status, 409);
  assert.equal(changes.get(), before);
  const receipt = await f.read('get-for-session', request.sessionId);
  assert.equal(fs.existsSync(receipt.path), true);
  assert.equal(receipt.ownerStamp.dataOwnerId, 'synthetic-a');
});

const LATE_CHANGES = { hold: 200, cycle: 200, db: 409, 'db-swap': 409, owner: 409 } as const;
for (const channel of ['create', 'cancel-precreated', 'discard-precreated'] as const) {
  for (const [change, status] of Object.entries(LATE_CHANGES)) {
    if (channel !== 'create' && (change === 'db-swap' || change === 'owner')) continue;
    test(`worktree:${channel} answered, then ${change} before the reply: ${status}`, { timeout: 30_000 }, async t => {
      const f = await fixture(t);
      const request = creation(f.repo, 'late-' + change);
      const locator = { sessionId: request.sessionId, recoveryKey: request.recoveryKey };
      const created = channel === 'create' ? null : await f.read('create', request);
      if (created) assert.equal(created.ok, true, f.explain(created));
      f.afterRoute(() => {
        f.afterRoute(undefined);
        if (change === 'hold' || change === 'cycle') f.setHeld(true);
        if (change === 'cycle') f.setHeld(false);
        if (change === 'db') f.dropDb();
        if (change === 'db-swap') f.swapDb();
        if (change === 'owner') { f.switchOwner(); f.switchOwner('synthetic-a'); }
      });
      const reply = await f.invoke('worktree:' + channel, [channel === 'create' ? request : locator]);
      assert.equal(reply.status, status, f.explain(reply.body));
      if (status === 409) assert.equal(reply.body.error.code, 'owner_scope_changed');
      f.setHeld(false);
      if (change === 'db' || change === 'db-swap') f.restoreDb();
      const receipt = await f.read('get-for-session', request.sessionId);
      if (channel !== 'create') {
        if (status === 200) assert.deepEqual(reply.body.result, { discarded: true, branchDeleted: true });
        assert.equal(receipt, null);
        assert.equal(fs.existsSync(created.meta.path), false);
        return;
      }
      if (status === 200) assert.deepEqual(reply.body.result.meta, receipt);
      assert.deepEqual(receipt.ownerStamp, { dataOwnerId: 'synthetic-a' });
      assert.equal(receipt.backgroundCheckoutPending, undefined);
      assert.ok(fs.existsSync(path.join(receipt.path, '.git')));
      assert.deepEqual(await f.read('discard-precreated', locator), { discarded: true, branchDeleted: true });
      assert.equal(fs.existsSync(receipt.path), false);
    });
  }
}

for (const channel of ['create', 'cancel-precreated', 'discard-precreated'] as const) {
  test(`worktree:${channel} committed, then hold before the binding returns: 200`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    const request = creation(f.repo, 'committed-hold');
    const locator = { sessionId: request.sessionId, recoveryKey: request.recoveryKey };
    const created = channel === 'create' ? null : await f.read('create', request);
    if (created) assert.equal(created.ok, true, f.explain(created));
    let fired = false;
    f.afterLifecycle(() => { f.afterLifecycle(undefined); fired = true; f.setHeld(true); });
    const reply = await f.invoke('worktree:' + channel, [channel === 'create' ? request : locator]);
    assert.equal(fired, true);
    assert.equal(reply.status, 200, f.explain(reply.body));
    f.setHeld(false);
    const receipt = await f.read('get-for-session', request.sessionId);
    if (channel === 'create') {
      assert.equal(reply.body.result.ok, true, f.explain(reply.body));
      assert.deepEqual(reply.body.result.meta, receipt);
    } else {
      assert.deepEqual(reply.body.result, { discarded: true, branchDeleted: true });
      assert.equal(receipt, null);
    }
  });
}

for (const armAt of ['receipt precheck', 'lease directory'] as const) {
  test(`a create refused under hold from the ${armAt} does not restore a registry backup`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    const registry = path.join(f.profile, 'worktrees.json');
    const backup = registry + '.bak';
    let armed = false;
    const arm = () => {
      armed = true;
      fs.renameSync(registry, backup);
      f.setHeld(true);
    };
    if (armAt === 'lease directory') {
      const mkdir = fsp.mkdir.bind(fsp);
      t.mock.method(fsp, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
        if (!armed && args[0] === path.join(f.profile, 'worktree-runtime-leases')) arm();
        return mkdir(...args);
      });
    } else {
      fs.writeFileSync(registry, JSON.stringify({ worktrees: {} }));
      let entered = false;
      f.beforeLifecycle(() => { f.beforeLifecycle(undefined); entered = true; });
      const read = fs.readFileSync;
      const readFileSync = t.mock.method(fs, 'readFileSync', function (this: unknown, ...args: Parameters<typeof read>) {
        if (entered && !armed && args[0] === registry) arm();
        return read.apply(this, args);
      } as typeof read);
      syncBuiltinESMExports();
      t.after(() => { readFileSync.mock.restore(); syncBuiltinESMExports(); });
    }
    const refusal = await f.invoke('worktree:create', [creation(f.repo, 'backup-check')]);
    assert.equal(armed, true);
    assert.equal(refusal.status, 409, f.explain(refusal.body));
    assert.equal(fs.existsSync(registry), false, 'the refused create restored worktrees.json');
    assert.equal(fs.existsSync(backup), true);
  });
}

test('a discard preserved for its keep sentinel under hold leaves the registry and its backup untouched', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const request = creation(f.repo, 'keep-check');
  const created = await f.read('create', request) as { ok: true; meta: { path: string } };
  assert.equal(created.ok, true, f.explain(created));
  const keep = path.join(created.meta.path, '.worktree-keep');
  fs.writeFileSync(keep, '');
  const registry = path.join(f.profile, 'worktrees.json');
  const backup = registry + '.bak';
  const registryBytes = fs.readFileSync(registry);
  const statSync = fs.statSync.bind(fs);
  let armed = false;
  t.mock.method(fs, 'statSync', (...args: Parameters<typeof statSync>) => {
    const value = statSync(...args);
    if (!armed && args[0] === keep) {
      armed = true;
      fs.renameSync(registry, backup);
      f.setHeld(true);
    }
    return value;
  });
  const reply = await f.invoke('worktree:discard-precreated', [{ sessionId: request.sessionId, path: created.meta.path }]);
  assert.equal(armed, true);
  assert.equal(reply.status, 409, f.explain(reply.body));
  assert.equal(fs.existsSync(registry), false, 'the held discard restored worktrees.json');
  assert.deepEqual(fs.readFileSync(backup), registryBytes);
  assert.ok(fs.existsSync(keep));
  assert.ok(fs.existsSync(path.join(created.meta.path, '.git')));
});

test('a create that arrives after the Host acknowledged a cancel by recovery key stays cancelled', async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  const cancelled = await f.read('cancel-precreated', { sessionId: request.sessionId, recoveryKey: request.recoveryKey });
  assert.equal(cancelled.discarded, true);
  const late = await f.invoke('worktree:create', [request]);
  assert.ok(late.status !== 200 || !late.body.result.ok, JSON.stringify(late));
  assert.equal(fs.existsSync(path.join(f.repo, '.cindy-worktrees', request.name)), false);
  assert.equal(execFileSync('git', ['-C', f.repo, 'branch', '--list', `*${request.name}*`], { encoding: 'utf8' }), '');
});

test('a replayed create refuses a checkout moved since its receipt and keeps the receipt for cancellation', async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  const created = await f.read('create', request);
  assert.equal(created.ok, true);
  const receipt = await f.read('get-for-session', request.sessionId);
  fs.renameSync(created.meta.path, `${created.meta.path}-moved`);
  const replay = await f.read('create', request);
  assert.match(replay.error.message, /目录已不可用/, f.explain(replay));
  assertReservationKept(replay, request, receipt, f.explain);
  assert.equal(fs.existsSync(created.meta.path), false);
  assert.equal((await f.read('cancel-precreated', { sessionId: request.sessionId, recoveryKey: request.recoveryKey })).discarded, true);
  assert.equal(await f.read('get-for-session', request.sessionId), null);
});

test('a replayed create refuses another source branch for the same recovery key and keeps the receipt', async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  const created = await f.read('create', request);
  assert.equal(created.ok, true);
  const receipt = await f.read('get-for-session', request.sessionId);
  const replay = await f.read('create', { ...request, sourceBranch: 'other-branch' });
  assertReservationKept(replay, request, receipt, f.explain);
});

test('a replay that meets a hold after checking its checkout leaves the registry backup untouched', async t => {
  const f = await fixture(t);
  const request = creation(f.repo);
  const created = await f.read('create', request);
  assert.equal(created.ok, true);
  const registry = path.join(f.profile, 'worktrees.json');
  const access = fsp.access.bind(fsp);
  let entered = false;
  t.mock.method(fsp, 'access', async (...args: Parameters<typeof access>) => {
    const result = await access(...args);
    if (!entered && args[0] === created.meta.path) {
      entered = true;
      fs.renameSync(registry, `${registry}.bak`);
      f.setHeld(true);
    }
    return result;
  });
  const reply = await f.invoke('worktree:create', [request]);
  assert.deepEqual({ entered, status: reply.status, registry: fs.existsSync(registry), backup: fs.existsSync(`${registry}.bak`) },
    { entered: true, status: 409, registry: false, backup: true });
});

function breakableCheckout(f: Awaited<ReturnType<typeof fixture>>) {
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: f.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  fs.writeFileSync(path.join(f.repo, '.gitattributes'), 'break.txt filter=fixture-break\n');
  fs.writeFileSync(path.join(f.repo, 'break.txt'), 'fixture\n');
  git('add', '.gitattributes', 'break.txt');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'filtered file');
  git('config', 'filter.fixture-break.required', 'true');
  git('config', 'filter.fixture-break.clean', 'cat');
  const invoked = path.join(f.root, 'smudge-invoked');
  const smudge = (script: string) => git('config', 'filter.fixture-break.smudge', script);
  return {
    invoked,
    fail({ strayFile = false } = {}) {
      smudge(`touch ${JSON.stringify(invoked.split(path.sep).join('/'))}${strayFile ? ' stray.txt' : ''}; exit 1`);
    },
    fix() { smudge('cat'); },
    branches: (name: string) => git('branch', '--list', `*${name}*`).trim(),
  };
}

test('local Codex sends reject an incomplete staged checkout on first send, retry and restart', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const broken = breakableCheckout(f);
  broken.fail();
  const id = 'local-checkout';
  const created = await createWorktree({ sessionId: id, baseRepo: f.repo, name: id, sourceBranch: 'main' });
  assert.ok(created.ok, f.explain(created));
  await awaitBackgroundCheckout(id);
  assert.equal(fs.existsSync(broken.invoked), true);
  assert.equal(fs.statSync(created.meta.path).isDirectory(), true);
  assert.equal(getForSession(id)?.backgroundCheckoutPending, true);
  const { beforeTurn } = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0], {});
  const send = t.mock.fn(async () => {});
  const open = (sessionId: string, workDir: string) => {
    const stopped = Promise.withResolvers<void>();
    return new Session({
      id: sessionId, agentKind: 'codex', workDir, beforeTurn, logger: LOGGER, turnStallMs: 0,
      capabilities: { sameTurnSteer: { supported: false } } as never,
      handle: {
        send, setInteractionResolver() {}, async close() { stopped.resolve(); },
        async *events() { await stopped.promise; },
      } as unknown as AgentSessionHandle,
    });
  };
  const session = open(id, created.meta.path);
  try {
    const rejected = async () => {
      await assert.rejects(session.send('inspect files'), (error: Error) => {
        assert.match(error.message, /工作区检出未完成/);
        assert.match(error.message, /Git/);
        assert.doesNotMatch(error.message, /fixture-break|break\.txt|local-checkout|cindy-worktree-life/);
        return true;
      });
      assert.equal(send.mock.callCount(), 0);
    };
    await rejected();
    await rejected();
    _resetInMemoryBackgroundCheckoutStateForTests();
    await rejected();
  } finally {
    await session.close();
    _resetInMemoryBackgroundCheckoutStateForTests();
  }
  broken.fix();
  const retry = await createWorktree({ sessionId: 'retry', baseRepo: f.repo, name: 'retry', sourceBranch: 'main' });
  assert.ok(retry.ok, f.explain(retry));
  await awaitBackgroundCheckout('retry');
  assert.equal(checkedOutText(path.join(retry.meta.path, 'break.txt')), 'fixture\n');
  const ready = open('retry', retry.meta.path);
  try {
    assert.equal((await ready.send('inspect files')).accepted, true);
    assert.equal(send.mock.callCount(), 1);
  } finally {
    await ready.close();
  }
});

function claimTask(f: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
  f.db.prepare("INSERT INTO sessions (id, status, workspace_kind, working_dir, project_dir) VALUES (?, 'active', 'project', ?, ?)")
    .run(sessionId, f.repo, f.repo);
}

async function failWhileClearing(t: TestContext, f: Awaited<ReturnType<typeof fixture>>,
  broken: ReturnType<typeof breakableCheckout>, request: ReturnType<typeof creation> | Omit<ReturnType<typeof creation>, 'recoveryKey'>,
  change: 'hold' | 'owner') {
  const target = path.join(f.repo, '.cindy-worktrees', request.name);
  const lockPath = path.join(os.tmpdir(), `cindy-worktree-registry-${process.getuid?.() ?? 0}.lock`);
  let armed = false;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    if (!armed && args[0] === lockPath && fs.existsSync(broken.invoked) && !fs.existsSync(target)) {
      armed = true;
      if (change === 'hold') f.setHeld(true);
      else f.switchOwner();
    }
    return open(...args);
  });
  broken.fail();
  const refusal = await f.invoke('worktree:create', [request]);
  assert.equal(armed, true, f.explain(refusal.body));
  assert.equal(refusal.status, 409, f.explain(refusal.body));
  assert.equal(fs.existsSync(target), false);
  broken.fix();
  return target;
}

for (const claimed of [true, false]) {
  test(`a ${claimed ? 'claimed task' : 'precreated checkout'} whose checkout failed clears its own receipt and branch, then retries`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    const broken = breakableCheckout(f);
    const { recoveryKey, ...base } = creation(f.repo, claimed ? 'claimed-retry' : 'precreated-retry');
    const request = claimed ? base : { ...base, recoveryKey };
    if (claimed) claimTask(f, request.sessionId);
    const target = path.join(f.repo, '.cindy-worktrees', request.name);
    broken.fail();
    const failure = await f.read('create', request);
    assert.equal(fs.existsSync(broken.invoked), true);
    assert.equal(failure.ok, false, f.explain(failure));
    assert.equal(failure.recoverable, undefined, f.explain(failure));
    assert.equal(await f.read('get-for-session', request.sessionId), null);
    assert.equal(fs.existsSync(target), false);
    assert.equal(broken.branches(request.name), '');
    broken.fix();
    const retry = await f.read('create', request);
    assert.equal(retry.ok, true, f.explain(retry));
    assert.equal(retry.meta.path, target);
    assert.equal(checkedOutText(path.join(target, 'break.txt')), 'fixture\n');
    assert.equal((await f.read('get-for-session', request.sessionId)).generation, retry.meta.generation);
  });
}

for (const claimed of [true, false]) {
  test(`a ${claimed ? 'claimed task' : 'precreated checkout'} whose rollback is unconfirmed keeps a recoverable receipt`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    const broken = breakableCheckout(f);
    const { recoveryKey, ...base } = creation(f.repo, claimed ? 'claimed-stray' : 'precreated-stray');
    const request = claimed ? base : { ...base, recoveryKey };
    if (claimed) claimTask(f, request.sessionId);
    const target = path.join(f.repo, '.cindy-worktrees', request.name);
    broken.fail({ strayFile: true });
    const failure = await f.read('create', request);
    assert.equal(failure.ok, false, f.explain(failure));
    assert.equal(failure.recoverable, true, f.explain(failure));
    const receipt = await f.read('get-for-session', request.sessionId);
    assert.equal(receipt.backgroundCheckoutPending, true);
    assert.equal(receipt.path, target);
    assert.deepEqual(failure.meta, receipt);
    assert.ok(fs.existsSync(path.join(target, 'stray.txt')));
    broken.fix();
    const retry = await f.read('create', request);
    assert.equal(retry.ok, false, f.explain(retry));
    assert.match(retry.error.message, /already has a receipt/);
    assert.deepEqual([retry.recoverable, retry.meta], claimed ? [undefined, undefined] : [true, receipt], f.explain(retry));
    if (!claimed) {
      for (const reply of [failure, retry]) {
        assert.equal(parseReleasedRemoteWorktreeCreateResult(reply, request as ReturnType<typeof creation>), null);
      }
    }
    if (claimed) {
      const cancel = await f.invoke('worktree:cancel-precreated', [{ sessionId: request.sessionId, path: target }]);
      assert.equal(cancel.status, 409, f.explain(cancel.body));
      assert.match(cancel.body.error.message, /PRESERVED:claimed/);
      assert.equal((await f.read('get-for-session', request.sessionId)).generation, receipt.generation);
      return;
    }
    fs.rmSync(path.join(target, 'stray.txt'));
    const cancel = await f.read('cancel-precreated', { sessionId: request.sessionId, recoveryKey });
    assert.equal(cancel.discarded, true, f.explain(cancel));
    assert.equal(await f.read('get-for-session', request.sessionId), null);
    assert.equal(fs.existsSync(target), false);
  });
}

for (const change of ['hold', 'owner'] as const) {
  for (const claimed of [true, false]) {
    test(`a ${change} change while clearing a failed ${claimed ? 'claimed task' : 'precreated checkout'} keeps the receipt for its owner`, { timeout: 30_000 }, async t => {
      const f = await fixture(t);
      const broken = breakableCheckout(f);
      const { recoveryKey, ...base } = creation(f.repo, `${change}-${claimed ? 'claimed' : 'precreated'}`);
      const request = claimed ? base : { ...base, recoveryKey };
      if (claimed) claimTask(f, request.sessionId);
      const target = await failWhileClearing(t, f, broken, request, change);
      if (change === 'owner') {
        const foreign = await f.read('create', request);
        assert.equal(foreign.ok, false, f.explain(foreign));
        assert.match(foreign.error.message, /already has a receipt/);
        assert.deepEqual([foreign.recoverable, foreign.meta], [undefined, undefined], f.explain(foreign));
        const foreignCancel = await f.invoke('worktree:cancel-precreated', [claimed
          ? { sessionId: request.sessionId, path: target } : { sessionId: request.sessionId, recoveryKey }]);
        assert.deepEqual([foreignCancel.status, foreignCancel.body.error?.code],
          claimed ? [409, 'PRECONDITION_FAILED'] : [403, 'PERMISSION_DENIED'], f.explain(foreignCancel.body));
        f.switchOwner('synthetic-a');
      } else {
        f.setHeld(false);
      }
      const receipt = await f.read('get-for-session', request.sessionId);
      assert.equal(receipt.backgroundCheckoutPending, true);
      assert.deepEqual(receipt.ownerStamp, { dataOwnerId: 'synthetic-a' });
      if (!claimed) {
        const otherTask = await f.read('create', { ...request, recoveryKey: 'fixture-recovery-key-0002' });
        assert.equal(otherTask.ok, false, f.explain(otherTask));
        assert.deepEqual([otherTask.recoverable, otherTask.meta], [undefined, undefined], f.explain(otherTask));
        assert.equal((await f.read('get-for-session', request.sessionId)).generation, receipt.generation);
      }
      if (change === 'owner') {
        const reclaimed = await f.read('cancel-precreated', claimed
          ? { sessionId: request.sessionId, path: target } : { sessionId: request.sessionId, recoveryKey });
        assert.equal(reclaimed.discarded, true, f.explain(reclaimed));
        assert.equal(await f.read('get-for-session', request.sessionId), null);
        if (!claimed) return;
      }
      const retry = await f.read('create', request);
      assert.equal(retry.ok, true, f.explain(retry));
      assert.notEqual(retry.meta.generation, receipt.generation);
      assert.equal((await f.read('get-for-session', request.sessionId)).generation, retry.meta.generation);
      assert.equal(checkedOutText(path.join(retry.meta.path, 'break.txt')), 'fixture\n');
    });
  }
}

for (const reuse of ['recreated', 'checked out elsewhere'] as const) {
  for (const claimed of [true, false]) {
    test(`reclaiming a failed ${claimed ? 'claimed task' : 'precreated checkout'} keeps a same-name branch ${reuse}`, { timeout: 30_000 }, async t => {
      const f = await fixture(t);
      const broken = breakableCheckout(f);
      const { recoveryKey, ...base } = creation(f.repo, `${reuse === 'recreated' ? 'renewed' : 'borrowed'}-${claimed ? 'claimed' : 'precreated'}`);
      const request = claimed ? base : { ...base, recoveryKey };
      if (claimed) claimTask(f, request.sessionId);
      const target = await failWhileClearing(t, f, broken, request, 'hold');
      f.setHeld(false);
      const branch = `cindy/${request.name}`;
      const git = (...args: string[]) => execFileSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' }).trim();
      if (broken.branches(request.name)) git('branch', '-D', branch);
      const elsewhere = path.join(f.root, 'elsewhere');
      if (reuse === 'recreated') git('branch', branch, 'main');
      else git('worktree', 'add', '-b', branch, elsewhere, 'main');
      const tip = git('rev-parse', `refs/heads/${branch}`);
      const reclaimed = await f.read('cancel-precreated', claimed
        ? { sessionId: request.sessionId, path: target } : { sessionId: request.sessionId, recoveryKey });
      assert.deepEqual(reclaimed, { discarded: true, branchDeleted: false }, f.explain(reclaimed));
      assert.equal(await f.read('get-for-session', request.sessionId), null);
      assert.equal(git('rev-parse', `refs/heads/${branch}`), tip);
      if (reuse === 'checked out elsewhere') {
        assert.equal(git('-C', elsewhere, 'symbolic-ref', 'HEAD'), `refs/heads/${branch}`);
        assert.equal(checkedOutText(path.join(elsewhere, 'tracked.txt')), 'fixture\n');
      }
    });
  }
}

function assertReservationKept(
  wire: { ok: boolean; recoverable?: unknown; meta?: { sessionId?: unknown; recoveryKey?: unknown } },
  request: ReturnType<typeof creation>, receipt: unknown, explain: (value: unknown) => string,
) {
  assert.equal(wire.ok, false, explain(wire));
  assert.deepEqual([wire.recoverable, wire.meta], [true, receipt], explain(wire));
  assert.deepEqual([wire.meta?.sessionId, wire.meta?.recoveryKey], [request.sessionId, request.recoveryKey]);
  assert.equal(parseReleasedRemoteWorktreeCreateResult(wire, request), null);
  assert.equal(parseReleasedMobileWorktreeCreateResult(wire, request), null);
}

test('reclaiming by recovery key keeps a same-name branch checked out elsewhere with a user draft', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const broken = breakableCheckout(f);
  const request = creation(f.repo, 'borrowed-elsewhere');
  await failWhileClearing(t, f, broken, request, 'hold');
  f.setHeld(false);
  const git = (...args: string[]) => execFileSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' }).trim();
  const branch = `cindy/${request.name}`;
  if (broken.branches(request.name)) git('branch', '-D', branch);
  const checkout = path.join(f.root, 'borrowed');
  git('worktree', 'add', '-b', branch, checkout, 'main');
  fs.writeFileSync(path.join(checkout, 'user-draft'), 'keep');
  const status = git('-C', checkout, 'status', '--porcelain=v1');
  const tip = git('rev-parse', branch);
  const cancel = () => f.read('cancel-precreated', { sessionId: request.sessionId, recoveryKey: request.recoveryKey });
  assert.deepEqual(await cancel(), { discarded: true, branchDeleted: false });
  assert.equal(await f.read('get-for-session', request.sessionId), null);
  assert.equal(git('rev-parse', branch), tip);
  assert.equal(git('-C', checkout, 'symbolic-ref', 'HEAD'), `refs/heads/${branch}`);
  assert.equal(git('-C', checkout, 'status', '--porcelain=v1'), status);
  assert.equal(fs.readFileSync(path.join(checkout, 'user-draft'), 'utf8'), 'keep');
  assert.equal((await cancel()).discarded, true);
});

test('an unchanged replay of a kept receipt reads as unknown to released clients and recoverable to the current one', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const broken = breakableCheckout(f);
  const request = creation(f.repo, 'pending');
  broken.fail({ strayFile: true });
  const first = await f.read('create', request);
  broken.fix();
  addLocalRecoveryMetadata(f.profile, request.sessionId);
  const second = await f.read('create', request);
  const receipt = await f.read('get-for-session', request.sessionId);
  for (const wire of [first, second]) assertReservationKept(wire, request, receipt, f.explain);
});

test('a pending receipt replayed after its source branch was removed stays recoverable until cancelled', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const broken = breakableCheckout(f);
  const git = (...args: string[]) => execFileSync('git', ['-C', f.repo, ...args]);
  git('branch', 'topic');
  const request = { ...creation(f.repo, 'residue-source'), sourceBranch: 'topic' };
  await failWhileClearing(t, f, broken, request, 'hold');
  f.setHeld(false);
  const receipt = await f.read('get-for-session', request.sessionId);
  assert.equal(receipt.backgroundCheckoutPending, true);
  git('branch', '-D', 'topic');
  const wire = await f.read('create', request);
  assert.match(wire.error.message, /topic/, f.explain(wire));
  assertReservationKept(wire, request, receipt, f.explain);
  assert.deepEqual(await f.read('get-for-session', request.sessionId), receipt);
  const unrelated = await f.read('create', { ...request, sessionId: 'unreserved-fixture', recoveryKey: 'fixture-recovery-key-0003' });
  assert.match(unrelated.error.message, /topic/, f.explain(unrelated));
  assert.deepEqual([unrelated.recoverable, unrelated.meta], [undefined, undefined], f.explain(unrelated));
  assert.equal((await f.read('cancel-precreated', { sessionId: request.sessionId, recoveryKey: request.recoveryKey })).discarded, true);
  assert.equal(await f.read('get-for-session', request.sessionId), null);
});

test('a pending receipt whose generation changes before its replacement stays recoverable with the newer receipt', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const broken = breakableCheckout(f);
  const request = creation(f.repo, 'replaced-meanwhile');
  const target = await failWhileClearing(t, f, broken, request, 'hold');
  f.setHeld(false);
  t.mock.restoreAll();
  const registry = path.join(f.profile, 'worktrees.json');
  const lockPath = path.join(os.tmpdir(), `cindy-worktree-registry-${process.getuid?.() ?? 0}.lock`);
  let rewritten = false;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    if (!rewritten && args[0] === lockPath) {
      rewritten = true;
      const stored = JSON.parse(fs.readFileSync(registry, 'utf8'));
      stored.worktrees[request.sessionId].generation = 'generation-written-meanwhile';
      fs.writeFileSync(registry, JSON.stringify(stored));
    }
    return open(...args);
  });
  const wire = await f.read('create', request);
  assert.equal(rewritten, true, f.explain(wire));
  const receipt = await f.read('get-for-session', request.sessionId);
  assert.equal(receipt.generation, 'generation-written-meanwhile');
  assertReservationKept(wire, request, receipt, f.explain);
  assert.equal(fs.existsSync(target), false);
});

test('replays the binding refuses throw, so clients keep the reservation and the receipt stays cancellable', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const broken = breakableCheckout(f);
  const request = creation(f.repo, 'refused-replay');
  await failWhileClearing(t, f, broken, request, 'hold');
  f.setHeld(false);
  const receipt = await f.read('get-for-session', request.sessionId);
  for (const refused of [{ ...request, name: '../escape' }, { ...request, sourceBranch: '-x' }, { ...request, baseRepo: f.outside }]) {
    const reply = await f.invoke('worktree:create', [refused]);
    assert.notEqual(reply.status, 200, f.explain(reply.body));
    assert.equal(typeof reply.body.error?.code, 'string', f.explain(reply.body));
    assert.deepEqual(await f.read('get-for-session', request.sessionId), receipt);
  }
  assert.equal((await f.read('cancel-precreated', { sessionId: request.sessionId, recoveryKey: request.recoveryKey })).discarded, true);
  assert.equal(await f.read('get-for-session', request.sessionId), null);
});
