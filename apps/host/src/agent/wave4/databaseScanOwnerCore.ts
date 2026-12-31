import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dbSlimmingRequestPath, readDbSlimmingRequest, type DbSlimmingRequestRecord } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { matchesMaintenanceDirectoryIdentity, openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DbSlimmingScheduleInput, DbSlimmingScheduleResult } from '../../../../desktop/src/shared/localDbMaintenance.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';

type ProcessStamp = Readonly<{
  processInstance: string;
  generation: number;
  ownerId: string;
  ownerGeneration: number;
  profile: string;
  jobId: string | null;
}>;
type Ticket = ProcessStamp & Readonly<{ writer: string; nonce: string; id: string }>;
type Check = () => void;
type Scope = RequestDocumentScope & { deliver: Check };
type RestartReceipt = Ticket & { status: 'accepted' | 'absent' };

export interface DatabaseScanExecutor {
  current(): ProcessStamp | null;
  drainPrevious(ticket: Ticket, signal: AbortSignal, check: Check): Promise<Ticket & { stopped: true; drained: true }>;
  assertExclusive(ticket: Ticket): void;
  selectDirectory(ticket: Ticket, scope: RequestDocumentScope): Promise<Ticket & {
    registration: RequestDocumentScope['registration'];
    directory: { path: string; identity: string } | null;
  }>;
  cancel(ticket: Ticket, signal: AbortSignal, commit: Check): Promise<Ticket & { cancelled: boolean }>;
  status(ticket: Ticket, signal: AbortSignal): Promise<RestartReceipt>;
  relaunch(ticket: Ticket, signal: AbortSignal, commit: Check): Promise<RestartReceipt>;
  stopAndDrain(ticket: Ticket): Promise<Ticket & { stopped: true; drained: true }>;
}

const profiles = new Set<string>();
const leases = new WeakSet<object>();

function stale(): never {
  throwIpcError('PRECONDITION_FAILED', 'Database maintenance handover is not current');
}

function same(a: ProcessStamp, b: ProcessStamp) {
  return a.processInstance === b.processInstance && a.generation === b.generation &&
    a.ownerId === b.ownerId && a.ownerGeneration === b.ownerGeneration && a.profile === b.profile;
}

function verify(ticket: Ticket, reply: Ticket) {
  if (!same(ticket, reply) || reply.jobId !== ticket.jobId || reply.id !== ticket.id ||
      reply.writer !== ticket.writer || reply.nonce !== ticket.nonce) stale();
}

function markerIdentity(path: string) {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || !file.ino || file.nlink !== 1n) stale();
  return [file.dev, file.ino, file.birthtimeNs].join('/');
}

function directory(record: DbSlimmingRequestRecord) {
  if (record.backupDirectory) {
    if (!record.backupDirectoryIdentity) stale();
    const selected = openMaintenanceDirectory(record.backupDirectory, { expectedIdentity: record.backupDirectoryIdentity });
    selected.close();
    if (!matchesMaintenanceDirectoryIdentity(selected, record.backupDirectoryIdentity)) stale();
  }
}

export function createDatabaseScanOwnerCore(source: () => DatabaseScanExecutor | null,
  lease: object, profile: string, root: string, ownerId: string, ownerGeneration: number, hold: () => number) {
  const executor = source() ?? stale();
  const stamp = Object.freeze({ ...(executor.current() ?? stale()) });
  if (typeof stamp.processInstance !== 'string' || !stamp.processInstance.trim() || !Number.isSafeInteger(stamp.generation) || stamp.generation < 0 ||
      stamp.ownerId !== ownerId || stamp.ownerGeneration !== ownerGeneration ||
      (stamp.jobId !== null && (typeof stamp.jobId !== 'string' || !stamp.jobId.trim())) || realpathSync.native(stamp.profile) !== profile) stale();
  const writer = randomUUID();
  const ticket = (id = ''): Ticket => Object.freeze({ ...stamp, id, writer, nonce: randomUUID() });
  const path = dbSlimmingRequestPath(profile);
  let ownership: Ticket | undefined;
  let releasing: Promise<void> | undefined;
  let busy = false;
  let cancelled = false;
  let accepted: symbol | undefined;
  let withdrawn: symbol | undefined;
  let published: string | undefined;
  let intended: DbSlimmingRequestRecord | undefined;
  let pending: { registration: Scope['registration']; input: DbSlimmingScheduleInput; epoch: number;
    marker: string; record: DbSlimmingRequestRecord } | undefined;

  function current() {
    const live = executor.current();
    if (!live || source() !== executor || !same(stamp, live) ||
        (live.jobId !== null && live.jobId !== stamp.jobId)) stale();
    return live.jobId;
  }

  function exclusive() {
    if (!ownership || current() !== null || process.env.XDT_PASSIVE_SHARED_USER_DATA === '1') stale();
    executor.assertExclusive(ownership);
  }

  async function select(scope: RequestDocumentScope) {
    const ask = ticket();
    scope.assertCurrent();
    const reply = await executor.selectDirectory(ask, scope);
    verify(ask, reply);
    scope.assertCurrent();
    if (reply.registration !== scope.registration) stale();
    if (!reply.directory) return null;
    const { path, identity } = reply.directory;
    if (!identity) stale();
    return { path, identity };
  }

  async function cancel(scope: Scope) {
    if (busy) stale();
    const id = current();
    if (id === null || cancelled) return { cancelled: false };
    busy = true;
    let admitted = false, open = true;
    try {
      const ask = ticket(id);
      const reply = await executor.cancel(ask, scope.signal, () => {
        if (!open || admitted || current() !== id) stale();
        scope.assertCurrent();
        admitted = true;
      });
      verify(ask, reply);
      if (!admitted || typeof reply.cancelled !== 'boolean') stale();
      cancelled = reply.cancelled;
      scope.deliver();
      return { cancelled };
    } finally { open = busy = false; settleWithdrawal(); }
  }

  async function prepare(scope: RequestDocumentScope) {
    if (!busy || current() !== null || process.env.XDT_PASSIVE_SHARED_USER_DATA === '1') stale();
    scope.assertCurrent();
    if (!ownership) {
      const ask = ticket();
      const reply = await executor.drainPrevious(ask, scope.signal, scope.assertCurrent);
      verify(ask, reply);
      if (reply.stopped !== true || reply.drained !== true) stale();
      ownership = ask;
    }
    exclusive();
    scope.assertCurrent();
  }

  function beforeSchedule(record: DbSlimmingRequestRecord) {
    if (!busy || record.ownerId !== ownerId || (intended && intended !== record)) stale();
    exclusive();
    directory(record);
    for (const name of [path, path + '.bak']) {
      if (lstatSync(name, { bigint: true, throwIfNoEntry: false })) stale();
    }
    intended = record;
  }

  async function schedule(scope: Scope, input: DbSlimmingScheduleInput, run: () => Promise<DbSlimmingScheduleResult>) {
    if (busy || current() !== null || process.env.XDT_PASSIVE_SHARED_USER_DATA === '1') stale();
    busy = true;
    const { scanId, backupEnabled, backupDirectoryGrantId } = input;
    try {
      if (!pending) {
        const epoch = hold();
        const result = await run();
        if (!result.scheduled) return result;
        if (!intended || intended.id !== scanId || !published) stale();
        pending = { registration: scope.registration, input, epoch, marker: published, record: intended };
      }
      const publication = pending;
      if (publication.registration !== scope.registration || publication.input.scanId !== scanId ||
          publication.input.backupEnabled !== backupEnabled ||
          publication.input.backupDirectoryGrantId !== backupDirectoryGrantId) stale();
      function check() {
        exclusive();
        directory(publication.record);
        if (markerIdentity(path) !== publication.marker ||
            JSON.stringify(readDbSlimmingRequest(profile, false)) !== JSON.stringify(publication.record)) stale();
        scope.deliver();
      }
      check();
      const query = ticket(scanId);
      const status = await executor.status(query, scope.signal);
      verify(query, status);
      if (status.status === 'absent') {
        if (accepted) stale();
        const write = () => {
          check();
          if (hold() !== publication.epoch) stale();
          scope.assertCurrent();
        };
        write();
        const ask = ticket(scanId);
        let open = true, admitted = false;
        try {
          const reply = await executor.relaunch(ask, scope.signal, () => {
            if (!open || admitted) stale();
            write();
            admitted = true;
          });
          verify(ask, reply);
          if (!admitted || reply.status !== 'accepted') stale();
        } finally { open = false; }
      } else if (status.status !== 'accepted') stale();
      const acceptance = Symbol('database-maintenance-acceptance');
      accepted = acceptance;
      scope.deliver();
      return { scheduled: true, acceptance };
    } finally { published = intended = undefined; busy = false; settleWithdrawal(); }
  }

  function settleWithdrawal() {
    if (withdrawn && accepted === withdrawn) accepted = undefined;
    withdrawn = undefined;
  }

  async function release() {
    const ask = ticket();
    const reply = await executor.stopAndDrain(ask);
    verify(ask, reply);
    if (reply.stopped !== true || reply.drained !== true) stale();
    leases.delete(lease);
    profiles.delete(root);
  }

  current();
  if (profiles.has(root) || leases.has(lease)) stale();
  profiles.add(root);
  leases.add(lease);
  return { current, prepare, select, cancel, schedule, beforeSchedule,
    withdraw(acceptance: symbol) {
      if (accepted !== acceptance) return;
      if (busy) withdrawn = acceptance;
      else accepted = undefined;
    },
    published(id: string) {
      if (!intended || intended.id !== id || published) stale();
      published = markerIdentity(path);
    },
    release: () => releasing ??= release().catch(error => { releasing = undefined; throw error; }) };
}
