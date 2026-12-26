import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { openOwnerDatabase, OwnerDatabaseError } from '../../../../desktop/src/main/localDb/startupCore.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { acquireSchemaStartupLease } from '../../../../desktop/src/main/localDb/schemaMigrationLease.js';
import {
  readDbSlimmingRequest,
  readDbSlimmingResult,
  writeDbSlimmingRequest,
  type DbSlimmingRequestRecord,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { runDbSlimmingMaintenance } from '../../../../desktop/src/main/localDb/dbSlimmingMaintenance.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { HOST_PACKAGE_NODE_WORKERS } from '../../../scripts/host-package-inputs.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import {
  classifyHostDbSlimmingStartupStage,
  createHostDbSlimmingStartupController,
  forkHostDbSlimmingWorker,
  HostDbSlimmingWorkerStartupError,
  HostDbSlimmingWorkerTerminationUnconfirmedError,
  runHostDbSlimmingInWorker,
  runHostPendingDbSlimmingAtStartup,
  type HostDbSlimmingStartupStage,
  type HostDbSlimmingWorkerHandle,
} from './databaseSlimmingStartupCore.js';

const layout = hostRuntimeLayout();

async function createSeededOwnerProfile(
  t: TestContext,
  ownerId = 'owner-slim',
  onRootRemove?: (root: string) => void,
) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-db-slim-')));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  t.after(() => {
    onRootRemove?.(root);
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const now = Date.now();
  const oldTs = now - 45 * 24 * 60 * 60 * 1000;
  const recentTs = now - 60_000;
  const bigBody = 'x'.repeat(32_768);
  opened.db.prepare(
    `INSERT INTO sessions (id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('sess-old-archived-1', 'Old Archived 1', 'active', oldTs, oldTs);
  opened.db.prepare(
    `INSERT INTO sessions (id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('sess-old-archived-2', 'Old Archived 2', 'active', oldTs, oldTs);
  opened.db.prepare(
    `INSERT INTO sessions (id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('sess-recent-active', 'Recent Active', 'active', recentTs, recentTs);
  const insertMessage = opened.db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
     VALUES (?, ?, ?, 'user', ?, ?)`,
  );
  for (let i = 0; i < 6; i += 1) {
    insertMessage.run(`msg-arch-a-${i}`, `cid-arch-a-${i}`, 'sess-old-archived-1', `${bigBody}-${i}`, oldTs + i);
    insertMessage.run(`msg-arch-b-${i}`, `cid-arch-b-${i}`, 'sess-old-archived-2', `${bigBody}-${i}`, oldTs + i);
  }
  insertMessage.run('msg-recent-1', 'cid-recent-1', 'sess-recent-active', 'keep-me-intact', recentTs);
  opened.db.prepare(`UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ?`).run(oldTs, 'sess-old-archived-1');
  opened.db.prepare(`UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ?`).run(oldTs, 'sess-old-archived-2');
  opened.db.pragma('wal_checkpoint(TRUNCATE)');
  const dbPath = opened.dbPath;
  opened.db.close();
  const beforeBytes = fs.statSync(dbPath).size;
  return { root, profile, ownerId, dbPath, oldTs, now, beforeBytes };
}

function makeRequest(
  ownerId: string,
  beforeBytes: number,
  overrides: Partial<DbSlimmingRequestRecord> = {},
): DbSlimmingRequestRecord {
  const now = Date.now();
  return {
    version: 1,
    id: randomUUID(),
    ownerId,
    createdAt: now,
    scannedAt: now,
    archivedBeforeMs: now - 30 * 24 * 60 * 60 * 1000,
    archiveAgeMonths: 1,
    includeActiveTasks: false,
    deletedTaskCount: 1,
    archivedTaskCount: 1,
    messageCount: 12,
    beforeBytes,
    backupEnabled: true,
    phase: 'scheduled',
    ...overrides,
  };
}

test('cold-start openOwnerDatabase executes scheduled slimming in pure-Node worker with default and custom backup', async (context) => {
  const t = lifoCleanup(context);
  const teardownOrder: string[] = [];
  let openedHandle: Database.Database | null = null;
  let backupHandle: Database.Database | null = null;
  const f = await createSeededOwnerProfile(t, 'owner-happy', () => {
    assert.equal(openedHandle?.open ?? false, false);
    assert.equal(backupHandle?.open ?? false, false);
    teardownOrder.push('rm-root');
  });
  const customBackupDir = path.join(f.root, 'custom-backup');
  fs.mkdirSync(customBackupDir, { recursive: true });
  const pinned = openMaintenanceDirectory(customBackupDir);
  const backupDirectoryIdentity = pinned.identity;
  pinned.close();

  const req = makeRequest(f.ownerId, f.beforeBytes, {
    backupEnabled: true,
    backupDirectory: customBackupDir,
    backupDirectoryIdentity,
  });
  assert.equal(classifyHostDbSlimmingStartupStage(f.dbPath, req), 'fresh');
  writeDbSlimmingRequest(f.profile, req);

  const controller = createHostDbSlimmingStartupController({
    generation: 1,
    ownerId: f.ownerId,
  });
  const reopened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: controller.runStartupSlimming,
  });
  openedHandle = reopened.db;
  t.after(() => {
    if (reopened.db.open) reopened.db.close();
    teardownOrder.push('close-reopened');
  });

  assert.equal(readDbSlimmingRequest(f.profile), null);
  const result = readDbSlimmingResult(f.profile);
  assert.ok(result && result.status === 'completed');
  assert.equal(result.id, req.id);
  assert.equal(result.backupCreated, true);
  assert.equal(result.backupLocation, 'custom-directory');
  assert.equal(result.messageCount, 12);

  const backupFile = path.join(customBackupDir, `${path.basename(f.dbPath)}.slimming-backup`);
  assert.equal(fs.existsSync(backupFile), true);
  const backupDb = new Database(backupFile, { readonly: true });
  backupHandle = backupDb;
  t.after(() => {
    if (backupDb.open) backupDb.close();
    teardownOrder.push('close-backup');
  });
  const backupCount = backupDb.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number };
  assert.equal(backupCount.c, 13);

  const remaining = reopened.db
    .prepare('SELECT id, content FROM messages ORDER BY id')
    .all() as Array<{ id: string; content: string }>;
  assert.deepEqual(remaining, [{ id: 'msg-recent-1', content: 'keep-me-intact' }]);
  context.after(() => {
    assert.deepEqual(teardownOrder, ['close-backup', 'close-reopened', 'rm-root']);
  });
});

test('cancel-startup before finalizing aborts pure-Node worker and leaves original SQLite intact', async (context) => {
  const t = lifoCleanup(context);
  const f = await createSeededOwnerProfile(t, 'owner-cancel-early');
  const req = makeRequest(f.ownerId, f.beforeBytes, { backupEnabled: false });
  writeDbSlimmingRequest(f.profile, req);

  const cleaningEntered = Promise.withResolvers<void>();
  let cancelResult: Promise<boolean> | undefined;
  let beforeCommitCalls = 0;
  let wrongOwnerRejected = false;
  const controller = createHostDbSlimmingStartupController({
    generation: 2,
    ownerId: f.ownerId,
    runMaintenance: (opts) =>
      runHostDbSlimmingInWorker({
        ...opts,
        onWorkerProgress: (progress) => {
          if (!cancelResult && progress.cancellable) {
            const port = controller.startupPort();
            cancelResult = port
              .cancel({ ...port.origin, ownerId: 'other-owner' }, () => {
                beforeCommitCalls += 1;
              })
              .then(
                () => false,
                () => {
                  wrongOwnerRejected = true;
                  return port.cancel(port.origin, () => {
                    beforeCommitCalls += 1;
                  });
                },
              );
            cleaningEntered.resolve();
          }
        },
      }),
  });

  const reopened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: controller.runStartupSlimming,
  });
  t.after(() => reopened.db.close());

  await cleaningEntered.promise;
  assert.ok(cancelResult);
  assert.equal(await cancelResult, true);
  assert.equal(wrongOwnerRejected, true);
  assert.equal(beforeCommitCalls, 1);

  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile), null);
  const count = reopened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number };
  assert.equal(count.c, 13);
  assert.equal(fs.existsSync(`${f.dbPath}.slimming-${req.id}.work`), false);
});

test('cancel-startup after commit-ready is non-cancellable and completes cleanly without corruption', async (context) => {
  const t = lifoCleanup(context);
  const f = await createSeededOwnerProfile(t, 'owner-cancel-late');
  const req = makeRequest(f.ownerId, f.beforeBytes, { backupEnabled: true });
  writeDbSlimmingRequest(f.profile, req);

  const finalizingSeen = Promise.withResolvers<void>();
  const releaseReplacement = Promise.withResolvers<void>();
  const observedStages: HostDbSlimmingStartupStage[] = [];
  t.after(() => releaseReplacement.resolve());
  const controller = createHostDbSlimmingStartupController({
    generation: 3,
    ownerId: f.ownerId,
    runMaintenance: (opts) =>
      runHostDbSlimmingInWorker({
        ...opts,
        onStageChange: (stage) => {
          observedStages.push(stage);
          opts.onStageChange?.(stage);
        },
        onCommitReady: async () => {
          finalizingSeen.resolve();
          await releaseReplacement.promise;
        },
      }),
  });

  const openPromise = openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: controller.runStartupSlimming,
  });

  await finalizingSeen.promise;
  const port = controller.startupPort();
  assert.equal(controller.progress()?.phase, 'finalizing');
  assert.equal(controller.progress()?.cancellable, false);
  const cancelled = await port.cancel(port.origin, () => {});
  assert.equal(cancelled, false);
  releaseReplacement.resolve();

  const reopened = await openPromise;
  t.after(() => {
    if (reopened.db.open) reopened.db.close();
  });
  assert.equal(observedStages.includes('non-cancellable-commit'), true);
  const result = readDbSlimmingResult(f.profile);
  assert.ok(result && result.status === 'completed');
  const count = reopened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number };
  assert.equal(count.c, 1);
});

test('cold-start recovers interrupted swap-prepared, replacement-installed, rollback-completed, and backup failure', async (context) => {
  const t = lifoCleanup(context);
  const swapFixture = await createSeededOwnerProfile(t, 'owner-swap');
  const swapReq = makeRequest(swapFixture.ownerId, swapFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'swap-prepared',
  });
  const rollbackPath = `${swapFixture.dbPath}.slimming-${swapReq.id}.rollback`;
  fs.renameSync(swapFixture.dbPath, rollbackPath);
  writeDbSlimmingRequest(swapFixture.profile, swapReq);

  const swapController = createHostDbSlimmingStartupController({
    generation: 1,
    ownerId: swapFixture.ownerId,
    runMaintenance: (opts) => runDbSlimmingMaintenance(opts),
  });
  const swapOpened = await openOwnerDatabase({
    userDataDir: swapFixture.profile,
    ownerId: swapFixture.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: swapController.runStartupSlimming,
  });
  t.after(() => swapOpened.db.close());
  assert.equal(readDbSlimmingRequest(swapFixture.profile), null);
  assert.equal(readDbSlimmingResult(swapFixture.profile)?.status, 'completed');
  assert.equal(fs.existsSync(rollbackPath), false);
  const swapRemaining = swapOpened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number };
  assert.equal(swapRemaining.c, 1);

  const installedFixture = await createSeededOwnerProfile(t, 'owner-installed');
  const installedReq = makeRequest(installedFixture.ownerId, installedFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'replacement-installed',
  });
  writeDbSlimmingRequest(installedFixture.profile, installedReq);
  const installedOutcome = await runHostPendingDbSlimmingAtStartup({
    userDataDir: installedFixture.profile,
    dbFilePath: installedFixture.dbPath,
    ownerId: installedFixture.ownerId,
    leaseKind: 'writer',
    runMaintenance: (opts) => runDbSlimmingMaintenance(opts),
  });
  assert.equal(installedOutcome.handled, true);
  assert.equal(installedOutcome.originalDatabaseReady, true);
  assert.equal(installedOutcome.result.status, 'completed');
  assert.equal(readDbSlimmingRequest(installedFixture.profile), null);

  const rollbackFixture = await createSeededOwnerProfile(t, 'owner-rb');
  const rollbackReq = makeRequest(rollbackFixture.ownerId, rollbackFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'rollback-completed',
    rollbackFailureReason: 'replacement-failed',
  });
  writeDbSlimmingRequest(rollbackFixture.profile, rollbackReq);
  const rbOutcome = await runHostPendingDbSlimmingAtStartup({
    userDataDir: rollbackFixture.profile,
    dbFilePath: rollbackFixture.dbPath,
    ownerId: rollbackFixture.ownerId,
    leaseKind: 'writer',
    runMaintenance: (opts) => runDbSlimmingMaintenance(opts),
  });
  assert.equal(rbOutcome.handled, true);
  assert.equal(rbOutcome.originalDatabaseReady, true);
  assert.equal(rbOutcome.result.status, 'failed');
  assert.equal(rbOutcome.result.reason, 'replacement-failed');
  assert.equal(readDbSlimmingRequest(rollbackFixture.profile), null);

  const badBackupFixture = await createSeededOwnerProfile(t, 'owner-bad-backup');
  const missingBackupDir = path.join(badBackupFixture.root, 'deleted-backup-dir');
  const badBackupReq = makeRequest(badBackupFixture.ownerId, badBackupFixture.beforeBytes, {
    backupEnabled: true,
    backupDirectory: missingBackupDir,
    backupDirectoryIdentity: '1:999999:0',
  });
  writeDbSlimmingRequest(badBackupFixture.profile, badBackupReq);
  const badBackupOpened = await openOwnerDatabase({
    userDataDir: badBackupFixture.profile,
    ownerId: badBackupFixture.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: (args) =>
      runHostPendingDbSlimmingAtStartup({
        ...args,
        runMaintenance: (opts) => runDbSlimmingMaintenance(opts),
      }),
  });
  t.after(() => badBackupOpened.db.close());
  const badResult = readDbSlimmingResult(badBackupFixture.profile);
  assert.ok(badResult && badResult.status === 'failed' && badResult.reason === 'backup-failed');
  const intactCount = badBackupOpened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number };
  assert.equal(intactCount.c, 13);
});

test('cold-start fails closed on unrecoverable missing database, reader recovery refusal, and defers lease release on unconfirmed kill', async (context) => {
  const t = lifoCleanup(context);
  const broken = await createSeededOwnerProfile(t, 'owner-broken');
  const brokenReq = makeRequest(broken.ownerId, broken.beforeBytes, {
    backupEnabled: false,
    phase: 'swap-prepared',
  });
  fs.rmSync(broken.dbPath, { force: true });
  writeDbSlimmingRequest(broken.profile, brokenReq);
  await assert.rejects(
    () =>
      openOwnerDatabase({
        userDataDir: broken.profile,
        ownerId: broken.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        runStartupSlimming: (args) =>
          runHostPendingDbSlimmingAtStartup({
            ...args,
            runMaintenance: (opts) => runDbSlimmingMaintenance(opts),
          }),
      }),
    (error: unknown) => error instanceof OwnerDatabaseError && error.code === 'DB_INIT_FAILED',
  );

  const readerRecovery = await createSeededOwnerProfile(t, 'owner-reader-rec');
  const recReq = makeRequest(readerRecovery.ownerId, readerRecovery.beforeBytes, {
    backupEnabled: false,
    phase: 'swap-prepared',
  });
  writeDbSlimmingRequest(readerRecovery.profile, recReq);
  await assert.rejects(
    () =>
      runHostPendingDbSlimmingAtStartup({
        userDataDir: readerRecovery.profile,
        dbFilePath: readerRecovery.dbPath,
        ownerId: readerRecovery.ownerId,
        leaseKind: 'reader',
      }),
    /DB_SLIMMING_RECOVERY_REQUIRES_WRITER_LEASE/,
  );

  const readerScheduled = await createSeededOwnerProfile(t, 'owner-reader-sched');
  const schedReq = makeRequest(readerScheduled.ownerId, readerScheduled.beforeBytes, {
    backupEnabled: false,
    phase: 'scheduled',
  });
  writeDbSlimmingRequest(readerScheduled.profile, schedReq);
  const skipped = await runHostPendingDbSlimmingAtStartup({
    userDataDir: readerScheduled.profile,
    dbFilePath: readerScheduled.dbPath,
    ownerId: readerScheduled.ownerId,
    leaseKind: 'reader',
  });
  assert.equal(skipped.handled, true);
  assert.equal(skipped.originalDatabaseReady, true);
  assert.equal(skipped.result.status, 'failed');
  assert.equal(skipped.result.reason, 'database-in-use');
  assert.equal(readDbSlimmingRequest(readerScheduled.profile), null);

  const hung = await createSeededOwnerProfile(t, 'owner-hung');
  const hungReq = makeRequest(hung.ownerId, hung.beforeBytes, { backupEnabled: false });
  writeDbSlimmingRequest(hung.profile, hungReq);
  const child = new EventEmitter();
  const fakeWorker: HostDbSlimmingWorkerHandle = {
    postMessage() {},
    on(event, listener) {
      child.on(event, listener);
    },
    kill() {
      return true;
    },
  };
  let caughtTermination: Promise<void> | undefined;
  const openHung = openOwnerDatabase({
    userDataDir: hung.profile,
    ownerId: hung.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: (args) =>
      runHostPendingDbSlimmingAtStartup({
        ...args,
        runMaintenance: (opts) =>
          runHostDbSlimmingInWorker(
            { ...opts, readyTimeoutMs: 40, terminationTimeoutMs: 40 },
            () => fakeWorker,
          ).catch((error) => {
            if (error instanceof HostDbSlimmingWorkerTerminationUnconfirmedError) {
              caughtTermination = error.terminationConfirmed;
            }
            throw error;
          }),
      }),
  });
  await assert.rejects(
    () => openHung,
    (error: unknown) => error instanceof OwnerDatabaseError && error.code === 'MIGRATE_FAILED',
  );
  assert.ok(caughtTermination);

  const contended = await acquireSchemaStartupLease({
    dbFilePath: ownerDatabasePath(hung.profile, hung.ownerId),
    packaged: false,
    sharedPassive: false,
  });
  assert.equal(contended.acquired, false);

  child.emit('exit', 137);
  await caughtTermination;
  await new Promise((resolve) => setImmediate(resolve));

  const reclaimed = await acquireSchemaStartupLease({
    dbFilePath: ownerDatabasePath(hung.profile, hung.ownerId),
    packaged: false,
    sharedPassive: false,
  });
  assert.equal(reclaimed.acquired, true);
  assert.equal(reclaimed.kind, 'writer');
  reclaimed.lease.release();
});

for (const cut of ['live', 'before-start', 'before-commit'] as const) {
  test(`cold-start writer lease admission check: ${cut}`, async (context) => {
    const t = lifoCleanup(context);
    const f = await createSeededOwnerProfile(t, `owner-db-${cut}`);
    const req = makeRequest(f.ownerId, f.beforeBytes, { backupEnabled: true });
    writeDbSlimmingRequest(f.profile, req);
    let current = cut !== 'before-start';
    let checks = 0;
    let commits = 0;
    function assertCurrent() {
      checks += 1;
      if (!current) throw new Error('HANDOVER_UNVERIFIED');
    }
    const controller = createHostDbSlimmingStartupController({
      generation: 7,
      ownerId: f.ownerId,
      runMaintenance: (opts) =>
        runHostDbSlimmingInWorker({
          ...opts,
          onCommitReady() {
            commits += 1;
            if (cut === 'before-commit') {
              current = false;
              controller.retire();
            }
          },
        }),
    });
    let error = '';
    try {
      const opened = await openOwnerDatabase({
        userDataDir: f.profile,
        ownerId: f.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        admission: {
          profile: fs.realpathSync(f.profile),
          assertCurrent,
          assertDeliveryCurrent: assertCurrent,
        } as never,
        runStartupSlimming: controller.runStartupSlimming,
      });
      t.after(() => {
        if (opened.db.open) opened.db.close();
      });
      opened.db.close();
    } catch (caught) {
      error = String(caught);
    }
    const db = new Database(f.dbPath, { readonly: true, fileMustExist: true });
    t.after(() => {
      if (db.open) db.close();
    });
    const remaining = (db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
    db.close();
    const status = readDbSlimmingResult(f.profile)?.status;
    assert.equal(remaining, cut === 'live' ? 1 : 13);
    assert.equal(status, cut === 'live' ? 'completed' : undefined);
    assert.equal(commits, cut === 'before-start' ? 0 : 1);
    assert.equal(checks >= (cut === 'before-start' ? 1 : 2), true);
    if (cut === 'live') {
      assert.equal(error, '');
      assert.equal(readDbSlimmingRequest(f.profile), null);
    } else {
      assert.equal(error, 'OwnerDatabaseError: HANDOVER_UNVERIFIED');
      assert.equal(readDbSlimmingRequest(f.profile)?.phase, 'scheduled');
    }
  });
}

test('cold-start distinguishes fresh, post-commit-finalize, crash-recovery, and holds schema lease on unconfirmed before-commit revocation', async (context) => {
  const t = lifoCleanup(context);

  const postCommitFixture = await createSeededOwnerProfile(t, 'owner-post-commit');
  const committedReq = makeRequest(postCommitFixture.ownerId, postCommitFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'committed',
  });
  assert.equal(classifyHostDbSlimmingStartupStage(postCommitFixture.dbPath, committedReq), 'post-commit-finalize');
  writeDbSlimmingRequest(postCommitFixture.profile, committedReq);

  const deniedController = createHostDbSlimmingStartupController({
    generation: 9,
    ownerId: postCommitFixture.ownerId,
  });
  await assert.rejects(
    () =>
      openOwnerDatabase({
        userDataDir: postCommitFixture.profile,
        ownerId: postCommitFixture.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        admission: {
          profile: fs.realpathSync(postCommitFixture.profile),
          assertCurrent() {
            throw new Error('HANDOVER_UNVERIFIED');
          },
          assertDeliveryCurrent() {
            throw new Error('HANDOVER_UNVERIFIED');
          },
        } as never,
        runStartupSlimming: deniedController.runStartupSlimming,
      }),
    (error: unknown) => error instanceof OwnerDatabaseError && error.message === 'HANDOVER_UNVERIFIED',
  );
  assert.equal(readDbSlimmingRequest(postCommitFixture.profile)?.phase, 'committed');
  assert.equal(readDbSlimmingResult(postCommitFixture.profile), null);

  const liveStages: HostDbSlimmingStartupStage[] = [];
  const finalizeController = createHostDbSlimmingStartupController({
    generation: 10,
    ownerId: postCommitFixture.ownerId,
    runMaintenance: (opts) =>
      runHostDbSlimmingInWorker({
        ...opts,
        onStageChange: (stage) => {
          liveStages.push(stage);
          opts.onStageChange?.(stage);
        },
      }),
  });
  const finalized = await openOwnerDatabase({
    userDataDir: postCommitFixture.profile,
    ownerId: postCommitFixture.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: {
      profile: fs.realpathSync(postCommitFixture.profile),
      assertCurrent() {},
      assertDeliveryCurrent() {},
    } as never,
    runStartupSlimming: finalizeController.runStartupSlimming,
  });
  t.after(() => {
    if (finalized.db.open) finalized.db.close();
  });
  assert.equal(readDbSlimmingRequest(postCommitFixture.profile), null);
  assert.equal(readDbSlimmingResult(postCommitFixture.profile)?.status, 'completed');
  assert.equal(liveStages.includes('non-cancellable-commit'), false);
  finalized.db.close();

  const crashFixture = await createSeededOwnerProfile(t, 'owner-crash-stage');
  const crashReq = makeRequest(crashFixture.ownerId, crashFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'swap-prepared',
  });
  assert.equal(classifyHostDbSlimmingStartupStage(crashFixture.dbPath, crashReq), 'crash-recovery');

  const unconfirmedFixture = await createSeededOwnerProfile(t, 'owner-unconfirmed-commit');
  const unconfirmedReq = makeRequest(unconfirmedFixture.ownerId, unconfirmedFixture.beforeBytes, {
    backupEnabled: false,
  });
  writeDbSlimmingRequest(unconfirmedFixture.profile, unconfirmedReq);
  const child = new EventEmitter();
  let commitMessages = 0;
  const fakeWorker: HostDbSlimmingWorkerHandle = {
    postMessage(message) {
      if (message.type === 'start') {
        setImmediate(() => child.emit('message', { type: 'commit-ready' }));
      } else if (message.type === 'commit') {
        commitMessages += 1;
      }
    },
    on(event, listener) {
      child.on(event, listener);
    },
    kill() {
      return true;
    },
  };
  let leaseCurrent = true;
  let caughtTermination: Promise<void> | undefined;
  const unconfirmedController = createHostDbSlimmingStartupController({
    generation: 11,
    ownerId: unconfirmedFixture.ownerId,
    runMaintenance: (opts) =>
      runHostDbSlimmingInWorker(
        {
          ...opts,
          terminationTimeoutMs: 40,
          onCommitReady() {
            leaseCurrent = false;
          },
        },
        () => {
          setImmediate(() => child.emit('message', { type: 'ready' }));
          return fakeWorker;
        },
      ).catch((error) => {
        if (error instanceof HostDbSlimmingWorkerTerminationUnconfirmedError) {
          caughtTermination = error.terminationConfirmed;
        }
        throw error;
      }),
  });
  await assert.rejects(
    () =>
      openOwnerDatabase({
        userDataDir: unconfirmedFixture.profile,
        ownerId: unconfirmedFixture.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        admission: {
          profile: fs.realpathSync(unconfirmedFixture.profile),
          assertCurrent() {
            if (!leaseCurrent) throw new Error('HANDOVER_UNVERIFIED');
          },
          assertDeliveryCurrent() {
            if (!leaseCurrent) throw new Error('HANDOVER_UNVERIFIED');
          },
        } as never,
        runStartupSlimming: unconfirmedController.runStartupSlimming,
      }),
    (error: unknown) => error instanceof OwnerDatabaseError && error.code === 'MIGRATE_FAILED',
  );
  assert.equal(commitMessages, 0);
  assert.ok(caughtTermination);
  const stillLocked = await acquireSchemaStartupLease({
    dbFilePath: ownerDatabasePath(unconfirmedFixture.profile, unconfirmedFixture.ownerId),
    packaged: false,
    sharedPassive: false,
  });
  assert.equal(stillLocked.acquired, false);
  child.emit('exit', 137);
  await caughtTermination;
  await new Promise((resolve) => setImmediate(resolve));
  const reopenedLease = await acquireSchemaStartupLease({
    dbFilePath: ownerDatabasePath(unconfirmedFixture.profile, unconfirmedFixture.ownerId),
    packaged: false,
    sharedPassive: false,
  });
  assert.equal(reopenedLease.acquired, true);
  reopenedLease.lease.release();
});

test('the packaged Host forks the database cleanup worker that the release build writes into bin', async (context) => {
  const t = lifoCleanup(context);
  const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
  const releaseRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-db-worker-layout-')));
  t.after(() => fs.rmSync(releaseRoot, { recursive: true, force: true }));
  const layoutBundle = path.join(releaseRoot, 'bin', 'runtime-layout.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../../runtime-layout.mjs', import.meta.url))],
    outfile: layoutBundle,
    platform: 'node',
    format: 'esm',
    bundle: true,
    define: {
      __CINDY_HOST_RELEASE__: JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        modules: process.versions.modules,
        version: '1.0.0',
      }),
    },
  });
  const { hostRuntimeLayout: packagedLayout } = await import(pathToFileURL(layoutBundle).href);
  const packaged: string = packagedLayout().dbSlimmingWorker;

  assert.equal(path.dirname(packaged), path.join(releaseRoot, 'bin'));
  const emitted = HOST_PACKAGE_NODE_WORKERS.filter(([, name]) => name === path.basename(packaged));
  assert.deepEqual(
    emitted.map(([entry]) => fs.realpathSync(path.join(repo, entry))),
    [fs.realpathSync(layout.dbSlimmingWorker)],
  );
});

test('async worker spawn ENOENT resolves promptly via close and releases the schema startup lease', async (context) => {
  const t = lifoCleanup(context);

  const recoveryFixture = await createSeededOwnerProfile(t, 'owner-spawn-enoent-recovery');
  const recoveryReq = makeRequest(recoveryFixture.ownerId, recoveryFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'swap-prepared',
  });
  const recoveryRollbackPath = `${recoveryFixture.dbPath}.slimming-${recoveryReq.id}.rollback`;
  fs.renameSync(recoveryFixture.dbPath, recoveryRollbackPath);
  writeDbSlimmingRequest(recoveryFixture.profile, recoveryReq);
  const missingExecPath = path.join(recoveryFixture.root, 'missing-node-binary');

  let caughtWorkerError: unknown;
  const recoveryStart = Date.now();
  await assert.rejects(
    () =>
      openOwnerDatabase({
        userDataDir: recoveryFixture.profile,
        ownerId: recoveryFixture.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        runStartupSlimming: (args) =>
          runHostPendingDbSlimmingAtStartup({
            ...args,
            runMaintenance: (opts) =>
              runHostDbSlimmingInWorker(
                { ...opts, terminationTimeoutMs: 30_000 },
                () => forkHostDbSlimmingWorker(layout.dbSlimmingWorker, missingExecPath),
              ).catch((error) => {
                caughtWorkerError = error;
                throw error;
              }),
          }),
      }),
    (error: unknown) =>
      error instanceof OwnerDatabaseError &&
      error.code === 'DB_INIT_FAILED' &&
      error.message === 'DB_SLIMMING_RECOVERY_FAILED',
  );
  assert.ok(Date.now() - recoveryStart < 5_000);
  assert.ok(caughtWorkerError instanceof HostDbSlimmingWorkerStartupError);
  assert.equal(caughtWorkerError instanceof HostDbSlimmingWorkerTerminationUnconfirmedError, false);
  const recoveryResult = readDbSlimmingResult(recoveryFixture.profile);
  assert.ok(recoveryResult && recoveryResult.status === 'failed' && recoveryResult.reason === 'recovery-failed');
  assert.equal(readDbSlimmingRequest(recoveryFixture.profile)?.id, recoveryReq.id);

  const probeLease = await acquireSchemaStartupLease({
    dbFilePath: recoveryFixture.dbPath,
    packaged: false,
    sharedPassive: false,
  });
  assert.equal(probeLease.acquired, true);
  assert.equal(probeLease.kind, 'writer');
  probeLease.lease.release();

  const recovered = await openOwnerDatabase({
    userDataDir: recoveryFixture.profile,
    ownerId: recoveryFixture.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: (args) => runHostPendingDbSlimmingAtStartup(args),
  });
  t.after(() => {
    if (recovered.db.open) recovered.db.close();
  });
  assert.equal(readDbSlimmingRequest(recoveryFixture.profile), null);
  assert.equal(readDbSlimmingResult(recoveryFixture.profile)?.status, 'completed');
  assert.equal(fs.existsSync(recoveryRollbackPath), false);
  assert.equal(
    (recovered.db.prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number }).count,
    1,
  );
  recovered.db.close();

  const freshFixture = await createSeededOwnerProfile(t, 'owner-spawn-enoent-fresh');
  const freshReq = makeRequest(freshFixture.ownerId, freshFixture.beforeBytes, {
    backupEnabled: false,
    phase: 'scheduled',
  });
  writeDbSlimmingRequest(freshFixture.profile, freshReq);
  const freshStart = Date.now();
  const openedFresh = await openOwnerDatabase({
    userDataDir: freshFixture.profile,
    ownerId: freshFixture.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: (args) =>
      runHostPendingDbSlimmingAtStartup({
        ...args,
        runMaintenance: (opts) =>
          runHostDbSlimmingInWorker(
            { ...opts, terminationTimeoutMs: 30_000 },
            () => forkHostDbSlimmingWorker(layout.dbSlimmingWorker, missingExecPath),
          ),
      }),
  });
  t.after(() => {
    if (openedFresh.db.open) openedFresh.db.close();
  });
  assert.ok(Date.now() - freshStart < 5_000);
  assert.equal(readDbSlimmingRequest(freshFixture.profile), null);
  const freshResult = readDbSlimmingResult(freshFixture.profile);
  assert.ok(freshResult && freshResult.status === 'failed' && freshResult.reason === 'cleanup-failed');
  assert.equal(
    (openedFresh.db.prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number }).count,
    13,
  );
  openedFresh.db.close();

  const raceFixture = await createSeededOwnerProfile(t, 'owner-abort-before-spawn-close');
  const raceReq = makeRequest(raceFixture.ownerId, raceFixture.beforeBytes, {
    backupEnabled: false,
  });
  writeDbSlimmingRequest(raceFixture.profile, raceReq);
  const raceEmitter = new EventEmitter();
  const raceWorker: HostDbSlimmingWorkerHandle = {
    postMessage() {},
    on(event, listener) {
      raceEmitter.on(event, listener);
    },
    kill() {
      setImmediate(() => {
        raceEmitter.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        raceEmitter.emit('close', null);
      });
      return false;
    },
  };
  const abortController = new AbortController();
  const raceStart = Date.now();
  let raceError: unknown;
  await assert.rejects(
    () =>
      openOwnerDatabase({
        userDataDir: raceFixture.profile,
        ownerId: raceFixture.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        runStartupSlimming: (args) =>
          runHostPendingDbSlimmingAtStartup({
            ...args,
            authoritySignal: abortController.signal,
            runMaintenance: (opts) =>
              runHostDbSlimmingInWorker(
                { ...opts, terminationTimeoutMs: 30_000 },
                () => {
                  setImmediate(() => abortController.abort());
                  return raceWorker;
                },
              ).catch((error) => {
                raceError = error;
                throw error;
              }),
          }),
      }),
    (error: unknown) => error instanceof OwnerDatabaseError && error.code === 'MIGRATE_FAILED',
  );
  assert.ok(Date.now() - raceStart < 5_000);
  assert.equal(raceError instanceof HostDbSlimmingWorkerTerminationUnconfirmedError, false);
  const raceLease = await acquireSchemaStartupLease({
    dbFilePath: raceFixture.dbPath,
    packaged: false,
    sharedPassive: false,
  });
  assert.equal(raceLease.acquired, true);
  raceLease.lease.release();
});
