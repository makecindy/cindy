import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { currentDeviceOperation, withDeviceOperation, type ArchiveCommandPorts } from '../../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { isProvisionalSession } from '../../../../desktop/src/main/localDb/provisionalSessions.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { withSessionRouteLock } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import type { RemoteSubscriptionArchiveProtection } from '../../../../desktop/src/main/device-link/subscriptions.js';
import {
  ARCHIVE_CANDIDATE_SELECT,
  IDLE_ARCHIVE_CANDIDATE_SELECT,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from '../../../../desktop/src/main/task-management/eligibility.js';
import { mergeRemoteArchiveProtection } from '../../../../desktop/src/main/task-management/remoteProtectionCore.js';
import {
  isHandoffTakenOverByUser,
  loadBotCreatedIds,
} from '../../../../desktop/src/main/task-management/botArchiveContext.js';
import { createTaskArchiveEngine } from '../../../../desktop/src/main/task-management/engine.js';
import { createTaskArchiveScheduler } from '../../../../desktop/src/main/task-management/scheduler.js';
import { taskManagementScope, taskManagementStore } from '../../../../desktop/src/main/task-management/store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { TaskArchiveNotice, TaskArchiveProtection } from '../../../../desktop/src/shared/taskManagement.js';
import {
  assertHostTaskOwner,
  captureHostTaskWriteAdmission,
  type HostTaskWriteAdmissionDeps,
} from '../provisional-session-commit.js';
import { createHostTaskRestore } from '../task-restore.js';

export interface TaskArchiveDocument {
  readonly id: string;
  readonly generation: number;
}

export interface TaskArchiveRuntime {
  busy(id: string): boolean;
  waiting(id: string): boolean;
  pending(id: string): Promise<boolean>;
}

export interface DeviceTaskOperationPorts {
  authority: HostTaskWriteAdmissionDeps;
  documents(): readonly TaskArchiveDocument[];
  runtime(): TaskArchiveRuntime | null;
  remoteProtection(): RemoteSubscriptionArchiveProtection;
  hostDrafts(): readonly string[];
  onRemoteProtectionRelaxed(listener: () => void): () => void;
  canRun(): boolean;
  notice(value: TaskArchiveNotice): void;
  changed(ownerId: string): void;
  publish(event: Record<string, unknown>): void;
  warn(message: string): void;
  now?(): number;
  yieldToUser?(): Promise<void>;
}

export interface DeviceArchiveOwner {
  ports: ArchiveCommandPorts;
  owner: { ownerId: string; ownerGeneration: number };
  assertCurrent(): void;
}

const unavailable: ArchiveProtection = { ready: false, viewed: new Set(), drafts: new Set(), remoteUnknown: false };

export function createDeviceTaskOperations(ports: DeviceTaskOperationPorts) {
  const { authority } = ports;
  const now = ports.now ?? Date.now;
  const reports = new Map<string, { generation: number; scope: string; value: TaskArchiveProtection }>();
  const owners = new Map<string, { stamp: HostIpcOwnerStamp; owner: DeviceArchiveOwner }>();

  const ownerScope = () => {
    const scope = taskManagementScope();
    const stamp = authority.readOwnerStamp();
    const db = getCurrentDbClientSnapshot();
    if (authority.isOwnerBoundaryPending() || !stamp.dataOwnerId || !db || db.userId !== stamp.dataOwnerId)
      throw new Error('TASK_ARCHIVE_DATABASE_NOT_READY');
    return `${scope}:${db.clientEpoch}`;
  };
  const currentOwnerScope = () => {
    try {
      return ownerScope();
    } catch {
      return null;
    }
  };
  const isOpen = (document: TaskArchiveDocument) =>
    ports.documents().some((open) => open.id === document.id && open.generation === document.generation);
  const runtime = ports.runtime;
  const busy = (id: string) => runtime()?.busy(id) ?? true;
  const read = (id: string, db = getDbClient()) =>
    db.queryOne<ArchiveCandidateRow>(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]);

  function protection(): ArchiveProtection {
    if (!runtime()) return unavailable;
    let scope: string;
    try {
      scope = taskManagementScope();
    } catch {
      return unavailable;
    }
    const viewed = new Set<string>();
    const drafts = new Set<string>();
    const documents = ports.documents();
    let ready = documents.length > 0;
    for (const document of documents) {
      const report = reports.get(document.id);
      if (!report || report.generation !== document.generation || report.scope !== scope) {
        ready = false;
        continue;
      }
      report.value.viewed.forEach((id) => viewed.add(id));
      report.value.drafts.forEach((id) => drafts.add(id));
    }
    return mergeRemoteArchiveProtection(
      { ready, viewed, drafts },
      {
        readRemoteSubscriptionProtection: () => ports.remoteProtection(),
        readHostDraftSessionKeys: () => ports.hostDrafts(),
      },
    );
  }

  const restorer = createHostTaskRestore({ getOwner: currentOwnerScope, publish: ports.publish });

  const engine = createTaskArchiveEngine({
    scope: () => `${ownerScope()}:${authority.profileHoldGeneration()}`,
    ownerId: () => authority.readOwnerStamp().dataOwnerId!,
    settings: taskManagementStore.read,
    restoredAt: taskManagementStore.restoredAt,
    canRun: ports.canRun,
    countActive: async () => {
      const row = await getDbClient().queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM sessions WHERE status = 'active'",
      );
      return row?.count ?? 0;
    },
    list: (afterId) =>
      getDbClient().query<ArchiveCandidateRow>(
        `${IDLE_ARCHIVE_CANDIDATE_SELECT} WHERE s.status = 'active' AND s.id > ? ORDER BY s.id LIMIT 128`,
        [afterId],
      ),
    read: (id) => getDbClient().queryOne<ArchiveCandidateRow>(`${IDLE_ARCHIVE_CANDIDATE_SELECT} WHERE s.id = ?`, [id]),
    protection,
    busy: (id) => busy(id) || isProvisionalSession(id),
    waiting: (id) => runtime()?.waiting(id) ?? true,
    pending: (id) => runtime()?.pending(id) ?? Promise.resolve(true),
    withLock: withSessionRouteLock,
    async archive(id, cutoff, beforeWrite) {
      const db = getDbClient();
      const scope = ownerScope();
      const assertIdle = () => {
        const live = runtime();
        const guard = protection();
        if (!live || !guard.ready || guard.remoteUnknown || guard.viewed.has(id) || guard.drafts.has(id) ||
            isProvisionalSession(id) || live.busy(id) || live.waiting(id)) {
          throw new Error('TASK_ARCHIVE_NO_LONGER_IDLE');
        }
        return live;
      };
      const live = assertIdle();
      if (await live.pending(id)) throw new Error('TASK_ARCHIVE_NO_LONGER_IDLE');
      assertIdle();
      beforeWrite();
      authority.assertWritable();
      if (ownerScope() !== scope || getDbClient() !== db) throw new Error('TASK_ARCHIVE_DATABASE_NOT_READY');
      const result = await db.tx('sessions.setTerminalStatus', {
        sessionId: id,
        status: 'archived',
        idleArchiveCutoff: cutoff,
      });
      cleanupSessionRuntimeForTerminalStatus(id, 'archived');
      const row = await read(id, db);
      if (!row || row.status !== 'archived') throw new Error('TASK_ARCHIVE_NOT_COMMITTED');
      if (currentOwnerScope() === scope) {
        ports.publish({
          type: 'session_changed', action: 'update', sessionId: id, status: 'archived',
          patch: {
            status: 'archived',
            archivedAt: result.archivedAt === null ? null : new Date(result.archivedAt).toISOString(),
            snoozedAt: null, snoozedUntil: null,
          },
        });
      }
      return row.updatedAt;
    },
    restore: (id, beforeWrite) =>
      restorer.restoreTaskToActive(id, {
        assertAdmitted: () => {
          beforeWrite();
          authority.assertWritable();
        },
      }),
    notice: ports.notice,
    now,
    warn: () => ports.warn('Idle task archive check skipped or interrupted'),
    loadBotCreatedIds: () => loadBotCreatedIds(),
    isUserTakenOver: (id) => isHandoffTakenOverByUser(id),
    ...(ports.yieldToUser ? { yieldToUser: ports.yieldToUser } : {}),
  });

  const scheduler = createTaskArchiveScheduler({
    check: engine.check,
    settled: engine.settled,
    invalidate: engine.invalidate,
    warn: () => ports.warn('Idle task archive scheduling interrupted'),
  });

  function refreshReadiness(): void {
    let ready = false;
    try {
      ready = Boolean(runtime() && ports.canRun() && protection().ready);
    } catch {
      ready = false;
    }
    scheduler.setReady(ready);
  }

  function requestCheck(force = true): void {
    refreshReadiness();
    if (!force && !engine.isCheckDue()) return;
    scheduler.request(force);
  }

  const disposeRemoteProtectionListener = ports.onRemoteProtectionRelaxed(() => {
    requestCheck(false);
  });

  function createOwner(document: TaskArchiveDocument, stamp: HostIpcOwnerStamp): DeviceArchiveOwner {
    const ownerId = stamp.dataOwnerId!;
    const assertCurrent = () => {
      assertHostTaskOwner(authority, stamp);
      if (!isOpen(document)) throwIpcError('PRECONDITION_FAILED', 'Task management document changed');
    };
    return {
      owner: { ownerId, ownerGeneration: stamp.ownerGeneration },
      assertCurrent,
      ports: {
        read: taskManagementStore.read,
        preview: engine.preview,
        undo(batch, check) {
          const admitted = captureHostTaskWriteAdmission(authority, { owner: stamp });
          return withDeviceOperation(admitted, () => engine.undo(batch, () => {
            check();
            admitted();
          }));
        },
        async settings(patch) {
          const operation = currentDeviceOperation();
          const admitted = captureHostTaskWriteAdmission(authority, { owner: stamp });
          const assertWrite = () => {
            operation?.();
            assertCurrent();
            admitted();
          };
          assertWrite();
          const scope = taskManagementScope();
          engine.invalidate();
          const value = patch === null
            ? await taskManagementStore.reset(assertWrite)
            : await taskManagementStore.update(patch, assertWrite);
          operation?.();
          assertCurrent();
          if (scope !== taskManagementScope()) throwIpcError('PRECONDITION_FAILED', 'Task owner changed');
          ports.changed(ownerId);
          refreshReadiness();
          scheduler.request();
          return value;
        },
        protect(value) {
          assertCurrent();
          if (value.ownerId !== ownerId || value.ownerGeneration !== stamp.ownerGeneration)
            throwIpcError('PRECONDITION_FAILED', 'Task owner changed');
          reports.set(document.id, { generation: document.generation, scope: taskManagementScope(), value });
          refreshReadiness();
        },
        changed: () => ports.changed(ownerId),
      },
    };
  }

  return {
    archiveOwner(document: TaskArchiveDocument): DeviceArchiveOwner | null {
      if (!isOpen(document) || authority.isOwnerBoundaryPending()) return null;
      const stamp = authority.readOwnerStamp();
      if (!stamp.dataOwnerId) return null;
      const key = `${document.id}\u0000${document.generation}`;
      const cached = owners.get(key);
      if (cached && cached.stamp.dataOwnerId === stamp.dataOwnerId &&
          cached.stamp.ownerGeneration === stamp.ownerGeneration) return cached.owner;
      const captured = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
      const owner = createOwner(document, captured);
      owners.set(key, { stamp: captured, owner });
      return owner;
    },
    retire(documentId: string): void {
      reports.delete(documentId);
      for (const key of owners.keys()) if (key.startsWith(`${documentId}\u0000`)) owners.delete(key);
      refreshReadiness();
    },
    ownerChanged(): void {
      reports.clear();
      owners.clear();
      engine.invalidate();
      refreshReadiness();
    },
    check: (force = true) => engine.check(force),
    settled: engine.settled,
    readArchiveProtection: protection,
    refreshReadiness,
    requestCheck,
    dispose(): void {
      disposeRemoteProtectionListener();
      scheduler.setReady(false);
      reports.clear();
      owners.clear();
    },
  };
}
