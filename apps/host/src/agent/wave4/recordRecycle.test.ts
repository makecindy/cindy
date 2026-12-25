import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { readRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { subscribeWorktreeRecycleEvents } from '../../../../desktop/src/main/worktree/recycleEvents.js';
import { getForRead, readWorktreesForRead, set } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { withWorktreeResourceLock } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { captureRecordRecycle } from './recordRecycle.js';

test('session record recycling keeps requests bound to the registered checkout until reclamation', async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'record-recycle-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'retired');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  fs.mkdirSync(repo);
  const ownerId = 'test-recycle';
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  fs.writeFileSync(path.join(profile, 'ghost-skill-projection-boundary.json'),
    JSON.stringify({ version: 1, phase: 'stable', ownerId, transitionId: 'recycle', updatedAt: Date.now() }));
  const state = { held: false, busy: false, retired: false, holdGeneration: 0 };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: source, assertCurrent() {},
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle(opened);
  setCurrentDbClient(db, ownerId);
  t.after(() => { clearCurrentDbClient(db); opened.db.close(); });
  const lifecycle = createHostWorktreeLifecycle(profile);
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  const clientEpoch = getCurrentDbClientSnapshot()!.clientEpoch;
  const ports = { busy: () => state.busy, current: () => ({ ownerId, generation, clientEpoch, db, profile,
    holdGeneration: state.holdGeneration, lease: gate.admission, accountDirectory: ownerScopedUserDataPath() }) };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  git('add', '.');
  git('commit', '-m', 'base');
  const capture = () => lifecycle.captureRecordRecycle(ports, { document: {}, origin: 'document', sharedTask: false,
    signal: new AbortController().signal, assertAuthorized() { if (state.retired) throw Error('retired'); } }, 'local-db:sessions:patch-meta');
  async function checkout(sessionId: string) {
    const name = 'task-' + sessionId;
    const directory = path.join(repo, '.cindy-worktrees', name);
    const branch = 'cindy/' + name;
    git('worktree', 'add', '-b', branch, directory, 'main');
    await set(sessionId, { name, path: directory, baseRepo: repo, branch, sourceBranch: 'main', sessionId,
      createdAt: new Date().toISOString(), generation: randomUUID(), ownerStamp: { dataOwnerId: ownerId } }, undefined, { syncDb: false });
    const meta = getForRead(sessionId)!;
    const op = capture().prepare(sessionId, [directory], () => {})!;
    return { op, directory, meta };
  }
  async function reserve(sessionId: string, status: 'archived' | 'deleted') {
    db.drizzle.insert(sessions).values({ id: sessionId, status, createdAt: 1, updatedAt: 1 }).run();
    const name = 'r-' + sessionId;
    const created = await lifecycle.createWorktree({
      sessionId, baseRepo: repo, name, sourceBranch: 'main',
      onDemand: true, agentKind: 'codex', recoveryKey: randomUUID(),
    }, { awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed: () => {} });
    assert.equal(created.ok, true, created.ok ? '' : created.error.message);
    const meta = created.meta;
    assert.ok(meta.pendingCommit);
    const op = capture().prepare(sessionId, [meta.path], () => {})!;
    return { op, directory: meta.path, meta };
  }

  await context.test('keep publishes once through a post-commit hold and preserves the files', async () => {
    const { op, directory } = await checkout('keep');
    let notices = 0;
    const off = subscribeWorktreeRecycleEvents(() => { notices++; state.held = true; });
    try { await op.request('keep'); } finally { off(); state.held = false; }
    assert.equal(notices, 1);
    assert.equal((await readRecycleRecord(directory))?.retryPolicy?.state, 'kept');
    assert.equal(await op.reclaim(), false);
    assert.equal(fs.readFileSync(path.join(directory, 'base.txt'), 'utf8'), 'base');
  });

  await context.test('a hold during the original directory lookup publishes zero journal bytes', async () => {
    const { op, directory } = await checkout('hold');
    const original = fsp.lstat;
    const mock = context.mock.method(fsp, 'lstat', async (...args: Parameters<typeof original>) => {
      const result = await original(...args);
      if (args[0] === directory) state.held = true;
      return result;
    });
    try { await assert.rejects(op.request(), /WRITER_STILL_RUNNING/); }
    finally { mock.mock.restore(); state.held = false; }
    assert.equal(await readRecycleRecord(directory), null);
    assert.equal(fs.readFileSync(path.join(directory, 'base.txt'), 'utf8'), 'base');
  });

  await context.test('busy sessions, invalid documents and a change while waiting for the lock prevent recycling', async () => {
    const { op, directory } = await checkout('locked');
    state.busy = true;
    await assert.rejects(op.request(), /busy/);
    state.busy = false;
    state.retired = true;
    await assert.rejects(op.request(), /retired/);
    state.retired = false;
    const locked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    const lock = withWorktreeResourceLock(directory, async () => { locked.resolve(); await unlock.promise; });
    await locked.promise;
    const pending = op.request();
    state.holdGeneration++;
    const rejected = assert.rejects(pending, /writer changed/);
    unlock.resolve();
    await lock;
    await rejected;
    assert.equal(await readRecycleRecord(directory), null);
  });

  await context.test('deletes an on-demand reservation and retires its recycle record', async () => {
    const { op, directory, meta } = await reserve('reserved-delete', 'deleted');
    await op.request();
    assert.equal((await readRecycleRecord(directory))?.phase, 'pending');
    assert.equal(await op.reclaim(), true, JSON.stringify(await readRecycleRecord(directory)));
    assert.equal(fs.existsSync(directory), false);
    assert.equal(getForRead(meta.sessionId), null);
    assert.equal(git('for-each-ref', 'refs/cindy/pending/' + meta.generation).toString().trim(), '');
    const record = await readRecycleRecord(directory);
    assert.equal(record?.phase, 'removed');
    assert.equal(record?.generation, meta.generation);
  });

  await context.test('archives an on-demand reservation without failing or removing its placeholder', async () => {
    const { op, directory, meta } = await reserve('reserved-archive', 'archived');
    await op.request();
    assert.equal(await op.reclaim(), true, JSON.stringify(await readRecycleRecord(directory)));
    const record = await readRecycleRecord(directory);
    assert.equal(record?.phase, 'pending');
    assert.equal(record?.reason, undefined);
    assert.ok(fs.lstatSync(directory).isDirectory());
    assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
    assert.notEqual(git('for-each-ref', 'refs/cindy/pending/' + meta.generation).toString().trim(), '');
  });

  await context.test('retries unregistering an on-demand reservation after a hold once the record is removed', async () => {
    const { op, directory, meta } = await reserve('reserved-retry', 'deleted');
    await op.request();
    const receipt = (await readRecycleRecord(directory))!;
    const off = subscribeWorktreeRecycleEvents(({ resourceId }) => {
      if (resourceId !== receipt.id) return;
      const row = JSON.parse(fs.readFileSync(path.join(profile, 'worktree-recycle', resourceId + '.json'), 'utf8'));
      if (row.phase === 'removed') state.held = true;
    });
    try { await assert.rejects(op.reclaim(), /WRITER_STILL_RUNNING/); }
    finally { off(); state.held = false; }
    assert.equal(fs.existsSync(directory), false);
    assert.equal((await readRecycleRecord(directory))?.phase, 'removed');
    assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
    assert.equal(readWorktreesForRead(profile).some(entry => entry.sessionId === meta.sessionId), true);
    assert.equal(await op.reclaim(), true);
    assert.equal(getForRead(meta.sessionId), null);
    assert.equal(readWorktreesForRead(profile).some(entry => entry.sessionId === meta.sessionId), false);
    assert.equal((await readRecycleRecord(directory))?.requestedAt, receipt.requestedAt);
  });

  await context.test('preserves an on-demand reservation referenced by another active session', async () => {
    const { op, directory, meta } = await reserve('reserved-live', 'deleted');
    db.drizzle.insert(sessions).values({ id: 'other-active', status: 'active', workingDir: directory, createdAt: 1, updatedAt: 1 }).run();
    await op.request();
    assert.equal(await op.reclaim(), false);
    assert.ok(fs.lstatSync(directory).isDirectory());
    assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
    assert.notEqual(git('for-each-ref', 'refs/cindy/pending/' + meta.generation).toString().trim(), '');
    assert.equal((await readRecycleRecord(directory))?.phase, 'pending');
  });

  await context.test('reclaims an on-demand reservation under the runtime guard', async () => {
    const { directory, meta } = await reserve('reserved-guard', 'deleted');
    const unguarded = capture().prepare(meta.sessionId, [meta.path], () => {})!;
    await unguarded.request();
    let guardCalls = 0;
    const guarded = captureRecordRecycle(profile, {
      busy: () => state.busy,
      current: ports.current,
      withRuntimeGuard: async (_ownerId, write, run) => {
        guardCalls++;
        write();
        return run(() => { write(); return true; });
      },
    }, { document: {}, origin: 'document', sharedTask: false,
      signal: new AbortController().signal, assertAuthorized() {} }, 'local-db:sessions:patch-meta')
      .prepare(meta.sessionId, [meta.path], () => {})!;
    assert.equal(await guarded.reclaim(), true, JSON.stringify(await readRecycleRecord(directory)));
    assert.ok(guardCalls > 0, 'runtime guard must wrap reservation removal');
    assert.equal(fs.existsSync(directory), false);
    assert.equal(getForRead(meta.sessionId), null);
  });

  await context.test('preserves an on-demand reservation marked with the keep sentinel', async () => {
    const { op, directory, meta } = await reserve('reserved-keep', 'deleted');
    fs.writeFileSync(path.join(directory, '.worktree-keep'), '');
    await op.request();
    assert.equal(await op.reclaim(), false);
    assert.ok(fs.lstatSync(directory).isDirectory());
    assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
    assert.notEqual(git('for-each-ref', 'refs/cindy/pending/' + meta.generation).toString().trim(), '');
  });

  await context.test('preserves a kept on-demand reservation when reclaim is called', async () => {
    const { op, directory, meta } = await reserve('reserved-kept', 'deleted');
    await op.request('keep');
    assert.equal((await readRecycleRecord(directory))?.retryPolicy?.state, 'kept');
    assert.equal(await op.reclaim(), false);
    assert.ok(fs.lstatSync(directory).isDirectory());
    assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
    assert.notEqual(git('for-each-ref', 'refs/cindy/pending/' + meta.generation).toString().trim(), '');
  });

  await context.test('registered resources are recycled once and the committed snapshot remains readable', async () => {
    const { op, directory, meta } = await checkout('archived');
    await op.request();
    const first = await readRecycleRecord(directory);
    await op.request();
    assert.equal((await readRecycleRecord(directory))?.requestedAt, first?.requestedAt);
    assert.equal(await op.reclaim(), true, JSON.stringify(await readRecycleRecord(directory)));
    assert.equal(fs.existsSync(directory), false);
    assert.equal(getForRead(meta.sessionId), null);
    const record = await readRecycleRecord(directory);
    assert.equal(record?.phase, 'removed');
    assert.equal(record?.generation, meta.generation);
    state.held = true;
    try { assert.equal(await op.reclaim(), true); } finally { state.held = false; }
  });

  async function ignoredCheckout(sessionId: string) {
    const checkoutState = await checkout(sessionId);
    const { directory } = checkoutState;
    fs.writeFileSync(path.join(directory, '.gitignore'), 'node_modules/\n*.cache\n');
    const cache = path.join(directory, 'node_modules', 'demo');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, 'index.js'), 'old');
    fs.writeFileSync(path.join(directory, 'build.cache'), 'old');
    return checkoutState;
  }

  await context.test('existing ignored files and dependency directories permit removal', async () => {
    const { directory, op } = await ignoredCheckout('ignored');
    await op.request();
    assert.equal(await op.reclaim(), true);
    assert.equal(fs.existsSync(directory), false);
  });

  for (const scenario of ['late-file', 'ignored-late', 'ignored-overwrite'] as const) {
    await context.test(`a write after the removal journal survives retries until moved out: ${scenario}`, async () => {
      const { op, directory, meta } = scenario === 'late-file'
        ? await checkout(scenario)
        : await ignoredCheckout(scenario);
      await op.request();
      const receipt = (await readRecycleRecord(directory))!;
      const target = path.join(directory, scenario === 'late-file' ? 'later.txt'
        : scenario === 'ignored-late' ? 'node_modules/demo/later.txt' : 'build.cache');
      let wrote = false;
      const off = subscribeWorktreeRecycleEvents(({ resourceId }) => {
        if (wrote || resourceId !== receipt.id) return;
        const row = JSON.parse(fs.readFileSync(path.join(profile, 'worktree-recycle', resourceId + '.json'), 'utf8'));
        if (row.phase !== 'removing') return;
        fs.writeFileSync(target, 'later');
        wrote = true;
      });
      try { assert.equal(await op.reclaim(), false); } finally { off(); }
      assert.equal((await readRecycleRecord(directory))?.reason, 'residual-files-changed');
      assert.equal(await op.reclaim(), false);
      assert.equal(fs.readFileSync(target, 'utf8'), 'later');
      assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
      assert.equal((await readRecycleRecord(directory))?.requestedAt, receipt.requestedAt);
      const retained = path.join(root, scenario + '-retained.txt');
      fs.renameSync(target, retained);
      assert.equal(await op.reclaim(), true);
      assert.equal(fs.readFileSync(retained, 'utf8'), 'later');
    });
  }

  await context.test('a hold after removal preserves the registration for a retry before registry staging', async child => {
    child.diagnostic('The shared atomic writer still needs a beforePublish guard for holds after it opens the worktrees.json temporary file.');
    const { op, directory, meta } = await checkout('registry-hold');
    await op.request();
    const receipt = (await readRecycleRecord(directory))!;
    const registry = path.join(profile, 'worktrees.json');
    const originalBytes = fs.readFileSync(registry);
    const off = subscribeWorktreeRecycleEvents(({ resourceId }) => {
      if (resourceId !== receipt.id) return;
      const row = JSON.parse(fs.readFileSync(path.join(profile, 'worktree-recycle', resourceId + '.json'), 'utf8'));
      if (row.phase === 'removed') state.held = true;
    });
    try { await assert.rejects(op.reclaim(), /WRITER_STILL_RUNNING/); }
    finally { off(); state.held = false; }
    assert.equal(fs.existsSync(directory), false);
    assert.equal(getForRead(meta.sessionId)?.generation, meta.generation);
    assert.deepEqual(fs.readFileSync(registry), originalBytes);
    assert.equal(await op.reclaim(), true);
    assert.equal(getForRead(meta.sessionId), null);
    assert.equal((await readRecycleRecord(directory))?.requestedAt, receipt.requestedAt);
  });

  await context.test('an interrupted removal cannot unregister or remove its successor', async () => {
    const { op, directory, meta } = await checkout('replaced');
    await op.request();
    git('worktree', 'remove', directory);
    git('worktree', 'add', '--detach', directory, 'main');
    fs.writeFileSync(path.join(directory, 'successor.txt'), 'successor');
    await set(meta.sessionId, { ...meta, generation: 'successor' }, undefined, { syncDb: false });
    await assert.rejects(op.reclaim(), /registration changed/);
    assert.equal(getForRead(meta.sessionId)?.generation, 'successor');
    assert.equal(fs.readFileSync(path.join(directory, 'successor.txt'), 'utf8'), 'successor');
    assert.equal((await readRecycleRecord(directory))?.phase, 'pending');
  });
});
