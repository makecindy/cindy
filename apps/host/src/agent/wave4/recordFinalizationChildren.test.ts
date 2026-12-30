import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';

import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { cleanupIdleWorktrees } from '../../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import {
  readWorktreeDependencyStatus, scheduleWorktreeDependencyPrep,
} from '../../../../desktop/src/main/worktree/dependencyPrepCore.js';
import { newRecycleRecord, readRecycleRecord, readRecycleRecordById, writeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { withRetainedWorktreeLock } from '../../../../desktop/src/main/worktree/resourceLock.js';
import type { WorktreeMeta } from '../../../../desktop/src/main/worktree/types.js';
import { set as registerWorktree } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { assembleAccountRecordOperations, type RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { createEventHub } from '../../events.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createRecordFinalization, type RecordFinalizationSources } from './recordFinalization.js';

const PATCH_CHANNEL = 'local-db:sessions:patch-meta' as const;
const PROJECT_ARCHIVE_CHANNEL = 'local-db:sessions:project-archive' as const;

function unexpected(): never {
  throw new Error('Unexpected operation');
}

let migrated: Buffer | undefined;

async function setupFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'record-finalization-children-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });

  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(path.join(profile, '.dev-instances'), { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const ownerId = 'record-owner';
  const state = { held: false, generation: 0, connected: true };
  const gate = await admitHostProfile(profile, root, {
    target: profile,
    importSource: path.join(root, 'retired'),
    assertCurrent() {},
    async verifyRetirement(targetProfile) {
      return {
        profile: targetProfile,
        inventory: 'complete',
        writerPids: [],
        telegram: 'unused',
        discord: 'unused',
        feishu: 'unused',
      };
    },
  }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);

  configureAppDataDir(root);
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const file = ownerDatabasePath(profile, ownerId);
  if (migrated) fs.writeFileSync(file, migrated);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const raw = opened.db;
  migrated ??= raw.serialize();
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(() => {
    clearCurrentDbClient(client);
    raw.close();
  });
  t.after(bindTaskRestoreRetention());

  const accountDirectory = ownerScopedUserDataPath();
  fs.mkdirSync(accountDirectory, { recursive: true });
  fs.writeFileSync(path.join(profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId, transitionId: 'record-children-test', updatedAt: Date.now(),
  }));
  const original = getCurrentDbClientSnapshot()!;
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  const current = (): RecordOwner => ({
    ownerId,
    generation,
    accountDirectory,
    clientEpoch: original.clientEpoch,
    profile,
    db: client,
    lease: gate.admission,
    holdGeneration: state.generation,
  });

  const hub = createEventHub();
  const events: Record<string, unknown>[] = [];
  t.after(hub.subscribe((event: Record<string, unknown>) => {
    events.push(event);
  }));

  const worktrees = createHostWorktreeLifecycle(profile);
  const assertClosableHooks: Array<(id: string, check: () => void) => Promise<void> | void> = [];
  const authorizeHooks: Array<() => void> = [];
  const sources: RecordFinalizationSources = {
    current,
    busy: () => false,
    worktrees,
    orca: { async endTeam() { return { ok: true as const }; } },
    shared: {
      async assertClosable(id, check) {
        for (const hook of assertClosableHooks) {
          await hook(id, check);
        }
      },
      async withSessionDeletion(_owner, _id, task) {
        return task(() => {});
      },
    },
    publish: event => hub.publish(event),
    markManuallyRenamed() {},
    async closeRuntime() {},
    pinned() {},
    async drainHistories() {},
    async clearAttention() {},
    async softDelete(_id, check) { check(); },
  };

  const reclaimHooks: Array<(sessionId: string) => void> = [];
  const captureRecordRecycle = worktrees.captureRecordRecycle.bind(worktrees);
  worktrees.captureRecordRecycle = (sources, request, channel) => {
    const recycler = captureRecordRecycle(sources, request, channel);
    return {
      ...recycler,
      prepare(sessionId, resources, guard, recheck) {
        const checkout = recycler.prepare(sessionId, resources, guard, recheck);
        if (!checkout) return checkout;
        return {
          ...checkout,
          async reclaim() {
            for (const hook of reclaimHooks) hook(sessionId);
            return checkout.reclaim();
          },
        };
      },
    };
  };

  const open = createRecordFinalization(sources);
  const controller = new AbortController();

  function attachChannel<K extends Parameters<ReturnType<typeof createRecordFinalization>>[0]>(channel: K) {
    const binding = open(channel, {
      document: {},
      origin: 'document',
      signal: controller.signal,
      sharedTask: false,
      registerReplyCheck() {},
      assertAuthorized(actual) {
        assert.equal(actual, channel);
        if (!state.connected) throw new Error('disconnected');
        for (const hook of authorizeHooks) hook();
      },
    });
    const operations = assembleAccountRecordOperations(current, () => ({
      records: {
        ...binding.records,
        assertTopicWriter: unexpected,
        ensureTopic: unexpected,
        listTopics: unexpected,
        projectAccess: unexpected,
        updateProfile: unexpected,
        approveAdditions: unexpected,
        generateDraft: unexpected,
        generateAvatar: unexpected,
      },
      shares: {
        prepareUnlock: unexpected,
        cancel: unexpected,
        commit: unexpected,
        observeCommitted: unexpected,
      },
      outbox: {
        now: Date.now,
        assertMediaAvailable: unexpected,
        withMediaLock: unexpected,
      },
    }));
    return operations.attach(binding.caller)[channel];
  }

  function attachPatch() {
    return attachChannel(PATCH_CHANNEL);
  }

  function insertParent(id: string) {
    const now = Date.now();
    raw.prepare(
      "INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',?,?)",
    ).run(id, id, root, root, now, now);
  }

  function insertSideChat(id: string, parentId: string, promoted = false) {
    const now = Date.now();
    raw.prepare(
      "INSERT INTO sessions(id,title,working_dir,project_dir,status,source,parent_session_id,side_chat_promoted,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','side-chat',?,?,'project','cc',?,?)",
    ).run(id, id, root, root, parentId, promoted ? 1 : 0, now, now);
  }

  async function attachRetainedWorktree(
    sessionId: string,
    worktreeDir: string,
    gen = `gen-${sessionId}`,
    ensureParent = true,
  ): Promise<WorktreeMeta> {
    const baseRepo = path.join(root, 'base-repo');
    fs.mkdirSync(baseRepo, { recursive: true });
    if (ensureParent) {
      fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
    }
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    const meta: WorktreeMeta = {
      sessionId,
      generation: gen,
      name: sessionId,
      baseRepo,
      path: worktreeDir,
      sourceBranch: 'main',
      branch: `cindy/${sessionId}`,
      createdAt: new Date().toISOString(),
      ownerStamp: { dataOwnerId: ownerId },
    };
    await registerWorktree(sessionId, meta, undefined, { syncDb: false });
    raw.prepare('UPDATE sessions SET worktree_path=? WHERE id=?').run(worktreeDir, sessionId);
    return meta;
  }

  async function createGitWorktreeTask(sessionId: string, repoName: string) {
    const repo = path.join(root, repoName);
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', [
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'user.name=Test',
      '-c', 'user.email=test@example.invalid',
      ...args,
    ], { cwd: repo, stdio: 'pipe' });
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'original');
    git('add', 'base.txt');
    git('commit', '-m', 'init');

    const wtParent = path.join(repo, '.cindy-worktrees');
    const wtDir = path.join(wtParent, sessionId);
    git('worktree', 'add', '-b', `cindy/${sessionId}`, wtDir, 'main');
    const meta: WorktreeMeta = {
      sessionId,
      generation: `gen-${sessionId}`,
      name: sessionId,
      baseRepo: repo,
      path: wtDir,
      sourceBranch: 'main',
      branch: `cindy/${sessionId}`,
      createdAt: new Date().toISOString(),
      ownerStamp: { dataOwnerId: ownerId },
    };
    await registerWorktree(sessionId, meta, undefined, { syncDb: false });
    const now = Date.now();
    raw.prepare(
      "INSERT INTO sessions(id,title,working_dir,project_dir,worktree_path,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,?,'active','desktop','project','cc',?,?)",
    ).run(sessionId, sessionId, wtDir, repo, wtDir, now, now);
    return { repo, wtParent, wtDir, meta };
  }

  function readStatus(id: string): string | undefined {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT status FROM sessions WHERE id=?').get(id) as { status: string } | undefined;
      return row?.status;
    } finally {
      db.close();
    }
  }

  return {
    root,
    profile,
    ownerId,
    raw,
    sources,
    events,
    assertClosableHooks,
    reclaimHooks,
    authorizeHooks,
    attachChannel,
    attachPatch,
    insertParent,
    insertSideChat,
    attachRetainedWorktree,
    createGitWorktreeTask,
    readStatus,
  };
}

describe('child retained worktree verification on parent deletion', () => {
  test('rejects conflicting recycle records without changing either the task or the record', async t => {
    for (const kind of ['same-task-old-restoring', 'other-task-removing', 'other-owner', 'other-path',
      'other-task-old-restoring', 'removed-before-registration', 'removed-after-registration',
      'other-repository', 'inconsistent-generation', 'missing-owner'] as const) {
      await t.test(kind, async child => {
        const f = await setupFixture(child);
        f.insertParent('target');
        const dir = path.join(f.root, '.cindy-worktrees', 'target');
        const meta = await f.attachRetainedWorktree('target', dir, 'current-generation');
        const otherPath = path.join(f.root, '.cindy-worktrees', 'elsewhere');
        const prior = { ...meta };
        if (kind === 'other-path') prior.path = otherPath;
        if (kind === 'other-task-removing' || kind === 'other-task-old-restoring') prior.sessionId = 'previous-task';
        if (kind === 'same-task-old-restoring' || kind === 'other-task-old-restoring' || kind === 'removed-after-registration') prior.generation = 'old-generation';
        if (kind === 'other-owner') prior.ownerStamp = { dataOwnerId: 'other-owner' };
        if (kind === 'missing-owner') delete prior.ownerStamp;
        if (kind === 'other-repository') prior.baseRepo = path.join(f.root, 'different-repository');
        const rec = await newRecycleRecord(prior);
        if (kind === 'other-task-removing') rec.phase = 'removing';
        if (kind === 'same-task-old-restoring' || kind === 'other-task-old-restoring') {
          rec.phase = 'restoring';
          rec.restoredGeneration = 'current-generation';
        }
        if (kind === 'removed-before-registration' || kind === 'removed-after-registration') {
          rec.phase = 'removed';
          rec.restoredGeneration = kind === 'removed-before-registration' ? 'future-generation' : 'current-generation';
        }
        if (kind === 'inconsistent-generation') rec.meta.generation = 'different-generation';
        await writeRecycleRecord(rec);
        const before = await readRecycleRecordById(rec.id);
        await assert.rejects(f.attachPatch()('target', { status: 'archived' }), /Worktree registration changed/);
        assert.equal(f.readStatus('target'), 'active');
        assert.deepEqual(await readRecycleRecordById(rec.id), before);
      });
    }
  });

  test('checks every retained child before changing any waiting recycle record', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-batch');
    f.insertSideChat('child-a', 'parent-batch');
    f.insertSideChat('child-b', 'parent-batch');
    const a = await f.attachRetainedWorktree('child-a', path.join(f.root, '.cindy-worktrees', 'child-a'));
    const b = await f.attachRetainedWorktree('child-b', path.join(f.root, '.cindy-worktrees', 'child-b'));
    const first = await newRecycleRecord(a);
    const second = await newRecycleRecord(b);
    first.retryPolicy = { state: 'waiting', failures: 1, failedWorkMs: 1 };
    second.retryPolicy = { state: 'waiting', failures: 1, failedWorkMs: 1 };
    await writeRecycleRecord(first);
    await writeRecycleRecord(second);
    let injected = false;
    f.assertClosableHooks.push(async id => {
      if (id === 'child-b' && !injected) {
        injected = true;
        second.phase = 'restoring';
        await writeRecycleRecord(second);
      }
    });
    const beforeA = await readRecycleRecordById(first.id);
    await assert.rejects(f.attachPatch()('parent-batch', { status: 'deleted' }), /Worktree registration changed/);
    assert.deepEqual(await readRecycleRecordById(first.id), beforeA);
    assert.deepEqual(await readRecycleRecordById(second.id), second);
    for (const id of ['parent-batch', 'child-a', 'child-b']) assert.equal(f.readStatus(id), 'active');
  });

  test('allows a completed restore for the current registration to be kept offline', async t => {
    for (const preserve of [false, true]) await t.test(preserve ? 'preserve' : 'archive', async child => {
      const f = await setupFixture(child);
      const { repo, wtDir, meta } = await f.createGitWorktreeTask('restored-task', 'restored-repo');
      const rec = await newRecycleRecord({ ...meta, generation: 'old-generation' });
      rec.phase = 'restored';
      rec.restoredGeneration = meta.generation;
      await writeRecycleRecord(rec);
      fs.renameSync(wtDir, wtDir + '-away');
      if (preserve) {
        assert.equal(await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
          directory: repo, operation: 'apply', action: 'archiveOnRemoval', sessionId: 'restored-task',
        }), 'updated');
        assert.equal((await readRecycleRecordById(rec.id))?.retryPolicy?.state, 'kept');
      } else {
        await f.attachPatch()('restored-task', { status: 'archived' });
        assert.deepEqual(await readRecycleRecordById(rec.id), rec);
      }
      assert.equal(f.readStatus('restored-task'), 'archived');
      assert.equal(fs.readFileSync(path.join(wtDir + '-away', 'base.txt'), 'utf8'), 'original');
    });
  });

  test('rejects parent deletion when a child retained worktree journal turns removing or restoring after prepare', async t => {
    for (const phase of ['removing', 'restoring'] as const) {
      await t.test(phase, async child => {
        const f = await setupFixture(child);
        f.insertParent('parent-1');
        f.insertSideChat('child-1', 'parent-1');
        f.insertSideChat('child-2', 'parent-1');
        const child1Dir = path.join(f.root, '.cindy-worktrees', 'child-1');
        const child1Meta = await f.attachRetainedWorktree('child-1', child1Dir);

        let injected = false;
        f.assertClosableHooks.push(async id => {
          if (id === 'child-2' && !injected) {
            injected = true;
            const rec = await newRecycleRecord(child1Meta);
            rec.phase = phase;
            await writeRecycleRecord(rec);
          }
        });

        await assert.rejects(
          f.attachPatch()('parent-1', { status: 'deleted' }),
          /Worktree registration changed/,
        );
        assert.equal(f.readStatus('parent-1'), 'active');
        assert.equal(f.readStatus('child-1'), 'active');
        assert.equal(f.readStatus('child-2'), 'active');
      });
    }
  });

  test('rejects parent deletion when a child worktree registration changes generation after prepare', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-1');
    f.insertSideChat('child-1', 'parent-1');
    f.insertSideChat('child-2', 'parent-1');
    const child1Dir = path.join(f.root, '.cindy-worktrees', 'child-1');
    const child1Meta = await f.attachRetainedWorktree('child-1', child1Dir, 'gen-1');

    let rotated = false;
    f.assertClosableHooks.push(async id => {
      if (id === 'child-2' && !rotated) {
        rotated = true;
        await registerWorktree('child-1', { ...child1Meta, generation: 'gen-2' }, undefined, { syncDb: false });
      }
    });

    await assert.rejects(
      f.attachPatch()('parent-1', { status: 'deleted' }),
      /Worktree registration changed/,
    );
    assert.equal(f.readStatus('parent-1'), 'active');
    assert.equal(f.readStatus('child-1'), 'active');
    assert.equal(f.readStatus('child-2'), 'active');
  });

  test('waits for an active lock on a single child retained worktree and rejects when that holder writes removing', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-1');
    f.insertSideChat('child-1', 'parent-1');
    const childDir = path.join(f.root, '.cindy-worktrees', 'child-1');
    const childMeta = await f.attachRetainedWorktree('child-1', childDir);

    const lockAcquired = Promise.withResolvers<void>();
    const afterChildPrepare = Promise.withResolvers<void>();
    const holder = withRetainedWorktreeLock(childDir, async () => {
      lockAcquired.resolve();
      await afterChildPrepare.promise;
      const rec = await newRecycleRecord(childMeta);
      rec.phase = 'removing';
      await writeRecycleRecord(rec);
    });

    await lockAcquired.promise;
    let sawChildClosable = false;
    let postClosableAuthorizes = 0;
    f.assertClosableHooks.push(id => {
      if (id === 'child-1') sawChildClosable = true;
    });
    f.authorizeHooks.push(() => {
      if (!sawChildClosable) return;
      postClosableAuthorizes += 1;
      if (postClosableAuthorizes === 6) afterChildPrepare.resolve();
    });

    await assert.rejects(
      f.attachPatch()('parent-1', { status: 'deleted' }),
      /Worktree registration changed/,
    );
    await holder;
    assert.equal(f.readStatus('parent-1'), 'active');
    assert.equal(f.readStatus('child-1'), 'active');
  });

  test('converts non-removing active child recycle record to kept under lock without writing during prepare', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-convert');
    f.insertSideChat('child-convert', 'parent-convert');
    f.insertSideChat('child-second', 'parent-convert');
    const childDir = path.join(f.root, '.cindy-worktrees', 'child-convert');
    const childMeta = await f.attachRetainedWorktree('child-convert', childDir);
    const waiting = await newRecycleRecord(childMeta);
    waiting.attempts = 2;
    waiting.nextAttemptAt = Date.now() + 60_000;
    waiting.reason = 'referenced-or-runtime-unavailable';
    waiting.retryPolicy = { state: 'waiting', failures: 1, failedWorkMs: 500 };
    waiting.discardRecovery = true;
    waiting.discardUnmerged = { head: 'a'.repeat(40), indexHash: 'b'.repeat(40), tree: 'c'.repeat(40) };
    await writeRecycleRecord(waiting);

    let sawStillWaitingAfterFirstPrepare = false;
    f.assertClosableHooks.push(async id => {
      if (id === 'child-second') {
        const beforeLock = await readRecycleRecord(childDir);
        sawStillWaitingAfterFirstPrepare = beforeLock?.retryPolicy?.state === 'waiting';
      }
    });

    await f.attachPatch()('parent-convert', { status: 'deleted' });
    assert.equal(sawStillWaitingAfterFirstPrepare, true);
    assert.equal(f.readStatus('parent-convert'), 'deleted');
    assert.equal(f.readStatus('child-convert'), 'deleted');
    const updated = await readRecycleRecord(childDir);
    assert.equal(updated?.retryPolicy?.state, 'kept');
    assert.equal(updated?.retryPolicy?.failures, 0);
    assert.equal(updated?.retryPolicy?.failedWorkMs, 0);
    assert.equal(updated?.reason, 'user-kept');
    assert.equal(updated?.attempts, 0);
    assert.equal(updated?.nextAttemptAt, 0);
    assert.equal(updated?.discardRecovery, undefined);
    assert.equal(updated?.discardUnmerged, undefined);
  });

  test('deletes without deadlock when parent and child or two children share one physical retained worktree', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-shared');
    f.insertSideChat('child-shared-1', 'parent-shared');
    f.insertSideChat('child-shared-2', 'parent-shared');
    const realBase = path.join(f.root, 'real-base');
    const alias1 = path.join(f.root, 'alias-1');
    const alias2 = path.join(f.root, 'alias-2');
    fs.mkdirSync(realBase, { recursive: true });
    fs.symlinkSync(realBase, alias1, 'junction');
    fs.symlinkSync(realBase, alias2, 'junction');
    await f.attachRetainedWorktree('parent-shared', path.join(realBase, '.cindy-worktrees', 'shared'), 'gen-parent', false);
    await f.attachRetainedWorktree('child-shared-1', path.join(alias1, '.cindy-worktrees', 'shared'), 'gen-c1', false);
    await f.attachRetainedWorktree('child-shared-2', path.join(alias2, '.cindy-worktrees', 'shared'), 'gen-c2', false);

    await f.attachPatch()('parent-shared', { status: 'deleted' });
    assert.equal(f.readStatus('parent-shared'), 'deleted');
    assert.equal(f.readStatus('child-shared-1'), 'deleted');
    assert.equal(f.readStatus('child-shared-2'), 'deleted');
  });

  test('deletes two parents concurrently with deterministically synchronized opposite retained worktree lock orders without deadlock', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-a');
    f.insertSideChat('child-a', 'parent-a');
    f.insertParent('parent-b');
    f.insertSideChat('child-b', 'parent-b');

    const realBase = path.join(f.root, 'real-concurrent');
    const aliasBase = path.join(f.root, 'alias-concurrent');
    fs.mkdirSync(realBase, { recursive: true });
    fs.symlinkSync(realBase, aliasBase, 'junction');
    const wt1 = path.join(realBase, '.cindy-worktrees', 'wt-1');
    const wt2 = path.join(realBase, '.cindy-worktrees', 'wt-2');
    await f.attachRetainedWorktree('parent-a', wt2, 'gen-pa', false);
    await f.attachRetainedWorktree('child-a', wt1, 'gen-ca', false);
    await f.attachRetainedWorktree('parent-b', path.join(aliasBase, '.cindy-worktrees', 'wt-1'), 'gen-pb', false);
    await f.attachRetainedWorktree('child-b', path.join(aliasBase, '.cindy-worktrees', 'wt-2'), 'gen-cb', false);

    const wt1Held = Promise.withResolvers<void>();
    const releaseWt1 = Promise.withResolvers<void>();
    const externalHolder = withRetainedWorktreeLock(wt1, async () => {
      wt1Held.resolve();
      await releaseWt1.promise;
    });
    await wt1Held.promise;

    const aAtChild = Promise.withResolvers<void>();
    const bAtChild = Promise.withResolvers<void>();
    const proceedBoth = Promise.withResolvers<void>();
    f.assertClosableHooks.push(async id => {
      if (id === 'child-a') {
        aAtChild.resolve();
        await proceedBoth.promise;
      }
      if (id === 'child-b') {
        bAtChild.resolve();
        await proceedBoth.promise;
      }
    });

    const deleteA = f.attachPatch()('parent-a', { status: 'deleted' });
    const deleteB = f.attachPatch()('parent-b', { status: 'deleted' });

    await Promise.all([aAtChild.promise, bAtChild.promise]);
    proceedBoth.resolve();
    releaseWt1.resolve();
    await externalHolder;

    const [resA, resB] = await Promise.all([deleteA, deleteB]);
    assert.ok(resA);
    assert.ok(resB);
    assert.equal(f.readStatus('parent-a'), 'deleted');
    assert.equal(f.readStatus('child-a'), 'deleted');
    assert.equal(f.readStatus('parent-b'), 'deleted');
    assert.equal(f.readStatus('child-b'), 'deleted');
  });

  test('a side chat archived during its parent cleanup does not time out on a worktree lock', async t => {
    const f = await setupFixture(t);
    const parent = await f.createGitWorktreeTask('cascade-parent', 'repo-cascade-parent');
    assert.ok(parent.wtDir);
    const side = await f.createGitWorktreeTask('cascade-side', 'repo-cascade-side');
    f.raw.exec("UPDATE sessions SET source='side-chat',parent_session_id='cascade-parent' WHERE id='cascade-side'");
    fs.rmSync(side.wtDir, { recursive: true, force: true });

    const runner = new AsyncResource('side-chat-archive');
    const clearAttention = f.sources.clearAttention;
    let sideOutcome: Promise<string> | undefined;
    f.sources.clearAttention = async (id, intent) => {
      if (id === 'cascade-parent') {
        sideOutcome = runner.runInAsyncScope(() => f.attachPatch()('cascade-side', { status: 'archived' }))
          .then(() => 'archived', (error: Error) => error.message);
        // real-wait: let the concurrent side-chat archive enter the parent cleanup lock
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      return clearAttention(id, intent);
    };
    try {
      await f.attachPatch()('cascade-parent', { status: 'deleted' });
    } finally {
      f.sources.clearAttention = clearAttention;
    }
    assert.ok(sideOutcome);
    assert.match(await sideOutcome, /Deleted session cannot change status|已删除的任务不能恢复或归档/);
    runner.emitDestroy();
    assert.equal(f.readStatus('cascade-parent'), 'deleted');
    assert.equal(f.readStatus('cascade-side'), 'deleted');
  });

  test('leaves a side-chat child promoted after prepare active without mutating its waiting journal', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-promote');
    f.insertSideChat('child-promote', 'parent-promote');
    f.insertSideChat('child-other', 'parent-promote');
    const childDir = path.join(f.root, '.cindy-worktrees', 'child-promote');
    const childMeta = await f.attachRetainedWorktree('child-promote', childDir);
    const waiting = await newRecycleRecord(childMeta);
    waiting.retryPolicy = { state: 'waiting', failures: 0, failedWorkMs: 0 };
    await writeRecycleRecord(waiting);

    let promoted = false;
    f.assertClosableHooks.push(id => {
      if (id === 'child-other' && !promoted) {
        promoted = true;
        f.raw.prepare("UPDATE sessions SET side_chat_promoted=1 WHERE id='child-promote'").run();
      }
    });

    await f.attachPatch()('parent-promote', { status: 'deleted' });
    assert.equal(f.readStatus('parent-promote'), 'deleted');
    assert.equal(f.readStatus('child-promote'), 'active');
    assert.equal(f.readStatus('child-other'), 'deleted');
    assert.equal((await readRecycleRecord(childDir))?.retryPolicy?.state, 'waiting');
  });

  test('deletes parent cleanly when a prepared child with unchanged registration is removed before commit', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-remove');
    f.insertSideChat('child-remove', 'parent-remove');
    f.insertSideChat('child-stay', 'parent-remove');
    const childDir = path.join(f.root, '.cindy-worktrees', 'child-remove');
    await f.attachRetainedWorktree('child-remove', childDir);

    let removed = false;
    f.assertClosableHooks.push(id => {
      if (id === 'child-stay' && !removed) {
        removed = true;
        f.raw.prepare("DELETE FROM sessions WHERE id='child-remove'").run();
      }
    });

    await f.attachPatch()('parent-remove', { status: 'deleted' });
    assert.equal(f.readStatus('parent-remove'), 'deleted');
    assert.equal(f.readStatus('child-remove'), undefined);
    assert.equal(f.readStatus('child-stay'), 'deleted');
  });

  test('preserves baseline behavior for no children, child without worktree, and archive-only', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-solo');
    await f.attachPatch()('parent-solo', { status: 'deleted' });
    assert.equal(f.readStatus('parent-solo'), 'deleted');

    f.insertParent('parent-plain-child');
    f.insertSideChat('child-no-wt', 'parent-plain-child');
    await f.attachPatch()('parent-plain-child', { status: 'deleted' });
    assert.equal(f.readStatus('parent-plain-child'), 'deleted');
    assert.equal(f.readStatus('child-no-wt'), 'deleted');

    f.insertParent('parent-archive');
    f.insertSideChat('child-archive', 'parent-archive');
    const childArchiveDir = path.join(f.root, '.cindy-worktrees', 'child-archive');
    await f.attachRetainedWorktree('child-archive', childArchiveDir);
    await f.attachPatch()('parent-archive', { status: 'archived' });
    assert.equal(f.readStatus('parent-archive'), 'archived');
    assert.equal(f.readStatus('child-archive'), 'active');
  });

  test('returns structured PRECONDITION_FAILED when waiting on a held retained worktree lock times out', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-timeout');
    f.insertSideChat('child-timeout', 'parent-timeout');
    const childDir = path.join(f.root, '.cindy-worktrees', 'child-timeout');
    await f.attachRetainedWorktree('child-timeout', childDir);

    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withRetainedWorktreeLock(childDir, async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    try {
      await assert.rejects(
        f.attachPatch()('parent-timeout', { status: 'deleted' }),
        (error: Error & { code?: string }) => error.code === 'PRECONDITION_FAILED'
          && /Worktree is busy or its recovery record could not be saved/.test(error.message),
      );
      assert.equal(f.readStatus('parent-timeout'), 'active');
      assert.equal(f.readStatus('child-timeout'), 'active');
    } finally {
      release.resolve();
      await holder;
    }
  });
});

describe('archiveOnRemoval preserveFiles and missing checkout recycle handling', () => {
  test('project removal keeps files that are temporarily unavailable across checkout, project, and denied modes', async t => {
    for (const mode of ['checkout', 'project', 'denied'] as const) {
      await t.test(mode, async child => {
        const f = await setupFixture(child);
        const id = 'preserve-' + mode;
        const { repo, wtDir } = await f.createGitWorktreeTask(id, 'repo-' + id);
        const draft = path.join(wtDir, 'draft.txt');
        fs.writeFileSync(draft, 'draft');
        const moved = mode === 'project' ? repo : wtDir;
        const realpath = fs.realpathSync.native;
        const asyncRealpath = fs.promises.realpath;
        const deny = (file: fs.PathLike): void => {
          if (String(file) === wtDir) throw Object.assign(new Error('access denied'), { code: 'EPERM', syscall: 'realpath' });
        };
        const faults = mode !== 'denied' ? [] : [
          child.mock.method(fs.realpathSync, 'native', (file: fs.PathLike, ...options: unknown[]) => {
            deny(file);
            return Reflect.apply(realpath, fs.realpathSync, [file, ...options]);
          }),
          child.mock.method(fs.promises, 'realpath', async (file: fs.PathLike, ...options: unknown[]) => {
            deny(file);
            return Reflect.apply(asyncRealpath, fs.promises, [file, ...options]);
          }),
        ];
        if (mode !== 'denied') fs.renameSync(moved, moved + '-away');
        try {
          const result = await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
            directory: repo,
            operation: 'apply',
            action: 'archiveOnRemoval',
            sessionId: id,
          });
          assert.equal(result, 'updated');
          assert.equal(f.readStatus(id), 'archived');
        } finally {
          for (const fault of faults) fault.mock.restore();
          if (mode !== 'denied') fs.renameSync(moved + '-away', moved);
        }
        assert.equal((await readRecycleRecord(wtDir))?.retryPolicy?.state, 'kept');
        const cleanup = await cleanupIdleWorktrees(
          { baseRepo: repo, paths: [wtDir], force: false, allowUnpushed: false, deleteMergedBranches: false },
          { withLegacyGuard: fn => fn(() => true), hasActiveGitOperation: async () => false },
        );
        assert.equal(cleanup.removedCount, 0);
        await f.attachPatch()(id, { status: 'deleted' });
        assert.equal(f.readStatus(id), 'deleted');
        assert.equal(fs.readFileSync(draft, 'utf8'), 'draft');
      });
    }
  });

  test('project removal still works after the whole project was deleted', async t => {
    const f = await setupFixture(t);
    const { repo } = await f.createGitWorktreeTask('erased', 'repo-erased');
    fs.rmSync(repo, { recursive: true });
    const result = await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
      directory: repo,
      operation: 'apply',
      action: 'archiveOnRemoval',
      sessionId: 'erased',
    });
    assert.equal(result, 'updated');
    assert.equal(f.readStatus('erased'), 'archived');
  });

  test('a missing checkout with a waiting recycle request can still finish across archived, removal, deleted, and parent actions', async t => {
    for (const action of ['archived', 'removal', 'deleted', 'parent'] as const) {
      await t.test(action, async child => {
        const f = await setupFixture(child);
        const id = 'waiting-' + action;
        const { repo, wtDir } = await f.createGitWorktreeTask(id, 'repo-' + id);
        f.insertParent(id + '-reference');
        f.raw.prepare('UPDATE sessions SET working_dir=? WHERE id=?').run(wtDir, id + '-reference');
        await f.attachPatch()(id, { status: 'archived' });
        await f.attachPatch()(id, { status: 'active' });
        assert.equal((await readRecycleRecord(wtDir))?.retryPolicy?.state, 'waiting');
        f.raw.prepare('DELETE FROM sessions WHERE id=?').run(id + '-reference');
        fs.rmSync(wtDir, { recursive: true });
        if (action === 'parent') {
          f.insertParent(id + '-owner');
          f.raw.prepare("UPDATE sessions SET source='side-chat',parent_session_id=? WHERE id=?").run(id + '-owner', id);
          await f.attachPatch()(id + '-owner', { status: 'deleted' });
          assert.equal(f.readStatus(id + '-owner'), 'deleted');
          assert.equal(f.readStatus(id), 'deleted');
          assert.equal((await readRecycleRecord(wtDir))?.retryPolicy?.state, 'kept');
          return;
        }
        if (action === 'removal') {
          assert.equal(await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
            directory: repo,
            operation: 'apply',
            action: 'archiveOnRemoval',
            sessionId: id,
          }), 'updated');
        } else {
          await f.attachPatch()(id, { status: action });
          if (action === 'archived') await f.attachPatch()(id, { status: action });
        }
        assert.equal(f.readStatus(id), action === 'deleted' ? 'deleted' : 'archived');
        assert.equal((await readRecycleRecord(wtDir))?.retryPolicy?.state, 'kept');
      });
    }
  });

  test('rejects archive and delete when an offline checkout recycle record is in removing or restoring phase', async t => {
    for (const phase of ['removing', 'restoring'] as const) {
      await t.test(phase, async child => {
        const f = await setupFixture(child);
        const id = 'active-' + phase;
        const { repo, wtDir, meta } = await f.createGitWorktreeTask(id, 'repo-' + id);
        const rec = await newRecycleRecord(meta);
        rec.phase = phase;
        await writeRecycleRecord(rec);
        fs.rmSync(wtDir, { recursive: true });
        await assert.rejects(f.attachPatch()(id, { status: 'archived' }), /Worktree registration changed/);
        await assert.rejects(f.attachPatch()(id, { status: 'deleted' }), /Worktree registration changed/);
        await assert.rejects(
          f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
            directory: repo,
            operation: 'apply',
            action: 'archiveOnRemoval',
            sessionId: id,
          }),
          /Worktree registration changed/,
        );
        assert.equal(f.readStatus(id), 'active');
      });
    }
  });

  test('rejects archiveOnRemoval and leaves task active for retry when writing kept record fails', async t => {
    const f = await setupFixture(t);
    const { repo, wtDir } = await f.createGitWorktreeTask('write-fail', 'repo-write-fail');
    fs.rmSync(wtDir, { recursive: true });
    const realOpen = fs.promises.open;
    const mockOpen = t.mock.method(fs.promises, 'open', async (file: fs.PathLike, ...args: unknown[]) => {
      if (/\/[a-f0-9]{64}\.json\.[^/]+\.tmp$/.test(String(file).replaceAll('\\', '/'))) {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return Reflect.apply(realOpen, fs.promises, [file, ...args]);
    });
    try {
      await assert.rejects(
        f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
          directory: repo,
          operation: 'apply',
          action: 'archiveOnRemoval',
          sessionId: 'write-fail',
        }),
        (error: Error & { code?: string }) => error.code === 'PRECONDITION_FAILED',
      );
      assert.equal(f.readStatus('write-fail'), 'active');
    } finally {
      mockOpen.mock.restore();
    }
    assert.equal(await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
      directory: repo,
      operation: 'apply',
      action: 'archiveOnRemoval',
      sessionId: 'write-fail',
    }), 'updated');
    assert.equal(f.readStatus('write-fail'), 'archived');
    assert.equal((await readRecycleRecord(wtDir))?.retryPolicy?.state, 'kept');
  });

  test('allows archiveOnRemoval on an unavailable worktree when an active kept or legacy keep-sentinel record already exists', async t => {
    const f = await setupFixture(t);
    const { repo, wtDir, meta } = await f.createGitWorktreeTask('keep-existing', 'repo-existing-kept');
    const keptRecord = await newRecycleRecord(meta);
    keptRecord.reason = 'keep-sentinel';
    delete keptRecord.retryPolicy;
    await writeRecycleRecord(keptRecord);

    const hiddenDir = path.join(f.root, 'hidden-existing-kept');
    fs.renameSync(wtDir, hiddenDir);
    try {
      const result = await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
        directory: repo,
        operation: 'apply',
        action: 'archiveOnRemoval',
        sessionId: 'keep-existing',
      });
      assert.equal(result, 'updated');
      assert.equal(f.readStatus('keep-existing'), 'archived');
    } finally {
      fs.renameSync(hiddenDir, wtDir);
    }

    const cleanup = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [wtDir], force: false, allowUnpushed: false, deleteMergedBranches: false },
      { withLegacyGuard: fn => fn(() => true), hasActiveGitOperation: async () => false },
    );
    assert.equal(fs.existsSync(wtDir), true);
    assert.equal(cleanup.removedCount, 0);
  });

  test('preserves archiveOnRemoval when worktree directory is available and protects files from idle cleanup', async t => {
    const f = await setupFixture(t);
    const { repo, wtDir } = await f.createGitWorktreeTask('keep-available', 'repo-available');

    const result = await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
      directory: repo,
      operation: 'apply',
      action: 'archiveOnRemoval',
      sessionId: 'keep-available',
    });
    assert.equal(result, 'updated');
    assert.equal(f.readStatus('keep-available'), 'archived');
    assert.equal((await readRecycleRecord(wtDir))?.retryPolicy?.state, 'kept');

    const cleanup = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [wtDir], force: false, allowUnpushed: false, deleteMergedBranches: false },
      { withLegacyGuard: fn => fn(() => true), hasActiveGitOperation: async () => false },
    );
    assert.equal(fs.existsSync(wtDir), true);
    assert.equal(cleanup.removedCount, 0);
  });

  test('a pending dependency preparation blocks reclaim until it exits', async t => {
    const f = await setupFixture(t);
    const { wtDir, meta } = await f.createGitWorktreeTask('blocked-reclaim', 'repo-blocked-reclaim');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    let prepExited = false;
    scheduleWorktreeDependencyPrep(meta, async signal => {
      signals.push(signal);
      entered.resolve();
      await release.promise;
      prepExited = true;
    });
    await entered.promise;
    const reclaims: Array<{ prepExited: boolean; directoryExists: boolean }> = [];
    f.reclaimHooks.push(id => {
      if (id === 'blocked-reclaim') reclaims.push({ prepExited, directoryExists: fs.existsSync(wtDir) });
    });
    const pending = f.attachPatch()('blocked-reclaim', { status: 'archived' });
    let settled = false;
    const settlement = pending.then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    );
    void settlement.then(() => { settled = true; });
    let failure: unknown;
    try {
      for (let attempt = 0; attempt < 250 && !signals[0]?.aborted; attempt += 1) {
        await new Promise<void>(resolve => {
          // real-wait: wait for the archive commit callback to abort the held preparation
          setTimeout(resolve, 20);
        });
      }
      assert.equal(signals[0]?.aborted, true);
      await new Promise<void>(resolve => {
        // real-wait: give a wrongly ordered reclaim a chance to enter before releasing preparation
        setTimeout(resolve, 50);
      });
      assert.equal(settled, false);
      assert.deepEqual(reclaims, []);
      assert.equal(fs.existsSync(wtDir), true);
    } catch (error) {
      failure = error;
    } finally {
      release.resolve();
    }
    const result = await settlement;
    if (failure) throw failure;
    if (!result.ok) {
      throw new Error(`archive failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`);
    }
    assert.equal(f.readStatus('blocked-reclaim'), 'archived');
    assert.equal((await readWorktreeDependencyStatus('blocked-reclaim')).state, 'none');
    assert.equal(reclaims.length, 1);
    assert.equal(reclaims[0].prepExited, true);
    assert.equal(fs.existsSync(wtDir), false);
  });

  for (const mode of ['linked-online', 'linked-offline', 'ordinary-online', 'ordinary-offline'] as const) {
    test(`archive cancels dependency preparation before cleanup and reclaim (${mode})`, async t => {
      const f = await setupFixture(t);
      f.insertParent('p');
      const id = 'side';
      const { wtDir, meta } = await f.createGitWorktreeTask(id, `repo-${mode}`);
      const linked = mode.startsWith('linked');
      if (linked) f.raw.prepare("UPDATE sessions SET source='side-chat', side_chat_promoted=1, parent_session_id='p' WHERE id=?").run(id);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let signal!: AbortSignal;
      let prepExited = false;
      scheduleWorktreeDependencyPrep(meta, async heldSignal => {
        signal = heldSignal;
        entered.resolve();
        await release.promise;
        prepExited = true;
      });
      await entered.promise;
      const offlineDir = `${wtDir}-offline`;
      if (mode.endsWith('offline')) fs.renameSync(wtDir, offlineDir);
      const reclaims: Array<{ prepExited: boolean; directoryExists: boolean }> = [];
      f.reclaimHooks.push(sessionId => {
        if (sessionId === id) reclaims.push({ prepExited, directoryExists: fs.existsSync(wtDir) });
      });
      const atClose: boolean[] = [];
      f.sources.closeRuntime = async () => { atClose.push(signal.aborted); };
      const pending = f.attachPatch()(id, linked
        ? { status: 'archived', archiveSideChatParentId: 'p' }
        : { status: 'archived' });
      let settled = false;
      const settlement = pending.then(
        () => ({ ok: true as const }),
        error => ({ ok: false as const, error }),
      );
      void settlement.then(() => { settled = true; });
      let failure: unknown;
      try {
        for (let attempt = 0; attempt < 250 && !signal.aborted; attempt += 1) {
          await new Promise<void>(resolve => {
            // real-wait: wait for the terminal commit callback to abort the held preparation
            setTimeout(resolve, 20);
          });
        }
        assert.equal(signal.aborted, true, 'archive must cancel pending dependency preparation');
        await new Promise<void>(resolve => {
          // real-wait: give a wrongly ordered reclaim a chance to enter before releasing preparation
          setTimeout(resolve, 50);
        });
        assert.equal(settled, false, 'archive must wait for preparation to exit');
        assert.deepEqual(reclaims, []);
        assert.equal(fs.existsSync(wtDir), !mode.endsWith('offline'));
      } catch (error) {
        failure = error;
      } finally {
        release.resolve();
      }
      const result = await settlement;
      if (failure) throw failure;
      if (!result.ok) {
        throw new Error(`archive failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`);
      }
      assert.equal(f.readStatus(id), 'archived');
      assert.equal((await readWorktreeDependencyStatus(id)).state, 'none');
      if (linked) assert.deepEqual(atClose, [true]);
      if (mode.endsWith('online')) {
        assert.equal(reclaims.length, 1);
        assert.equal(reclaims[0].prepExited, true);
        assert.equal(fs.existsSync(wtDir), false);
      } else {
        assert.equal(reclaims.length, 0);
        fs.renameSync(offlineDir, wtDir);
      }
    });
  }

  test('cancels preparation even when a post-commit cleanup step fails', async t => {
    const f = await setupFixture(t);
    const { wtDir, meta } = await f.createGitWorktreeTask('post-commit-fail', 'repo-post-commit-fail');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    scheduleWorktreeDependencyPrep(meta, async signal => {
      signals.push(signal);
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const original = f.sources.shared.withSessionDeletion;
    f.sources.shared.withSessionDeletion = async () => { throw new Error('post-commit cleanup failed'); };
    try {
      await assert.rejects(f.attachPatch()('post-commit-fail', { status: 'archived' }));
      assert.equal(signals[0]?.aborted, true);
      assert.equal(f.readStatus('post-commit-fail'), 'archived');
      assert.equal((await readWorktreeDependencyStatus('post-commit-fail')).state, 'none');
      assert.equal(fs.existsSync(wtDir), true);
    } finally {
      f.sources.shared.withSessionDeletion = original;
      release.resolve();
    }
  });

  test('archiving an offline worktree still stops pending dependency preparation', async t => {
    const f = await setupFixture(t);
    const { wtDir, meta } = await f.createGitWorktreeTask('offline-prep', 'repo-offline-prep');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    scheduleWorktreeDependencyPrep(meta, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    fs.renameSync(wtDir, wtDir + '-hidden');
    const pending = f.attachPatch()('offline-prep', { status: 'archived' });
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await readWorktreeDependencyStatus('offline-prep')).state === 'none') break;
      await new Promise<void>(resolve => {
        // real-wait: wait for the terminal commit callback to forget the preparation record
        setTimeout(resolve, 20);
      });
    }
    assert.equal((await readWorktreeDependencyStatus('offline-prep')).state, 'none');
    assert.equal(settled, false);
    release.resolve();
    await pending;
    assert.equal(f.readStatus('offline-prep'), 'archived');
    fs.renameSync(wtDir + '-hidden', wtDir);
  });

  test('stops dependency preparation only for tasks deleted by the committed transaction', async t => {
    const f = await setupFixture(t);
    f.insertParent('parent-prep');
    f.insertParent('other-parent');
    const { meta: cancelMeta } = await f.createGitWorktreeTask('child-cancel', 'repo-child-cancel');
    const { meta: promotedMeta } = await f.createGitWorktreeTask('child-promoted', 'repo-child-promoted');
    const { meta: reparentedMeta } = await f.createGitWorktreeTask('child-reparented', 'repo-child-reparented');
    for (const id of ['child-cancel', 'child-promoted', 'child-reparented']) {
      f.raw.prepare("UPDATE sessions SET source='side-chat', parent_session_id='parent-prep', side_chat_promoted=0 WHERE id=?").run(id);
    }
    const entered = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    const releaseOthers = Promise.withResolvers<void>();
    const signals = new Map<string, AbortSignal>();
    for (const [id, meta] of [['child-cancel', cancelMeta], ['child-promoted', promotedMeta], ['child-reparented', reparentedMeta]] as const) {
      scheduleWorktreeDependencyPrep(meta, async signal => {
        signals.set(id, signal);
        if (signals.size === 3) entered.resolve();
        await (id === 'child-cancel' ? releaseCancel.promise : releaseOthers.promise);
      });
    }
    await entered.promise;
    let reparented = false;
    f.assertClosableHooks.push(async id => {
      if (id === 'child-promoted' && !reparented) {
        reparented = true;
        f.raw.prepare('UPDATE sessions SET side_chat_promoted=1 WHERE id=?').run('child-promoted');
        f.raw.prepare("UPDATE sessions SET parent_session_id='other-parent' WHERE id=?").run('child-reparented');
      }
    });
    const pending = f.attachPatch()('parent-prep', { status: 'deleted' });
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await readWorktreeDependencyStatus('child-cancel')).state === 'none') break;
      await new Promise<void>(resolve => {
        // real-wait: wait for the parent deletion commit to cancel the deleted child preparation
        setTimeout(resolve, 20);
      });
    }
    assert.equal((await readWorktreeDependencyStatus('child-cancel')).state, 'none');
    assert.equal(settled, false);
    assert.equal(signals.get('child-promoted')?.aborted, false);
    assert.equal(signals.get('child-reparented')?.aborted, false);
    assert.notEqual((await readWorktreeDependencyStatus('child-promoted')).state, 'none');
    assert.notEqual((await readWorktreeDependencyStatus('child-reparented')).state, 'none');
    releaseCancel.resolve();
    await pending;
    assert.equal(f.readStatus('parent-prep'), 'deleted');
    assert.equal(f.readStatus('child-cancel'), 'deleted');
    assert.equal(f.readStatus('child-promoted'), 'active');
    assert.equal(f.readStatus('child-reparented'), 'active');
    releaseOthers.resolve();
    for (const id of ['child-promoted', 'child-reparented']) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await readWorktreeDependencyStatus(id)).state === 'none') break;
        await new Promise<void>(resolve => {
          // real-wait: wait for the non-deleted child preparation to finish its check
          setTimeout(resolve, 20);
        });
      }
      assert.equal((await readWorktreeDependencyStatus(id)).state, 'none');
    }
  });

  test('a failed attempt on one binding does not cancel preparation when the retry keeps files', async t => {
    const f = await setupFixture(t);
    const { repo, meta } = await f.createGitWorktreeTask('retry-keep', 'repo-retry-keep');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    scheduleWorktreeDependencyPrep(meta, async signal => {
      signals.push(signal);
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    let failOnce = true;
    f.assertClosableHooks.push(async id => {
      if (id === 'retry-keep' && failOnce) {
        failOnce = false;
        throw new Error('stop before commit');
      }
    });
    const archive = f.attachChannel(PROJECT_ARCHIVE_CHANNEL);
    const request = {
      directory: repo, operation: 'apply' as const, action: 'archiveOnRemoval' as const, sessionId: 'retry-keep',
    };
    await assert.rejects(archive(request), /stop before commit/);
    assert.equal(signals[0].aborted, false);
    assert.equal(await archive(request), 'updated');
    assert.equal(f.readStatus('retry-keep'), 'archived');
    assert.equal(signals[0].aborted, false);
    assert.notEqual((await readWorktreeDependencyStatus('retry-keep')).state, 'none');
    release.resolve();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await readWorktreeDependencyStatus('retry-keep')).state === 'none') break;
      await new Promise<void>(resolve => {
        // real-wait: wait for the kept task preparation to finish its check
        setTimeout(resolve, 20);
      });
    }
    assert.equal((await readWorktreeDependencyStatus('retry-keep')).state, 'none');
  });

  test('preserves normal archive without preserveFiles and delete when worktree directory is unavailable without writing a kept record', async t => {
    const f = await setupFixture(t);
    const { repo: repoArchive, wtDir: wtArchive } = await f.createGitWorktreeTask('normal-archive', 'repo-normal-archive');
    const hiddenArchive = path.join(f.root, 'hidden-normal-archive');
    fs.renameSync(wtArchive, hiddenArchive);
    try {
      const archiveResult = await f.attachChannel(PROJECT_ARCHIVE_CHANNEL)({
        directory: repoArchive,
        operation: 'apply',
        action: 'archive',
        sessionId: 'normal-archive',
      });
      assert.equal(archiveResult, 'updated');
      assert.equal(f.readStatus('normal-archive'), 'archived');
    } finally {
      fs.renameSync(hiddenArchive, wtArchive);
    }
    assert.equal(await readRecycleRecord(wtArchive), null);

    f.insertParent('normal-delete');
    const deleteDir = path.join(f.root, '.cindy-worktrees', 'normal-delete');
    await f.attachRetainedWorktree('normal-delete', deleteDir);
    await f.attachPatch()('normal-delete', { status: 'deleted' });
    assert.equal(f.readStatus('normal-delete'), 'deleted');
    assert.equal(await readRecycleRecord(deleteDir), null);
  });
});
