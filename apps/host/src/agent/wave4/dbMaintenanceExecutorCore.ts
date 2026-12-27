import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readDbSlimmingRequest } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { MaintenanceDrain } from '../../maintenance-drain.js';
import type { DbMaintenanceStartupPort } from './dbMaintenanceStartupCore.js';
import type { DatabaseScanExecutor } from './databaseScanOwnerCore.js';
import {
  createDbSlimmingReceipt,
  dbSlimmingRequestDigest,
  discardScheduledDbSlimmingReceipt,
  readDatabaseFileIdentity,
  readDbSlimmingReceipt,
  type DbSlimmingReceiptRecord,
} from './dbSlimmingReceiptJournalCore.js';
import {
  createMaintenanceDirectoryGrantStore,
  currentMaintenancePickerContext,
  type MaintenanceDirectoryGrantStore,
} from './maintenanceDirectoryGrantCore.js';
import { DB_SLIMMING_MAINTENANCE_BOT_ID, MANAGED_MAINTENANCE_TOKEN_PREFIX } from './maintenanceReceiptKindsCore.js';

type Ticket = Parameters<DatabaseScanExecutor['relaunch']>[0];
type PreparedDrain = ReturnType<MaintenanceDrain['prepare']>;

export interface DbMaintenanceExecutorBridge {
  isSupervised(): boolean;
  hasRegisteredReceipt(receiptId: string): boolean;
  registerDbSlimmingReceipt(
    ownerId: string,
    ownerGeneration: number,
    receipt: { readonly id: string; readonly processToken: string },
  ): Promise<void>;
  prepareSupervisedRestart(receiptId: string, signal?: AbortSignal): Promise<void>;
  hasPendingCommit(): boolean;
}

export interface DbMaintenanceExecutorOptions {
  readonly profileDir: string;
  readonly databasePath: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly drain: MaintenanceDrain;
  readonly bridge: DbMaintenanceExecutorBridge;
  readonly startup: () => DbMaintenanceStartupPort | null;
  readonly isCurrent: () => boolean;
  readonly readProcessIdentity: () => Promise<{ readonly startedAtMs: number; readonly executablePath: string } | null>;
  readonly pid?: number;
}

function refuse(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function holderKey(ticket: Pick<Ticket, 'processInstance' | 'generation' | 'writer' | 'nonce'>): string {
  return `${ticket.processInstance}:${ticket.generation}:${ticket.writer}:${ticket.nonce}`;
}

export type DbMaintenanceExecutor = DatabaseScanExecutor & { abandonDrain(): boolean };

export function createDbMaintenanceExecutor(options: DbMaintenanceExecutorOptions): DbMaintenanceExecutor {
  const profile = realpathSync.native(options.profileDir);
  const pid = options.pid ?? process.pid;
  let held: { readonly key: string; readonly handle: PreparedDrain } | undefined;
  let handed: { readonly key: string; readonly receiptId: string } | undefined;
  let pickers: MaintenanceDirectoryGrantStore | undefined;

  function releaseHeld(): void {
    const prior = held;
    held = undefined;
    prior?.handle.cancel();
  }

  function handOver(receiptId: string): void {
    const prior = held;
    if (!prior) return;
    handed = { key: prior.key, receiptId };
    releaseHeld();
  }

  function current() {
    if (!options.isCurrent()) return null;
    const live = options.startup()?.current() ?? null;
    if (!live || live.ownerId !== options.ownerId) return null;
    return {
      processInstance: live.processInstance,
      generation: live.generation,
      ownerId: options.ownerId,
      ownerGeneration: options.ownerGeneration,
      profile,
      jobId: live.jobId,
    };
  }

  function sameStamp(ticket: Ticket): boolean {
    const live = current();
    return Boolean(
      live &&
        live.processInstance === ticket.processInstance &&
        live.generation === ticket.generation &&
        live.ownerId === ticket.ownerId &&
        live.ownerGeneration === ticket.ownerGeneration,
    );
  }

  function holdsDrain(key: string): boolean {
    return Boolean(held && held.key === key && options.drain.closed && held.handle.blockers.length === 0);
  }

  async function journalFor(ticket: Ticket): Promise<{ record: DbSlimmingReceiptRecord; created: boolean }> {
    const request = readDbSlimmingRequest(profile, false);
    if (!request || request.id !== ticket.id || request.ownerId !== options.ownerId || request.phase !== 'scheduled') {
      refuse('Database maintenance request changed before restart');
    }
    const digest = dbSlimmingRequestDigest(request);
    const existing = readDbSlimmingReceipt(profile, ticket.id);
    if (existing.state === 'present') {
      const { record } = existing;
      if (
        record.phase !== 'scheduled' ||
        record.ownerId !== options.ownerId ||
        record.botId !== DB_SLIMMING_MAINTENANCE_BOT_ID ||
        record.pid !== pid ||
        record.requestDigest !== digest
      ) {
        refuse('Database maintenance receipt changed before restart');
      }
      return { record, created: false };
    }
    if (existing.state !== 'absent') refuse('Database maintenance receipt unreadable');
    const identity = await options.readProcessIdentity();
    if (!identity) refuse('Database maintenance registrar identity unavailable');
    const record = createDbSlimmingReceipt(profile, {
      id: request.id,
      ownerId: options.ownerId,
      botId: DB_SLIMMING_MAINTENANCE_BOT_ID,
      pid,
      processToken: `${MANAGED_MAINTENANCE_TOKEN_PREFIX}${randomUUID()}`,
      processIdentity: { startedAtMs: identity.startedAtMs, executablePath: identity.executablePath },
      requestDigest: digest,
      databaseIdentity: readDatabaseFileIdentity(options.databasePath),
    });
    return { record, created: true };
  }

  const executor: DbMaintenanceExecutor = {
    current,
    async selectDirectory(ticket, scope) {
      const picker = currentMaintenancePickerContext();
      if (!picker) throwIpcError('UNSUPPORTED_CAPABILITY', 'Choosing a backup folder needs the original window');
      if (!sameStamp(ticket)) refuse('Database maintenance owner changed before choosing a backup folder');
      pickers ??= createMaintenanceDirectoryGrantStore({
        profileDir: profile,
        ownerId: options.ownerId,
        ownerGeneration: options.ownerGeneration,
        scopeKey: randomUUID(),
      });
      const assertCurrent = () => {
        scope.assertCurrent();
        if (!sameStamp(ticket)) refuse('Database maintenance owner changed while choosing a backup folder');
      };
      const picked = await pickers.chooseViaPlatformBridge({
        purpose: 'database-backup',
        ctx: picker.ctx,
        document: scope,
        assertCurrent,
      });
      assertCurrent();
      if (picked.cancelled) return { ...ticket, registration: scope.registration, directory: null };
      picked.assertBridgeCurrent();
      return {
        ...ticket,
        registration: scope.registration,
        directory: { path: picked.directory.canonicalPath, identity: picked.directory.maintenanceIdentity },
      };
    },
    async drainPrevious(ticket, signal, check) {
      check();
      if (!options.bridge.isSupervised()) refuse('Database maintenance requires a registered Host maintenance supervisor');
      if (!sameStamp(ticket) || current()?.jobId !== null || process.env.XDT_PASSIVE_SHARED_USER_DATA === '1') {
        refuse('Database maintenance drain unavailable');
      }
      releaseHeld();
      handed = undefined;
      const handle = options.drain.prepare(signal);
      const outcome = await handle.result;
      if (outcome !== 'drained' || handle.blockers.length > 0) {
        handle.cancel();
        refuse('Host maintenance drain deferred while work is active');
      }
      try {
        check();
      } catch (error) {
        handle.cancel();
        throw error;
      }
      held = { key: holderKey(ticket), handle };
      return { ...ticket, stopped: true, drained: true };
    },
    assertExclusive(ticket) {
      if (
        !sameStamp(ticket) ||
        current()?.jobId !== null ||
        !options.bridge.isSupervised() ||
        !(holdsDrain(holderKey(ticket)) || (handed?.key === holderKey(ticket) && !options.bridge.hasPendingCommit())) ||
        process.env.XDT_PASSIVE_SHARED_USER_DATA === '1'
      ) {
        refuse('Database maintenance exclusive drain is not held');
      }
    },
    async cancel(ticket, signal, commit) {
      signal.throwIfAborted();
      const port = options.startup();
      const live = port?.current();
      if (
        !port ||
        !live ||
        live.jobId === null ||
        !sameStamp(ticket) ||
        live.jobId !== ticket.id
      ) {
        refuse('Same-generation database maintenance startup job is unavailable');
      }
      const cancelled = await port.cancel(live, () => {
        signal.throwIfAborted();
        if (!sameStamp(ticket)) refuse('Database maintenance executor retired');
        commit();
      });
      return { ...ticket, cancelled };
    },
    async status(ticket, signal) {
      signal.throwIfAborted();
      if (!sameStamp(ticket)) refuse('Database maintenance executor retired');
      if (options.bridge.hasPendingCommit()) refuse('Another maintenance restart is already pending');
      return { ...ticket, status: 'absent' };
    },
    async relaunch(ticket, signal, commit) {
      signal.throwIfAborted();
      if (!options.bridge.isSupervised()) refuse('Database maintenance restart requires a registered Host maintenance supervisor');
      const retry = !held && handed?.receiptId === ticket.id;
      if ((!retry && (!held || !options.drain.closed || held.handle.blockers.length > 0)) || !sameStamp(ticket)) {
        refuse('Database maintenance drain must be held before restart');
      }
      try {
        return await relaunchHeld(ticket, signal, commit);
      } catch (error) {
        if (held) handOver(ticket.id);
        throw error;
      }
    },
    abandonDrain() {
      if (!held) return false;
      releaseHeld();
      handed = undefined;
      return true;
    },
    async stopAndDrain(ticket) {
      releaseHeld();
      handed = undefined;
      return { ...ticket, stopped: true, drained: true };
    },
  };

  async function relaunchHeld(ticket: Ticket, signal: AbortSignal, commit: () => void) {
    commit();
    const { record, created } = await journalFor(ticket);
    if (!options.bridge.hasRegisteredReceipt(record.id)) {
      try {
        await options.bridge.registerDbSlimmingReceipt(options.ownerId, options.ownerGeneration, {
          id: record.id,
          processToken: record.processToken,
        });
      } catch (error) {
        if (created) discardScheduledDbSlimmingReceipt(profile, record);
        throw error;
      }
    }
    handOver(record.id);
    await options.bridge.prepareSupervisedRestart(record.id, signal);
    return { ...ticket, status: 'accepted' as const };
  }

  return executor;
}
