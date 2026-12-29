import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import {
  clearDbSlimmingRequest,
  dbSlimmingRequestPath,
  dbSlimmingResultPath,
  writeDbSlimmingRequest,
  writeDbSlimmingResult,
  type DbSlimmingRequestRecord,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import {
  advanceDbSlimmingReceipt,
  bindDbSlimmingReceiptTargets,
  createDbSlimmingReceipt,
  dbSlimmingRequestDigest,
  type DbSlimmingReceiptRecord,
} from './dbSlimmingReceiptJournalCore.js';
import {
  DB_SLIMMING_MAINTENANCE_BOT_ID,
  DEFAULT_MAINTENANCE_RECEIPT_KINDS,
  MANAGED_MAINTENANCE_TOKEN_PREFIX,
  createMaintenanceLeftoverLookup,
  dbSlimmingMaintenanceReceiptKind,
  resolveBoundReceiptKind,
  resolveMaintenanceReceiptKind,
  workspaceJournalFileName,
  workspaceMaintenanceReceiptKind,
  type MaintenanceReceiptKind,
} from './maintenanceReceiptKindsCore.js';

const OWNER = 'owner-a';
const REGISTRAR = { pid: 4242, startedAtMs: 1_700_000_000_000, executablePath: '/synthetic/cindy' };
const TOKEN = `${MANAGED_MAINTENANCE_TOKEN_PREFIX}synthetic`;
const BOTH_ORDERS: ReadonlyArray<readonly MaintenanceReceiptKind[]> = [
  [workspaceMaintenanceReceiptKind, dbSlimmingMaintenanceReceiptKind],
  [dbSlimmingMaintenanceReceiptKind, workspaceMaintenanceReceiptKind],
];

function tempProfile(t: TestContext): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-receipt-kinds-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function targetFor(botId: string, receiptId: string): MaintenanceTarget {
  return {
    host: { ...REGISTRAR, instanceId: 'host-synthetic' },
    ownerGeneration: 1,
    receipt: { profileIdentity: 'profile-synthetic', ownerId: OWNER, botId, receiptId, registrar: REGISTRAR },
  };
}

function writeWorkspaceJournal(profileDir: string, botId: string, receiptId: string, phase = 'pending'): void {
  const dir = path.join(ownerScopedPath(profileDir, OWNER), 'workspace-migrations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, workspaceJournalFileName(botId)),
    JSON.stringify({
      version: 1,
      id: receiptId,
      botId,
      pid: REGISTRAR.pid,
      processToken: TOKEN,
      processIdentity: { startedAtMs: REGISTRAR.startedAtMs, executablePath: REGISTRAR.executablePath },
      phase,
    }),
  );
}

function dbRequest(receiptId: string, phase: DbSlimmingRequestRecord['phase'] = 'scheduled'): DbSlimmingRequestRecord {
  return {
    version: 1,
    id: receiptId,
    ownerId: OWNER,
    createdAt: 2_000,
    scannedAt: 2_000,
    archivedBeforeMs: 1_000,
    archiveAgeMonths: 3,
    deletedTaskCount: 0,
    archivedTaskCount: 0,
    messageCount: 0,
    beforeBytes: 8,
    backupEnabled: false,
    phase,
  };
}

function journalFor(profileDir: string, request: DbSlimmingRequestRecord, processToken = TOKEN): DbSlimmingReceiptRecord {
  return createDbSlimmingReceipt(profileDir, {
    id: request.id,
    ownerId: OWNER,
    botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
    pid: REGISTRAR.pid,
    processToken,
    processIdentity: { startedAtMs: REGISTRAR.startedAtMs, executablePath: REGISTRAR.executablePath },
    requestDigest: dbSlimmingRequestDigest(request),
    databaseIdentity: 'synthetic-database',
  });
}

function scheduleDb(profileDir: string, receiptId: string, phase?: DbSlimmingRequestRecord['phase']) {
  const request = dbRequest(receiptId, phase);
  writeDbSlimmingRequest(profileDir, request);
  return { request, record: journalFor(profileDir, request) };
}

function resolveIn(kinds: readonly MaintenanceReceiptKind[], botId: string): MaintenanceReceiptKind {
  const kind = resolveMaintenanceReceiptKind(kinds, botId);
  assert.ok(kind, `no receipt kind resolved for ${botId}`);
  return kind;
}

async function observe(kind: MaintenanceReceiptKind, profileDir: string, botId: string, receiptId: string) {
  const target = targetFor(botId, receiptId);
  return {
    kind: kind.kind,
    pending: await kind.isPendingLive({ profileDir, target }),
    disk: await kind.classifyOnDisk({ profileDir, target, registrarToken: TOKEN }),
    absent: kind.isAbsentSync({ profileDir, ownerId: OWNER, receiptId, botId }),
  };
}

test('an ordinary teammate and the reserved database id resolve to one kind each, whichever order the kinds are registered in', () => {
  for (const kinds of BOTH_ORDERS) {
    assert.equal(resolveIn(kinds, 'bot-a').kind, 'workspace');
    assert.equal(resolveIn(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID).kind, 'db-slimming');
  }
  assert.equal(resolveIn(DEFAULT_MAINTENANCE_RECEIPT_KINDS, DB_SLIMMING_MAINTENANCE_BOT_ID).kind, 'db-slimming');
  assert.equal(resolveMaintenanceReceiptKind([workspaceMaintenanceReceiptKind], DB_SLIMMING_MAINTENANCE_BOT_ID), undefined);
  const overlapping: MaintenanceReceiptKind = { ...dbSlimmingMaintenanceReceiptKind, kind: 'overlap', claims: () => true };
  assert.equal(resolveMaintenanceReceiptKind([workspaceMaintenanceReceiptKind, overlapping], 'bot-a'), undefined);
  assert.equal(
    resolveMaintenanceReceiptKind([workspaceMaintenanceReceiptKind, workspaceMaintenanceReceiptKind], 'bot-a'),
    undefined,
  );
});

test('a successor refuses a bound receipt whose kind differs from the one recorded at registration', () => {
  for (const kinds of BOTH_ORDERS) {
    const db = resolveBoundReceiptKind(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID, 'db-slimming');
    assert.ok(!('unknown' in db) && db.kind === 'db-slimming');
    assert.deepEqual(resolveBoundReceiptKind(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID, 'workspace'), {
      unknown: 'Bound receipt kind changed since registration',
    });
    assert.deepEqual(resolveBoundReceiptKind(kinds, 'bot-a', 'db-slimming'), {
      unknown: 'Bound receipt kind changed since registration',
    });
    const legacy = resolveBoundReceiptKind(kinds, 'bot-a', undefined);
    assert.ok(!('unknown' in legacy) && legacy.kind === 'workspace');
  }
});

test('an ordinary workspace receipt and a scheduled database receipt each classify only from their own evidence', async (t) => {
  for (const kinds of BOTH_ORDERS) {
    const profileDir = tempProfile(t);
    const workspaceId = randomUUID();
    const dbId = randomUUID();
    writeWorkspaceJournal(profileDir, 'bot-a', workspaceId);
    const { record } = scheduleDb(profileDir, dbId);
    assert.deepEqual(await observe(resolveIn(kinds, 'bot-a'), profileDir, 'bot-a', workspaceId), {
      kind: 'workspace',
      pending: false,
      disk: { state: 'pending' },
      absent: false,
    });
    assert.deepEqual(
      await observe(resolveIn(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID), profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, dbId),
      { kind: 'db-slimming', pending: true, disk: { state: 'pending' }, absent: false },
    );
    advanceDbSlimmingReceipt(profileDir, advanceDbSlimmingReceipt(profileDir, record, 'running'), 'completed');
    clearDbSlimmingRequest(profileDir);
    assert.deepEqual(
      await observe(resolveIn(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID), profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, dbId),
      {
        kind: 'db-slimming',
        pending: false,
        disk: { state: 'terminal', terminal: 'completed', backupRemaining: false },
        absent: false,
      },
    );
  }
});

test('a workspace journal left by a teammate folder named like the database id never counts as database evidence and blocks discard', async (t) => {
  for (const kinds of BOTH_ORDERS) {
    const profileDir = tempProfile(t);
    const receiptId = randomUUID();
    writeWorkspaceJournal(profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId);
    const kind = resolveIn(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID);
    assert.deepEqual(await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId), {
      kind: 'db-slimming',
      pending: false,
      disk: { state: 'unknown', reason: 'Bound receipt claimed by more than one maintenance kind' },
      absent: false,
    });
    const otherId = randomUUID();
    scheduleDb(profileDir, otherId);
    assert.deepEqual(await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, otherId), {
      kind: 'db-slimming',
      pending: true,
      disk: { state: 'pending' },
      absent: false,
    });
  }
});

test('a receipt id recorded by both kinds is refused for stop, discard and successor classification on either side', async (t) => {
  for (const kinds of BOTH_ORDERS) {
    const profileDir = tempProfile(t);
    const receiptId = randomUUID();
    writeWorkspaceJournal(profileDir, 'bot-a', receiptId);
    writeDbSlimmingRequest(profileDir, dbRequest(receiptId));
    const ambiguous = { state: 'unknown', reason: 'Bound receipt claimed by more than one maintenance kind' };
    assert.deepEqual(await observe(resolveIn(kinds, 'bot-a'), profileDir, 'bot-a', receiptId), {
      kind: 'workspace',
      pending: false,
      disk: ambiguous,
      absent: false,
    });
    writeWorkspaceJournal(profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId);
    assert.deepEqual(
      await observe(resolveIn(kinds, DB_SLIMMING_MAINTENANCE_BOT_ID), profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId),
      { kind: 'db-slimming', pending: false, disk: ambiguous, absent: false },
    );
  }
});

test('a database receipt without its journal, with a foreign or changed marker, or past scheduling never reads as pending', async (t) => {
  const kind = resolveIn(DEFAULT_MAINTENANCE_RECEIPT_KINDS, DB_SLIMMING_MAINTENANCE_BOT_ID);
  const bare = tempProfile(t);
  const bareId = randomUUID();
  writeDbSlimmingRequest(bare, dbRequest(bareId));
  assert.deepEqual(await observe(kind, bare, DB_SLIMMING_MAINTENANCE_BOT_ID, bareId), {
    kind: 'db-slimming',
    pending: false,
    disk: { state: 'unknown', reason: 'DB slimming receipt journal missing' },
    absent: false,
  });

  const profileDir = tempProfile(t);
  const receiptId = randomUUID();
  const { request, record } = scheduleDb(profileDir, receiptId);
  clearDbSlimmingRequest(profileDir);
  const unrecorded = { state: 'unknown', reason: 'DB slimming receipt outcome unrecorded' };
  assert.deepEqual(await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId), {
    kind: 'db-slimming',
    pending: false,
    disk: unrecorded,
    absent: false,
  });
  writeDbSlimmingRequest(profileDir, dbRequest(randomUUID()));
  assert.deepEqual((await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId)).disk, unrecorded);
  writeDbSlimmingRequest(profileDir, { ...request, includeActiveTasks: true });
  assert.deepEqual(await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId), {
    kind: 'db-slimming',
    pending: false,
    disk: { state: 'unknown', reason: 'DB slimming request marker identity mismatch' },
    absent: false,
  });
  writeDbSlimmingRequest(profileDir, { ...request, phase: 'swap-prepared' });
  assert.deepEqual(await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId), {
    kind: 'db-slimming',
    pending: false,
    disk: { state: 'unknown', reason: 'DB slimming request marker identity mismatch' },
    absent: false,
  });
  const checkpointed: DbSlimmingRequestRecord = { ...request, activeTaskCount: 0, activeTaskIds: [], beforeBytes: 16 };
  writeDbSlimmingRequest(profileDir, checkpointed);
  bindDbSlimmingReceiptTargets(profileDir, advanceDbSlimmingReceipt(profileDir, record, 'running'), checkpointed);
  writeDbSlimmingRequest(profileDir, { ...checkpointed, phase: 'swap-prepared' });
  assert.deepEqual(await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId), {
    kind: 'db-slimming',
    pending: false,
    disk: { state: 'pending' },
    absent: false,
  });
  writeDbSlimmingRequest(profileDir, { ...checkpointed, phase: 'swap-prepared', messageCount: 3 });
  assert.equal((await observe(kind, profileDir, DB_SLIMMING_MAINTENANCE_BOT_ID, receiptId)).disk.state, 'unknown');
  const foreignToken = tempProfile(t);
  const foreignId = randomUUID();
  const foreign = dbRequest(foreignId);
  writeDbSlimmingRequest(foreignToken, foreign);
  journalFor(foreignToken, foreign, `${MANAGED_MAINTENANCE_TOKEN_PREFIX}another-registrar`);
  assert.deepEqual(await observe(kind, foreignToken, DB_SLIMMING_MAINTENANCE_BOT_ID, foreignId), {
    kind: 'db-slimming',
    pending: true,
    disk: { state: 'unknown', reason: 'DB slimming receipt journal registrar token mismatch' },
    absent: false,
  });
});

test('a database receipt with a result marker, leftover working files or an unreadable result is never discardable as absent', async (t) => {
  const kind = resolveIn(DEFAULT_MAINTENANCE_RECEIPT_KINDS, DB_SLIMMING_MAINTENANCE_BOT_ID);
  const absentFor = (profileDir: string, receiptId: string) =>
    kind.isAbsentSync({ profileDir, ownerId: OWNER, receiptId, botId: DB_SLIMMING_MAINTENANCE_BOT_ID });
  const withResult = tempProfile(t);
  const finished = randomUUID();
  writeDbSlimmingResult(withResult, {
    id: finished,
    ownerId: OWNER,
    status: 'failed',
    finishedAt: 3_000,
    archiveAgeMonths: 3,
    reason: 'backup-failed',
    originalDatabaseRestored: true,
  });
  assert.equal(absentFor(withResult, finished), false);
  assert.equal(absentFor(withResult, randomUUID()), true);

  const withLeftovers = tempProfile(t);
  const leftover = randomUUID();
  writeDbSlimmingRequest(withLeftovers, dbRequest(randomUUID()));
  const dbPath = ownerDatabasePath(withLeftovers, OWNER);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(`${dbPath}.slimming-${leftover}.rollback`, '');
  assert.equal(absentFor(withLeftovers, leftover), false);
  assert.equal(absentFor(withLeftovers, randomUUID()), true);

  const unreadable = tempProfile(t);
  fs.writeFileSync(dbSlimmingResultPath(unreadable), '{');
  assert.equal(absentFor(unreadable, randomUUID()), false);
});

test('a cold start finds a leftover database receipt live only while its own request and journal still match, and settled only once the journal has ended and the request is gone', (t) => {
  const owner = { profileIdentity: 'profile-synthetic', ownerId: OWNER };
  const find = (profileDir: string, receiptId: string, botId = DB_SLIMMING_MAINTENANCE_BOT_ID, ownerId = OWNER) =>
    createMaintenanceLeftoverLookup(DEFAULT_MAINTENANCE_RECEIPT_KINDS, profileDir)({ receiptId, botId }, { ...owner, ownerId });
  const live = (receiptId: string) => ({
    state: 'active',
    receipt: {
      id: receiptId,
      botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
      pid: REGISTRAR.pid,
      processIdentity: { startedAtMs: REGISTRAR.startedAtMs, executablePath: REGISTRAR.executablePath },
    },
  });
  const unknown = { state: 'unknown' };
  const absent = { state: 'absent' };

  for (const phase of ['scheduled', 'running', 'cancel-requested'] as const) {
    const profileDir = tempProfile(t);
    const receiptId = randomUUID();
    const { record } = scheduleDb(profileDir, receiptId);
    if (phase !== 'scheduled') advanceDbSlimmingReceipt(profileDir, record, phase);
    assert.deepEqual(find(profileDir, receiptId), live(receiptId), phase);
    assert.deepEqual(find(profileDir, receiptId, DB_SLIMMING_MAINTENANCE_BOT_ID, 'owner-b'), unknown, `${phase} for another owner`);
  }

  const profileDir = tempProfile(t);
  const receiptId = randomUUID();
  const { request, record } = scheduleDb(profileDir, receiptId);
  writeDbSlimmingRequest(profileDir, { ...request, includeActiveTasks: true });
  assert.deepEqual(find(profileDir, receiptId), unknown, 'request changed since scheduling');
  writeDbSlimmingRequest(profileDir, dbRequest(randomUUID()));
  assert.deepEqual(find(profileDir, receiptId), unknown, 'request now belongs to another receipt');
  fs.writeFileSync(dbSlimmingRequestPath(profileDir), '{');
  assert.deepEqual(find(profileDir, receiptId), unknown, 'unreadable request');
  writeDbSlimmingRequest(profileDir, request);
  const completed = advanceDbSlimmingReceipt(profileDir, advanceDbSlimmingReceipt(profileDir, record, 'running'), 'completed');
  assert.equal(completed.phase, 'completed');
  assert.deepEqual(find(profileDir, receiptId), unknown, 'ended journal while its request is still pending');
  clearDbSlimmingRequest(profileDir);
  assert.deepEqual(find(profileDir, receiptId), absent, 'ended journal with the request gone');
  writeDbSlimmingRequest(profileDir, dbRequest(randomUUID()));
  assert.deepEqual(find(profileDir, receiptId), absent, 'ended journal while a later request is pending');

  const unmanaged = tempProfile(t);
  const unmanagedId = randomUUID();
  const unmanagedRequest = dbRequest(unmanagedId);
  writeDbSlimmingRequest(unmanaged, unmanagedRequest);
  journalFor(unmanaged, unmanagedRequest, 'desktop-registrar');
  assert.deepEqual(find(unmanaged, unmanagedId), unknown, 'journal written outside managed maintenance');

  const bare = tempProfile(t);
  assert.deepEqual(find(bare, randomUUID()), absent, 'no journal, request or result');
  const finished = randomUUID();
  writeDbSlimmingResult(bare, {
    id: finished,
    ownerId: OWNER,
    status: 'failed',
    finishedAt: 3_000,
    archiveAgeMonths: 3,
    reason: 'backup-failed',
    originalDatabaseRestored: true,
  });
  assert.deepEqual(find(bare, finished), unknown, 'no journal but a result for this receipt');

  const shared = tempProfile(t);
  const sharedId = randomUUID();
  scheduleDb(shared, sharedId);
  writeWorkspaceJournal(shared, DB_SLIMMING_MAINTENANCE_BOT_ID, sharedId);
  assert.deepEqual(find(shared, sharedId), unknown, 'receipt also recorded by a teammate folder named like the database id');

  const teammate = tempProfile(t);
  const moveId = randomUUID();
  writeWorkspaceJournal(teammate, 'bot-a', moveId);
  assert.deepEqual(find(teammate, moveId, 'bot-a'), unknown, 'workspace receipts are read from their own journal, not here');
});
