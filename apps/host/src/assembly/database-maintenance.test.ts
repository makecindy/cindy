import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostDatabaseMaintenanceRuntime } from '../agent/wave4/databaseMaintenanceCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { ownerDatabasePath, resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { databaseMaintenanceAssembly } from './database-maintenance.js';
import { createHostReplyScopes } from './manifest.js';
import { wireDatabaseMaintenance } from './wiring/database-maintenance.js';
import { createSessionControlAdmission } from './wiring/services.js';

const SCAN_CHANNEL = 'local-db:maintenance:scan';
const SCAN_ENTRY = HOST_IPC_FAMILIES['database-maintenance'].find(entry => entry.channel === SCAN_CHANNEL)!;
const DRIZZLE_DIR = fileURLToPath(new URL('../../../desktop/drizzle/', import.meta.url));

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
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'db-maint-assembly-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
  });

  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  configureUserDataDir(profile);

  const dbA = seedMaintenanceDb(ownerDatabasePath(profile, 'owner-a'), 'a');
  const dbB = seedMaintenanceDb(ownerDatabasePath(profile, 'owner-b'), 'b');
  t.after(() => {
    if (dbA.open) dbA.close();
    if (dbB.open) dbB.close();
  });

  const state = {
    held: null as string | null,
    holdGeneration: 0,
    live: true,
    boundary: false,
  };
  const occupancy = await admitHostProfile(profile, DRIZZLE_DIR, {
    target: profile,
    importSource,
    assertCurrent() {
      assert.ok(state.live);
    },
    async verifyRetirement(directory) {
      return {
        profile: directory,
        inventory: 'complete',
        writerPids: [],
        telegram: 'unused',
        discord: 'unused',
        feishu: 'unused',
      };
    },
  }, () => Boolean(state.held));
  t.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);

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

  const sessionControlAdmission = createSessionControlAdmission(
    lease,
    () => (authority.isOwnerBoundaryPending() ? null : readOwnerStamp()),
    listener => {
      const offHold = profileHolds.subscribe(listener);
      return offHold;
    },
  );
  t.after(() => sessionControlAdmission?.dispose());

  const confirmations = createHostConfirmations({ current: () => !state.boundary });
  t.after(() => confirmations.close());

  const captureDocument = (ctx: Parameters<typeof confirmations.captureDocument>[0]) => {
    const activeLease = sessionControlAdmission?.current();
    return activeLease && !writeAdmission.reason()
      ? confirmations.captureDocument(ctx, readOwnerStamp, activeLease)
      : null;
  };

  const wired = wireDatabaseMaintenance({
    admission: lease,
    captureDocument,
    hostWriteRefusal: writeAdmission.reason,
    profileHolds,
    taskWriteAdmission: authority,
  });

  const assemblyCtx = createHostAssemblyContext({
    admission: lease,
    profileDir: profile,
    profile: {} as never,
    runtime: { get owner() { return readOwnerStamp().dataOwnerId; } },
    eventHub: createEventHub(),
    assertWritable: () => writeAdmission.assertWritable(),
    localDbAdmission: authority,
    profileHoldGeneration: () => state.holdGeneration,
    getGhostsIpcService: () => null,
    databaseMaintenanceScan: wired.databaseMaintenanceScan,
  } as never, [databaseMaintenanceAssembly]);

  const replyScopes = createHostReplyScopes(assemblyCtx, [databaseMaintenanceAssembly], [], {
    'database-maintenance': HOST_IPC_FAMILIES['database-maintenance'],
  });

  const route = createHostIpcRoute({
    instanceId: 'host-db-maint',
    entries: HOST_IPC_FAMILIES['database-maintenance'],
    readOwnerStamp,
    isOwnerBoundaryPending: () => authority.isOwnerBoundaryPending(),
    assertWritable: () => writeAdmission.assertWritable(),
    captureReplyScope: replyScopes,
    bindings: databaseMaintenanceAssembly.bind(assemblyCtx),
  });

  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host-db-maint',
    token,
    events: createEventHub(),
    ipcRoute: route,
    readSessionOwnerStamp: readOwnerStamp,
    isOwnerReady: () => !state.boundary && readOwnerStamp().dataOwnerId !== null,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument(document: string, deliver: () => boolean) {
          return register(document, readOwnerStamp(), deliver);
        },
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function openWindow() {
    const streamId = randomUUID();
    const documentId = randomUUID();
    const owner = readOwnerStamp();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': 'host-db-maint',
      'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(baseUrl + '/events' + query, { headers, signal }),
      onState(status) {
        if (status.status === 'connected') ready.resolve();
      },
      onEvent() {},
      onError: ready.reject,
    });
    t.after(() => stream.stop());
    await ready.promise;

    const opened = await fetch(baseUrl + hostIpcPath(DOCUMENT_LIFETIME_CONTROL), {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
      },
      body: JSON.stringify({ owner, operation: 'open', born: Date.now() }),
    });
    assert.equal(opened.status, 200);
    const { result: documentTicket } = await opened.json() as { result: string };

    async function invokeScan(input: unknown) {
      const response = await fetch(baseUrl + hostIpcPath(SCAN_CHANNEL), {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(SCAN_ENTRY),
        },
        body: JSON.stringify({ args: [input], owner: readOwnerStamp(), documentTicket }),
      });
      return {
        status: response.status,
        body: await response.json() as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } },
      };
    }

    return { streamId, documentId, documentTicket, invokeScan, close: () => stream.stop() };
  }

  return {
    root,
    profile,
    state,
    lease,
    occupancy,
    authority,
    profileHolds,
    confirmations,
    captureDocument,
    clientA,
    clientB,
    openWindow,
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

  const archivedOnly = await win.invokeScan({ archiveAgeMonths: 1, includeActiveTasks: false });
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

  const withActive = await win.invokeScan({ archiveAgeMonths: '7-days', includeActiveTasks: true });
  assert.equal(withActive.status, 200);
  assert.equal(withActive.body.ok, true);
  assert.equal(withActive.body.result?.activeTaskCount, 1);
  assert.equal(withActive.body.result?.messageCount, 3);
  assert.equal(withActive.body.result?.includeActiveTasks, true);
  assert.notEqual(withActive.body.result?.scanId, archivedOnly.body.result?.scanId);

  const invalid = await win.invokeScan({ archiveAgeMonths: 12 });
  assert.equal(invalid.body.ok, false);
  assert.equal(invalid.body.error?.code, 'INVALID_PARAMS');
});

test('local-db:maintenance:scan refuses during profile hold, recovers after hold release, and rotates cleanly on owner switch or lease drop', async t => {
  const f = await setup(t);
  const winA = await f.openWindow();

  f.setHold('Profile held by desktop');
  const held = await winA.invokeScan({ archiveAgeMonths: 1, includeActiveTasks: false });
  assert.equal(held.body.ok, false);
  assert.equal(held.body.error?.code, 'PRECONDITION_FAILED');

  f.setHold(null);
  const resumed = await winA.invokeScan({ archiveAgeMonths: 1, includeActiveTasks: false });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.ok, true);
  assert.equal(resumed.body.result?.messageCount, 2);

  winA.close();
  const endBoundary = beginAppSessionBoundary();
  commitVolatileAppSession('cloud', 'owner-b', true);
  endBoundary();
  setCurrentDbClient(f.clientB, 'owner-b');

  const winB = await f.openWindow();
  const ownerBScan = await winB.invokeScan({ archiveAgeMonths: 1, includeActiveTasks: false });
  assert.equal(ownerBScan.status, 200);
  assert.equal(ownerBScan.body.ok, true);
  assert.equal(ownerBScan.body.result?.messageCount, 2);

  f.occupancy.release();
  const afterLeaseDrop = await winB.invokeScan({ archiveAgeMonths: 1, includeActiveTasks: false });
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
