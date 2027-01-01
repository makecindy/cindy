import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { runMigrations } from '../../../../desktop/src/main/localDb/migrate.js';
import { markProvisionalSession, resetProvisionalSessionsForTest } from '../../../../desktop/src/main/localDb/provisionalSessions.js';
import { setSessionRestoreObserver } from '../../../../desktop/src/main/localDb/sessionRestoreRetention.js';
import { configureMigrationRuntime } from '../../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { setSessionRouteLockImplementation } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration, ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { recordTaskArchiveRestores } from '../../../../desktop/src/main/task-management/restoreObserver.js';
import { taskManagementStore } from '../../../../desktop/src/main/task-management/store.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { TaskArchiveNotice, TaskArchivePreview } from '../../../../desktop/src/shared/taskManagement.js';
import { bindDeviceArchive } from '../../assembly/device-operations-stage5.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { bindTaskRestoreRetention } from '../task-restore.js';
import * as subscriptions from '../../../../desktop/src/main/device-link/subscriptions.js';
import {
  getHostProtectedComposerDraftSessionKeysSync,
  mutateHostComposerDraft,
  pinHostComposerDraftProfile,
  resetHostComposerDraftsCacheForTest,
} from '../composer-drafts.js';
import { createDeviceTaskOperations, type TaskArchiveDocument } from './deviceTaskOperations.js';

const OWNER = 'device-task-owner';
const OTHER = 'device-task-other';
const DAY = 86_400_000;
const SLOW_FS = Symbol.for('cindy.testSlowFs');
const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../desktop/drizzle');

async function fixture(context: TestContext, ids: string[]) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-device-task-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'app-data'), { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  pinHostComposerDraftProfile(profile);
  subscriptions.__testing.reset();
  t.after(() => {
    subscriptions.__testing.reset();
    resetHostComposerDraftsCacheForTest();
  });
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const dbPath = path.join(profile, `cindy-${OWNER}.db`);
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });
  const lockRequests = new Map<string, () => void>();
  setSessionRouteLockImplementation((id, task, getStage, signal) => {
    lockRequests.get(id)?.();
    return withSendToSessionLock(id, task, getStage, signal);
  });
  t.after(() => setSessionRouteLockImplementation(null));
  t.after(bindTaskRestoreRetention());

  const old = Date.now() - 30 * DAY;
  await db.insert(schema.sessions).values(ids.map((id) => ({
    id, title: id, agentKind: 'claude-code', workingDir: root, projectDir: root, status: 'active' as const, source: 'desktop' as const,
    lastActivityAt: old, createdAt: old, updatedAt: old,
  })));
  await taskManagementStore.update({ enabled: true, days: 7 });

  const state = {
    hold: 0, held: false, leaseLost: false,
    documents: [{ id: 'main', generation: 1 }, { id: 'side', generation: 1 }] as TaskArchiveDocument[],
    onPublish: (_event: Record<string, unknown>) => {},
    onLease: () => {},
  };
  const notices: TaskArchiveNotice[] = [];
  const published: Array<Record<string, unknown>> = [];
  const changed: string[] = [];
  const operations = createDeviceTaskOperations({
    authority: {
      readOwnerStamp: () => ({ dataOwnerId: activeDataOwnerId(), ownerGeneration: ownerGeneration() }),
      isOwnerBoundaryPending,
      profileHoldGeneration: () => state.hold,
      assertWritable: () => { if (state.held) throwIpcError('PRECONDITION_FAILED', 'Profile is held by Desktop'); },
    },
    documents: () => state.documents,
    runtime: () => ({ busy: () => false, waiting: () => false, pending: async () => false }),
    remoteProtection: () => subscriptions.getRemoteArchiveProtection(),
    hostDrafts: () => getHostProtectedComposerDraftSessionKeysSync(),
    onRemoteProtectionRelaxed: (listener) => subscriptions.onRemoteArchiveProtectionRelaxed(listener),
    canRun: () => true,
    notice: (value) => notices.push(value),
    changed: (owner) => changed.push(owner),
    publish: (event) => { published.push(event); state.onPublish(event); },
    warn: () => {},
    yieldToUser: () => new Promise((resolve) => setImmediate(resolve)),
  });
  t.after(() => operations.dispose());
  const lease = {
    profile: fs.realpathSync.native(profile),
    assertCurrent() {
      state.onLease();
      if (state.leaseLost) throw Object.assign(new Error('Profile lease released'), { code: 'HANDOVER_UNVERIFIED' });
    },
  };
  const route = (document: TaskArchiveDocument) =>
    bindDeviceArchive(profile, () => operations.archiveOwner(document), lease);
  const stamp = () => ({ ownerId: activeDataOwnerId()!, ownerGeneration: ownerGeneration() });
  const protect = (document: TaskArchiveDocument, viewed: string[] = []) =>
    route(document)({ operation: 'protect', value: { ...stamp(), viewed, drafts: [] } });
  const statuses = () => Object.fromEntries(
    (sqlite.prepare('SELECT id, status FROM sessions ORDER BY id').all() as Array<{ id: string; status: string }>)
      .map((row) => [row.id, row.status]),
  );
  const queued = (id: string) => new Promise<void>((resolve) => lockRequests.set(id, resolve));
  return { state, operations, route, protect, stamp, statuses, notices, published, changed, queued };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

async function archiveAll(f: Awaited<ReturnType<typeof fixture>>) {
  for (const document of f.state.documents) f.protect(document);
  await f.operations.check(true);
  const notice = f.notices.at(-1);
  assert.ok(notice, 'the archive batch was announced');
  return notice;
}

test('archives nothing until every open window has reported its protected tasks for the current account', async (t) => {
  const f = await fixture(t, ['idle-a', 'idle-b', 'viewed']);
  const [main, side] = f.state.documents;
  f.protect(main, ['viewed']);
  await f.operations.check(true);
  assert.deepEqual(f.statuses(), { 'idle-a': 'active', 'idle-b': 'active', viewed: 'active' });
  assert.equal((await f.route(main)({ operation: 'preview' }) as TaskArchivePreview).candidateCount, 0);

  f.protect(side);
  f.state.documents = [main, { id: 'side', generation: 2 }];
  await f.operations.check(true);
  assert.deepEqual(f.statuses(), { 'idle-a': 'active', 'idle-b': 'active', viewed: 'active' });
  assert.equal(f.notices.length, 0);

  f.protect(f.state.documents[1]);
  assert.equal((await f.route(main)({ operation: 'preview' }) as TaskArchivePreview).candidateCount, 2);
  await f.operations.check(true);
  assert.deepEqual(f.statuses(), { 'idle-a': 'archived', 'idle-b': 'archived', viewed: 'active' });
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].ownerId, OWNER);
  assert.equal(f.notices[0].count, 2);
  assert.deepEqual(f.published.map((event) => [event.sessionId, event.status]), [['idle-a', 'archived'], ['idle-b', 'archived']]);
});

for (const [label, revoke] of [
  ['a hold', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.hold += 1; }],
  ['an account switch', () => { commitVolatileAppSession('cloud', OTHER, true); }],
] as const) {
  test(`an archive queued behind a running task writes nothing after ${label}`, async (t) => {
    const f = await fixture(t, ['idle-a', 'idle-b']);
    for (const document of f.state.documents) f.protect(document);
    const blocked = gate();
    const held = withSendToSessionLock('idle-a', () => blocked.opened);
    const waiting = f.queued('idle-a');
    const scan = f.operations.check(true);
    await waiting;
    revoke(f);
    blocked.open();
    await held;
    await scan;
    assert.deepEqual(f.statuses(), { 'idle-a': 'active', 'idle-b': 'active' });
    assert.equal(f.notices.length, 0);
    assert.deepEqual(f.published, []);
  });

  test(`an undo queued behind a running task restores nothing after ${label}`, async (t) => {
    const f = await fixture(t, ['idle-a', 'idle-b']);
    const notice = await archiveAll(f);
    const [main] = f.state.documents;
    const handler = f.route(main);
    const blocked = gate();
    const held = withSendToSessionLock('idle-a', () => blocked.opened);
    const waiting = f.queued('idle-a');
    const undo = handler({ operation: 'undo', owner: f.stamp(), batchId: notice.batchId });
    await waiting;
    revoke(f);
    blocked.open();
    await held;
    await assert.rejects(undo);
    assert.deepEqual(f.statuses(), { 'idle-a': 'archived', 'idle-b': 'archived' });
    assert.equal(f.published.filter((event) => event.status === 'active').length, 0);
  });
}

test('an undo restores the batch and refuses a stale account or a window that navigated away', async (t) => {
  const f = await fixture(t, ['idle-a', 'idle-b']);
  const notice = await archiveAll(f);
  const [main] = f.state.documents;
  assert.deepEqual(await f.route(main)({ operation: 'undo', owner: f.stamp(), batchId: notice.batchId }), { restored: 2 });
  assert.deepEqual(f.statuses(), { 'idle-a': 'active', 'idle-b': 'active' });
  assert.deepEqual(f.changed, [OWNER]);
  assert.ok(taskManagementStore.restoredAt()['idle-a'] > 0, 'the restore is remembered so the next check keeps it');

  const stale = { ownerId: OWNER, ownerGeneration: ownerGeneration() - 1 };
  await assert.rejects(async () => f.route(main)({ operation: 'undo', owner: stale, batchId: notice.batchId }), /DEVICE_EXECUTOR_CHANGED/);
  const handler = f.route(main);
  f.state.documents = [{ id: 'main', generation: 2 }, f.state.documents[1]];
  await assert.rejects(async () => handler({ operation: 'read' }), /DEVICE_EXECUTOR_CHANGED/);
});

for (const [label, change, expected] of [
  ['a same-account hold change', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.hold += 1; }, null],
  ['an account switch', () => { commitVolatileAppSession('cloud', OTHER, true); }, /DEVICE_EXECUTOR_CHANGED|OWNER_CHANGED/],
  ['a released profile lease', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.leaseLost = true; }, /Profile lease released/],
] as const) {
  test(`a committed undo ${expected ? 'is not delivered' : 'is still delivered'} after ${label}`, async (t) => {
    const f = await fixture(t, ['idle-a']);
    const notice = await archiveAll(f);
    const [main] = f.state.documents;
    const handler = f.route(main);
    f.state.onPublish = (event) => { if (event.status === 'active') change(f); };
    const undo = handler({ operation: 'undo', owner: f.stamp(), batchId: notice.batchId });
    if (expected) await assert.rejects(undo, expected);
    else assert.deepEqual(await undo, { restored: 1 });
    assert.deepEqual(f.statuses(), { 'idle-a': 'active' });
    assert.deepEqual(f.changed, expected ? [] : [OWNER]);
  });
}

test('a settings change is written only while the profile is writable and the account is unchanged', async (t) => {
  const f = await fixture(t, ['idle-a']);
  const [main] = f.state.documents;
  f.state.held = true;
  await assert.rejects(f.route(main)({ operation: 'update', owner: f.stamp(), patch: { days: 30 } }), /held by Desktop/);
  assert.deepEqual(taskManagementStore.read(), { enabled: true, days: 7 });
  f.state.held = false;

  const stale = { ownerId: OWNER, ownerGeneration: ownerGeneration() - 1 };
  await assert.rejects(async () => f.route(main)({ operation: 'reset', owner: stale }), /DEVICE_EXECUTOR_CHANGED/);
  assert.deepEqual(taskManagementStore.read(), { enabled: true, days: 7 });

  assert.deepEqual(await f.route(main)({ operation: 'update', owner: f.stamp(), patch: { days: 30 } }), { enabled: true, days: 30 });
  assert.deepEqual(f.changed, [OWNER]);
  const slow = (globalThis as Record<symbol, { seed: number; first: number[] } | undefined>)[SLOW_FS];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow?.first.some((delay) => delay > 0));
    t.diagnostic(`slow fs seed=${slow?.seed} first delays ms=${slow?.first.slice(0, 8).join(',')}`);
  }
});

test('a restore waiting for the task settings lock writes nothing to disk once the profile is held', async (t) => {
  const f = await fixture(t, ['idle-a']);
  const notice = await archiveAll(f);
  const [main] = f.state.documents;
  const file = ownerScopedPath('task-management.json');
  const before = fs.readFileSync(file, 'utf8');
  const locked = gate();
  const release = gate();
  const holder = withCrossProcessLock(`${file}.lock`, { label: 'task-management-test-holder', waitMs: 5_000 }, async (status) => {
    assert.equal(status.held, true);
    locked.open();
    await release.opened;
  });
  t.after(() => { release.open(); return holder; });
  await locked.opened;
  let leaseChecks = -1;
  f.state.onLease = () => {
    if (leaseChecks >= 0 && ++leaseChecks === 2) {
      f.state.hold += 1;
      release.open();
    }
  };
  setSessionRestoreObserver(async (ids, db) => {
    leaseChecks = 0;
    await recordTaskArchiveRestores(ids, db);
  });
  await assert.rejects(f.route(main)({ operation: 'undo', owner: f.stamp(), batchId: notice.batchId }));
  await holder;
  assert.equal(leaseChecks >= 2, true, 'the hold landed while the restore was inside the settings lock');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(taskManagementStore.restoredAt()['idle-a'], undefined);
  assert.deepEqual(f.statuses(), { 'idle-a': 'archived' });
});

test('a draft task that has not been sent yet is never archived', async (t) => {
  const f = await fixture(t, ['draft', 'idle-a']);
  markProvisionalSession('draft');
  t.after(resetProvisionalSessionsForTest);
  for (const document of f.state.documents) f.protect(document);
  await f.operations.check(true);
  assert.deepEqual(f.statuses(), { draft: 'active', 'idle-a': 'archived' });
});

test('allows preview and auto-archive with modern sessions subscription while protecting remote-viewed sessions and host-synced drafts', async (t) => {
  const f = await fixture(t, ['idle-ok', 'remote-viewed', 'remote-draft']);
  const [main] = f.state.documents;
  for (const document of f.state.documents) f.protect(document);

  await mutateHostComposerDraft(
    { op: 'setText', sessionKey: 'remote-draft', text: 'still typing on phone' },
    { caller: 'remote', sourceDeviceId: 'phone-1' },
  );

  subscriptions.subscribe('phone-1', ['sessions', 'session:remote-viewed'], 'Phone');
  subscriptions.subscribe('desktop-2', ['sessions'], 'Second Desktop');
  subscriptions.clearController('phone-1');

  const preview = (await f.route(main)({ operation: 'preview' })) as TaskArchivePreview;
  assert.equal(preview.candidateCount, 1);
  assert.equal(preview.keptCount, 2);

  await f.operations.check(false);
  assert.deepEqual(f.statuses(), {
    'idle-ok': 'archived',
    'remote-viewed': 'active',
    'remote-draft': 'active',
  });
});

test('fails closed on legacy wildcard controllers and unreadable host drafts, then resumes once protection relaxes', async (t) => {
  const f = await fixture(t, ['idle-ok']);
  const [main] = f.state.documents;
  for (const document of f.state.documents) f.protect(document);

  subscriptions.subscribe('legacy-1', [subscriptions.LEGACY_TOPIC], 'Legacy');
  const blockedPreview = (await f.route(main)({ operation: 'preview' })) as TaskArchivePreview;
  assert.equal(blockedPreview.candidateCount, 0);
  assert.equal(blockedPreview.keptCount, 1);
  assert.equal(blockedPreview.lastCheckAt, null);

  await f.operations.check(false);
  assert.deepEqual(f.statuses(), { 'idle-ok': 'active' });

  subscriptions.subscribe('legacy-1', ['sessions'], 'Legacy');
  subscriptions.unsubscribe('legacy-1', [subscriptions.LEGACY_TOPIC]);

  const draftFile = ownerScopedPath('composer-drafts.json');
  fs.mkdirSync(path.dirname(draftFile), { recursive: true });
  fs.writeFileSync(draftFile, '{broken-json');
  const corruptPreview = (await f.route(main)({ operation: 'preview' })) as TaskArchivePreview;
  assert.equal(corruptPreview.candidateCount, 0);
  assert.equal(corruptPreview.lastCheckAt, null);
  await f.operations.check(false);
  assert.deepEqual(f.statuses(), { 'idle-ok': 'active' });

  fs.unlinkSync(draftFile);
  resetHostComposerDraftsCacheForTest();
  pinHostComposerDraftProfile(path.dirname(path.dirname(draftFile)));
  const recoveredPreview = (await f.route(main)({ operation: 'preview' })) as TaskArchivePreview;
  assert.equal(recoveredPreview.candidateCount, 1);
  await f.operations.check(false);
  assert.deepEqual(f.statuses(), { 'idle-ok': 'archived' });
});

test('triggers a non-forced follow-up check after remote unknown state relaxes past the startup grace period', async (t) => {
  const monotonicBase = performance.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const wallBase = Date.now();
  t.mock.method(performance, 'now', () => monotonicBase + (Date.now() - wallBase));
  const f = await fixture(t, ['idle-a']);
  subscriptions.subscribe('legacy-1', [subscriptions.LEGACY_TOPIC], 'Legacy');
  for (const document of f.state.documents) await f.protect(document);

  t.mock.timers.tick(30_000);
  await Promise.resolve();
  await f.operations.settled();
  assert.deepEqual(f.statuses(), { 'idle-a': 'active' });

  subscriptions.clearController('legacy-1');
  t.mock.timers.tick(subscriptions.REMEMBERED_OFFLINE_CONTROLLER_TTL_MS + 10);
  t.mock.timers.tick(0);
  await Promise.resolve();
  await f.operations.settled();
  assert.deepEqual(f.statuses(), { 'idle-a': 'archived' });

  subscriptions.subscribe('phone-1', ['sessions', 'session:later-viewed'], 'Phone');
  subscriptions.unsubscribe('phone-1', ['session:later-viewed']);
  t.mock.timers.tick(0);
  await Promise.resolve();
  await f.operations.settled();
  assert.equal(f.notices.length, 1);
});
