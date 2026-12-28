import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDatabaseScanOwnerCore, type DatabaseScanExecutor } from './databaseScanOwnerCore.js';
import { runHostDatabaseScan } from './databaseScanCore.js';
import { createDbMaintenanceCommands, type LocalDbMaintenanceIpcDeps } from '../../../../desktop/src/main/localDb/ipc/maintenance.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  DbSlimmingRestartOutcome,
  DbSlimmingRestartOutcomeResult,
  DbSlimmingScanInput,
  DbSlimmingScheduleInput,
  DbSlimmingScheduleResult,
} from '../../../../desktop/src/shared/localDbMaintenance.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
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
  executor?(): DatabaseScanExecutor | null;
  canSchedule?(): boolean;
  confirm(registration: DocumentRegistration, options: { active: boolean; backupEnabled: boolean }, scope: RequestDocumentScope): Promise<boolean>;
  relaunch?(scanId: string): void;
  stopOutcome?(): Promise<DbSlimmingRestartOutcome> | undefined;
}

const MAX_TRACKED_ATTEMPTS = 8;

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
  const operation = new AsyncLocalStorage<RequestDocumentScope>();
  const lifetime = new AbortController();
  const pending = new Set<Promise<void>>();
  let closed = false;
  let runtime: ReturnType<typeof createDatabaseScanOwnerCore> | undefined;

  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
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
      runtime?.current();
    } catch (error) { close(); throw error; }
  }
  current();
  if (ports.executor) {
    try {
      runtime = createDatabaseScanOwnerCore(() => ports.executor!(), lease, profile, root, ownerId,
        owner.ownerGeneration, () => authority.profileHoldGeneration());
    } catch (error) { close(); throw error; }
  }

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
    return { registration: scope.registration, signal: AbortSignal.any([scope.signal, lifetime.signal]),
      assertCurrent: write, deliver };
  }

  function observe(ctx: HostIpcHandlerContext) {
    current();
    const scope = ports.captureDocument(ctx, () => authority.isOwnerBoundaryPending() ? null : authority.readOwnerStamp(),
      { assertCurrent: current });
    if (!scope || !ctx.registerReplyCheck) changed();
    const deliver = () => { current(); scope.assertCurrent(); };
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    deliver();
    return { registration: scope.registration, signal: AbortSignal.any([scope.signal, lifetime.signal]), deliver };
  }

  function createSession(registration: DocumentRegistration) {
    const stamp = { ownerId, scopeKey: randomUUID() };
    const grants = new Map<string, NodeJS.Timeout>();
    const attempts = new Map<string, Promise<DbSlimmingRestartOutcome>>();
    const original = () => operation.getStore() ?? changed();
    const check = () => original().assertCurrent();
    const commands = createDbMaintenanceCommands({
      captureOwner: () => { check(); return stamp; },
      isOwnerCurrent: value => { check(); return value === stamp; },
      getDbClient: () => { check(); return database?.client ?? changed(); },
      scanDatabase: async (input, reportCorruption) => {
        check();
        if (!physical || input.dbFilePath !== file) changed();
        if (ports.scanDatabase) return ports.scanDatabase(input, reportCorruption);
        return runHostDatabaseScan(input, physical, original().signal, check, reportCorruption);
      },
      getDbClientOwnerId: () => database?.userId ?? null,
      getCurrentDbPath: () => { check(); return file; },
      getUserDataDir: () => { check(); return profile; },
      canSchedule: () => {
        check();
        if (!runtime) return !!ports.relaunch && !!ports.canSchedule?.();
        return process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1';
      },
      prepareSchedule: runtime && (() => runtime!.prepare(original())),
      beforeSchedule: runtime && (record => { runtime!.beforeSchedule(record); check(); }),
      confirmActiveTaskCleanup: ({ backupEnabled }) => { check(); return ports.confirm(registration, { active: true, backupEnabled }, original()); },
      confirmWithoutBackup: () => { check(); return ports.confirm(registration, { active: false, backupEnabled: false }, original()); },
      selectBackupDirectory: () => runtime ? runtime.select(original()) : unsupported(), revealFile: unsupported,
      relaunch: id => runtime ? runtime.published(id) : ports.relaunch ? ports.relaunch(id) : unsupported(),
    });
    function retire() {
      registration.signal.removeEventListener('abort', retire);
      sessions.delete(registration);
      for (const timer of grants.values()) clearTimeout(timer);
      grants.clear();
      attempts.clear();
    }
    registration.signal.addEventListener('abort', retire, { once: true });
    const session = { commands, grants, attempts, retire };
    sessions.set(registration, session);
    return session;
  }

  async function scan(input: DbSlimmingScanInput, ctx: HostIpcHandlerContext) {
    const scope = request(ctx);
    const { registration } = scope;
    if (!database) changed();
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => key !== 'archiveAgeMonths' && key !== 'includeActiveTasks'))
      throwIpcError('INVALID_PARAMS', 'Invalid scan options');
    const session = sessions.get(registration) ?? createSession(registration);
    const result = await operation.run(scope, () => session.commands.scan(input));
    scope.assertCurrent();
    const { grants } = session;
    const timer = setTimeout(() => grants.delete(result.scanId), 30 * 60 * 1000);
    grants.set(result.scanId, timer.unref());
    return result;
  }

  async function chooseBackupDirectory(ctx: HostIpcHandlerContext) {
    const scope = request(ctx);
    if (!runtime || !database) unsupported();
    const session = sessions.get(scope.registration) ?? createSession(scope.registration);
    const selection = await operation.run(scope, () => session.commands.chooseBackupDirectory());
    scope.assertCurrent();
    return selection;
  }

  async function consumeScanGrant(input: DbSlimmingScheduleInput, ctx: HostIpcHandlerContext) {
    const scope = request(ctx);
    const { registration, deliver } = scope;
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['scanId', 'backupEnabled', 'backupDirectoryGrantId'].includes(key)))
      throwIpcError('INVALID_PARAMS', 'Invalid schedule options');
    const session = sessions.get(registration);
    const scanId = input?.scanId;
    const options = { ...input, scanId };
    if (!session || typeof scanId !== 'string' || typeof options.backupEnabled !== 'boolean') changed();
    const run = () => {
      const timer = session.grants.get(scanId);
      if (!timer) changed();
      session.grants.delete(scanId);
      clearTimeout(timer);
      return operation.run(scope, () => session.commands.schedule(options));
    };
    if (!runtime) {
      const result = await run();
      deliver();
      return result;
    }
    const owner = runtime;
    const { acceptance, ...result } = await owner.schedule(scope, options, run) as DbSlimmingScheduleResult & { acceptance?: symbol };
    deliver();
    if (!acceptance) return result;
    ctx.onReplyFinished?.((reply?: { readonly delivered?: boolean }) => {
      if (reply?.delivered !== true) owner.withdraw(acceptance);
    });
    const outcome = ports.stopOutcome?.();
    if (!outcome || !result.scheduled) return result;
    void outcome.then(value => { if (value === 'refused') owner.withdraw(acceptance); });
    const restartAttempt = randomUUID();
    session.attempts.set(restartAttempt, outcome);
    for (const key of session.attempts.keys()) {
      if (session.attempts.size <= MAX_TRACKED_ATTEMPTS) break;
      session.attempts.delete(key);
    }
    return { ...result, restartAttempt };
  }

  async function restartOutcome(attempt: unknown, ctx: HostIpcHandlerContext): Promise<DbSlimmingRestartOutcomeResult> {
    if (typeof attempt !== 'string' || !attempt) throwIpcError('INVALID_PARAMS', 'Invalid restart attempt');
    const scope = observe(ctx);
    const outcome = sessions.get(scope.registration)?.attempts.get(attempt) ?? changed();
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(Object.assign(new Error('Original database maintenance scope unavailable'), { code: 'PRECONDITION_FAILED' }));
    if (scope.signal.aborted) abort();
    scope.signal.addEventListener('abort', abort, { once: true });
    try {
      const value = await Promise.race([outcome, aborted.promise]);
      scope.deliver();
      return { outcome: value };
    } catch {
      changed();
    } finally {
      scope.signal.removeEventListener('abort', abort);
    }
  }

  async function cancelStartup(ctx: HostIpcHandlerContext) {
    const scope = request(ctx);
    if (runtime) return runtime.cancel(scope);
    const { assertCurrent: write, deliver } = scope;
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

  function track<A extends unknown[], T>(work: (...args: A) => Promise<T>) {
    return async (...args: A) => {
      if (closed) changed();
      const task = Promise.withResolvers<void>();
      pending.add(task.promise);
      try { return await work(...args); }
      finally { pending.delete(task.promise); task.resolve(); }
    };
  }
  const schedule = track(consumeScanGrant);
  return { chooseBackupDirectory: track(chooseBackupDirectory), scan: track(scan), consumeScanGrant: schedule, schedule, cancelStartup: track(cancelStartup),
    restartOutcome: track(restartOutcome), close,
    async drain() {
      close();
      await Promise.allSettled(pending);
      await runtime?.release();
    },
    get pendingGrants() {
      let count = 0;
      for (const session of sessions.values()) count += session.grants.size;
      return count;
    },
  };
}
