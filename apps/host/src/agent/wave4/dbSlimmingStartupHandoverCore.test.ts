import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { HOST_DB_SLIMMING_STARTUP_PROGRESS as cleanupRoute } from '@cindy/maker-shared/host-channel-contract';
import { beginDbSlimmingStartupProgress } from '../../../../desktop/src/main/localDb/dbSlimmingStartupState.js';
import {
  cancelHostDbSlimmingStartup,
  observeHostDbSlimmingStartup,
  type DbSlimmingStartupFrame,
  type DbSlimmingStartupScope,
} from '../../../../desktop/src/main/localDb/hostDbSlimmingStartupCore.js';
import { createDbMaintenanceCommands } from '../../../../desktop/src/main/localDb/ipc/maintenance.js';
import {
  dbSlimmingRequestPath,
  readDbSlimmingRequest,
  readDbSlimmingResult,
  writeDbSlimmingRequest,
  writeDbSlimmingResult,
  type DbSlimmingRequestRecord,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { openOwnerDatabase, OwnerDatabaseError } from '../../../../desktop/src/main/localDb/startupCore.js';
import type { WorkspaceMaintenanceCheck } from '../../../../desktop/src/main/workspace-migration/service.js';
import type { BoundReceipt } from '../../maintenance-launch.js';
import type { MaintenanceGeneration } from '../../maintenance-exit-proof.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import { createMigrationProgress } from '../../assembly/migration-progress.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { turnChangeSetSessionDirectory } from '../../../../desktop/src/main/turn-change-set/storagePaths.js';
import {
  createHostDbSlimmingStartupController,
  HostDbSlimmingAuthorityError,
  runHostDbSlimmingInWorker,
} from './databaseSlimmingStartupCore.js';
import {
  advanceDbSlimmingReceipt,
  bindDbSlimmingReceiptTargets,
  createDbSlimmingReceipt,
  dbSlimmingRequestDigest,
  dbSlimmingTargetsDigest,
  readDatabaseFileIdentity,
  readDbSlimmingReceipt,
  type DbSlimmingReceiptRecord,
} from './dbSlimmingReceiptJournalCore.js';
import { createDbMaintenanceStartup } from './dbMaintenanceStartupCore.js';
import { createDbSlimmingStartupHandoverGate } from './dbSlimmingStartupHandoverCore.js';
import {
  DB_SLIMMING_MAINTENANCE_BOT_ID,
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  MANAGED_MAINTENANCE_TOKEN_PREFIX,
  resolveMaintenanceReceiptKind,
} from './maintenanceReceiptKindsCore.js';

const layout = hostRuntimeLayout();
const REGISTRAR = { pid: 4242, startedAtMs: 1_700_000_000_000, executablePath: '/synthetic/cindy-host' };
const dbKind = resolveMaintenanceReceiptKind(DEFAULT_MAINTENANCE_RECEIPT_KINDS, DB_SLIMMING_MAINTENANCE_BOT_ID)!;

async function seededProfile(t: ReturnType<typeof lifoCleanup>, ownerId: string, options: { oldActive?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-db-handover-')));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const oldTs = Date.now() - 45 * 24 * 60 * 60 * 1000;
  const recentTs = Date.now() - 60_000;
  const session = opened.db.prepare(`INSERT INTO sessions (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`);
  session.run('sess-old', 'Old', 'active', oldTs, oldTs);
  session.run('sess-recent', 'Recent', 'active', recentTs, recentTs);
  const message = opened.db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`,
  );
  for (let i = 0; i < 4; i += 1) message.run(`msg-old-${i}`, `cid-old-${i}`, 'sess-old', 'x'.repeat(16_384), oldTs + i);
  message.run('msg-recent', 'cid-recent', 'sess-recent', 'keep-me-intact', recentTs);
  if (options.oldActive) {
    session.run('sess-old-active', 'Old active', 'active', oldTs, oldTs);
    for (let i = 0; i < 2; i += 1) message.run(`msg-active-${i}`, `cid-active-${i}`, 'sess-old-active', 'y'.repeat(8_192), oldTs + i);
  }
  opened.db.prepare(`UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ?`).run(oldTs, 'sess-old');
  opened.db.pragma('wal_checkpoint(TRUNCATE)');
  const dbPath = opened.dbPath;
  opened.db.close();
  return { profile, ownerId, dbPath, beforeBytes: fs.statSync(dbPath).size };
}

function writeRequest(f: Awaited<ReturnType<typeof seededProfile>>, overrides: Partial<DbSlimmingRequestRecord> = {}) {
  const now = Date.now();
  const request: DbSlimmingRequestRecord = {
    version: 1,
    id: randomUUID(),
    ownerId: f.ownerId,
    createdAt: now,
    scannedAt: now,
    archivedBeforeMs: now - 30 * 24 * 60 * 60 * 1000,
    archiveAgeMonths: 1,
    includeActiveTasks: false,
    deletedTaskCount: 0,
    archivedTaskCount: 1,
    messageCount: 4,
    beforeBytes: f.beforeBytes,
    backupEnabled: false,
    phase: 'scheduled',
    ...overrides,
  };
  writeDbSlimmingRequest(f.profile, request);
  return request;
}

function schedule(f: Awaited<ReturnType<typeof seededProfile>>, overrides: Partial<DbSlimmingRequestRecord> = {}) {
  const request = writeRequest(f, overrides);
  const record = createDbSlimmingReceipt(f.profile, {
    id: request.id,
    ownerId: f.ownerId,
    botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
    pid: REGISTRAR.pid,
    processToken: `${MANAGED_MAINTENANCE_TOKEN_PREFIX}${randomUUID()}`,
    processIdentity: { startedAtMs: REGISTRAR.startedAtMs, executablePath: REGISTRAR.executablePath },
    requestDigest: dbSlimmingRequestDigest(request),
    databaseIdentity: readDatabaseFileIdentity(f.dbPath),
  });
  return { request, record };
}

function targetFor(ownerId: string, receiptId: string, botId = DB_SLIMMING_MAINTENANCE_BOT_ID): MaintenanceTarget {
  return {
    host: { ...REGISTRAR, instanceId: 'host-synthetic' },
    ownerGeneration: 1,
    receipt: { profileIdentity: 'profile-synthetic', ownerId, botId, receiptId, registrar: REGISTRAR },
  };
}

function successor(ownerId: string, record: DbSlimmingReceiptRecord, options: { bound?: boolean; botId?: string } = {}) {
  const writerChecks: string[] = [];
  const bound: BoundReceipt = {
    target: targetFor(ownerId, record.id, options.botId),
    stamp: { receipt: record.id } as unknown as MaintenanceGeneration,
  };
  return {
    writerChecks,
    resolveSuccessor: async (owner: string, receiptId: string) =>
      options.bound === false || owner !== ownerId || receiptId !== record.id ? undefined : bound,
    writerCheck: (resolve: (id: string) => BoundReceipt | undefined): WorkspaceMaintenanceCheck =>
      async (receipt) => {
        const live = resolve(receipt.id);
        if (!live) throw new Error('Missing writer handover');
        if (receipt.processToken !== record.processToken || receipt.pid !== live.target.receipt.registrar.pid) {
          throw new Error('Writer handover registrar mismatch');
        }
        writerChecks.push(receipt.id);
      },
  };
}

async function openWith(
  f: Awaited<ReturnType<typeof seededProfile>>,
  gate: ReturnType<typeof createDbSlimmingStartupHandoverGate>,
) {
  const opened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    runStartupSlimming: gate,
  });
  const messages = (opened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
  opened.db.close();
  return messages;
}

function gateFor(
  f: Awaited<ReturnType<typeof seededProfile>>,
  record: DbSlimmingReceiptRecord,
  options: Parameters<typeof successor>[2] & {
    controller?: ReturnType<typeof createHostDbSlimmingStartupController>;
  } = {},
) {
  const handover = successor(f.ownerId, record, options);
  const controller = options.controller ?? createHostDbSlimmingStartupController({ generation: 1, ownerId: f.ownerId });
  let runs = 0;
  const gate = createDbSlimmingStartupHandoverGate({
    resolveSuccessor: handover.resolveSuccessor,
    writerCheck: handover.writerCheck,
    run: (args) => {
      runs += 1;
      return controller.runStartupSlimming(args) as ReturnType<Parameters<typeof createDbSlimmingStartupHandoverGate>[0]['run']>;
    },
  });
  return { gate, handover, runs: () => runs };
}

async function classify(profileDir: string, ownerId: string, receiptId: string, token?: string) {
  return dbKind.classifyOnDisk({ profileDir, target: targetFor(ownerId, receiptId), registrarToken: token });
}

function readResultThroughDesktopCommand(profileDir: string, ownerId: string) {
  const commands = createDbMaintenanceCommands({
    captureOwner: () => ({ ownerId, scopeKey: 'synthetic' }),
    getDbClientOwnerId: () => ownerId,
    getUserDataDir: () => profileDir,
  } as Parameters<typeof createDbMaintenanceCommands>[0]);
  return commands.getLastResult();
}

test('a verified successor completes once and the receipt stays completed after the desktop reads and clears the result', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-complete');
  const { request, record } = schedule(f);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), { state: 'pending' });
  const { gate, handover, runs } = gateFor(f, record);

  assert.equal(await openWith(f, gate), 1);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile)?.status, 'completed');
  const completed = { state: 'terminal', terminal: 'completed', backupRemaining: false };
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), completed);

  assert.equal(readResultThroughDesktopCommand(f.profile, 'another-owner'), null);
  assert.equal(readResultThroughDesktopCommand(f.profile, f.ownerId)?.status, 'completed');
  assert.equal(readDbSlimmingResult(f.profile), null);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), completed);

  assert.equal(await openWith(f, gate), 1);
  assert.deepEqual({ runs: runs(), writerChecks: handover.writerChecks.length }, { runs: 1, writerChecks: 1 });
  const journal = readDbSlimmingReceipt(f.profile, request.id);
  assert.equal(journal.state === 'present' && journal.record.phase, 'completed');
});

test('cancelling the startup job before replacement keeps the original database and records a cancelled receipt', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-cancel');
  const { request, record } = schedule(f);
  let cancelled: Promise<boolean> | undefined;
  const controller = createHostDbSlimmingStartupController({
    generation: 3,
    ownerId: f.ownerId,
    runMaintenance: (options) =>
      runHostDbSlimmingInWorker({
        ...options,
        onWorkerProgress: (progress) => {
          if (cancelled || !progress.cancellable) return;
          const port = controller.startupPort();
          cancelled = port.cancel(port.origin, () => {});
        },
      }),
  });
  const { gate } = gateFor(f, record, { controller });

  assert.equal(await openWith(f, gate), 5);
  assert.equal(await cancelled, true);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile), null);
  assert.equal(fs.existsSync(`${f.dbPath}.slimming-${request.id}.work`), false);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'terminal',
    terminal: 'cancelled',
    backupRemaining: false,
  });
});

test('a receipt that is not bound to this successor, has the wrong kind, a changed request or a finished journal never runs and keeps the database', async (context) => {
  const t = lifoCleanup(context);
  const cases: Array<{ label: string; setup: (f: Awaited<ReturnType<typeof seededProfile>>) => { record: DbSlimmingReceiptRecord; options?: Parameters<typeof gateFor>[2] } }> = [
    { label: 'unbound', setup: (f) => ({ record: schedule(f).record, options: { bound: false } }) },
    { label: 'wrong kind', setup: (f) => ({ record: schedule(f).record, options: { botId: 'bot-a' } }) },
    {
      label: 'request replaced',
      setup: (f) => {
        const { request, record } = schedule(f);
        writeDbSlimmingRequest(f.profile, { ...request, includeActiveTasks: true });
        return { record };
      },
    },
    {
      label: 'finished journal',
      setup: (f) => {
        const { record } = schedule(f);
        advanceDbSlimmingReceipt(f.profile, record, 'completed');
        return { record };
      },
    },
    {
      label: 'database replaced',
      setup: (f) => {
        const { record } = schedule(f);
        const bytes = fs.readFileSync(f.dbPath);
        fs.rmSync(f.dbPath);
        fs.writeFileSync(f.dbPath, bytes);
        return { record };
      },
    },
  ];
  for (const scenario of cases) {
    const f = await seededProfile(t, `owner-${scenario.label.replace(/ /g, '-')}`);
    const { record, options } = scenario.setup(f);
    const { gate, runs } = gateFor(f, record, options);
    assert.equal(await openWith(f, gate), 5, scenario.label);
    assert.equal(runs(), 0, scenario.label);
    assert.equal(readDbSlimmingRequest(f.profile)?.id, record.id, scenario.label);
    const journal = readDbSlimmingReceipt(f.profile, record.id);
    const expectedPhase = scenario.label === 'finished journal' ? 'completed' : 'scheduled';
    assert.equal(journal.state === 'present' && journal.record.phase, expectedPhase, scenario.label);
  }
});

test('an outcome without a final journal entry stays unverified, and a later start settles it only from matching evidence', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-missing');
  const { request, record } = schedule(f);
  const crashedAfterRun = createDbSlimmingStartupHandoverGate({
    ...successor(f.ownerId, record),
    run: async (args) => {
      const outcome = await createHostDbSlimmingStartupController({ generation: 4, ownerId: f.ownerId }).runStartupSlimming(args);
      throw Object.assign(new Error('synthetic crash after slimming'), { outcome });
    },
  });
  await assert.rejects(openWith(f, crashedAfterRun), /synthetic crash after slimming|DB_INIT_FAILED|MIGRATE_FAILED/);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  const result = readDbSlimmingResult(f.profile);
  assert.equal(result?.id, request.id);
  writeDbSlimmingResult(f.profile, { ...result!, id: randomUUID() });
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'unknown',
    reason: 'DB slimming receipt outcome unrecorded',
  });
  const { gate } = gateFor(f, record);
  assert.equal(await openWith(f, gate), 1);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'unknown',
    reason: 'DB slimming receipt outcome unrecorded',
  });
  writeDbSlimmingResult(f.profile, result!);
  assert.equal(await openWith(f, gate), 1);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'terminal',
    terminal: 'completed',
    backupRemaining: false,
  });
});

test('a recorded cancel intent survives a crash: the next start discards the request, keeps the database and records cancelled', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-intent');
  const { request, record } = schedule(f);
  const running = createDbSlimmingStartupHandoverGate({
    ...successor(f.ownerId, record),
    run: async (args) => {
      args.beforeDiscardCancelled(request);
      throw new Error('synthetic crash after cancel intent');
    },
  });
  await assert.rejects(openWith(f, running));
  const intent = readDbSlimmingReceipt(f.profile, request.id);
  assert.equal(intent.state === 'present' && intent.record.phase, 'cancel-requested');
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), { state: 'pending' });

  const { gate, runs } = gateFor(f, record);
  assert.equal(await openWith(f, gate), 5);
  assert.equal(runs(), 0);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'terminal',
    terminal: 'cancelled',
    backupRemaining: false,
  });
});

test('the original window can cancel the startup job before the database is ready only for the same owner generation', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-pre-ready');
  const { request, record } = schedule(f);
  const handover = successor(f.ownerId, record);
  const live = { dataOwnerId: f.ownerId, ownerGeneration: 7 };
  const outcomes: Array<string | boolean> = [];
  let cancelling: Promise<void> | undefined;
  const startup = createDbMaintenanceStartup({
    handover: () => handover,
    readOwnerStamp: () => live,
    runMaintenance: (options) =>
      runHostDbSlimmingInWorker({
        ...options,
        onWorkerProgress: (progress) => {
          if (cancelling || !progress.cancellable) return;
          const signal = new AbortController().signal;
          cancelling = (async () => {
            const stale = await startup.cancelBeforeReady({ ...live, ownerGeneration: 6 }, signal, () => {})
              .then(() => 'accepted', (error: { code?: string }) => error.code ?? 'error');
            outcomes.push(stale);
            outcomes.push((await startup.cancelBeforeReady(live, signal, () => {})).cancelled);
          })();
        },
      }),
  });
  t.after(() => startup.dispose());
  const opened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    ...startup.openDatabasePorts(f.ownerId),
  });
  const messages = (opened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
  opened.db.close();
  await cancelling;

  assert.deepEqual({ messages, outcomes }, { messages: 5, outcomes: ['PRECONDITION_FAILED', true] });
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'terminal',
    terminal: 'cancelled',
    backupRemaining: false,
  });
  assert.equal(startup.current(f.ownerId)?.jobId, null);
  const idle = await startup.cancelBeforeReady(live, new AbortController().signal, () => {}).catch((error: { code?: string }) => error.code);
  assert.deepEqual(idle, { cancelled: false });
});

function supervisedAndUnsupervised(t: ReturnType<typeof lifoCleanup>, ownerId: string) {
  const live = { dataOwnerId: ownerId, ownerGeneration: 1 };
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const log = { warn: (message: string, meta?: Record<string, unknown>) => warnings.push({ message, meta }) };
  const supervised = createDbMaintenanceStartup({
    handover: () => ({
      resolveSuccessor: async () => undefined,
      writerCheck: () => async () => {
        throw new Error('Missing writer handover');
      },
    }),
    readOwnerStamp: () => live,
    log,
  });
  const unsupervised = createDbMaintenanceStartup({ handover: () => null, readOwnerStamp: () => live, log });
  t.after(() => {
    supervised.dispose();
    unsupervised.dispose();
  });
  return { supervised, unsupervised, warnings };
}

async function readerStart(
  f: Awaited<ReturnType<typeof seededProfile>>,
  startup: ReturnType<typeof createDbMaintenanceStartup>,
) {
  return startup.openDatabasePorts(f.ownerId).runStartupSlimming!({
    userDataDir: f.profile,
    dbFilePath: f.dbPath,
    ownerId: f.ownerId,
    leaseKind: 'reader',
  });
}

test('a request whose schedule failed before writing a receipt is dropped by the supervised writer and nothing else', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-unclaimed');
  const { supervised, unsupervised, warnings } = supervisedAndUnsupervised(t, f.ownerId);
  const committed = writeRequest(f, { phase: 'committed' });

  await assert.rejects(
    openWith(f, supervised.openDatabasePorts(f.ownerId).runStartupSlimming!),
    /DB_SLIMMING_HANDOVER_UNVERIFIED/,
  );
  assert.deepEqual(readDbSlimmingRequest(f.profile), committed);

  const request = writeRequest(f);
  assert.equal(await openWith(f, unsupervised.openDatabasePorts(f.ownerId).runStartupSlimming!), 5);
  assert.deepEqual(readDbSlimmingRequest(f.profile), request);
  assert.deepEqual(await readerStart(f, supervised), { handled: false, originalDatabaseReady: true });
  assert.deepEqual(readDbSlimmingRequest(f.profile), request);

  assert.deepEqual(warnings, []);

  assert.equal(await openWith(f, supervised.openDatabasePorts(f.ownerId).runStartupSlimming!), 5);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile), null);
  assert.equal(readDbSlimmingReceipt(f.profile, request.id).state, 'absent');
  assert.deepEqual(warnings, [
    {
      message: 'supervised database cleanup start discarded a request that was never registered',
      meta: { requestId: request.id, cleared: true },
    },
  ]);
});

test('an unreadable request marker is discarded by the supervised writer instead of blocking every later schedule', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-invalid-marker');
  const { supervised, unsupervised, warnings } = supervisedAndUnsupervised(t, f.ownerId);
  const marker = dbSlimmingRequestPath(f.profile);
  fs.writeFileSync(marker, '{"version":1,');

  assert.equal(await openWith(f, unsupervised.openDatabasePorts(f.ownerId).runStartupSlimming!), 5);
  assert.deepEqual(await readerStart(f, supervised), { handled: false, originalDatabaseReady: true });
  assert.equal(fs.existsSync(marker), true);
  assert.deepEqual(warnings, []);

  assert.equal(await openWith(f, supervised.openDatabasePorts(f.ownerId).runStartupSlimming!), 5);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile), null);
  assert.deepEqual(warnings, [
    { message: 'supervised database cleanup start discarded an unreadable request marker', meta: { cleared: true } },
  ]);
});

type GateRun = Parameters<typeof createDbSlimmingStartupHandoverGate>[0]['run'];

function gateWithCommitStep(
  f: Awaited<ReturnType<typeof seededProfile>>,
  record: DbSlimmingReceiptRecord,
  beforeCommit: (args: Parameters<GateRun>[0], durable: DbSlimmingRequestRecord) => void,
) {
  const controller = createHostDbSlimmingStartupController({ generation: 7, ownerId: f.ownerId });
  return createDbSlimmingStartupHandoverGate({
    ...successor(f.ownerId, record),
    run: (args) =>
      controller.runStartupSlimming({ ...args, beforeCommit: (durable) => beforeCommit(args, durable) }) as ReturnType<GateRun>,
  });
}

function changeSet(f: Awaited<ReturnType<typeof seededProfile>>, sessionId: string) {
  const dir = turnChangeSetSessionDirectory(f.profile, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'turn.json'), '{}');
  return dir;
}

async function plainMessageCount(f: Awaited<ReturnType<typeof seededProfile>>) {
  const opened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const messages = (opened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
  opened.db.close();
  return messages;
}

const OLD_ACTIVE_TARGETS = {
  activeTaskCount: 1,
  activeTaskIds: ['sess-old-active'],
  deletedTaskCount: 0,
  archivedTaskCount: 1,
  messageCount: 6,
} as const;

test('a Host that stops after the worker checkpoints its cleanup targets finishes that cleanup on the next start, exactly once', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-checkpoint', { oldActive: true });
  const { request, record } = schedule(f, { includeActiveTasks: true, activeTaskCount: 1, messageCount: 6 });
  const activeChanges = changeSet(f, 'sess-old-active');
  const recentChanges = changeSet(f, 'sess-recent');

  const stopped = gateWithCommitStep(f, record, () => {
    throw new HostDbSlimmingAuthorityError('Host stopped at the cleanup checkpoint');
  });
  await assert.rejects(openWith(f, stopped));
  const checkpointed = readDbSlimmingRequest(f.profile);
  assert.equal(checkpointed?.phase, 'scheduled');
  assert.deepEqual(checkpointed?.activeTaskIds, ['sess-old-active']);
  assert.equal(request.activeTaskIds, undefined);
  const interrupted = readDbSlimmingReceipt(f.profile, request.id);
  assert.ok(interrupted.state === 'present');
  assert.deepEqual({ phase: interrupted.record.phase, targets: interrupted.record.targetsDigest }, { phase: 'running', targets: undefined });
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), { state: 'pending' });
  assert.equal(fs.existsSync(activeChanges), true);

  const { gate, runs } = gateFor(f, record);
  assert.equal(await openWith(f, gate), 1);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile)?.status, 'completed');
  assert.deepEqual({ active: fs.existsSync(activeChanges), recent: fs.existsSync(recentChanges) }, { active: false, recent: true });
  const finished = readDbSlimmingReceipt(f.profile, request.id);
  assert.ok(finished.state === 'present');
  assert.equal(finished.record.phase, 'completed');
  assert.match(finished.record.targetsDigest ?? '', /^[0-9a-f]{64}$/);

  changeSet(f, 'sess-old-active');
  assert.equal(await openWith(f, gate), 1);
  assert.equal(runs(), 1);
  assert.equal(fs.existsSync(activeChanges), true);
});

test('after the cleanup targets are bound, a changed target list, changed counts, a changed schedule or another owner is refused before anything runs', async (context) => {
  const t = lifoCleanup(context);
  const bindAt = async (label: string) => {
    const f = await seededProfile(t, `owner-bound-${label.replace(/ /g, '-')}`, { oldActive: true });
    const { request, record } = schedule(f, { includeActiveTasks: true });
    const running = advanceDbSlimmingReceipt(f.profile, record, 'running');
    const checkpointed: DbSlimmingRequestRecord = { ...request, ...OLD_ACTIVE_TARGETS, activeTaskIds: [...OLD_ACTIVE_TARGETS.activeTaskIds] };
    writeDbSlimmingRequest(f.profile, checkpointed);
    const bound = bindDbSlimmingReceiptTargets(f.profile, running, checkpointed);
    const installed: DbSlimmingRequestRecord = { ...checkpointed, phase: 'replacement-installed' };
    return { f, record, bound, installed, changes: { active: changeSet(f, 'sess-old-active'), recent: changeSet(f, 'sess-recent') } };
  };

  const control = await bindAt('control');
  writeDbSlimmingRequest(control.f.profile, control.installed);
  const controlGate = gateFor(control.f, control.record);
  assert.equal(await openWith(control.f, controlGate.gate), 7);
  assert.equal(controlGate.runs(), 1);
  assert.equal(readDbSlimmingResult(control.f.profile)?.status, 'completed');
  assert.deepEqual({ active: fs.existsSync(control.changes.active), recent: fs.existsSync(control.changes.recent) }, { active: false, recent: true });

  const refusals: Array<{ label: string; marker: (installed: DbSlimmingRequestRecord) => DbSlimmingRequestRecord; refusedAs: 'unverified' | 'skipped' }> = [
    {
      label: 'target list grew',
      marker: (installed) => ({ ...installed, activeTaskCount: 2, activeTaskIds: ['sess-old-active', 'sess-recent'] }),
      refusedAs: 'unverified',
    },
    { label: 'counts rewritten', marker: (installed) => ({ ...installed, messageCount: 0 }), refusedAs: 'unverified' },
    { label: 'schedule rewritten', marker: (installed) => ({ ...installed, phase: 'scheduled', archivedBeforeMs: Date.now() }), refusedAs: 'skipped' },
    { label: 'request moved to another owner', marker: (installed) => ({ ...installed, ownerId: 'owner-intruder' }), refusedAs: 'skipped' },
  ];
  for (const scenario of refusals) {
    const { f, record, bound, installed, changes } = await bindAt(scenario.label);
    const marker = scenario.marker(installed);
    writeDbSlimmingRequest(f.profile, marker);
    const { gate, runs } = gateFor(f, record);
    if (scenario.refusedAs === 'unverified') await assert.rejects(openWith(f, gate), /DB_SLIMMING_HANDOVER_UNVERIFIED|DB_INIT_FAILED/, scenario.label);
    else assert.equal(await openWith(f, gate), 7, scenario.label);
    assert.equal(runs(), 0, scenario.label);
    assert.deepEqual(readDbSlimmingRequest(f.profile), marker, scenario.label);
    assert.deepEqual(readDbSlimmingReceipt(f.profile, record.id), { state: 'present', record: bound }, scenario.label);
    assert.deepEqual({ active: fs.existsSync(changes.active), recent: fs.existsSync(changes.recent) }, { active: true, recent: true }, scenario.label);
    assert.equal((await classify(f.profile, f.ownerId, record.id, record.processToken)).state, 'unknown', scenario.label);
    assert.equal(await plainMessageCount(f), 7, scenario.label);
  }

  const foreign = await seededProfile(t, 'owner-foreign-receipt', { oldActive: true });
  const request = writeRequest(foreign, { includeActiveTasks: true, ...OLD_ACTIVE_TARGETS, activeTaskIds: ['sess-old-active'], phase: 'replacement-installed' });
  const foreignRecord = createDbSlimmingReceipt(foreign.profile, {
    id: request.id,
    ownerId: 'owner-intruder',
    botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
    pid: REGISTRAR.pid,
    processToken: `${MANAGED_MAINTENANCE_TOKEN_PREFIX}${randomUUID()}`,
    processIdentity: { startedAtMs: REGISTRAR.startedAtMs, executablePath: REGISTRAR.executablePath },
    requestDigest: dbSlimmingRequestDigest({ ...request, ownerId: 'owner-intruder' }),
    targetsDigest: dbSlimmingTargetsDigest(request),
    databaseIdentity: readDatabaseFileIdentity(foreign.dbPath),
  });
  const foreignActive = changeSet(foreign, 'sess-old-active');
  const foreignGate = gateFor(foreign, foreignRecord);
  await assert.rejects(openWith(foreign, foreignGate.gate), /DB_SLIMMING_HANDOVER_UNVERIFIED|DB_INIT_FAILED/);
  assert.equal(foreignGate.runs(), 0);
  assert.equal(fs.existsSync(foreignActive), true);
  assert.equal(await plainMessageCount(foreign), 7);
});

test('a target list that contradicts the schedule when the worker asks to commit is refused and the original database stays', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-forged-targets', { oldActive: true });
  const { request, record } = schedule(f);
  const recentChanges = changeSet(f, 'sess-recent');
  const forging = gateWithCommitStep(f, record, (args, durable) => {
    const forged: DbSlimmingRequestRecord = { ...durable, activeTaskCount: 1, activeTaskIds: ['sess-recent'] };
    writeDbSlimmingRequest(f.profile, forged);
    args.beforeCommit(forged);
  });
  await openWith(f, forging).catch(() => undefined);
  const journal = readDbSlimmingReceipt(f.profile, request.id);
  assert.ok(journal.state === 'present');
  assert.notEqual(journal.record.phase, 'completed');
  assert.equal(journal.record.targetsDigest, undefined);
  assert.notEqual(readDbSlimmingResult(f.profile)?.status, 'completed');
  assert.equal(fs.existsSync(recentChanges), true);
  assert.equal(await plainMessageCount(f), 7);
});

const CLEANUP_HOST = { token: 'cleanup-token', instanceId: 'host-cleanup' } as const;

async function preReadyHost(t: ReturnType<typeof lifoCleanup>, isOwnerReady: () => boolean) {
  const projection = createMigrationProgress();
  let settled = false;
  const server = createHostServer({
    service: {},
    token: CLEANUP_HOST.token,
    instanceId: CLEANUP_HOST.instanceId,
    migrationProgress: projection,
    isStartupSettled: () => settled,
    isOwnerReady,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    projection.finish();
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    projection,
    baseUrl,
    config: { baseUrl, ...CLEANUP_HOST },
    settle: () => {
      settled = true;
    },
  };
}

const trustedHeaders: Record<string, string> = {
  authorization: `Bearer ${CLEANUP_HOST.token}`,
  'x-cindy-host-instance': CLEANUP_HOST.instanceId,
};

async function ownerIpcStatus(baseUrl: string, channel: string) {
  const response = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { ...trustedHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ args: [] }),
  });
  await response.arrayBuffer();
  return response.status;
}

async function bindCleanupChannel(baseUrl: string, headers: Record<string, string>) {
  const challenge = randomUUID();
  const response = await fetch(baseUrl + cleanupRoute.bind, {
    method: 'POST',
    headers: { ...headers, [cleanupRoute.challenge]: challenge },
  });
  const body = response.status === 200 ? (await response.json()) as { handle: string } : (await response.arrayBuffer(), null);
  return { status: response.status, handle: body?.handle ?? 'missing', challenge };
}

async function postCleanupCancel(
  baseUrl: string,
  headers: Record<string, string>,
  binding: { handle: string; challenge: string },
  body: unknown,
) {
  const response = await fetch(baseUrl + cleanupRoute.cancel, {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      [cleanupRoute.challenge]: binding.challenge,
      [cleanupRoute.header]: binding.handle,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as unknown : null };
}

function heldRequest(ownerId: string): DbSlimmingRequestRecord {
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
    deletedTaskCount: 0,
    archivedTaskCount: 1,
    messageCount: 4,
    beforeBytes: 1_000_000,
    backupEnabled: false,
    phase: 'scheduled',
  };
}

test('while the owner is not ready, the original window cancels the running startup cleanup through the pre-ready channel and the original database opens', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-pre-ready-wire');
  const { request, record } = schedule(f);
  const handover = successor(f.ownerId, record);
  const live = { dataOwnerId: f.ownerId, ownerGeneration: 3 };
  let ready = false;
  const host = await preReadyHost(t, () => ready);
  const matches = (scope: DbSlimmingStartupScope, instanceId: string) =>
    scope.owner === f.ownerId && scope.realm === 'global' && scope.generation === 3 && instanceId === CLEANUP_HOST.instanceId;
  const commitHold = Promise.withResolvers<void>();
  t.after(() => commitHold.resolve());
  const startup = createDbMaintenanceStartup({
    handover: () => handover,
    readOwnerStamp: () => live,
    runMaintenance: (options) =>
      runHostDbSlimmingInWorker({
        ...options,
        onCommitReady: async () => {
          await commitHold.promise;
          await options.onCommitReady?.();
        },
      }),
  });
  t.after(() => startup.dispose());

  let databaseOpened = false;
  const frames: DbSlimmingStartupFrame[] = [];
  let cancelling: Promise<{ gated: number[]; outcome: string; jobId: string; openedAtCancel: boolean; readyAtCancel: boolean }> | undefined;
  const observerAbort = new AbortController();
  t.after(() => observerAbort.abort());
  const observing = observeHostDbSlimmingStartup(host.config, observerAbort.signal, matches, (frame) => {
    frames.push(frame);
    const shown = frame.progress;
    if (cancelling || !shown?.cancellable) return;
    cancelling = (async () => {
      const gated = [
        await ownerIpcStatus(host.baseUrl, 'local-db:maintenance:cancel-startup'),
        await ownerIpcStatus(host.baseUrl, 'local-db:maintenance:startup-progress'),
      ];
      const outcome = await cancelHostDbSlimmingStartup(host.config, AbortSignal.timeout(10_000), matches, shown.requestId);
      return { gated, outcome, jobId: shown.requestId, openedAtCancel: databaseOpened, readyAtCancel: ready };
    })().finally(() => commitHold.resolve());
  });
  void observing.catch(() => undefined).finally(() => commitHold.resolve());

  const opened = await host.projection.open(
    { owner: f.ownerId, realm: 'global', generation: 3, userDataDir: f.profile },
    () => true,
    async () => {
      const db = await openOwnerDatabase({
        userDataDir: f.profile,
        ownerId: f.ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: layout.sqliteVecPath,
        ...startup.openDatabasePorts(f.ownerId),
      });
      databaseOpened = true;
      return db;
    },
  );
  const messages = (opened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
  opened.db.close();
  ready = true;
  host.settle();
  host.projection.finish();
  await observing;

  assert.deepEqual(await cancelling, {
    gated: [409, 409],
    outcome: 'cancelled',
    jobId: request.id,
    openedAtCancel: false,
    readyAtCancel: false,
  });
  assert.equal(messages, 5);
  assert.equal(readDbSlimmingRequest(f.profile), null);
  assert.equal(readDbSlimmingResult(f.profile), null);
  assert.deepEqual(await classify(f.profile, f.ownerId, request.id, record.processToken), {
    state: 'terminal',
    terminal: 'cancelled',
    backupRemaining: false,
  });
  assert.equal(startup.current(f.ownerId)?.jobId, null);
  assert.ok(frames.some((frame) => frame.progress?.requestId === request.id && frame.progress.phase === 'cancelling' && !frame.progress.cancellable));
  assert.equal(frames.at(-1)?.done, true);
  assert.equal(host.projection.dbSlimmingBindingCount, 0);
  assert.equal(await cancelHostDbSlimmingStartup(host.config, AbortSignal.timeout(5_000), () => true, request.id), 'not-running');
});

test('the pre-ready cleanup cancel refuses unauthenticated callers, another owner, a different job and an idle startup without touching the running job', async (context) => {
  const t = lifoCleanup(context);
  const host = await preReadyHost(t, () => false);
  const stopped = Promise.withResolvers<void>();
  t.after(() => stopped.resolve());
  const opening = host.projection.open({ owner: 'owner-a', realm: 'global', generation: 4 }, () => true, () => stopped.promise);
  const bound = await bindCleanupChannel(host.baseUrl, trustedHeaders);
  assert.equal(bound.status, 200);
  const cancel = (body: unknown, headers = trustedHeaders, binding = bound) =>
    postCleanupCancel(host.baseUrl, headers, binding, body).then((reply) => reply.status);

  const idle = await cancel({ jobId: randomUUID(), owner: 'owner-a', generation: 4 });

  const foreignRequest = heldRequest('owner-b');
  const foreign = beginDbSlimmingStartupProgress(foreignRequest, Date.now, true);
  const otherOwnersJob = await cancel({ jobId: foreignRequest.id, owner: 'owner-a', generation: 4 });
  const foreignUntouched = !foreign.signal.aborted;
  foreign.finish();

  const committingRequest = heldRequest('owner-a');
  const committing = beginDbSlimmingStartupProgress(committingRequest, Date.now, true, () => false);
  const pastCommit = await postCleanupCancel(host.baseUrl, trustedHeaders, bound, { jobId: committingRequest.id, owner: 'owner-a', generation: 4 });
  const commitUntouched = !committing.signal.aborted;
  committing.finish();

  const ownRequest = heldRequest('owner-a');
  const job = beginDbSlimmingStartupProgress(ownRequest, Date.now, true);
  t.after(() => job.finish());
  const ownBody = { jobId: ownRequest.id, owner: 'owner-a', generation: 4 };
  const refused = {
    unauthenticatedBind: (await bindCleanupChannel(host.baseUrl, { 'x-cindy-host-instance': CLEANUP_HOST.instanceId })).status,
    unauthenticated: await cancel(ownBody, { 'x-cindy-host-instance': CLEANUP_HOST.instanceId }),
    wrongToken: await cancel(ownBody, { ...trustedHeaders, authorization: 'Bearer other-token' }),
    wrongInstance: await cancel(ownBody, { ...trustedHeaders, 'x-cindy-host-instance': 'host-other' }),
    wrongChallenge: await cancel(ownBody, trustedHeaders, { ...bound, challenge: randomUUID() }),
    unboundHandle: await cancel(ownBody, trustedHeaders, { ...bound, handle: randomUUID() }),
    otherOwnerBody: await cancel({ ...ownBody, owner: 'owner-b' }),
    otherGeneration: await cancel({ ...ownBody, generation: 5 }),
    extraField: await cancel({ ...ownBody, realm: 'global' }),
    differentJob: await cancel({ ...ownBody, jobId: randomUUID() }),
    ownerIpc: await ownerIpcStatus(host.baseUrl, 'local-db:maintenance:cancel-startup'),
  };
  const untouched = !job.signal.aborted;
  const accepted = await postCleanupCancel(host.baseUrl, trustedHeaders, bound, ownBody);
  const again = await postCleanupCancel(host.baseUrl, trustedHeaders, bound, ownBody);
  stopped.resolve();
  await opening;

  assert.deepEqual(
    { idle, otherOwnersJob, foreignUntouched, pastCommit, commitUntouched, refused, untouched },
    {
      idle: 409,
      otherOwnersJob: 409,
      foreignUntouched: true,
      pastCommit: { status: 200, body: { cancelled: false } },
      commitUntouched: true,
      refused: {
        unauthenticatedBind: 403,
        unauthenticated: 403,
        wrongToken: 403,
        wrongInstance: 403,
        wrongChallenge: 403,
        unboundHandle: 403,
        otherOwnerBody: 403,
        otherGeneration: 403,
        extraField: 403,
        differentJob: 409,
        ownerIpc: 409,
      },
      untouched: true,
    },
  );
  assert.deepEqual(accepted, { status: 200, body: { cancelled: true } });
  assert.deepEqual(again, { status: 200, body: { cancelled: false } });
  assert.equal(job.signal.aborted, true);
});

test('an interrupted cleanup without a receipt refuses startup instead of creating an empty database at the original path', async (context) => {
  const t = lifoCleanup(context);
  const f = await seededProfile(t, 'owner-absent-receipt-recovery');
  const { supervised, unsupervised, warnings } = supervisedAndUnsupervised(t, f.ownerId);

  const swapPrepared = writeRequest(f, { phase: 'swap-prepared', backupEnabled: false });
  const rollbackPath = `${f.dbPath}.slimming-${swapPrepared.id}.rollback`;
  fs.renameSync(f.dbPath, rollbackPath);

  await assert.rejects(
    openWith(f, supervised.openDatabasePorts(f.ownerId).runStartupSlimming!),
    (error: unknown) =>
      error instanceof OwnerDatabaseError &&
      error.code === 'MIGRATE_FAILED' &&
      /DB_SLIMMING_HANDOVER_UNVERIFIED/.test(error.message),
  );
  await assert.rejects(
    openWith(f, unsupervised.openDatabasePorts(f.ownerId).runStartupSlimming!),
    (error: unknown) =>
      error instanceof OwnerDatabaseError &&
      error.code === 'MIGRATE_FAILED' &&
      /DB_SLIMMING_HANDOVER_UNVERIFIED/.test(error.message),
  );
  await assert.rejects(readerStart(f, supervised), /DB_SLIMMING_RECOVERY_REQUIRES_WRITER_LEASE/);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.equal(fs.existsSync(rollbackPath), true);
  assert.deepEqual(readDbSlimmingRequest(f.profile), swapPrepared);
  assert.deepEqual(warnings, []);

  const scheduledWithRollback = writeRequest(f, { phase: 'scheduled', backupEnabled: false });
  const scheduledRollbackPath = `${f.dbPath}.slimming-${scheduledWithRollback.id}.rollback`;
  fs.renameSync(rollbackPath, scheduledRollbackPath);

  await assert.rejects(
    openWith(f, supervised.openDatabasePorts(f.ownerId).runStartupSlimming!),
    /DB_SLIMMING_HANDOVER_UNVERIFIED/,
  );
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.equal(fs.existsSync(scheduledRollbackPath), true);
  assert.deepEqual(readDbSlimmingRequest(f.profile), scheduledWithRollback);
  assert.deepEqual(warnings, []);

  fs.renameSync(scheduledRollbackPath, f.dbPath);
  for (const overrides of [
    { phase: 'replacement-installed' as const },
    { phase: 'rollback-completed' as const, rollbackFailureReason: 'replacement-failed' as const },
  ]) {
    const marker = writeRequest(f, { ...overrides, backupEnabled: false });
    await assert.rejects(
      openWith(f, supervised.openDatabasePorts(f.ownerId).runStartupSlimming!),
      /DB_SLIMMING_HANDOVER_UNVERIFIED/,
    );
    await assert.rejects(readerStart(f, supervised), /DB_SLIMMING_RECOVERY_REQUIRES_WRITER_LEASE/);
    assert.deepEqual(readDbSlimmingRequest(f.profile), marker);
  }
});
