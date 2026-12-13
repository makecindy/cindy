import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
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
import { sessions, mediaBlobs, mediaRefs } from '../../../../desktop/src/main/localDb/schema.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RecordCaller, RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { hostBlobStore, hostChatAttachments, hostMediaIngest, hostMediaJournal } from '../../media-store.js';

type Check = () => void;
type Effects = SessionPatchEffects<RecordOwner>;
type Session = Parameters<Effects['terminalEffects']>[0];
type Lease = NonNullable<RecordOwner['lease']> & { assertDeliveryCurrent?(): void };
type Channel = 'local-db:history:query' | 'local-db:messages:updateContent' |
  `local-db:sessions:${'patch-meta' | 'discard-unused' | 'project-archive' | 'restore-if-archived'}`;

export interface SessionRecordRuntimePorts {
  current(): RecordOwner | null;
  busy(id: string): boolean;
  publish(id: string, patch: Record<string, unknown>): void;
  invalidateSubagents(id: string): void;
  titleWritten(id: string): void;
  linkedCleanup: Effects['linkedCleanup'];
  recycle(id: string, resources: readonly string[], disposition: true | 'keep' | undefined, check: Check): Promise<void>;
  closeShared(id: string, check: Check): Promise<void>;
  statusChanged(row: Session, status: Session['status'] | undefined, preserveFiles: boolean, check: Check): void;
  finish(id: string, status: Session['status'] | undefined, summarize: boolean,
    children: Parameters<Effects['finish']>[6], check: Check): Promise<void>;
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
      ports.publish(id, patch);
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
    function statusChanged(row: Session, status: Session['status'] | undefined, preserve: boolean) {
      try { write(); ports.statusChanged(row, status, preserve, write); }
      catch (error) {
        deliver();
        try { write(); } catch { deliver(); return; }
        throw error;
      }
    }
    const recycle: Effects['recycle'] = (id, resources, disposition, guard) => {
      const check = () => { write(); guard?.(); };
      check();
      return ports.recycle(id, resources, disposition, check);
    };
    const withStatus = createStatusWriteLock(recycle, lock);
    const patch = createSessionPatcher<RecordOwner>({
      withSessionLock: lock, recycle, publish,
      captureOwnerScope: () => original,
      isOwnerScopeCurrent() { deliver(); return true; },
      titleWritten(id) { write(); ports.titleWritten(id); },
      linkedCleanup: () => ports.linkedCleanup(),
      closeShared: id => derived(() => ports.closeShared(id, write)),
      terminalEffects(row, status, _owner, _client, preserve) {
        statusChanged(row, status, preserve);
      },
      finish: (id, status, _owner, _client, parent, summarize, children) =>
        derived(() => ports.finish(id, status, summarize, parent ? children : undefined, write)),
    });
    const sessionsPort = createSessionExecutors(db, id => ports.busy(id), deliver, lock, patch, row => {
      publish(row.id, { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null });
      statusChanged(row, 'active', false);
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
          admitted.commitMedia = (handle, row) => {
            const ledger = drizzle(handle);
            for (const url of hostChatAttachments.collectCindyMediaUrls(row.content)) {
              guard();
              const blob = hostBlobStore.parseBlobUrl(url);
              if (!blob || !hostBlobStore.hasContainedBlobSync(blob.hash, blob.ext))
                throwIpcError('NOT_FOUND', 'Attachment unavailable');
              const key = and(eq(mediaBlobs.hash, blob.hash), eq(mediaBlobs.ext, blob.ext));
              if (!ledger.select().from(mediaBlobs).where(key).get()) throwIpcError('NOT_FOUND', 'Unknown attachment');
              ledger.update(mediaBlobs).set({ isCache: false }).where(key).run();
              if (ledger.select().from(mediaRefs).where(and(eq(mediaRefs.hash, blob.hash),
                eq(mediaRefs.refKind, 'session-attachment'), eq(mediaRefs.refId, id))).get()) continue;
              ledger.insert(mediaRefs).values({ id: randomUUID(), hash: blob.hash, refKind: 'session-attachment',
                refId: id, originSessionId: id, originKind: row.role === 'user' || row.role === 'ask_user' ? 'user' : 'tool',
                createdAt: Date.now() }).run();
            }
          };
          return run(admitted);
        }));
      },
      afterMessageEdit: createMessageEditExecutor(db, deliver, {
        mediaCommitted: true,
        restore: images.restoreTaskImageRows,
        invalidate(id) { deliver(); ports.invalidateSubagents(id); },
        preview: (id, preview) => publish(id, { preview }),
      }),
    } satisfies Partial<AccountRecordPorts>;
    return { records, caller };
  };
}
