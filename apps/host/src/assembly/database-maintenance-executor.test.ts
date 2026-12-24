import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { readDesktopProcessIdentity } from '../../../desktop/src/main/desktopProcessIdentity.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbMaintenanceCommands } from '../../../desktop/src/main/localDb/ipc/maintenance.js';
import { createMaintenanceWindowPickerBridge } from '../../../desktop/src/main/localDb/maintenanceWindowPickerAdapterCore.js';
import { readDbSlimmingRequest, readDbSlimmingResult } from '../../../desktop/src/main/localDb/maintenanceStore.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { readDbSlimmingReceipt } from '../agent/wave4/dbSlimmingReceiptJournalCore.js';
import { createRebootRecoveryEvidence } from '../agent/wave4/maintenanceBootIdentityCore.js';
import { readMaintenanceProfileIdentity } from '../agent/wave4/hostMaintenanceBootstrapCore.js';
import {
  DB_SLIMMING_MAINTENANCE_BOT_ID,
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  createMaintenanceLeftoverLookup,
  resolveMaintenanceReceiptKind,
} from '../agent/wave4/maintenanceReceiptKindsCore.js';
import { createMaintenanceDrain } from '../maintenance-drain.js';
import { createMaintenanceEvidenceStore, type MaintenanceMachine } from '../maintenance-exit-proof.js';
import { createMaintenanceSpawn, type BoundReceipt } from '../maintenance-launch.js';
import { prepareTreeObservation, proveColdStartExit, publishObservedExit } from '../maintenance-observer.js';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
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
const CHOOSE = 'local-db:maintenance:choose-backup-directory';
const RESTART_OUTCOME = 'local-db:maintenance:restart-outcome';
const SHELL = 'app://cindy/index.html';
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

function startDesktopPicker(t: TestContext) {
  const picker = {
    pick: null as string | null,
    titles: [] as string[],
    ownerShift: 0,
    oldDesktop: false,
    gate: undefined as Promise<void> | undefined,
    entered: undefined as (() => void) | undefined,
  };
  const frame = { parent: null, url: SHELL, isDestroyed: () => false };
  const sender = { mainFrame: frame, isDestroyed: () => false };
  const main = { id: 7, webContents: sender, isDestroyed: () => false };
  const desktop = createMaintenanceWindowPickerBridge<typeof main>({
    readOwner: () => {
      const stamp = getActiveDataOwnerPushStamp();
      return stamp.dataOwnerId ? { ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration + picker.ownerShift } : null;
    },
    isBoundaryPending: () => false,
    resolveMainWindow: () => main,
    isSecondaryWindow: () => false,
    isTrustedWindow: () => true,
    isMainShellUrl: url => url === SHELL,
    windowFromSender: value => (value === sender ? main : null),
    async showOpenDialog(_window, options) {
      picker.titles.push(options.title);
      picker.entered?.();
      await picker.gate;
      return picker.pick === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [picker.pick] };
    },
    resolveTitle: purpose => `title:${purpose}`,
  });
  const platform = createPlatformClientBridge({ ownerId: OWNER, assertCurrent() {} });
  t.after(() => platform.close());
  async function connect(endpoint: { baseUrl: string; token: string; instanceId: string }) {
    const socket = new WebSocket(endpoint.baseUrl.replace(/^http:/, 'ws:') + '/control/platform/socket', {
      headers: { authorization: `Bearer ${endpoint.token}`, 'x-cindy-host-instance': endpoint.instanceId },
    });
    const rpc = createHostPlatformRpc(socket, {
      assertCurrent() {},
      async execute(value: unknown, signal?: AbortSignal) {
        const op = value as { method?: unknown; purpose?: unknown };
        if (op?.method === 'identity') return { pid: process.pid, id: 'desktop', protocol: 1 };
        if (op?.method === 'ready' || op?.method === 'freeze' || op?.method === 'resume') return true;
        if (op?.method !== 'maintenance.chooseDirectory') throw Error('PLATFORM_OPERATION_INVALID');
        if (picker.oldDesktop && op.purpose !== 'workspace-migration') throwIpcError('INVALID_PARAMS', 'Invalid maintenance directory picker request');
        const stamp = getActiveDataOwnerPushStamp();
        return desktop.handlePlatformRequest(op, { ownerId: OWNER, ownerGeneration: stamp.ownerGeneration }, signal ?? new AbortController().signal);
      },
    });
    t.after(() => rpc.close());
    await platform.call({ method: 'ready' });
  }
  function choose(window: { documentId: string; invoke: <T>(channel: string, args: unknown[]) => Promise<{ status: number; body: { ok: boolean; result?: T; error?: { code: string } } }> }, document = new AbortController()) {
    return desktop.withDocumentWindow(
      { sender, senderFrame: frame },
      { id: window.documentId, signal: document.signal },
      () => window.invoke<{ selected: boolean; grantId?: string; displayPath?: string }>(CHOOSE, []),
      'database-backup',
    );
  }
  function latch() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    picker.entered = entered.resolve;
    picker.gate = release.promise;
    return {
      entered: entered.promise,
      release() {
        picker.entered = undefined;
        picker.gate = undefined;
        release.resolve();
      },
    };
  }
  return { picker, platform, connect, choose, latch };
}

async function setup(context: TestContext, options: {
  picker?: boolean;
  beforeCommitControl?: () => Promise<void>;
  afterCommitControl?: (status: number) => void;
  drainClock?: Parameters<typeof createMaintenanceDrain>[2];
} = {}) {
  const state = {
    held: null as string | null, holdGeneration: 0, refuseNext: false, refuseReply: false, approve: true,
    remote: 0, phase: 'idle', remoteBeforeCommit: false, remoteReads: {} as Record<string, number>,
  };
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
    ...(options.beforeCommitControl ? { beforeCommitControl: options.beforeCommitControl } : {}),
    ...(options.afterCommitControl ? { afterCommitControl: options.afterCommitControl } : {}),
  });
  const drain = createMaintenanceDrain({
    ...idleMaintenanceSources(),
    remote: () => {
      state.remoteReads[state.phase] = (state.remoteReads[state.phase] ?? 0) + 1;
      return state.remote;
    },
  }, () => {}, options.drainClock);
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

  const desktopPicker = options.picker ? startDesktopPicker(t) : undefined;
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
    serverHooks: {
      ...runtime.serverHooks(),
      readOwnerStamp: getActiveDataOwnerPushStamp,
      ...(desktopPicker ? { platformClient: () => desktopPicker.platform } : {}),
    },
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
        maintenanceBridge: {
          ...runtime.bridge,
          flushPendingCommit(attemptId?: symbol) {
            state.phase = `${state.phase}:commit`;
            if (state.remoteBeforeCommit) {
              state.remoteBeforeCommit = false;
              state.remote = 1;
            }
            runtime.bridge.flushPendingCommit(attemptId);
          },
        },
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
  await desktopPicker?.connect({ baseUrl: server.baseUrl, token: server.token, instanceId });
  const window = await server.openWindow({ approve: () => state.approve });

  async function scan(target = window, includeActiveTasks = false) {
    const reply = await target.invoke<{ scanId: string; messageCount: number }>(SCAN, [{ archiveAgeMonths: 1, includeActiveTasks }]);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.result!;
  }

  async function scheduleOnce(scanId: string, options: { refuseReply?: boolean; backupEnabled?: boolean; backupDirectoryGrantId?: string } = {}) {
    state.refuseNext = options.refuseReply === true;
    const input = {
      scanId,
      backupEnabled: options.backupEnabled ?? options.backupDirectoryGrantId !== undefined,
      ...(options.backupDirectoryGrantId !== undefined ? { backupDirectoryGrantId: options.backupDirectoryGrantId } : {}),
    };
    try {
      return await window.invoke<{ scheduled: boolean }>(SCHEDULE, [input]);
    } finally {
      state.refuseNext = false;
      state.refuseReply = false;
    }
  }

  return {
    profile, root, evidenceDir, machine, store, observation, supervisor, runtime, drain, state, window, server, desktopPicker,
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
  machine: MaintenanceMachine = h.machine,
) {
  const resultFile = path.join(h.root, `successor-${randomUUID()}.json`);
  const instanceId = randomUUID();
  const child = fork(
    childScript,
    ['successor-open', h.profile, OWNER, h.evidenceDir, machine.machineId, machine.bootId, observerId,
      'database', boundFile, instanceId, resultFile],
    { execArgv: childExecArgv(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(child);
  return { child, instanceId, resultFile };
}

function readOutcome(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { ok: boolean; message?: string; messages?: number };
}

async function runVerifiedSuccessor(h: Awaited<ReturnType<typeof setup>>, children: ChildProcess[], receiptId: string) {
  const registration = h.supervisor.registeredReceipt(receiptId);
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
  return { registration, boundFile, bound, outcome: readOutcome(successorResult) };
}

type ColdStartBinding = {
  receipt: BoundReceipt;
  observation: Parameters<Parameters<typeof createMaintenanceSpawn>[0]['onBound']>[1];
  retirement: Promise<boolean>;
};

async function runColdStart(
  h: Awaited<ReturnType<typeof setup>>,
  children: ChildProcess[],
  machine: MaintenanceMachine,
  ownerGeneration: number,
) {
  const boundFile = path.join(h.root, `cold-start-bound-${randomUUID()}.json`);
  const bindings: ColdStartBinding[] = [];
  const events: string[] = [];
  let launched: Awaited<ReturnType<typeof runSuccessor>> | undefined;
  const spawn = createMaintenanceSpawn({
    store: h.store,
    ownerRoot: ownerScopedPath(h.profile, OWNER),
    machine,
    prior: [],
    hasExited: async () => true,
    ownerGeneration: () => ownerGeneration,
    waitForEndpointRevocation: async () => true,
    onObservedHost() {},
    onBound(receipt, observation, retirement) {
      bindings.push({ receipt, observation, retirement });
      fs.writeFileSync(boundFile, JSON.stringify(bindings.map(binding => binding.receipt)), 'utf8');
    },
    coldStart: {
      prove: proveColdStartExit(machine, createRebootRecoveryEvidence(machine)),
      owner: () => ({ profileIdentity: readMaintenanceProfileIdentity(h.profile), ownerId: OWNER }),
      hostExecutables: [],
      lookupLeftover: createMaintenanceLeftoverLookup(DEFAULT_MAINTENANCE_RECEIPT_KINDS, h.profile),
      retired(receipts) { events.push(...receipts.map(entry => `retired:${entry.exit}`)); },
      recovered(receipts) { events.push(...receipts.map(entry => `recovered:${entry.exit}`)); },
      held(receipts) { events.push(...receipts.map(entry => `held:${entry.exit}`)); },
    },
    async armAtCreatorGate(_cmd, _args, _opts, observing) {
      launched = await runSuccessor(h, children, observing.observerId, boundFile, machine);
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
  assert.ok(launched);
  return { events, bindings, instanceId: launched.instanceId, outcome: readOutcome(launched.resultFile) };
}

function ledgerHolds(h: Awaited<ReturnType<typeof setup>>, receiptId: string) {
  const ledger = JSON.parse(fs.readFileSync(path.join(h.evidenceDir, 'maintenance-generations.json'), 'utf8')) as Record<string, { receiptId: string }>;
  return Object.values(ledger).some(record => record.receiptId === receiptId);
}

async function scheduleRefusedRestart(h: Awaited<ReturnType<typeof setup>>) {
  const { scanId } = await h.scan();
  const refused = await h.scheduleOnce(scanId, { refuseReply: true });
  await h.supervisor.commitSettled();
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual(
    { stops: h.stops, registered: h.supervisor.registeredReceiptIds(), request: readDbSlimmingRequest(h.profile)?.id, journal: journalPhase(h.profile, scanId) },
    { stops: 0, registered: [scanId], request: scanId, journal: 'scheduled' },
  );
  await h.closeDatabase();
  const registration = h.supervisor.registeredReceipt(scanId);
  assert.ok(registration);
  return { scanId, registration };
}

function killChildrenAfter(context: TestContext, children: ChildProcess[]) {
  context.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await waitExit(child);
    }
  });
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
  const { restartAttempt, ...scheduled } = retried.body.result as { scheduled: boolean; restartAttempt?: string };
  assert.deepEqual(scheduled, { scheduled: true });
  const accepted = await h.window.invoke<{ outcome: string }>(RESTART_OUTCOME, [restartAttempt]);
  assert.deepEqual(accepted.body.result, { outcome: 'accepted' });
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

  const { registration, boundFile, bound, outcome } = await runVerifiedSuccessor(h, children, scanId);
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

function backupFiles(directory: string) {
  return fs.readdirSync(directory).filter(name => !name.startsWith('.'));
}

function countBackupMessages(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number }).count;
  } finally {
    db.close();
  }
}

test('the original window picks a custom backup folder through the Host, refusals never clean or fall back to no backup, and the verified successor backs up into that folder once', { timeout: 90_000 }, async (context) => {
  const h = await setup(context, { picker: true });
  const picker = h.desktopPicker!;
  const children: ChildProcess[] = [];
  context.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await waitExit(child);
    }
  });
  const chosen = path.join(h.root, 'chosen-backups');
  fs.mkdirSync(chosen, { mode: 0o700 });
  const untouched = () => ({ request: readDbSlimmingRequest(h.profile), registered: h.supervisor.registeredReceiptIds(), stops: h.stops, drainClosed: h.drain.closed });
  const clean = { request: null, registered: [], stops: 0, drainClosed: false };

  picker.picker.pick = null;
  const cancelled = await picker.choose(h.window);
  assert.deepEqual({ status: cancelled.status, result: cancelled.body.result, titles: picker.picker.titles }, { status: 200, result: { selected: false }, titles: ['title:database-backup'] });

  picker.picker.pick = chosen;
  const lateDocument = new AbortController();
  const late = picker.latch();
  const lateReply = picker.choose(h.window, lateDocument);
  await late.entered;
  lateDocument.abort();
  late.release();
  const lateResult = await lateReply;
  assert.equal(lateResult.body.ok, false, JSON.stringify(lateResult.body));

  const switching = picker.latch();
  const switchedReply = picker.choose(h.window);
  await switching.entered;
  picker.picker.ownerShift = 1;
  switching.release();
  const switched = await switchedReply;
  picker.picker.ownerShift = 0;
  assert.equal(switched.body.ok, false, JSON.stringify(switched.body));

  picker.picker.oldDesktop = true;
  const legacy = await picker.choose(h.window);
  picker.picker.oldDesktop = false;
  assert.deepEqual({ status: legacy.status, code: legacy.body.error?.code }, { status: 409, code: 'PRECONDITION_FAILED' });
  assert.deepEqual(untouched(), clean);

  const replacedGrant = await picker.choose(h.window);
  assert.equal(replacedGrant.status, 200, JSON.stringify(replacedGrant.body));
  assert.deepEqual({ selected: replacedGrant.body.result?.selected, displayPath: replacedGrant.body.result?.displayPath }, { selected: true, displayPath: fs.realpathSync.native(chosen) });
  const first = await h.scan(h.window, true);
  const other = await h.server.openWindow({ approve: () => true });
  const otherScan = await h.scan(other, true);
  const otherWindow = await other.invoke(SCHEDULE, [{ scanId: otherScan.scanId, backupEnabled: true, backupDirectoryGrantId: replacedGrant.body.result!.grantId }]);
  assert.equal(otherWindow.body.ok, false, JSON.stringify(otherWindow.body));
  const foreign = await h.scheduleOnce(first.scanId, { backupDirectoryGrantId: randomUUID() });
  assert.equal(foreign.body.ok, false, JSON.stringify(foreign.body));
  assert.deepEqual(untouched(), clean);

  fs.renameSync(chosen, chosen + '-moved');
  fs.mkdirSync(chosen, { mode: 0o700 });
  const replaced = await h.scheduleOnce(first.scanId, { backupDirectoryGrantId: replacedGrant.body.result!.grantId });
  assert.deepEqual({ status: replaced.status, code: replaced.body.error?.code }, { status: 409, code: 'PRECONDITION_FAILED' });
  assert.deepEqual(untouched(), clean);
  assert.deepEqual(backupFiles(chosen), []);

  const granted = await picker.choose(h.window);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const grantId = granted.body.result!.grantId!;
  const { scanId } = await h.scan(h.window, true);
  const refused = await h.scheduleOnce(scanId, { refuseReply: true, backupDirectoryGrantId: grantId });
  await h.supervisor.commitSettled();
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  const published = readDbSlimmingRequest(h.profile);
  assert.deepEqual(
    { id: published?.id, backupEnabled: published?.backupEnabled, backupDirectory: published?.backupDirectory, identity: typeof published?.backupDirectoryIdentity, stops: h.stops, commits: h.supervisor.commits },
    { id: scanId, backupEnabled: true, backupDirectory: fs.realpathSync.native(chosen), identity: 'string', stops: 0, commits: [] },
  );

  const withoutBackup = await h.scheduleOnce(scanId, { backupEnabled: false });
  assert.equal(withoutBackup.body.ok, false, JSON.stringify(withoutBackup.body));
  assert.deepEqual({ request: readDbSlimmingRequest(h.profile), stops: h.stops }, { request: published, stops: 0 });

  const retried = await h.scheduleOnce(scanId, { backupDirectoryGrantId: grantId });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  await h.stopped;
  await h.supervisor.commitSettled();
  const reused = await h.scheduleOnce(scanId, { backupDirectoryGrantId: grantId });
  assert.notEqual(reused.status, 200);
  assert.deepEqual({ commits: h.supervisor.commits, stops: h.stops, titles: picker.picker.titles.length }, { commits: [scanId], stops: 1, titles: 5 });

  await h.closeDatabase();
  const { outcome } = await runVerifiedSuccessor(h, children, scanId);
  assert.equal(outcome.ok, true, outcome.message);
  const backups = backupFiles(chosen);
  assert.equal(backups.length, 1, JSON.stringify(backups));
  assert.deepEqual(
    { messages: outcome.messages, backupMessages: countBackupMessages(path.join(chosen, backups[0]!)), moved: backupFiles(chosen + '-moved'), request: readDbSlimmingRequest(h.profile), journal: journalPhase(h.profile, scanId) },
    { messages: 1, backupMessages: 5, moved: [], request: null, journal: 'completed' },
  );
});

test('a backup without a chosen folder still schedules into the default location', { timeout: 60_000 }, async (context) => {
  const h = await setup(context, { picker: true });
  const { scanId } = await h.scan();
  const refused = await h.scheduleOnce(scanId, { refuseReply: true, backupEnabled: true });
  await h.supervisor.commitSettled();
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  const request = readDbSlimmingRequest(h.profile);
  assert.deepEqual(
    { id: request?.id, backupEnabled: request?.backupEnabled, backupDirectory: request?.backupDirectory, identity: request?.backupDirectoryIdentity, picks: h.desktopPicker!.picker.titles.length },
    { id: scanId, backupEnabled: true, backupDirectory: undefined, identity: undefined, picks: 0 },
  );
  const retried = await h.scheduleOnce(scanId, { backupEnabled: true });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  await h.stopped;
  await h.supervisor.commitSettled();
  assert.deepEqual({ commits: h.supervisor.commits, stops: h.stops }, { commits: [scanId], stops: 1 });
});

test('remote activity that starts after the drained prepare and before the stop commit is reported to the original window as a refused stop, and its explicit retry stops once, backs up once and cleans once', { timeout: 90_000 }, async (context) => {
  const events: string[] = [];
  let gate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
  const h = await setup(context, {
    picker: true,
    drainClock: {
      now: () => performance.now(),
      schedule: () => ({}) as ReturnType<typeof setTimeout>,
      clear: () => {},
    },
    async beforeCommitControl() {
      if (!gate) return;
      gate.entered.resolve();
      await gate.release.promise;
    },
    afterCommitControl(status) {
      events.push(`decided:${status}`);
    },
  });
  const picker = h.desktopPicker!;
  const children: ChildProcess[] = [];
  context.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await waitExit(child);
    }
  });
  const chosen = path.join(h.root, 'race-backups');
  fs.mkdirSync(chosen, { mode: 0o700 });
  picker.picker.pick = chosen;
  const granted = await picker.choose(h.window);
  const grantId = granted.body.result!.grantId!;
  const { scanId } = await h.scan();
  const outcomeOf = (window: typeof h.window, attempt: string) =>
    window.invoke<{ outcome: string }>(RESTART_OUTCOME, [attempt]);

  h.state.phase = 'schedule';
  h.state.remoteBeforeCommit = true;
  const delivered = await h.scheduleOnce(scanId, { backupDirectoryGrantId: grantId });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.result?.scheduled, true);
  const firstAttempt = (delivered.body.result as { restartAttempt?: string }).restartAttempt;
  assert.equal(typeof firstAttempt, 'string');
  const refused = await outcomeOf(h.window, firstAttempt!);
  assert.deepEqual({ status: refused.status, result: refused.body.result }, { status: 200, result: { outcome: 'refused' } });
  await h.supervisor.commitSettled();
  assert.deepEqual(
    { stops: h.stops, commits: h.supervisor.commits, refusedCommits: h.supervisor.refusedCommits, drainClosed: h.drain.closed, request: readDbSlimmingRequest(h.profile)?.id, journal: journalPhase(h.profile, scanId), backups: backupFiles(chosen), reads: { ...h.state.remoteReads } },
    { stops: 0, commits: [], refusedCommits: [scanId], drainClosed: false, request: scanId, journal: 'scheduled', backups: [], reads: { schedule: 2, 'schedule:commit': 1 } },
  );

  const other = await h.server.openWindow({ approve: () => true });
  const foreign = await outcomeOf(other, firstAttempt!);
  assert.equal(foreign.body.ok, false, JSON.stringify(foreign.body));
  const late = await outcomeOf(h.window, firstAttempt!);
  assert.deepEqual(late.body.result, { outcome: 'refused' });

  h.state.remote = 0;
  h.state.phase = 'retry';
  gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  const retried = await h.scheduleOnce(scanId, { backupDirectoryGrantId: grantId });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  const retryAttempt = (retried.body.result as { restartAttempt?: string }).restartAttempt;
  assert.ok(retryAttempt && retryAttempt !== firstAttempt);
  const pendingOutcome = outcomeOf(h.window, retryAttempt).then(reply => {
    events.push('outcome');
    return reply;
  });
  await gate.entered.promise;
  events.push('released');
  gate.release.resolve();
  const accepted = await pendingOutcome;
  await h.stopped;
  await h.supervisor.commitSettled();
  assert.deepEqual(accepted.body.result, { outcome: 'accepted' });
  assert.deepEqual(events, ['decided:409', 'released', 'decided:202', 'outcome']);
  const stale = await outcomeOf(h.window, firstAttempt!);
  assert.deepEqual(stale.body.result, { outcome: 'refused' });
  const again = await h.scheduleOnce(scanId, { backupDirectoryGrantId: grantId });
  assert.notEqual(again.status, 200);
  assert.deepEqual(
    { stops: h.stops, commits: h.supervisor.commits, refusedCommits: h.supervisor.refusedCommits, prepares: h.supervisor.prepareCalls(), reads: { ...h.state.remoteReads } },
    { stops: 1, commits: [scanId], refusedCommits: [scanId], prepares: 2, reads: { schedule: 2, 'schedule:commit': 1, retry: 1, 'retry:commit': 1 } },
  );

  await h.closeDatabase();
  const { outcome } = await runVerifiedSuccessor(h, children, scanId);
  assert.equal(outcome.ok, true, outcome.message);
  const backups = backupFiles(chosen);
  assert.equal(backups.length, 1, JSON.stringify(backups));
  assert.deepEqual(
    { messages: outcome.messages, backupMessages: countBackupMessages(path.join(chosen, backups[0]!)), request: readDbSlimmingRequest(h.profile), journal: journalPhase(h.profile, scanId), stops: h.stops },
    { messages: 1, backupMessages: 5, request: null, journal: 'completed', stops: 1 },
  );
});


test('a cold start holds a database cleanup whose restart was refused until the old Host is proven gone, then hands it to the new Host to run exactly once, and retires the record only after that Host has exited', { timeout: 120_000 }, async (context) => {
  const h = await setup(context);
  const children: ChildProcess[] = [];
  killChildrenAfter(context, children);
  const { scanId, registration } = await scheduleRefusedRestart(h);
  const nextGeneration = registration.target.ownerGeneration + 1;

  const unproven = await runColdStart(h, children, h.machine, nextGeneration);
  assert.equal(unproven.outcome.ok, true, unproven.outcome.message);
  assert.deepEqual(
    { events: unproven.events, bound: unproven.bindings.length, messages: unproven.outcome.messages, request: readDbSlimmingRequest(h.profile)?.id, journal: journalPhase(h.profile, scanId), ledger: ledgerHolds(h, scanId) },
    { events: ['held:pending'], bound: 0, messages: 5, request: scanId, journal: 'scheduled', ledger: true },
  );

  h.observation.receive({ sequence: 1, type: 'exited', member: 0 });
  h.observation.receive({ sequence: 2, type: 'sealed' });
  await publishObservedExit(h.store, registration.target, h.machine, registration.stamp, h.observation, {
    verifyEndpointRevoked: async () => true,
  });
  const recovered = await runColdStart(h, children, h.machine, nextGeneration);
  assert.equal(recovered.outcome.ok, true, recovered.outcome.message);
  assert.deepEqual(
    {
      events: recovered.events,
      bound: recovered.bindings.map(({ receipt }) => [receipt.target.receipt.receiptId, receipt.target.host.instanceId, receipt.target.ownerGeneration]),
      messages: recovered.outcome.messages,
      request: readDbSlimmingRequest(h.profile),
      journal: journalPhase(h.profile, scanId),
    },
    { events: ['recovered:observed'], bound: [[scanId, recovered.instanceId, nextGeneration]], messages: 1, request: null, journal: 'completed' },
  );

  const [handover] = recovered.bindings;
  assert.ok(handover);
  handover.observation.receive({ sequence: 1, type: 'exited', member: 0 });
  handover.observation.receive({ sequence: 2, type: 'sealed' });
  assert.equal(await handover.retirement, true);
  const settled = await runColdStart(h, children, h.machine, nextGeneration + 1);
  assert.equal(settled.outcome.ok, true, settled.outcome.message);
  assert.deepEqual(
    { events: settled.events, bound: settled.bindings.length, messages: settled.outcome.messages, journal: journalPhase(h.profile, scanId), ledger: ledgerHolds(h, scanId) },
    { events: ['retired:observed'], bound: 0, messages: 1, journal: 'completed', ledger: false },
  );
});

test('after a Host that scheduled a database cleanup dies unobserved, a cold start on the next boot proves it gone and runs the cleanup exactly once on the new Host', { timeout: 120_000 }, async (context) => {
  const h = await setup(context);
  const children: ChildProcess[] = [];
  killChildrenAfter(context, children);
  const { scanId, registration } = await scheduleRefusedRestart(h);
  const rebooted: MaintenanceMachine = {
    machineId: h.machine.machineId,
    bootId: 'db-exec-next-boot',
    bootStartedAtMs: registration.target.host.startedAtMs + 60_000,
  };
  const recovered = await runColdStart(h, children, rebooted, registration.target.ownerGeneration + 1);
  assert.equal(recovered.outcome.ok, true, recovered.outcome.message);
  assert.deepEqual(
    {
      events: recovered.events,
      bound: recovered.bindings.map(({ receipt }) => receipt.target.receipt.receiptId),
      messages: recovered.outcome.messages,
      request: readDbSlimmingRequest(h.profile),
      journal: journalPhase(h.profile, scanId),
    },
    { events: ['recovered:full-boot'], bound: [scanId], messages: 1, request: null, journal: 'completed' },
  );
});
