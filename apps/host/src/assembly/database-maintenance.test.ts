import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostDatabaseMaintenanceRuntime } from '../agent/wave4/databaseMaintenanceCore.js';
import { ownerDatabasePath } from '../profile-path.mjs';
import { createD4ProfileOccupancy, startD4WindowIpcServer } from '../test-support/d4-window-fixture.js';
import { databaseMaintenanceAssembly } from './database-maintenance.js';
import { wireDatabaseMaintenance } from './wiring/database-maintenance.js';
import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';

const SCAN_CHANNEL = 'local-db:maintenance:scan';

function seedMaintenanceDb(filePath: string, ownerTag: string) {
  const db = new Database(filePath);
  db.exec(`
    CREATE TABLE sessions(id TEXT, status TEXT, updated_at INTEGER);
    CREATE TABLE messages(id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT);
    INSERT INTO sessions VALUES
      ('${ownerTag}-archived', 'archived', 0),
      ('${ownerTag}-deleted', 'deleted', 0),
      ('${ownerTag}-active-old', 'active', 0),
      ('${ownerTag}-active-fresh', 'active', 9000000000000);
    INSERT INTO messages(id, session_id, client_id, role, content)
      SELECT id, id, id, 'user', '${ownerTag}-payload' FROM sessions;
  `);
  return db;
}

async function setup(context: TestContext) {
  const state = { held: null as string | null, holdGeneration: 0, boundary: false };
  const { t, profile, occupancy, lease } = await createD4ProfileOccupancy(context, 'db-maint-assembly-', () => Boolean(state.held));
  const dbA = seedMaintenanceDb(ownerDatabasePath(profile, 'owner-a'), 'a');
  const dbB = seedMaintenanceDb(ownerDatabasePath(profile, 'owner-b'), 'b');
  t.after(() => {
    if (dbA.open) dbA.close();
    if (dbB.open) dbB.close();
  });

  const profileHolds = createProfileHoldNotifier();
  const writeAdmission = createHostWriteAdmission(() => state.held, () => state.boundary);
  commitVolatileAppSession('cloud', 'owner-a', true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const clientA = createDbClientForHandle({ db: dbA, drizzle: drizzle(dbA, { schema }) });
  const clientB = createDbClientForHandle({ db: dbB, drizzle: drizzle(dbB, { schema }) });
  setCurrentDbClient(clientA, 'owner-a');
  t.after(() => clearCurrentDbClient());

  const readOwnerStamp = () => getActiveDataOwnerPushStamp();
  const authority = {
    readOwnerStamp,
    isOwnerBoundaryPending: () => state.boundary || isAppSessionBoundaryPending(),
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => writeAdmission.assertWritable(),
  };

  const server = await startD4WindowIpcServer({
    t,
    instanceId: 'host-db-maint',
    family: 'database-maintenance',
    assembly: databaseMaintenanceAssembly,
    lease,
    profile,
    isHeld: () => Boolean(state.held),
    isBoundaryPending: () => authority.isOwnerBoundaryPending(),
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => writeAdmission.assertWritable(),
    subscribeInvalidation: listener => profileHolds.subscribe(listener),
    extraSources: ({ captureDocument }) => wireDatabaseMaintenance({
      admission: lease,
      captureDocument,
      hostWriteRefusal: writeAdmission.reason,
      profileHolds,
      taskWriteAdmission: authority,
    }),
  });

  return {
    state,
    dbA,
    lease,
    occupancy,
    authority,
    profileHolds,
    confirmations: server.confirmations,
    captureDocument: server.captureDocument,
    clientB,
    openWindow: server.openWindow,
    setHold(reason: string | null) {
      state.held = reason;
      state.holdGeneration++;
      profileHolds.notify();
    },
  };
}

test('local-db:maintenance:scan executes real isolated read-only child scan over Host HTTP IPC and respects archiveAge/includeActiveTasks', async t => {
  const f = await setup(t);
  const win = await f.openWindow();

  const archivedOnly = await win.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
  assert.equal(archivedOnly.status, 200);
  assert.equal(archivedOnly.body.ok, true);
  assert.equal(archivedOnly.body.result?.activeTaskCount, 0);
  assert.equal(archivedOnly.body.result?.archivedTaskCount, 1);
  assert.equal(archivedOnly.body.result?.deletedTaskCount, 1);
  assert.equal(archivedOnly.body.result?.messageCount, 2);
  assert.equal(archivedOnly.body.result?.includeActiveTasks, false);
  assert.equal(typeof archivedOnly.body.result?.scanId, 'string');
  assert.ok(Number(archivedOnly.body.result?.databaseBytes) > 0);
  assert.ok(Number(archivedOnly.body.result?.temporaryBytesRequired) > 0);

  const withActive = await win.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: '7-days', includeActiveTasks: true }]);
  assert.equal(withActive.status, 200);
  assert.equal(withActive.body.ok, true);
  assert.equal(withActive.body.result?.activeTaskCount, 1);
  assert.equal(withActive.body.result?.messageCount, 3);
  assert.equal(withActive.body.result?.includeActiveTasks, true);
  assert.notEqual(withActive.body.result?.scanId, archivedOnly.body.result?.scanId);

  const invalid = await win.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 12 }]);
  assert.equal(invalid.body.ok, false);
  assert.equal(invalid.body.error?.code, 'INVALID_PARAMS');
});

test('a Host scan that finds reclaimable cache data returns those counts to the original window instead of failing the reply contract', async t => {
  const f = await setup(t);
  f.dbA.exec(`
    CREATE TABLE chat_cache_messages (namespace TEXT, room_id TEXT, message_id TEXT, payload TEXT);
    INSERT INTO chat_cache_messages VALUES ('ns', 'r1', 'm1', 'hello'), ('ns', 'r1', 'm2', 'world!');
  `);
  const win = await f.openWindow();
  const scanned = await win.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
  assert.deepEqual(
    { status: scanned.status, ok: scanned.body.ok, count: scanned.body.result?.auxReclaimableCount, bytes: scanned.body.result?.auxReclaimableBytes, messages: scanned.body.result?.messageCount },
    { status: 200, ok: true, count: 2, bytes: 11, messages: 2 },
  );
  assert.equal(checkHostIpcValue(findHostIpcEntry(SCAN_CHANNEL)!.result, scanned.body.result, 'result'), null);
});

test('local-db:maintenance:scan refuses during profile hold, recovers after hold release, and rotates cleanly on owner switch or lease drop', async t => {
  const f = await setup(t);
  const winA = await f.openWindow();

  f.setHold('Profile held by desktop');
  const held = await winA.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
  assert.equal(held.body.ok, false);
  assert.equal(held.body.error?.code, 'PRECONDITION_FAILED');

  f.setHold(null);
  const resumed = await winA.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.ok, true);
  assert.equal(resumed.body.result?.messageCount, 2);

  winA.close();
  const endBoundary = beginAppSessionBoundary();
  commitVolatileAppSession('cloud', 'owner-b', true);
  endBoundary();
  setCurrentDbClient(f.clientB, 'owner-b');

  const winB = await f.openWindow();
  const ownerBScan = await winB.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
  assert.equal(ownerBScan.status, 200);
  assert.equal(ownerBScan.body.ok, true);
  assert.equal(ownerBScan.body.result?.messageCount, 2);

  f.occupancy.release();
  const afterLeaseDrop = await winB.invoke<Record<string, unknown>>(SCAN_CHANNEL, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
  assert.equal(afterLeaseDrop.body.ok, false);
  assert.equal(afterLeaseDrop.body.error?.code, 'PRECONDITION_FAILED');
});

test('databaseMaintenanceCore aborts in-flight scan and drains grants on profile hold or document disconnect', async t => {
  const f = await setup(t);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const runtime = createHostDatabaseMaintenanceRuntime({
    authority: f.authority,
    admission: () => f.lease,
    captureDocument: f.captureDocument,
    isHeld: () => Boolean(f.state.held),
    subscribeHold: listener => f.profileHolds.subscribe(listener),
    async scanDatabase() {
      entered.resolve();
      await gate.promise;
      return { activeTaskCount: 0, archivedTaskCount: 1, deletedTaskCount: 1, messageCount: 2, estimatedMessageBytes: 100 };
    },
  });
  t.after(() => runtime.dispose());

  const controller = new AbortController();
  const disconnect = f.confirmations.connect('local-api:host-db-maint', () => true);
  t.after(disconnect);
  const handle = disconnect.registerDocument('doc-inflight', getActiveDataOwnerPushStamp(), () => true);
  assert.ok(handle);
  const ctx = {
    caller: 'local' as const,
    callerDocument: 'doc-inflight',
    nativeHostInstance: 'host-db-maint',
    owner: getActiveDataOwnerPushStamp(),
    signal: controller.signal,
    assertCallerAuthorized() {},
    registerReplyCheck() {},
    onReplyFinished() {},
  };
  assert.equal(handle.bindAuthenticatedRequest(ctx), true);

  const pending = runtime.scan({ archiveAgeMonths: 1, includeActiveTasks: false }, ctx);
  await entered.promise;
  f.setHold('Desktop hold mid-scan');
  gate.resolve();
  await assert.rejects(pending, /PRECONDITION_FAILED/);
  assert.equal(runtime.pendingGrants, 0);
});
