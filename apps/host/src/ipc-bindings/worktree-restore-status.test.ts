import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { recoveredProjectGeneration, reserveRecoveredProject } from '../../../desktop/src/main/worktree/recoveredProjectCore.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../desktop/src/main/logger.js';
import { snapshotRefForSession } from '../../../desktop/src/main/worktree/dirty.js';
import { captureWorktreeContent } from '../../../desktop/src/main/worktree/contentSnapshot.js';
import { newRecycleRecord, writeRecycleRecord } from '../../../desktop/src/main/worktree/recycleJournal.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostWorkingDirectory } from '../agent/working-directory.js';
import { isPackagedWorktreeClient } from '../agent/worktree-restore.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { gitWorktreeIpcBindings } from './git-worktree.js';

const CHANNEL = 'worktree:restore-status';
const OWNER = 'restore-a';

test('only the registered client matching the observed process and startup mutex may hold the restore lock', async t => {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restore-lock-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const pid = 123;
  const registry = path.join(profile, '.dev-instances');
  fs.mkdirSync(registry);
  const identity = { startedAtMs: 1234, executablePath: path.join(profile, 'bin', 'Cindy.exe') };
  const record = {
    schemaVersion: 1, pid, runtime: 'client', worktreeLeaseProtocol: 1, state: 'starting', userDataDir: profile,
    rootDir: path.join(profile, 'bin', 'resources', 'app.asar'), processIdentity: identity,
  };
  const write = (fields: object) => fs.writeFileSync(path.join(registry, `${pid}.json`), JSON.stringify({ ...record, ...fields }));
  const check = () => isPackagedWorktreeClient(profile, pid, async () => identity);
  assert.equal(await check(), false);
  write({});
  assert.equal(await check(), true);
  assert.equal(await isPackagedWorktreeClient(profile, pid, async () => null), false);
  for (const overrides of [
    { runtime: 'embedded' }, { userDataDir: path.join(profile, 'elsewhere') },
    { processIdentity: { ...identity, startedAtMs: 1233 } }, { worktreeLeaseProtocol: undefined },
  ]) {
    write(overrides);
    assert.equal(await check(), false);
  }
  const dev = { ...identity, executablePath: path.join(profile, 'bin', 'CindyDev.exe') };
  write({ processIdentity: dev });
  assert.equal(await isPackagedWorktreeClient(profile, pid, async () => dev), false);
  write({});
  assert.equal(await isPackagedWorktreeClient(profile, pid, async () => {
    write({ runtime: 'embedded' });
    return identity;
  }), false);
});

function fingerprint(root: string, directory = root): Array<{ name: string; value: string | null; modified: bigint }> {
  return fs.readdirSync(directory).sort().flatMap(name => {
    const file = path.join(directory, name);
    const entry = fs.lstatSync(file, { bigint: true });
    const value = entry.isDirectory() ? null : entry.isSymbolicLink() ? fs.readlinkSync(file)
      : createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const snapshot = { name: path.relative(root, file), value, modified: entry.mtimeNs };
    return entry.isDirectory() ? [snapshot, ...fingerprint(root, file)] : [snapshot];
  });
}

async function fixture(context: TestContext, writable = false, nestedSession?: 'live' | 'missing' | 'archived') {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restore-status-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const journal = path.join(profile, 'worktree-recycle');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(profile);
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-b', 'main');
  git('-c', 'user.name=Restore Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
  const live = path.join(repo, '.cindy-worktrees', 'live');
  const missing = path.join(repo, '.xdt-worktrees', 'missing');
  git('worktree', 'add', '-b', 'cindy/live', live);
  git('branch', 'xdt/missing');
  configureUserDataDir(profile);
  configureAppDataDir(root);

  const db = new Database(path.join(profile, 'cindy-fixture.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  const add = (id: string, checkout: string, project = repo, remote: string | null = null, status = 'active') => db.prepare(
    'INSERT INTO sessions (id, source, status, workspace_kind, working_dir, project_dir, worktree_path, remote_host_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'maker', status, 'project', checkout, project, checkout, remote);
  if (nestedSession) {
    const project = path.join(repo, 'packages', 'nested');
    fs.mkdirSync(project, { recursive: true });
    if (nestedSession === 'archived') {
      git('branch', 'cindy/nested');
      add('nested', path.join(repo, '.cindy-worktrees', 'nested'), project, null, 'archived');
    } else {
      add(nestedSession, nestedSession === 'live' ? live : missing, project, null, nestedSession === 'live' ? 'active' : 'archived');
    }
  } else {
    add('live', live);
    add('missing', missing);
    add('ssh', missing, repo, 'fixture-remote');
  }
  const bindPath = (id: string, value: string | null) => db.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(value, id);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, OWNER);
  t.after(() => clearCurrentDbClient(client));
  let owner = { dataOwnerId: OWNER, ownerGeneration: 1, canEnterApp: true };
  const lifecycle = createHostWorktreeLifecycle(profile);
  let busy = false;
  let holdGeneration = 0;
  let changeAtRead = false;
  const bindings = gitWorktreeIpcBindings({
    assertWritable: () => { assert.ok(writable); if (changeAtRead) { holdGeneration++; changeAtRead = false; } },
    profileHoldGeneration: () => holdGeneration, getWorktree: () => lifecycle,
    taskProjections: { isTurnRunning: () => busy, isLiveTurnRunning: () => false, isTurnContinuationPending: () => false },
    isOwnerCurrent: current => current.dataOwnerId === owner.dataOwnerId && current.ownerGeneration === owner.ownerGeneration,
    isOwnerBoundaryPending: () => false });
  const instanceId = 'restore-status-fixture';
  const token = 'synthetic-local-api-token';
  const outcomes: string[] = [];
  const ipcRoute = createHostIpcRoute({
    instanceId, bindings, entries: HOST_IPC_FAMILIES['git-worktree'], readOwnerStamp: () => owner,
    assertWritable: () => { if (!writable) assert.fail('held profile admitted a write'); }, log: event => outcomes.push(event.outcome),
  });
  const server = createHostServer({ instanceId, token, probe: () => ({}), isOwnerReady: () => true,
    ipcRoute, webAuth: createWebAuth(), events: createEventHub(), getAuthState: () => owner });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let received: { status: number; code?: string } | undefined;
  const proxy = createHostIpcProxy({
    instanceId, token, baseUrl: 'http://127.0.0.1:' + address.port,
    readOwner: () => owner, applyAuthState() {},
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith(hostIpcPath(CHANNEL))) {
        const body = await response.clone().json();
        received = { status: response.status, code: body.error?.code };
      }
      return response;
    },
  });
  const contract = findHostIpcEntry(CHANNEL)!;
  const restore = (id: unknown) => proxy.invoke(findHostIpcEntry('worktree:restore-for-session')!, [id]);
  const invoke = (id: unknown) => proxy.invoke(contract, [id]);
  const branchSync = (branch: string, baseRepo = repo) => proxy.invoke(findHostIpcEntry('worktree:branch-sync-status')!, [{ baseRepo, branch }]);
  const gitContext = (workdir: string) => proxy.invoke(findHostIpcEntry('git-context:get')!, [workdir]);
  const meta = (id: string, checkout: string, branch = id === 'live' ? 'cindy/live' : 'xdt/missing') => ({
    sessionId: id, name: path.basename(checkout), path: checkout, baseRepo: repo,
    branch, sourceBranch: 'main', createdAt: '2026-12-07T00:00:00.000Z',
  });
  const registry = path.join(profile, 'worktrees.json');
  const writeRegistry = () => fs.writeFileSync(registry, JSON.stringify({ worktrees: {
    live: meta('live', live), missing: meta('missing', missing),
  } }));
  const record = await newRecycleRecord(meta('missing', missing));
  const saved = { ...record, phase: 'removed',
    snapshot: { head: git('rev-parse', 'HEAD'), ref: snapshotRefForSession('missing'), untracked: true } };
  const remove = (id: string) => db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  return { changeHoldDuringRestore: () => { changeAtRead = true; }, root, repo, profile, journal, live, missing, git, invoke, restore, bindPath, add, remove, registry, writeRegistry, saved, client, db,
    setBusy: (value: boolean) => { busy = value; },
    checkoutRecovered: (id: string, generation: string) =>
      proxy.invoke(findHostIpcEntry('worktree:checkout-recovered')!, [id, generation]),
    routeResult: () => received, outcomes, branchSync, gitContext, gitContextForSession: (sessionId: string) =>
      proxy.invoke(findHostIpcEntry('git-context:get-for-session')!, [{ sessionId }]),
    findLinkedWorktree: (sessionId: string) => proxy.invoke(findHostIpcEntry('git-context:find-linked-worktree')!, [{ sessionId }]),
    meta, lifecycle, owner: () => owner,
    snapshot: () => getCurrentDbClientSnapshot()!,
    changes: () => db.prepare('SELECT total_changes()').pluck().get(),
    switchOwner: (id: string) => { owner = { dataOwnerId: id, ownerGeneration: owner.ownerGeneration + 1, canEnterApp: true }; },
    replaceDb: () => setCurrentDbClient(client, OWNER) };
}

test('hold reads match the desktop planner and do not repair the registry, Git, journal or SQLite', async t => {
  const f = await fixture(t);
  f.writeRegistry();
  const desktop = createRequire(import.meta.url);
  const desktopPath = desktop('../../../desktop/src/main/userDataPath.ts') as typeof import('../../../desktop/src/main/userDataPath.js');
  const desktopDb = desktop('../../../desktop/src/main/localDb/client/current.ts') as typeof import('../../../desktop/src/main/localDb/client/current.js');
  const { getWorktreeRestoreStatus } = desktop('../../../desktop/src/main/worktree/restore.ts') as typeof import('../../../desktop/src/main/worktree/restore.js');
  desktopPath.configureUserDataDir(f.profile);
  desktopDb.setCurrentDbClient(f.client, OWNER);
  t.after(() => desktopDb.clearCurrentDbClient(f.client));

  const live = { state: 'present', worktreePath: f.live, hasSnapshot: false };
  const restorable = { state: 'restorable', worktreePath: f.missing, hasSnapshot: false };
  assert.deepEqual(await getWorktreeRestoreStatus('live'), live);
  assert.deepEqual(await getWorktreeRestoreStatus('missing'), { ...restorable, autoRestoreFailed: false });
  fs.renameSync(f.registry, f.registry + '.bak');
  const before = fingerprint(f.root);
  const changes = f.changes();
  assert.deepEqual(await f.invoke('live'), live);
  assert.deepEqual(await f.invoke('missing'), restorable);
  assert.deepEqual(await f.invoke('ssh'), { state: 'no-worktree' });
  assert.deepEqual(await f.invoke('another-account'), { state: 'no-worktree' });
  assert.deepEqual(fingerprint(f.root), before);
  assert.equal(f.changes(), changes);
  assert.equal(f.outcomes.includes('result_mismatch'), false);
});

test('journal absence falls back to Git, corrupt and overlong records stay untouched, and the Host reads its own profile', async t => {
  const f = await fixture(t);
  const gone = { state: 'gone', worktreePath: f.missing };
  const restorable = { state: 'restorable', worktreePath: f.missing, hasSnapshot: true };
  f.git('update-ref', snapshotRefForSession('missing'), 'HEAD');
  assert.deepEqual(await f.invoke('missing'), restorable);
  f.git('update-ref', '-d', snapshotRefForSession('missing'));
  fs.mkdirSync(f.journal);
  const file = path.join(f.journal, f.saved.id + '.json');
  for (const content of ['{broken', JSON.stringify(f.saved).padEnd(8 * 1024 * 1024 + 1, ' ')]) {
    fs.writeFileSync(file, content);
    const before = fingerprint(f.root);
    assert.deepEqual(await f.invoke('missing'), gone);
    assert.deepEqual(fingerprint(f.root), before);
  }
  const history = path.join(f.journal, 'history');
  fs.mkdirSync(history);
  fs.writeFileSync(path.join(history, f.saved.id + '-previous.json'), JSON.stringify(f.saved));
  fs.writeFileSync(file, JSON.stringify({ ...f.saved, meta: { ...f.saved.meta, sessionId: 'previous-user' } }));
  assert.deepEqual(await f.invoke('missing'), restorable);

  const other = path.join(f.root, 'other-profile');
  fs.mkdirSync(other);
  configureUserDataDir(other);
  const foreignFile = path.join(other, 'foreign.json');
  fs.writeFileSync(foreignFile, JSON.stringify(f.saved));
  fs.unlinkSync(file);
  fs.linkSync(foreignFile, file);
  assert.deepEqual(await f.invoke('missing'), gone);
  fs.unlinkSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...f.saved, meta: { ...f.saved.meta, ownerStamp: { dataOwnerId: 'restore-b' } } }));
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
  fs.writeFileSync(file, JSON.stringify(f.saved));
  assert.deepEqual(await f.invoke('missing'), restorable);
  await fsp.rename(f.journal, path.join(other, 'worktree-recycle'));
  fs.symlinkSync(path.join(other, 'worktree-recycle'), f.journal, 'junction');
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
  assert.equal(f.routeResult()?.status, 403);
});

test('restore status refuses repository, checkout and Git metadata paths outside the owner scope', async t => {
  const f = await fixture(t);
  f.bindPath('missing', path.join(f.root, 'outside', '.cindy-worktrees', 'secret'));
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  const linked = path.join(f.repo, '.cindy-worktrees', 'escaped');
  fs.symlinkSync(outside, linked, 'junction');
  f.bindPath('missing', linked);
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
  const foreign = path.join(f.repo, '.cindy-worktrees', 'foreign');
  fs.mkdirSync(foreign);
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { foreign: {
    ...f.saved.meta, path: foreign, sessionId: 'foreign', ownerStamp: { dataOwnerId: 'restore-b' },
  } } }));
  f.bindPath('missing', foreign);
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
  const foreignGit = path.join(outside, '.git');
  fs.mkdirSync(foreignGit);
  fs.writeFileSync(path.join(foreignGit, 'HEAD'), 'ref: refs/heads/cindy/live\n');
  const foreignGitCheckout = path.join(f.repo, '.cindy-worktrees', 'foreign-git');
  fs.mkdirSync(foreignGitCheckout);
  fs.writeFileSync(path.join(foreignGitCheckout, '.git'), 'gitdir: ' + foreignGit + '\n');
  f.bindPath('missing', foreignGitCheckout);
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
  assert.equal(f.routeResult()?.status, 403);
});

test('a missing bound project is gone without reading through a dangling project link', async t => {
  const f = await fixture(t);
  fs.renameSync(f.repo, path.join(f.root, 'moved'));
  const before = fingerprint(f.root);
  assert.deepEqual(await f.invoke('missing'), { state: 'gone', worktreePath: f.missing });
  assert.deepEqual(fingerprint(f.root), before);

  fs.symlinkSync(path.join(f.root, 'nonexistent'), f.repo, 'junction');
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
});

test('a missing owned registry checkout uses the physical project path instead of the DB checkout spelling', async t => {
  const f = await fixture(t);
  const alias = path.join(f.root, 'project-parent-alias');
  fs.symlinkSync(f.root, alias, 'junction');
  const worktreePath = path.join(alias, path.relative(f.root, f.missing));
  const register = (checkout: string) => fs.writeFileSync(f.registry, JSON.stringify({
    worktrees: { missing: { ...f.saved.meta, path: checkout } },
  }));
  register(worktreePath);
  fs.renameSync(f.repo, path.join(f.root, 'moved'));
  const aliasName = path.basename(alias);
  const aliasEntries = fingerprint(f.root).filter(({ name }) => name === aliasName || name.startsWith(aliasName + path.sep));
  assert.deepEqual(aliasEntries.map(({ name }) => name), [aliasName]);
  for (const dbPath of [null, path.join(f.repo, '.xdt-worktrees', 'stale')]) {
    f.bindPath('missing', dbPath);
    const before = fingerprint(f.root);
    assert.deepEqual(await f.invoke('missing'), { state: 'gone', worktreePath });
    assert.deepEqual(fingerprint(f.root), before);
  }

  register(path.join(f.root, 'unbound-project', '.xdt-worktrees', 'missing'));
  await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
});

test('an unverifiable repository does not report a missing branch', async t => {
  const f = await fixture(t);
  f.git('branch', '-D', 'xdt/missing');
  assert.deepEqual(await f.invoke('missing'), { state: 'gone', worktreePath: f.missing });

  f.git('branch', 'xdt/missing');
  fs.writeFileSync(path.join(f.repo, '.git', 'refs', 'heads', 'xdt', 'missing'), 'invalid\n');
  const brokenRef = fingerprint(f.root);
  await assert.rejects(f.invoke('missing'), { code: 'INTERNAL' });
  assert.deepEqual(fingerprint(f.root), brokenRef);

  fs.writeFileSync(path.join(f.repo, '.git', 'HEAD'), 'invalid\n');
  const before = fingerprint(f.root);
  await assert.rejects(f.invoke('missing'), { code: 'INTERNAL' });
  assert.equal(f.routeResult()?.status, 500);
  assert.deepEqual(fingerprint(f.root), before);
});

test('restore status refuses to deliver a snapshot following a switch of account or DB epoch', async t => {
  const f = await fixture(t);
  const original = fsp.lstat;
  for (const change of ['database', 'account']) {
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const gate = t.mock.method(fsp, 'lstat', async (...args: Parameters<typeof original>) => {
      if (args[0] === f.live) {
        reached.resolve();
        await resume.promise;
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    const pending = assert.rejects(f.invoke('live'), { code: 'OWNER_CHANGED' });
    try {
      await Promise.race([reached.promise, pending]);
      if (change === 'account') f.switchOwner('restore-b');
      else f.replaceDb();
    } finally {
      resume.resolve();
      gate.mock.restore();
      syncBuiltinESMExports();
    }
    await pending;
    assert.deepEqual(f.routeResult(), { status: 409, code: 'owner_scope_changed' });
  }
});

test('restore status normalizes the managed path and uses the physical journal key', async t => {
  const f = await fixture(t);
  await t.test('a present checkout keeps the same status with a trailing dot', async () => {
    const worktreePath = f.live + path.sep + '.' + path.sep;
    f.bindPath('live', worktreePath);
    assert.deepEqual(await f.invoke('live'), { state: 'present', worktreePath, hasSnapshot: false });
  });
  await t.test('a journal under the physical parent survives a case alias and branch deletion', async subtest => {
    const actualParent = path.join(f.repo, '.XDT-WORKTREES');
    fs.mkdirSync(actualParent);
    if (!fs.existsSync(path.dirname(f.missing))) return subtest.skip('Temporary volume is case-sensitive');
    const record = { ...f.saved, id: (await newRecycleRecord(f.saved.meta)).id };
    f.git('branch', '-D', 'xdt/missing');
    fs.mkdirSync(f.journal);
    fs.writeFileSync(path.join(f.journal, record.id + '.json'), JSON.stringify(record));
    assert.deepEqual(await f.invoke('missing'), { state: 'restorable', worktreePath: f.missing, hasSnapshot: true });
  });
});

test('restore status rejects a linked registry main file or backup', async t => {
  const f = await fixture(t);
  const other = path.join(f.root, 'other-profile');
  fs.mkdirSync(other);
  const movable = JSON.stringify({ worktrees: { missing: { ...f.saved.meta, path: f.live } } });
  for (const [suffix, target] of [
    ['', path.join(f.profile, 'same-registry.json')],
    ['.bak', path.join(other, 'external-registry.json')],
  ]) {
    await t.test(suffix ? 'cross-profile backup link' : 'same-profile main link', async subtest => {
      fs.writeFileSync(target, movable);
      const link = f.registry + suffix;
      try {
        fs.symlinkSync(target, link, 'file');
      } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
          return subtest.skip('File symlinks unavailable');
        }
        throw error;
      }
      try {
        const before = fingerprint(f.root);
        await assert.rejects(f.invoke('missing'), { code: 'PERMISSION_DENIED' });
        assert.equal(f.routeResult()?.status, 403);
        assert.deepEqual(fingerprint(f.root), before);
      } finally {
        fs.unlinkSync(link);
      }
    });
  }
});

test('a valid recovery record is sufficient when Git is unavailable', async t => {
  const f = await fixture(t);
  fs.mkdirSync(f.journal);
  fs.writeFileSync(path.join(f.journal, f.saved.id + '.json'), JSON.stringify(f.saved));
  const emptyPath = path.join(f.root, 'empty-path');
  fs.mkdirSync(emptyPath);
  const originalPath = process.env.PATH;
  process.env.PATH = emptyPath;
  try {
    assert.deepEqual(await f.invoke('missing'), { state: 'restorable', worktreePath: f.missing, hasSnapshot: true });
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test('a corrupt registry returns no-worktree without repairing it', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.registry, '{broken');
  const before = fingerprint(f.root);
  assert.deepEqual(await f.invoke('live'), { state: 'no-worktree' });
  assert.deepEqual(fingerprint(f.root), before);
});

test('an empty registry configuration keeps the session checkout visible', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.registry, '{}');
  const before = fingerprint(f.root);
  assert.deepEqual(await f.invoke('live'), { state: 'present', worktreePath: f.live, hasSnapshot: false });
  assert.deepEqual(fingerprint(f.root), before);

  fs.writeFileSync(f.registry, '{"worktrees":null}');
  assert.deepEqual(await f.invoke('live'), { state: 'no-worktree' });
});

test('an unrelated null registry entry does not hide the session checkout', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.registry, '{"worktrees":{"unrelated":null}}');
  const before = fingerprint(f.root);
  assert.deepEqual(await f.invoke('live'), { state: 'present', worktreePath: f.live, hasSnapshot: false });
  assert.deepEqual(fingerprint(f.root), before);
});

test('the local checkout button activates only the current recovered reservation through the Host route', async t => {
  const f = await fixture(t, true);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => { commitVolatileAppSession('signed-out'); });
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: OWNER, transitionId: 'checkout-recovered', updatedAt: Date.now(),
  }));
  const id = 'removed';
  const workingDir = path.join(f.repo, '.cindy-worktrees', id);
  f.add(id, workingDir);
  const row = { status: 'active', workingDir, projectDir: f.repo, worktreePath: workingDir };
  assert.equal(await reserveRecoveredProject(id, workingDir, 'codex', async () => row, () => {}), true);
  const generation = recoveredProjectGeneration(id);
  assert.ok(generation);
  assert.deepEqual(await f.checkoutRecovered(id, 'outdated'), { ok: false });
  assert.deepEqual(await f.checkoutRecovered('live', generation), { ok: false });
  f.setBusy(true);
  assert.deepEqual(await f.checkoutRecovered(id, generation), { ok: false });
  f.setBusy(false);
  assert.equal(f.git('branch', '--list', 'cindy/removed'), '');
  assert.deepEqual(await f.checkoutRecovered(id, generation), { ok: true });
  assert.equal(f.git('-C', workingDir, 'rev-parse', 'HEAD'), f.git('rev-parse', 'HEAD'));
  assert.equal(f.git('for-each-ref', 'refs/cindy/pending'), '');
  assert.deepEqual(await f.checkoutRecovered(id, generation), { ok: false });
});

test('local client restores an archived task and its untracked bytes through the writable Host route', async t => {
  const f = await fixture(t, true);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => { commitVolatileAppSession('signed-out'); });
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: OWNER, transitionId: 'restore-fixture', updatedAt: Date.now(),
  }));
  f.git('config', 'core.autocrlf', 'false');
  const checkout = path.join(f.repo, '.cindy-worktrees', 'archived');
  const branch = 'cindy/archived';
  const id = 'archived';
  f.git('worktree', 'add', '-b', branch, checkout);
  f.add(id, checkout, f.repo, null, 'archived');
  const bytes = Buffer.from('saved draft\r\nsecond line\n');
  fs.writeFileSync(path.join(checkout, 'draft16139.txt'), bytes);
  const record = await newRecycleRecord({ sessionId: id, name: 'archived', baseRepo: f.repo, branch,
    path: checkout, sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: OWNER } });
  record.snapshot = await captureWorktreeContent(checkout, 'refs/cindy/worktree-recovery/' + record.id + '/' + randomUUID(),
    { includeUntracked: true, captureConflictState: true });
  f.git('worktree', 'remove', '--force', checkout);
  record.phase = 'removed';
  await writeRecycleRecord(record);
  assert.equal(fs.existsSync(checkout), false);
  assert.equal(fs.existsSync(f.registry), false);
  assert.deepEqual(await f.invoke(id), { state: 'restorable', worktreePath: checkout, hasSnapshot: true });

  assert.deepEqual(await f.restore('another-account'), { ok: false, reason: 'no-worktree' });
  assert.deepEqual(await f.restore('ssh'), { ok: false, reason: 'no-worktree' });
  assert.equal(fs.existsSync(checkout), false);
  const journalPath = path.join(f.journal, record.id + '.json');
  const originalJournal = fs.readFileSync(journalPath);
  fs.writeFileSync(journalPath, JSON.stringify({ ...record, meta: { ...record.meta, ownerStamp: { dataOwnerId: 'another-account' } } }));
  const foreignJournal = fs.readFileSync(journalPath);
  await assert.rejects(f.restore(id), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(fs.readFileSync(journalPath), foreignJournal);
  assert.equal(fs.existsSync(checkout), false);
  fs.writeFileSync(journalPath, originalJournal);
  f.changeHoldDuringRestore();
  await assert.rejects(f.restore(id), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.existsSync(checkout), false);
  assert.deepEqual(fs.readFileSync(journalPath), originalJournal);
  const emptyDb = path.join(f.profile, 'cindy-unused.db');
  fs.writeFileSync(emptyDb, '');
  fs.writeFileSync(emptyDb + '-journal', '');
  const snapshot = record.snapshot;
  const checkRefs = () => {
    assert.equal(f.git('rev-parse', snapshot.ref), snapshot.commit);
    assert.equal(f.git('rev-parse', 'refs/heads/' + branch), snapshot.head);
  };
  await assert.rejects(f.restore(id), { code: 'WORKTREE_REFERENCES_UNVERIFIED' });
  assert.equal(fs.existsSync(checkout), false);
  assert.deepEqual(fs.readFileSync(journalPath), originalJournal);
  checkRefs();

  fs.unlinkSync(emptyDb + '-journal');
  const occupied = path.join(f.root, 'other-checkout');
  f.git('worktree', 'add', occupied, branch);
  assert.deepEqual(await f.restore(id), { ok: false, reason: 'git-error' });
  checkRefs();
  f.git('worktree', 'remove', occupied);
  f.add('borrower', checkout);
  await assert.rejects(f.restore(id), { code: 'WORKTREE_IN_USE' });
  assert.deepEqual(fs.readdirSync(checkout), []);
  checkRefs();
  f.remove('borrower');
  const stray = path.join(checkout, 'stray.txt');
  fs.writeFileSync(stray, 'not from the snapshot');
  await assert.rejects(f.restore(id), { code: 'WORKTREE_STATE_CHANGED' });
  assert.equal(fs.readFileSync(stray, 'utf8'), 'not from the snapshot');
  checkRefs();
  fs.unlinkSync(stray);
  assert.deepEqual(await f.restore(id), { ok: true, snapshotApplied: true });
  assert.deepEqual(fs.readFileSync(path.join(checkout, 'draft16139.txt')), bytes);
  assert.equal(f.git('-C', checkout, 'branch', '--show-current'), branch);
  assert.deepEqual(await f.invoke(id), { state: 'present', worktreePath: checkout, hasSnapshot: false });
});

test('Host preflight holds borrower tasks while a managed directory is being removed or restored', async t => {
  const f = await fixture(t);
  const borrowerDir = path.join(f.live, 'nested');
  const record = await newRecycleRecord({ ...f.saved.meta, sessionId: 'live', name: 'live', path: f.live, branch: 'cindy/live' });
  const snapshot = await captureWorktreeContent(
    f.live,
    'refs/cindy/worktree-recovery/' + record.id + '/' + randomUUID(),
    { includeUntracked: true },
  );
  fs.mkdirSync(borrowerDir);
  const { checkWorkDirExists } = createHostWorkingDirectory({
    readBoundWorkingDir: async id => [id === 'live' ? f.live : borrowerDir],
    listActiveSessions: () => [],
    restoreManagedWorktree: async () => 'retry',
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });
  for (const [phase, ownerReady, borrowerReady] of [
    ['removing', false, false], ['restoring', false, false], ['restored', true, true], ['removed', false, true],
  ] as const) {
    await writeRecycleRecord({ ...record, phase, snapshot });
    assert.equal(await checkWorkDirExists('live', f.live, 'codex'), ownerReady, phase);
    assert.equal(await checkWorkDirExists('borrower', borrowerDir, 'codex'), borrowerReady, phase);
  }
  for (const phase of ['removing', 'restoring'] as const) {
    await writeRecycleRecord({ ...record, phase });
    assert.equal(await checkWorkDirExists('live', f.live, 'codex'), false, `${phase}-without-snapshot`);
    assert.equal(await checkWorkDirExists('borrower', borrowerDir, 'codex'), false, `${phase}-borrower-without-snapshot`);
  }
});

test('Host preflight allows sends after branch-only restore with a discarded recovery record', async t => {
  const f = await fixture(t, true);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => { commitVolatileAppSession('signed-out'); });
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: OWNER, transitionId: 'restore-branch-only', updatedAt: Date.now(),
  }));
  const worktreeDir = path.join(f.repo, '.cindy-worktrees', 'branch-only');
  const branch = 'cindy/branch-only';
  const id = 'branch-only';
  f.git('worktree', 'add', '-b', branch, worktreeDir);
  f.add(id, worktreeDir, f.repo, null, 'archived');
  const head = f.git('-C', worktreeDir, 'rev-parse', 'HEAD');
  const record = await newRecycleRecord({
    sessionId: id, name: 'branch-only', baseRepo: f.repo, branch,
    path: worktreeDir, sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: OWNER },
  });
  f.git('worktree', 'remove', '--force', worktreeDir);
  await writeRecycleRecord({
    ...record,
    phase: 'removed',
    discardedSnapshot: { ref: 'refs/cindy/worktree-recovery/' + record.id + '/' + randomUUID(), commit: head },
  });
  const { checkWorkDirExists } = createHostWorkingDirectory({
    readBoundWorkingDir: async () => [worktreeDir],
    listActiveSessions: () => [],
    restoreManagedWorktree: async () => 'retry',
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });
  assert.deepEqual(await f.invoke(id), { state: 'restorable', worktreePath: worktreeDir, hasSnapshot: false });
  assert.equal(await checkWorkDirExists(id, worktreeDir, 'codex'), false);
  assert.deepEqual(await f.restore(id), { ok: true, snapshotApplied: true });
  assert.deepEqual(await f.invoke(id), { state: 'present', worktreePath: worktreeDir, hasSnapshot: false });
  assert.equal(await checkWorkDirExists(id, worktreeDir, 'codex'), true);
});

test('Host preflight holds a session with a historical removed record after another session restores the same path', async t => {
  const f = await fixture(t);
  const borrowerDir = path.join(f.live, 'nested');
  fs.mkdirSync(borrowerDir);
  const ownerRecord = await newRecycleRecord({ ...f.saved.meta, sessionId: 'live', name: 'live', path: f.live, branch: 'cindy/live' });
  const successorRecord = await newRecycleRecord({ ...ownerRecord.meta, sessionId: 'successor', branch: 'cindy/successor' });
  const successorSnapshot = await captureWorktreeContent(
    f.live,
    'refs/cindy/worktree-recovery/' + successorRecord.id + '/' + randomUUID(),
    { includeUntracked: true },
  );
  await writeRecycleRecord({ ...successorRecord, phase: 'removed', snapshot: successorSnapshot });
  await writeRecycleRecord({ ...ownerRecord, phase: 'restored' });
  const { checkWorkDirExists } = createHostWorkingDirectory({
    readBoundWorkingDir: async id => [id === 'borrower' ? borrowerDir : f.live],
    listActiveSessions: () => [],
    restoreManagedWorktree: async () => 'retry',
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });
  assert.equal(await checkWorkDirExists('live', f.live, 'codex'), true);
  assert.equal(await checkWorkDirExists('borrower', borrowerDir, 'codex'), true);
  assert.equal(await checkWorkDirExists('successor', f.live, 'codex'), false);
});

test('a nested project keeps its grouping while its bound checkout authorizes restore status and branch sync', async t => {
  const f = await fixture(t, false, 'live');
  const live = { ...f.meta('live', f.live), ownerStamp: { dataOwnerId: OWNER } };
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { live } }));
  const changes = f.changes();
  assert.deepEqual(await f.invoke('live'), { state: 'present', worktreePath: f.live, hasSnapshot: false });
  assert.deepEqual(await f.branchSync(live.branch), {
    branch: live.branch, remoteOnly: false, ahead: 0, behind: 0, dirtyFiles: 0, checkoutPath: f.live, blocked: 'no-remote',
  });
  await assert.rejects(f.gitContext(f.repo), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.branchSync(live.branch, path.join(f.repo, 'packages')), { code: 'PERMISSION_DENIED' });
  f.git('worktree', 'add', '-b', 'cindy/other', path.join(f.repo, '.cindy-worktrees', 'other'));
  await assert.rejects(f.branchSync('cindy/other'), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.gitContext(path.join(f.repo, '.cindy-worktrees', 'other')), { code: 'PERMISSION_DENIED' });
  assert.equal(f.changes(), changes);
});

test('an archived nested project reads its registered branch without another root session', async t => {
  const f = await fixture(t, false, 'missing');
  const missing = { ...f.meta('missing', f.missing), ownerStamp: { dataOwnerId: OWNER } };
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { missing } }));
  assert.deepEqual(await f.invoke('missing'), { state: 'restorable', worktreePath: f.missing, hasSnapshot: false });
  const status = await f.branchSync(missing.branch) as { branch: string; ahead: number; behind: number; dirtyFiles: number; blocked?: string };
  assert.equal(status.branch, 'xdt/missing');
  assert.equal(status.ahead, 0);
  assert.equal(status.behind, 0);
  assert.equal(status.dirtyFiles, 0);
  assert.equal(status.blocked, 'no-remote');
});

test('a nested archived project restores from its matching recycle record after registry removal', async t => {
  const f = await fixture(t, true, 'archived');
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => { commitVolatileAppSession('signed-out'); });
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: OWNER, transitionId: 'restore-nested-record', updatedAt: Date.now(),
  }));
  const checkout = path.join(f.repo, '.cindy-worktrees', 'nested');
  const branch = 'cindy/nested';
  f.git('worktree', 'add', checkout, branch);
  fs.writeFileSync(path.join(checkout, 'draft-nested.txt'), 'nested draft');
  const record = await newRecycleRecord({
    sessionId: 'nested', name: 'nested', baseRepo: f.repo, branch, path: checkout,
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: OWNER },
  });
  record.snapshot = await captureWorktreeContent(checkout, 'refs/cindy/worktree-recovery/' + record.id + '/' + randomUUID(),
    { includeUntracked: true, captureConflictState: true });
  f.git('worktree', 'remove', '--force', checkout);
  assert.equal(fs.existsSync(f.registry), false);
  await assert.rejects(f.invoke('nested'), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.branchSync(branch), { code: 'PERMISSION_DENIED' });
  record.phase = 'removed';
  await writeRecycleRecord(record);
  assert.equal(fs.existsSync(checkout), false);
  assert.equal(fs.existsSync(f.registry), false);

  const journalPath = path.join(f.journal, record.id + '.json');
  const original = fs.readFileSync(journalPath);
  fs.writeFileSync(journalPath, JSON.stringify({ ...record, meta: { ...record.meta, ownerStamp: { dataOwnerId: 'restore-b' } } }));
  await assert.rejects(f.invoke('nested'), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.branchSync(branch), { code: 'PERMISSION_DENIED' });
  fs.writeFileSync(journalPath, JSON.stringify({ ...record, phase: 'pending' }));
  await assert.rejects(f.invoke('nested'), { code: 'PERMISSION_DENIED' });
  fs.writeFileSync(journalPath, JSON.stringify({ ...record, phase: 'removing', snapshot: undefined }));
  await assert.rejects(f.invoke('nested'), { code: 'PERMISSION_DENIED' });
  fs.writeFileSync(journalPath, JSON.stringify({ ...record, phase: 'restoring' }));
  assert.deepEqual(await f.invoke('nested'), { state: 'restorable', worktreePath: checkout, hasSnapshot: true });
  fs.writeFileSync(journalPath, original);

  assert.deepEqual(await f.invoke('nested'), { state: 'restorable', worktreePath: checkout, hasSnapshot: true });
  const before = await f.branchSync(branch) as { branch: string; checkoutPath?: string; blocked?: string };
  assert.equal(before.branch, branch);
  assert.equal(before.checkoutPath, undefined);
  assert.equal(before.blocked, 'no-remote');
  await assert.rejects(f.gitContext(f.repo), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.gitContext(checkout), { code: 'PERMISSION_DENIED' });

  assert.deepEqual(await f.restore('nested'), { ok: true, snapshotApplied: true });
  assert.equal(fs.readFileSync(path.join(checkout, 'draft-nested.txt'), 'utf8'), 'nested draft');
  assert.equal(f.git('-C', checkout, 'branch', '--show-current'), branch);
  assert.deepEqual(await f.invoke('nested'), { state: 'present', worktreePath: checkout, hasSnapshot: false });
  const after = await f.branchSync(branch) as { checkoutPath?: string };
  assert.equal(after.checkoutPath, checkout);
});

test('a nested archived project restores automatically before sending through the Host preflight', async t => {
  const f = await fixture(t, true, 'archived');
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => { commitVolatileAppSession('signed-out'); });
  fs.writeFileSync(path.join(f.profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: OWNER, transitionId: 'restore-nested-preflight', updatedAt: Date.now(),
  }));
  const checkout = path.join(f.repo, '.cindy-worktrees', 'nested');
  const branch = 'cindy/nested';
  f.git('worktree', 'add', checkout, branch);
  fs.writeFileSync(path.join(checkout, 'preflight-draft.txt'), 'preflight draft');
  const record = await newRecycleRecord({
    sessionId: 'nested', name: 'nested', baseRepo: f.repo, branch, path: checkout,
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: OWNER },
  });
  record.snapshot = await captureWorktreeContent(checkout, 'refs/cindy/worktree-recovery/' + record.id + '/' + randomUUID(),
    { includeUntracked: true, captureConflictState: true });
  f.git('worktree', 'remove', '--force', checkout);
  record.phase = 'removed';
  await writeRecycleRecord(record);
  assert.equal(fs.existsSync(checkout), false);

  const readiness = await f.lifecycle.ensureReadyForSend('nested', checkout, {
    owner: f.owner(), client: f.snapshot(), assertWritable() {}, profileHoldGeneration: () => 0,
  });
  assert.equal(readiness, 'ready');
  assert.equal(fs.readFileSync(path.join(checkout, 'preflight-draft.txt'), 'utf8'), 'preflight draft');
  assert.equal(f.git('-C', checkout, 'branch', '--show-current'), branch);
  assert.deepEqual(await f.invoke('nested'), { state: 'present', worktreePath: checkout, hasSnapshot: false });
});

for (const [reason, sessionId, dataOwnerId, extra] of [
  ['a foreign owner', 'live', 'restore-b', {}],
  ['an entry without an owner stamp', 'live', OWNER, { omitStamp: true }],
  ['a mismatched session checkout', 'missing', OWNER, {}],
  ['a registry entry for another repository root', 'live', OWNER, { baseRepo: 'root' }],
  ['a quarantined entry', 'live', OWNER, { quarantinePath: true }],
] as const) {
  test(`a nested project cannot authorize the repository through ${reason}`, async t => {
    const f = await fixture(t, true, sessionId);
    const base = f.meta('live', f.live);
    const entry = {
      ...base,
      ...('baseRepo' in extra ? { baseRepo: f.root } : {}),
      ...('quarantinePath' in extra ? { quarantinePath: path.join(f.root, 'quarantine-live') } : {}),
      sessionId,
      ...('omitStamp' in extra ? {} : { ownerStamp: { dataOwnerId } }),
    };
    fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { [sessionId]: entry } }));
    await assert.rejects(f.branchSync(entry.branch), { code: 'PERMISSION_DENIED' });
    await assert.rejects(f.invoke(sessionId), { code: 'PERMISSION_DENIED' });
    await assert.rejects(f.restore(sessionId), { code: 'PERMISSION_DENIED' });
  });
}

test('a nested project worktree task resolves its branch through Host session git context reads', async t => {
  const f = await fixture(t, false, 'live');
  const live = { ...f.meta('live', f.live), ownerStamp: { dataOwnerId: OWNER } };
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { live } }));
  const session = await f.gitContextForSession('live') as {
    workdir: string | null; head: { kind: string; branch: string | null } | null; source: string | null;
  };
  assert.equal(session.workdir, f.live);
  assert.equal(session.source, 'worktree');
  assert.equal(session.head?.kind, 'branch');
  assert.equal(session.head?.branch, live.branch);

  f.db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL, rewind_at INTEGER)');
  f.db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'message-1', 'client-1', 'live', 'tool_use',
    JSON.stringify({ toolName: 'Bash', input: { command: `cd '${f.live}' && ls` } }), 1, null,
  );
  assert.deepEqual(await f.findLinkedWorktree('live'), { workdir: f.live, branch: live.branch });
});

function captureMainLog(scopes: string[]) {
  if (!getCurrentMainLogPath()) {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-session-git-scope-log-'));
    initLogger({ logDir, isPackaged: true, level: 'info' });
    process.once('exit', () => fs.rmSync(logDir, { recursive: true, force: true }));
  }
  flushMainLogSync({ enterSyncMode: true });
  const read = () => fs.readFileSync(getCurrentMainLogPath(), 'utf8');
  const start = read().length;
  return () => {
    flushMainLogSync({ enterSyncMode: true });
    return read().slice(start).split('\n').filter(line => scopes.some(scope => line.includes(`[${scope}]`)));
  };
}

test('concurrent nested project worktree session git context reads do not deadlock the probe queue', async t => {
  const f = await fixture(t, false, 'live');
  const second = path.join(f.repo, '.cindy-worktrees', 'live-2');
  f.git('worktree', 'add', '-b', 'cindy/live-2', second);
  const nestedProject = path.join(f.repo, 'packages', 'nested-2');
  fs.mkdirSync(nestedProject, { recursive: true });
  f.add('live-2', second, nestedProject);
  const firstMeta = { ...f.meta('live', f.live), ownerStamp: { dataOwnerId: OWNER } };
  const secondMeta = { ...f.meta('live-2', second, 'cindy/live-2'), ownerStamp: { dataOwnerId: OWNER } };
  fs.writeFileSync(f.registry, JSON.stringify({ worktrees: { live: firstMeta, 'live-2': secondMeta } }));

  const [a, b] = await Promise.all([
    f.gitContextForSession('live'),
    f.gitContextForSession('live-2'),
  ]) as Array<{ workdir: string | null; head: { kind: string; branch: string | null } | null; source: string | null }>;

  assert.equal(a.workdir, f.live);
  assert.equal(a.source, 'worktree');
  assert.equal(a.head?.kind, 'branch');
  assert.equal(a.head?.branch, firstMeta.branch);
  assert.equal(b.workdir, second);
  assert.equal(b.source, 'worktree');
  assert.equal(b.head?.kind, 'branch');
  assert.equal(b.head?.branch, secondMeta.branch);
});

test('nested session git scope logs corrupt registry failure once without leaking raw content or paths', async t => {
  const readLog = captureMainLog(['host-ipc-git-worktree']);
  const f = await fixture(t, false, 'live');
  fs.writeFileSync(f.registry, '{"secret-canary-registry":');

  const first = await f.gitContextForSession('live') as { workdir: string | null };
  const second = await f.gitContextForSession('live') as { workdir: string | null };
  assert.equal(first.workdir, null);
  assert.equal(second.workdir, null);

  const lines = readLog();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"stage":"session-git-scope"/);
  assert.match(lines[0], /"errorName":"SyntaxError"/);
  assert.doesNotMatch(lines[0], /secret-canary-registry/);
  assert.equal(lines[0].includes(f.registry), false);
  assert.equal(lines[0].includes(f.live), false);
});

test('nested session git scope exempts AbortError and already-logged probe errors from duplicate warnings', async t => {
  const readLog = captureMainLog(['host-ipc-git-worktree']);
  const f = await fixture(t, false, 'live');
  let nextError: unknown;
  const bindings = gitWorktreeIpcBindings({
    assertWritable() {},
    profileHoldGeneration: () => 0,
    getWorktree: () => ({
      ...f.lifecycle,
      browse: {
        ...f.lifecycle.browse,
        async sessionGitScope() { throw nextError; },
      },
    }),
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
  });
  const ctx = {
    owner: f.owner(),
    signal: new AbortController().signal,
    caller: 'local' as const,
  };
  for (const error of [
    new DOMException('aborted', 'AbortError'),
    Object.assign(new Error('timed out'), { code: 'WORKDIR_PROBE_TIMEOUT' }),
    Object.assign(new Error('unavailable'), { code: 'WORKDIR_PROBE_UNAVAILABLE' }),
  ]) {
    nextError = error;
    const result = await bindings['git-context:get-for-session']([{ sessionId: 'live' }], ctx) as { workdir: string | null };
    assert.equal(result.workdir, null);
  }
  assert.deepEqual(readLog(), []);
});
