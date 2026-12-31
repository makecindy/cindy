import {
  canCancelDbSlimmingMaintenance,
  discardCancelledDbSlimmingMaintenance,
} from '../../../../desktop/src/main/localDb/dbSlimmingMaintenance.js';
import {
  clearDbSlimmingRequest,
  InvalidDbSlimmingRequestMarkerError,
  readDbSlimmingRequest,
  readDbSlimmingResult,
  type DbSlimmingRequestRecord,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import type { OpenOwnerDatabaseOptions } from '../../../../desktop/src/main/localDb/startupCore.js';
import { samePersistedIdentity } from '../../../../desktop/src/main/restartStableIdentityCore.js';
import type { WorkspaceMaintenanceCheck } from '../../../../desktop/src/main/workspace-migration/service.js';
import type { BoundReceipt } from '../../maintenance-launch.js';
import { classifyHostDbSlimmingStartupStage } from './databaseSlimmingStartupCore.js';
import {
  advanceDbSlimmingReceipt,
  bindDbSlimmingReceiptTargets,
  dbSlimmingReceiptProvablyAbsent,
  dbSlimmingRequestMatchesReceipt,
  isTerminalDbSlimmingReceiptPhase,
  listActiveDbSlimmingReceipts,
  readDatabaseFileIdentity,
  readDbSlimmingReceipt,
  type DbSlimmingReceiptRecord,
} from './dbSlimmingReceiptJournalCore.js';
import { DB_SLIMMING_MAINTENANCE_BOT_ID } from './maintenanceReceiptKindsCore.js';

type RunStartupSlimming = NonNullable<OpenOwnerDatabaseOptions['runStartupSlimming']>;
type StartupArgs = Parameters<RunStartupSlimming>[0];
type StartupOutcome =
  | { readonly handled: false; readonly originalDatabaseReady: boolean }
  | {
      readonly handled: true;
      readonly originalDatabaseReady: boolean;
      readonly result?: { readonly status: 'completed' | 'failed'; readonly originalDatabaseRestored?: boolean };
    };

export interface DbSlimmingStartupHandoverOptions {
  readonly resolveSuccessor: (ownerId: string, receiptId: string) => Promise<BoundReceipt | undefined>;
  readonly writerCheck: (resolve: (receiptId: string) => BoundReceipt | undefined) => WorkspaceMaintenanceCheck;
  readonly discardUnclaimedRequests?: boolean;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
  readonly run: (
    args: StartupArgs & {
      readonly beforeDiscardCancelled: (request: DbSlimmingRequestRecord) => void;
      readonly beforeCommit: (request: DbSlimmingRequestRecord) => void;
    },
  ) => Promise<StartupOutcome>;
}

const UNHANDLED = Object.freeze({ handled: false, originalDatabaseReady: true }) as StartupOutcome;

function unverified(): never {
  throw new Error('DB_SLIMMING_HANDOVER_UNVERIFIED');
}

function readRequestQuietly(profileDir: string): DbSlimmingRequestRecord | null | undefined {
  try {
    return readDbSlimmingRequest(profileDir, false);
  } catch {
    return undefined;
  }
}

function settleOrphans(profileDir: string, ownerId: string, liveRequestId: string | undefined): void {
  for (const record of listActiveDbSlimmingReceipts(profileDir, ownerId)) {
    if (record.id === liveRequestId) continue;
    if (readRequestQuietly(profileDir) !== null) continue;
    if (record.phase === 'cancel-requested') {
      advanceDbSlimmingReceipt(profileDir, record, 'cancelled');
      continue;
    }
    let result: ReturnType<typeof readDbSlimmingResult>;
    try {
      result = readDbSlimmingResult(profileDir, false);
    } catch {
      continue;
    }
    if (result?.id !== record.id || result.ownerId !== ownerId || record.phase !== 'running') continue;
    if (result.status === 'completed') advanceDbSlimmingReceipt(profileDir, record, 'completed');
    else advanceDbSlimmingReceipt(profileDir, record, 'failed', result.originalDatabaseRestored);
  }
}

function readOrDiscardRequest(
  options: DbSlimmingStartupHandoverOptions,
  args: StartupArgs,
  discard: boolean,
): DbSlimmingRequestRecord | null | undefined {
  try {
    return readDbSlimmingRequest(args.userDataDir, false);
  } catch (error) {
    if (!discard || args.leaseKind !== 'writer' || !(error instanceof InvalidDbSlimmingRequestMarkerError)) return undefined;
    args.assertAdmission?.();
    const cleared = clearDbSlimmingRequest(args.userDataDir);
    options.log?.warn('supervised database cleanup start discarded an unreadable request marker', { cleared });
    return cleared ? null : undefined;
  }
}

function discardUnclaimedRequest(
  options: DbSlimmingStartupHandoverOptions,
  args: StartupArgs,
  request: DbSlimmingRequestRecord,
): void {
  if (
    args.leaseKind !== 'writer' ||
    !dbSlimmingReceiptProvablyAbsent(args.userDataDir, request.id) ||
    classifyHostDbSlimmingStartupStage(args.dbFilePath, request) !== 'fresh'
  ) {
    return;
  }
  args.assertAdmission?.();
  const cleared = clearDbSlimmingRequest(args.userDataDir);
  options.log?.warn('supervised database cleanup start discarded a request that was never registered', {
    requestId: request.id,
    cleared,
  });
  if (cleared) settleOrphans(args.userDataDir, args.ownerId, undefined);
}

async function verifyHandover(
  options: DbSlimmingStartupHandoverOptions,
  args: StartupArgs,
  request: DbSlimmingRequestRecord,
  record: DbSlimmingReceiptRecord,
  fresh: boolean,
): Promise<boolean> {
  if (
    isTerminalDbSlimmingReceiptPhase(record.phase) ||
    record.ownerId !== args.ownerId ||
    record.botId !== DB_SLIMMING_MAINTENANCE_BOT_ID ||
    !dbSlimmingRequestMatchesReceipt(request, record)
  ) {
    return false;
  }
  try {
    const bound = await options.resolveSuccessor(args.ownerId, request.id);
    if (
      !bound ||
      bound.target.receipt.receiptId !== request.id ||
      bound.target.receipt.ownerId !== args.ownerId ||
      bound.target.receipt.botId !== DB_SLIMMING_MAINTENANCE_BOT_ID
    ) {
      return false;
    }
    await options.writerCheck((id) => (id === request.id ? bound : undefined))({
      id: record.id,
      botId: record.botId,
      pid: record.pid,
      processIdentity: { ...record.processIdentity },
      processToken: record.processToken,
    });
    return !fresh || samePersistedIdentity(
      readDatabaseFileIdentity(args.dbFilePath),
      record.databaseIdentity,
      { separator: '/', expectedParts: 3, requirePositiveBirthtimeIndex: 2 },
    );
  } catch {
    return false;
  }
}

export function createDbSlimmingStartupHandoverGate(options: DbSlimmingStartupHandoverOptions): RunStartupSlimming {
  return async (args) => {
    const profileDir = args.userDataDir;
    const discard = options.discardUnclaimedRequests === true;
    const request = readOrDiscardRequest(options, args, discard);
    if (!request || request.ownerId !== args.ownerId) {
      if (args.leaseKind === 'writer' && request === null) settleOrphans(profileDir, args.ownerId, undefined);
      return UNHANDLED;
    }
    const fresh = classifyHostDbSlimmingStartupStage(args.dbFilePath, request) === 'fresh';
    const journal = readDbSlimmingReceipt(profileDir, request.id);
    if (journal.state === 'absent' && fresh) {
      if (discard) discardUnclaimedRequest(options, args, request);
      return UNHANDLED;
    }
    if (args.leaseKind !== 'writer') {
      if (fresh) return UNHANDLED;
      throw new Error('DB_SLIMMING_RECOVERY_REQUIRES_WRITER_LEASE');
    }
    args.assertAdmission?.();
    if (journal.state !== 'present' || !(await verifyHandover(options, args, request, journal.record, fresh))) {
      if (fresh) return UNHANDLED;
      unverified();
    }
    let record: DbSlimmingReceiptRecord = journal.record;
    settleOrphans(profileDir, args.ownerId, request.id);
    args.assertAdmission?.();
    if (record.phase === 'cancel-requested') {
      if (!fresh || !canCancelDbSlimmingMaintenance(args.dbFilePath, request)) unverified();
      discardCancelledDbSlimmingMaintenance(profileDir, args.dbFilePath, request);
      advanceDbSlimmingReceipt(profileDir, record, 'cancelled');
      return UNHANDLED;
    }
    if (record.phase === 'scheduled') record = advanceDbSlimmingReceipt(profileDir, record, 'running');
    const outcome = await options.run({
      ...args,
      beforeDiscardCancelled: (durable) => {
        if (durable.id !== record.id) unverified();
        record = advanceDbSlimmingReceipt(profileDir, record, 'cancel-requested');
      },
      beforeCommit: (durable) => {
        if (durable.id !== record.id || durable.ownerId !== args.ownerId) unverified();
        record = bindDbSlimmingReceiptTargets(profileDir, record, durable);
      },
    });
    const remaining = readRequestQuietly(profileDir);
    if (remaining === undefined || remaining?.id === record.id) return outcome;
    if (!outcome.handled) {
      if (record.phase === 'cancel-requested') advanceDbSlimmingReceipt(profileDir, record, 'cancelled');
      return outcome;
    }
    if (outcome.result?.status === 'completed') advanceDbSlimmingReceipt(profileDir, record, 'completed');
    else if (outcome.result?.status === 'failed') {
      advanceDbSlimmingReceipt(profileDir, record, 'failed', outcome.result.originalDatabaseRestored);
    }
    return outcome;
  };
}
