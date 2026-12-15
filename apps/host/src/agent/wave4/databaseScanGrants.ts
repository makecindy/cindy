import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../desktop/src/main/localDb/client/current.js';
import { readDbSlimmingScan } from '../../../../desktop/src/main/localDb/dbSlimmingScan.js';
import { createDbMaintenanceCommands, type LocalDbMaintenanceIpcDeps } from '../../../../desktop/src/main/localDb/ipc/maintenance.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DbSlimmingScanInput, DbSlimmingScheduleInput } from '../../../../desktop/src/shared/localDbMaintenance.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { ownerDatabasePath } from '../../profile-path.mjs';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Check = () => void;
type StartupTarget = Readonly<{
  processInstance: string;
  generation: number;
  ownerId: string;
  jobId: string | null;
}>;

interface Ports {
  authority: HostTaskWriteAdmissionDeps;
  admission(): (AdmissionLease & { assertDeliveryCurrent: Check }) | null;
  ownerLeaseRetired: AbortSignal;
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
  scanDatabase?: LocalDbMaintenanceIpcDeps['scanDatabase'];
  startup?: {
    origin: StartupTarget;
    current(): StartupTarget | null;
    cancel(target: StartupTarget, beforeCommit: Check): Promise<boolean>;
  };
  canSchedule(): boolean;
  confirm(registration: DocumentRegistration, options: { active: boolean; backupEnabled: boolean }): Promise<boolean>;
  relaunch(scanId: string): void;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original database maintenance scope unavailable');
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Original maintenance executor unavailable');
}

function identity(file: string, directory = false) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.ino || (directory ? !stat.isDirectory() : !stat.isFile()) || realpathSync.native(file) !== file) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

export function createDatabaseScanGrants(ports: Ports) {
  const { authority, ownerLeaseRetired, startup } = ports;
  const target = startup && Object.freeze({ ...startup.origin });
  const owner = { ...authority.readOwnerStamp() };
  const ownerId = owner.dataOwnerId || changed();
  const profile = realpathSync.native(getUserDataDir());
  const root = identity(profile, true);
  const lease = ports.admission() ?? changed();
  const database = getCurrentDbClientSnapshot();
  const file = ownerDatabasePath(profile, ownerId);
  const physical = database && identity(file);
  const sessions = new Map<DocumentRegistration, ReturnType<typeof createSession>>();
  const operation = new AsyncLocalStorage<Check>();
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    unsubscribeOwner();
    ownerLeaseRetired.removeEventListener('abort', close);
    for (const session of sessions.values()) session.retire();
  }
  const unsubscribe = onCurrentDbClientInstalled(close);
  const unsubscribeOwner = onAppSessionInvalidated(close);
  ownerLeaseRetired.addEventListener('abort', close, { once: true });
  function current() {
    try {
      if (closed || ownerLeaseRetired.aborted || lease.profile !== profile || ports.admission() !== lease ||
          getCurrentDbClientSnapshot() !== database || realpathSync.native(getUserDataDir()) !== profile ||
          identity(profile, true) !== root || (database && (database.userId !== ownerId || identity(file) !== physical))) changed();
      assertHostTaskOwner(authority, owner);
      lease.assertDeliveryCurrent();
    } catch (error) { close(); throw error; }
  }
  current();

  function request(ctx: HostIpcHandlerContext) {
    current();
    const scope = ports.captureDocument(ctx, () => authority.isOwnerBoundaryPending() ? null : authority.readOwnerStamp(),
      { assertCurrent: current });
    if (!scope || !ctx.registerReplyCheck) changed();
    const admit = captureHostTaskWriteAdmission(authority, { owner, signal: ctx.signal });
    const deliver = () => { current(); scope.assertCurrent(); };
    const write = () => { deliver(); admit(); lease.assertCurrent(); };
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    write();
    return { registration: scope.registration, write, deliver };
  }

  function createSession(registration: DocumentRegistration) {
    const stamp = { ownerId, scopeKey: randomUUID() };
    const grants = new Map<string, NodeJS.Timeout>();
    const check = () => (operation.getStore() ?? changed())();
    const commands = createDbMaintenanceCommands({
      captureOwner: () => { check(); return stamp; },
      isOwnerCurrent: value => { check(); return value === stamp; },
      getDbClient: () => { check(); return database?.client ?? changed(); },
      scanDatabase: async (input, reportCorruption) => {
        check();
        return ports.scanDatabase ? await ports.scanDatabase(input, reportCorruption) : readDbSlimmingScan(input);
      },
      getDbClientOwnerId: () => database?.userId ?? null,
      getCurrentDbPath: () => { check(); return file; },
      getUserDataDir: () => { check(); return profile; },
      canSchedule: () => { check(); return ports.canSchedule(); },
      confirmActiveTaskCleanup: ({ backupEnabled }) => { check(); return ports.confirm(registration, { active: true, backupEnabled }); },
      confirmWithoutBackup: () => { check(); return ports.confirm(registration, { active: false, backupEnabled: false }); },
      selectBackupDirectory: unsupported, revealFile: unsupported,
      relaunch: id => ports.relaunch(id),
    });
    function retire() {
      registration.signal.removeEventListener('abort', retire);
      sessions.delete(registration);
      for (const timer of grants.values()) clearTimeout(timer);
      grants.clear();
    }
    registration.signal.addEventListener('abort', retire, { once: true });
    const session = { commands, grants, retire };
    sessions.set(registration, session);
    return session;
  }

  async function scan(input: DbSlimmingScanInput, ctx: HostIpcHandlerContext) {
    const { registration, write } = request(ctx);
    if (!database) changed();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid scan options');
    const session = sessions.get(registration) ?? createSession(registration);
    const result = await operation.run(write, () => session.commands.scan(input));
    write();
    const { grants } = session;
    const timer = setTimeout(() => grants.delete(result.scanId), 30 * 60 * 1000);
    grants.set(result.scanId, timer.unref());
    return result;
  }

  async function consumeScanGrant(input: DbSlimmingScheduleInput, ctx: HostIpcHandlerContext) {
    const { registration, write, deliver } = request(ctx);
    const session = sessions.get(registration);
    const scanId = input?.scanId;
    const timer = session?.grants.get(scanId);
    if (!session || !timer) changed();
    session.grants.delete(scanId);
    clearTimeout(timer);
    const result = await operation.run(write, () => session.commands.schedule({ ...input, scanId }));
    deliver();
    return result;
  }

  async function cancelStartup(ctx: HostIpcHandlerContext) {
    const { write, deliver } = request(ctx);
    if (!startup || !target) unsupported();
    const original = () => {
      let live: StartupTarget | null;
      try { live = startup.current(); } catch { unsupported(); }
      if (!live) unsupported();
      if (ports.startup !== startup || !target.processInstance || !Number.isSafeInteger(target.generation) ||
          target.generation < 0 || target.ownerId !== ownerId || live.ownerId !== ownerId ||
          live.processInstance !== target.processInstance || live.generation !== target.generation ||
          (live.jobId !== null && (!live.jobId || live.jobId !== target.jobId))) changed();
      write();
      return live.jobId;
    };
    if (original() === null) return { cancelled: false };
    let open = true;
    let admitted = false;
    try {
      const cancelled = await startup.cancel(target, () => {
        if (!open || admitted || original() === null) changed();
        admitted = true;
      });
      if (!admitted || typeof cancelled !== 'boolean') unsupported();
      deliver();
      return { cancelled };
    } finally { open = false; }
  }

  return { scan, consumeScanGrant, schedule: consumeScanGrant, cancelStartup, close,
    get pendingGrants() {
      let count = 0;
      for (const session of sessions.values()) count += session.grants.size;
      return count;
    },
  };
}
