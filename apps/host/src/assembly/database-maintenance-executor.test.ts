import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { readDesktopProcessIdentity } from '../../../desktop/src/main/desktopProcessIdentity.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbMaintenanceCommands } from '../../../desktop/src/main/localDb/ipc/maintenance.js';
import { readDbSlimmingRequest, readDbSlimmingResult } from '../../../desktop/src/main/localDb/maintenanceStore.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { readDbSlimmingReceipt } from '../agent/wave4/dbSlimmingReceiptJournalCore.js';
import {
  DB_SLIMMING_MAINTENANCE_BOT_ID,
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  resolveMaintenanceReceiptKind,
} from '../agent/wave4/maintenanceReceiptKindsCore.js';
import { createMaintenanceDrain } from '../maintenance-drain.js';
import { createMaintenanceEvidenceStore, type MaintenanceMachine } from '../maintenance-exit-proof.js';
import { createMaintenanceSpawn, type BoundReceipt } from '../maintenance-launch.js';
import { prepareTreeObservation, publishObservedExit } from '../maintenance-observer.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createD4ProfileOccupancy, startD4WindowIpcServer } from '../test-support/d4-window-fixture.js';
import { createInProcessMaintenanceSupervisor } from '../test-support/in-process-maintenance-supervisor.js';
import { idleMaintenanceSources } from '../test-support/maintenance-activity.js';
import { databaseMaintenanceAssembly } from './database-maintenance.js';
import { assembleHostMaintenanceRuntime } from './host-maintenance-runtime.js';
import { wireDatabaseMaintenance } from './wiring/database-maintenance.js';

const layout = hostRuntimeLayout();
const childScript = fileURLToPath(new URL('../../scripts/maintenance-handover-child.ts', import.meta.url));
const slowFsLoader = fileURLToPath(new URL('../loaders/test-slow-fs.ts', import.meta.url));
const childExecArgv = () => process.env.CINDY_TEST_SLOW_FS === '1'
  ? ['--import', 'tsx', '--import', slowFsLoader]
  : ['--import', 'tsx'];
const SCAN = 'local-db:maintenance:scan';
const SCHEDULE = 'local-db:maintenance:schedule';
const CANCEL_STARTUP = 'local-db:maintenance:cancel-startup';
const OWNER = 'owner-db-exec';
const dbKind = resolveMaintenanceReceiptKind(DEFAULT_MAINTENANCE_RECEIPT_KINDS, DB_SLIMMING_MAINTENANCE_BOT_ID)!;

async function seed(profile: string) {
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: OWNER,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const oldTs = Date.now() - 45 * 24 * 60 * 60 * 1000;
  const recentTs = Date.now() - 60_000;
  const session = opened.db.prepare('INSERT INTO sessions (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  session.run('sess-old', 'Old', 'archived', oldTs, oldTs);
  session.run('sess-recent', 'Recent', 'active', recentTs, recentTs);
  const message = opened.db.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)",
  );
  for (let i = 0; i < 4; i += 1) message.run(`msg-old-${i}`, `cid-old-${i}`, 'sess-old', 'x'.repeat(16_384), oldTs + i);
  message.run('msg-recent', 'cid-recent', 'sess-recent', 'keep-me-intact', recentTs);
  opened.db.pragma('wal_checkpoint(TRUNCATE)');
  opened.db.close();
}

function waitExit(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return once(child, 'exit').then(() => undefined);
}

async function setup(context: TestContext) {
  const state = { held: null as string | null, holdGeneration: 0, refuseNext: false, refuseReply: false, approve: true };
  const { t, root, profile, lease } = await createD4ProfileOccupancy(context, 'db-maint-exec-', () => Boolean(state.held));
  const evidenceDir = path.join(root, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  await seed(profile);
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const identity = await readDesktopProcessIdentity(process.pid);
  assert.ok(identity);
  const instanceId = randomUUID();
  const host = { pid: process.pid, startedAtMs: identity.startedAtMs, executablePath: identity.executablePath, instanceId };
  const machine: MaintenanceMachine = { machineId: 'db-exec-machine', bootId: 'db-exec-boot' };
  const store = createMaintenanceEvidenceStore(evidenceDir, async () => {}, async () => {});
  const observation = prepareTreeObservation();
  observation.bindSuspended({ observerId: observation.observerId, rootMember: 0, host, resume() {}, abandonSuspended() {} });
  let endpoint: { baseUrl: string; token: string } | undefined;
  const supervisor = createInProcessMaintenanceSupervisor({
    instanceId,
    observerId: observation.observerId,
    evidenceDir,
    machine,
    registrarToken: `reg:${instanceId}`,
    profileDir: profile,
    store,
    host,
    observation,
    hostControl: () => endpoint!,
  });
  const drain = createMaintenanceDrain(idleMaintenanceSources(), () => {});
  let stops = 0;
  const stopped = Promise.withResolvers<void>();
  const runtime = assembleHostMaintenanceRuntime({
    bootstrap: { supervised: supervisor.session, instanceId },
    profileDir: profile,
    drain,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isCurrentOwner: () => !state.held && !isAppSessionBoundaryPending(),
    stopThisInstance: () => {
      stops += 1;
      stopped.resolve();
    },
  });
  t.after(() => runtime.dispose());

  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: OWNER,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    ...runtime.openDatabasePorts(OWNER),
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: drizzle(opened.db, { schema }) });
  setCurrentDbClient(client, OWNER);
  let closed = false;
  const closeDatabase = async () => {
    if (closed) return;
    closed = true;
    clearCurrentDbClient(client);
    await client.dispose();
    if (opened.db.open) opened.db.close();
  };
  t.after(closeDatabase);

  const profileHolds = createProfileHoldNotifier();
  const writeAdmission = createHostWriteAdmission(() => state.held, () => false);
  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => writeAdmission.assertWritable(),
  };
  const server = await startD4WindowIpcServer({
    t,
    instanceId,
    family: 'database-maintenance',
    assembly: databaseMaintenanceAssembly,
    lease,
    profile,
    isHeld: () => Boolean(state.held),
    isBoundaryPending: () => authority.isOwnerBoundaryPending(),
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => writeAdmission.assertWritable(),
    subscribeInvalidation: listener => profileHolds.subscribe(listener),
    serverHooks: { ...runtime.serverHooks(), readOwnerStamp: getActiveDataOwnerPushStamp },
    extraSources: ({ captureDocument, confirmations }) => {
      const wired = wireDatabaseMaintenance({
        admission: lease,
        captureDocument: (ctx) => {
          const scope = captureDocument(ctx);
          return scope && {
            ...scope,
            assertCurrent() {
              if (state.refuseReply) throwIpcError('PRECONDITION_FAILED', 'Request document retired');
              scope.assertCurrent();
            },
          };
        },
        hostWriteRefusal: writeAdmission.reason,
        profileHolds,
        taskWriteAdmission: authority,
        maintenanceBridge: runtime.bridge,
        databaseMaintenanceSupervision: runtime.databaseMaintenance,
        targetedConfirmations: confirmations,
      });
      return {
        ...wired,
        async databaseMaintenanceSchedule(...args: Parameters<typeof wired.databaseMaintenanceSchedule>) {
          const result = await wired.databaseMaintenanceSchedule(...args);
          if (state.refuseNext) {
            state.refuseNext = false;
            state.refuseReply = true;
          }
          return result;
        },
      };
    },
  });
  endpoint = { baseUrl: server.baseUrl, token: server.token };
  const window = await server.openWindow({ approve: () => state.approve });

  async function scan() {
    const reply = await window.invoke<{ scanId: string; messageCount: number }>(SCAN, [{ archiveAgeMonths: 1, includeActiveTasks: false }]);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.result!;
  }

  async function scheduleOnce(scanId: string, options: { refuseReply?: boolean } = {}) {
    state.refuseNext = options.refuseReply === true;
    try {
      return await window.invoke<{ scheduled: boolean }>(SCHEDULE, [{ scanId, backupEnabled: false }]);
    } finally {
      state.refuseNext = false;
      state.refuseReply = false;
    }
  }

  return {
    profile, root, evidenceDir, machine, store, observation, supervisor, runtime, drain, state, window,
    scan, scheduleOnce, closeDatabase,
    get stops() { return stops; },
    stopped: stopped.promise,
  };
}

function journalPhase(profile: string, id: string) {
  const journal = readDbSlimmingReceipt(profile, id);
  return journal.state === 'present' ? journal.record.phase : journal.state;
}

async function runSuccessor(
  h: Awaited<ReturnType<typeof setup>>,
  children: ChildProcess[],
  observerId: string,
  boundFile: string,
) {
  const resultFile = path.join(h.root, `successor-${randomUUID()}.json`);
  const instanceId = randomUUID();
  const child = fork(
    childScript,
    ['successor-open', h.profile, OWNER, h.evidenceDir, h.machine.machineId, h.machine.bootId, observerId,
      'database', boundFile, instanceId, resultFile],
    { execArgv: childExecArgv(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(child);
  return { child, instanceId, resultFile };
}

function readOutcome(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { ok: boolean; message?: string; messages?: number };
}

test('the original window confirms, a refused reply never stops the Host, its retry restarts once, and only the verified successor runs the cleanup once', { timeout: 90_000 }, async (context) => {
  const h = await setup(context);
  const children: ChildProcess[] = [];
  context.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await waitExit(child);
    }
  });

  h.state.approve = false;
  const declined = await h.scheduleOnce((await h.scan()).scanId);
  assert.deepEqual(
    { status: declined.status, result: declined.body.result, request: readDbSlimmingRequest(h.profile), registered: h.supervisor.registeredReceiptIds(), drainClosed: h.drain.closed },
    { status: 200, result: { scheduled: false }, request: null, registered: [], drainClosed: false },
  );

  h.state.approve = true;
  const { scanId } = await h.scan();
  const [refused, doubleClick] = await Promise.all([
    h.scheduleOnce(scanId, { refuseReply: true }),
    h.window.invoke<{ scheduled: boolean }>(SCHEDULE, [{ scanId, backupEnabled: false }]),
  ]);
  assert.equal(doubleClick.status, 409, JSON.stringify(doubleClick.body));
  await h.supervisor.commitSettled();
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(h.supervisor.prepareCalls(), 1);
  assert.deepEqual(h.supervisor.cancels, [scanId]);
  assert.deepEqual(
    { commits: h.supervisor.commits, stops: h.stops, pending: h.runtime.bridge.hasPendingCommit(), registered: h.supervisor.registeredReceiptIds(), request: readDbSlimmingRequest(h.profile)?.id, journal: journalPhase(h.profile, scanId), drainClosed: h.drain.closed },
    { commits: [], stops: 0, pending: false, registered: [scanId], request: scanId, journal: 'scheduled', drainClosed: false },
  );

  const retried = await h.scheduleOnce(scanId);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual(retried.body.result, { scheduled: true });
  await h.stopped;
  await h.supervisor.commitSettled();
  assert.deepEqual({ commits: h.supervisor.commits, stops: h.stops }, { commits: [scanId], stops: 1 });

  const again = await h.scheduleOnce(scanId);
  assert.notEqual(again.status, 200);
  const idleCancel = await h.window.invoke<{ cancelled: boolean }>(CANCEL_STARTUP, []);
  assert.deepEqual(idleCancel.body.result, { cancelled: false });
  assert.deepEqual({ commits: h.supervisor.commits, stops: h.stops }, { commits: [scanId], stops: 1 });

  await h.closeDatabase();
  const unverified = await runSuccessor(h, children, 'none', 'none');
  await waitExit(unverified.child);
  const unverifiedOutcome = readOutcome(unverified.resultFile);
  assert.deepEqual(
    { ok: unverifiedOutcome.ok, messages: unverifiedOutcome.messages, request: readDbSlimmingRequest(h.profile)?.id, journal: journalPhase(h.profile, scanId) },
    { ok: true, messages: 5, request: scanId, journal: 'scheduled' },
  );

  const registration = h.supervisor.registeredReceipt(scanId);
  assert.ok(registration);
  h.observation.receive({ sequence: 1, type: 'exited', member: 0 });
  h.observation.receive({ sequence: 2, type: 'sealed' });
  await publishObservedExit(h.store, registration.target, h.machine, registration.stamp, h.observation, {
    verifyEndpointRevoked: async () => true,
  });
  const boundFile = path.join(h.root, 'successor-bound.json');
  const bound: BoundReceipt[] = [];
  let successorResult = '';
  const spawn = createMaintenanceSpawn({
    store: h.store,
    ownerRoot: ownerScopedPath(h.profile, OWNER),
    machine: h.machine,
    prior: [registration],
    hasExited: async () => true,
    ownerGeneration: () => registration.target.ownerGeneration + 1,
    waitForEndpointRevocation: async () => true,
    onObservedHost() {},
    onBound(receipt) {
      bound.push(receipt);
      fs.writeFileSync(boundFile, JSON.stringify(bound), 'utf8');
    },
    async armAtCreatorGate(_cmd, _args, _opts, observing) {
      const launched = await runSuccessor(h, children, observing.observerId, boundFile);
      successorResult = launched.resultFile;
      const childIdentity = await readDesktopProcessIdentity(launched.child.pid!);
      assert.ok(childIdentity);
      return {
        child: launched.child,
        tree: {
          observerId: observing.observerId,
          rootMember: 0,
          host: { pid: launched.child.pid!, startedAtMs: childIdentity.startedAtMs, executablePath: childIdentity.executablePath, instanceId: launched.instanceId },
        },
      };
    },
  });
  const successor = await spawn(process.execPath, [], {}, { profile: h.profile, timeoutMs: 30_000, inspect: async () => null });
  assert.ok(successor.child);
  await waitExit(successor.child);
  const outcome = readOutcome(successorResult);
  assert.equal(outcome.ok, true, outcome.message);
  assert.deepEqual(
    { messages: outcome.messages, bound: bound.map(item => item.target.receipt.receiptId), request: readDbSlimmingRequest(h.profile), journal: journalPhase(h.profile, scanId) },
    { messages: 1, bound: [scanId], request: null, journal: 'completed' },
  );

  const target = registration.target;
  const completed = { state: 'terminal', terminal: 'completed', backupRemaining: false };
  const commands = createDbMaintenanceCommands({
    captureOwner: () => ({ ownerId: OWNER, scopeKey: 'synthetic' }),
    getDbClientOwnerId: () => OWNER,
    getUserDataDir: () => h.profile,
  } as Parameters<typeof createDbMaintenanceCommands>[0]);
  assert.equal(commands.getLastResult()?.status, 'completed');
  assert.equal(readDbSlimmingResult(h.profile), null);
  assert.deepEqual(await dbKind.classifyOnDisk({ profileDir: h.profile, target, registrarToken: undefined }), completed);

  const repeat = await runSuccessor(h, children, 'none', boundFile);
  await waitExit(repeat.child);
  const repeatOutcome = readOutcome(repeat.resultFile);
  assert.deepEqual(
    { ok: repeatOutcome.ok, messages: repeatOutcome.messages, journal: journalPhase(h.profile, scanId) },
    { ok: true, messages: 1, journal: 'completed' },
  );
  assert.deepEqual(await dbKind.classifyOnDisk({ profileDir: h.profile, target, registrarToken: undefined }), completed);
});
