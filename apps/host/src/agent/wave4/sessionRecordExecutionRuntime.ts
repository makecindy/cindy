import { realpathSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { withSessionMediaRefLock } from '../../../../desktop/src/main/cindy-media/ledger.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createTaskImageDelivery } from '../../../../desktop/src/main/cindy-media/taskImageDeliveryCore.js';
import { withDeviceOperation } from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { AccountRecordPorts } from '../../../../desktop/src/main/localDb/ipc/accountRecordActionsCore.js';
import { createMessageEditExecutor } from '../../../../desktop/src/main/localDb/ipc/messageEditExecutionCore.js';
import { createHistoryExecutors } from '../../../../desktop/src/main/localDb/ipc/sessionHistoryExecutionCore.js';
import { createSessionExecutors, createSessionPatcher, createStatusWriteLock,
  type SessionPatchEffects } from '../../../../desktop/src/main/localDb/ipc/sessionRecordsExecutionCore.js';
import { invalidateSessionGetFlight } from '../../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RecordCaller, RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { hostChatAttachments, hostMediaIngest, hostMediaJournal } from '../../media-store.js';

type Check = () => void;
type Effects = SessionPatchEffects<RecordOwner>;
type Session = Parameters<Effects['terminalEffects']>[0];
type Lease = NonNullable<RecordOwner['lease']> & { assertDeliveryCurrent?(): void };
type Channel = 'local-db:history:query' | 'local-db:messages:updateContent' |
  `local-db:sessions:${'patch-meta' | 'discard-unused' | 'project-archive' | 'restore-if-archived'}`;

export interface SessionRecordEffects {
  publish(id: string, patch: Record<string, unknown>): void;
  invalidateSubagents(id: string): void;
  activated(row: Session, check: Check): void;
}

export interface SessionRecordLifecycle {
  titleWritten(id: string): void;
  linkedCleanup: Effects['linkedCleanup'];
  recycle(id: string, resources: readonly string[], disposition: true | 'keep' | undefined, check: Check): Promise<void>;
  closeShared(id: string, check: Check): Promise<void>;
  statusChanged(row: Session, status: Session['status'] | undefined, preserveFiles: boolean, check: Check): void;
  finish(id: string, status: Session['status'] | undefined, summarize: boolean,
    children: Parameters<Effects['finish']>[6], check: Check): Promise<void>;
}

type Capability = Exclude<keyof SessionRecordEffects | keyof SessionRecordLifecycle, 'activated'>;

export type SessionRecordRuntimePorts = {
  current(): RecordOwner | null;
  busy(id: string): boolean;
} & Partial<SessionRecordEffects> & Partial<SessionRecordLifecycle>;

const lifecycle = ['titleWritten', 'linkedCleanup', 'recycle', 'closeShared', 'statusChanged', 'finish'] as const satisfies
  readonly (keyof SessionRecordLifecycle)[];
const full = ['publish', ...lifecycle] as const satisfies readonly Capability[];

export const SESSION_RECORD_CAPABILITIES: Readonly<Record<Channel, readonly (Capability | 'activated')[]>> = Object.freeze({
  'local-db:history:query': [],
  'local-db:messages:updateContent': ['publish', 'invalidateSubagents'],
  'local-db:sessions:restore-if-archived': ['publish', 'activated'],
  'local-db:sessions:discard-unused': full,
  'local-db:sessions:patch-meta': full,
  'local-db:sessions:project-archive': full,
});

function present(ports: SessionRecordRuntimePorts, name: Capability | 'activated') {
  if (name === 'activated') return typeof ports.activated === 'function' || typeof ports.statusChanged === 'function';
  return name === 'linkedCleanup' ? typeof ports.linkedCleanup === 'function' : typeof ports[name] === 'function';
}

export function sessionRecordChannelReady(ports: SessionRecordRuntimePorts, channel: Channel): boolean {
  return Object.hasOwn(SESSION_RECORD_CAPABILITIES, channel) && SESSION_RECORD_CAPABILITIES[channel].every(name => present(ports, name));
}

export function readySessionRecordChannels(ports: SessionRecordRuntimePorts): Channel[] {
  return (Object.keys(SESSION_RECORD_CAPABILITIES) as Channel[]).filter(channel => sessionRecordChannelReady(ports, channel));
}

function withLifecycle(ports: SessionRecordRuntimePorts): (SessionRecordLifecycle & Pick<SessionRecordEffects, 'publish'>) | null {
  return full.every(name => present(ports, name)) ? ports as SessionRecordLifecycle & Pick<SessionRecordEffects, 'publish'> : null;
}

interface Request extends RecordCaller {
  readonly signal: AbortSignal;
  registerReplyCheck(check: () => boolean): void;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Session record request expired');
}

export function createSessionRecordExecutionRuntime(ports: SessionRecordRuntimePorts) {
  const history = createHistoryExecutors(true);
  const images = createTaskImageDelivery({
    ...hostMediaJournal, ingestMedia: (...args) => hostMediaIngest.ingestMedia(...args),
  });
  return function capture(channel: Channel, request: Request) {
    if (!sessionRecordChannelReady(ports, channel))
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Session record capability unavailable for ' + channel);
    const { document, origin, signal } = request;
    const original = ports.current() ?? expired();
    const { ownerId, generation, db, clientEpoch, accountDirectory, profile, holdGeneration } = original;
    const lease: Lease = original.lease ?? expired();
    const database = getCurrentDbClientSnapshot();
    const authorized = request.assertAuthorized.bind(request);
    function deliver() {
      const now = ports.current();
      const stamp = getActiveDataOwnerPushStamp();
      if (signal.aborted || request.signal !== signal || !document || document !== request.document || request.sharedTask ||
          origin !== request.origin || !ownerId || isAppSessionBoundaryPending() || stamp.dataOwnerId !== ownerId ||
          stamp.ownerGeneration !== generation || !database || database !== getCurrentDbClientSnapshot() ||
          database.client !== db || database.clientEpoch !== clientEpoch || database.userId !== ownerId ||
          !now || now.db !== db || now.clientEpoch !== clientEpoch || now.generation !== generation ||
          now.ownerId !== ownerId || now.lease !== lease || now.accountDirectory !== accountDirectory ||
          accountDirectory !== ownerScopedUserDataPath() || now.profile !== profile || realpathSync.native(profile) !== lease.profile)
        expired();
      authorized(channel);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    function write() {
      deliver();
      if (ports.current()?.holdGeneration !== holdGeneration) expired();
      lease.assertCurrent();
    }
    deliver();
    request.registerReplyCheck(() => {
      try { deliver(); return true; } catch { return false; }
    });
    const caller: RecordCaller = { document, origin, sharedTask: false, assertAuthorized(key) {
      if (key !== channel) expired();
      deliver();
    } };
    const lock: AccountRecordPorts['withSessionLock'] = (id, task) => withSendToSessionLock(id, async () => {
      write();
      return task();
    });
    const publish = (id: string, patch: Record<string, unknown>) => {
      deliver();
      invalidateSessionGetFlight(id);
      ports.publish!(id, patch);
    };
    async function derived(run: () => Promise<void>) {
      deliver();
      try { write(); await run(); }
      catch (error) {
        deliver();
        try { write(); } catch { deliver(); return; }
        throw error;
      }
      deliver();
    }
    function settle(run: () => void) {
      try { write(); run(); }
      catch (error) {
        deliver();
        try { write(); } catch { deliver(); return; }
        throw error;
      }
    }
    const effects = withLifecycle(ports);
    const recycle: Effects['recycle'] = (id, resources, disposition, guard) => {
      if (!effects) throwIpcError('UNSUPPORTED_CAPABILITY', 'Session resource recycling unavailable');
      const check = () => { write(); guard?.(); };
      check();
      return effects.recycle(id, resources, disposition, check);
    };
    const withStatus = createStatusWriteLock(recycle, lock);
    const patch: ReturnType<typeof createSessionPatcher<RecordOwner>> = effects ? createSessionPatcher<RecordOwner>({
      withSessionLock: lock, recycle, publish,
      captureOwnerScope: () => original,
      isOwnerScopeCurrent() { deliver(); return true; },
      titleWritten(id) { write(); effects.titleWritten(id); },
      linkedCleanup: () => effects.linkedCleanup(),
      closeShared: id => derived(() => effects.closeShared(id, write)),
      terminalEffects(row, status, _owner, _client, preserve) {
        settle(() => effects.statusChanged(row, status, preserve, write));
      },
      finish: (id, status, _owner, _client, parent, summarize, children) =>
        derived(() => effects.finish(id, status, summarize, parent ? children : undefined, write)),
    }) : () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Session record lifecycle unavailable');
    const activated = (row: Session) => settle(() => {
      if (ports.activated) ports.activated(row, write);
      else ports.statusChanged!(row, 'active', false, write);
    });
    const sessionsPort = createSessionExecutors(db, id => ports.busy(id), deliver, lock, patch, row => {
      publish(row.id, { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null, lastTurnInboxPolicy: null });
      activated(row);
    }, deliver);
    const records = {
      ...history, ...sessionsPort,
      patch(id, changes, options) {
        const check = () => { write(); options.beforeWrite(); };
        return withDeviceOperation(check, () => sessionsPort.patch(id, changes, { ...options, beforeWrite: check }));
      },
      async withRestoreLock(id, expected, run) {
        return withStatus(db.drizzle, id, 'active', async () => {
          const [row] = await db.drizzle.select({ status: sessions.status, workingDir: sessions.workingDir,
            remoteHostId: sessions.remoteHostId, workspaceKind: sessions.workspaceKind })
            .from(sessions).where(eq(sessions.id, id)).limit(1);
          write();
          if (!row) throwIpcError('NOT_FOUND', 'Session unavailable');
          if (row.status !== 'archived' || row.workingDir !== expected.workingDir || row.remoteHostId !== expected.remoteHostId ||
              row.workspaceKind !== expected.workspaceKind) return null;
          return withDeviceOperation(write, run);
        }, true, write);
      },
      async withMessageWrite(id, content, check, run) {
        const guard = () => { write(); check(); };
        guard();
        if (!hostChatAttachments.collectCindyMediaUrls(content).length) return run(guard);
        const publication = createMediaPublicationLock(() => lease.profile);
        return publication.withRootLock(() => withSessionMediaRefLock(db.drizzle, id, async () => {
          guard();
          const admitted: Parameters<typeof run>[0] = guard;
          admitted.commitMedia = (handle, row) => hostChatAttachments.commitMessageMediaRefsSync({
            sessionId: id,
            role: row.role,
            content: row.content,
            assertStillValid: guard,
          }, handle);
          return run(admitted);
        }));
      },
      afterMessageEdit: createMessageEditExecutor(db, deliver, {
        mediaCommitted: true,
        restore: images.restoreTaskImageRows,
        invalidate(id) { deliver(); ports.invalidateSubagents!(id); },
        preview: (id, preview) => publish(id, { preview }),
      }),
    } satisfies Partial<AccountRecordPorts>;
    return { records, caller };
  };
}
