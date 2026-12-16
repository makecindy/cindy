import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { assertMemberFence, memberWriter } from '../../../../desktop/src/main/device-link/memberWriteFence.js';
import { ensureDmThread, listDmThreads } from '../../../../desktop/src/main/localDb/botDmThreadOperationsCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { AccountRecordPorts } from '../../../../desktop/src/main/localDb/ipc/accountRecordActionsCore.js';
import { isBotVisibleRemotely } from '../../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { botProfiles, botSessionLinks, sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { createBotPermissionSync } from '../../../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration, ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RecordCaller, RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { createHostEventPersistence } from '../event-persistence.js';

type Check = () => void;
type Root = Parameters<AccountRecordPorts['listTopics']>[0];
type PermissionPorts = Parameters<typeof createBotPermissionSync>[0];
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?: Check };

interface Ports extends PermissionPorts {
  current(): RecordOwner | null;
  caller: RecordCaller & { signal?: AbortSignal };
  captureRootAccess(botId: string, rootSessionId: string): Check;
  readPrimaryRoute: Parameters<typeof ensureDmThread>[0]['readPrimaryRoute'];
  autoResumeHistory(id: string): Pick<ReturnType<typeof createHostEventPersistence>, 'flushAssistantSamplingMetadata'>;
  onCreatedTopic(id: string, subject: string, initialTitle: string): void;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Private conversation changed');
}

export function createBotDmThreadSource(ports: Ports) {
  const initial = ports.current();
  const snapshot = getCurrentDbClientSnapshot() ?? unavailable();
  if (!initial || !initial.ownerId || !initial.lease) unavailable();
  const { ownerId, generation, clientEpoch, db, profile, accountDirectory } = initial;
  const lease: Lease = initial.lease;
  const { caller } = ports;
  const { document, origin, signal } = caller;

  function checkOwner() {
    const now = ports.current();
    if (!now || now.ownerId !== ownerId || now.generation !== generation || now.clientEpoch !== clientEpoch ||
        now.db !== db || now.profile !== profile || now.accountDirectory !== accountDirectory || now.lease !== lease ||
        snapshot !== getCurrentDbClientSnapshot() || snapshot.client !== db || snapshot.clientEpoch !== clientEpoch ||
        snapshot.userId !== ownerId || isOwnerBoundaryPending() || activeDataOwnerId() !== ownerId ||
        ownerGeneration() !== generation || ownerScopedPath() !== accountDirectory) unavailable();
    if (!document || caller.document !== document || caller.origin !== origin || caller.sharedTask ||
        (origin !== 'document' && origin !== 'device') || signal?.aborted || signal !== caller.signal) {
      throwIpcError('PERMISSION_DENIED', 'Private conversation caller retired');
    }
    return now;
  }

  function bind(root: Root, guard: Check, operation: 'ensure' | 'list') {
    const { botId, rootSessionId } = root;
    const { holdGeneration } = checkOwner();
    guard();
    const admission = captureDomainAdmission(profile, lease);
    const assertAccess = ports.captureRootAccess(botId, rootSessionId);
    const readRoot = () => db.withMemberDatabase?.(handle => drizzle(handle)
      .select({ id: botSessionLinks.id, createdAt: sessions.createdAt, hidden: sessions.hiddenAt,
        hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
      .from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.sessionId, rootSessionId),
        eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
        eq(sessions.source, 'bot'), eq(sessions.status, 'active'))).get());
    const original = readRoot();
    function authorized() {
      const now = checkOwner();
      caller.assertAuthorized(`local-db:bots:dm-thread:${operation}`);
      assertAccess();
      const current = readRoot();
      if (!current || !original || current.id !== original.id || current.createdAt !== original.createdAt ||
          (origin === 'device' && (current.hidden !== null || !isBotVisibleRemotely(current)))) {
        throwIpcError('NOT_FOUND', 'Private conversation unavailable');
      }
      return now;
    }
    function write() {
      guard();
      if (authorized().holdGeneration !== holdGeneration) unavailable();
      admission();
    }
    function deliver() {
      authorized();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    function canContinueWriting() {
      deliver();
      if (checkOwner().holdGeneration !== holdGeneration) return false;
      try { admission(); }
      catch (cause) {
        deliver();
        if ((cause as { code?: string }).code === 'WRITER_STILL_RUNNING') return false;
        throw cause;
      }
      return true;
    }
    write();
    return { client: db, guard: write, assertCurrent: write, assertDeliveryCurrent: deliver, canContinueWriting };
  }

  return {
    async assertTopicWriter(botId, remote) {
      checkOwner();
      lease.assertCurrent();
      if (remote !== (origin === 'device') || !db.withMemberDatabase) unavailable();
      if (remote) {
        const [bot] = await db.drizzle.select({ hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
          .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
        checkOwner();
        if (!bot || !isBotVisibleRemotely(bot)) throwIpcError('NOT_FOUND', 'Bot unavailable');
      }
    },
    async ensureTopic(input, guard) {
      const root = { ...input };
      const scope = bind(root, guard, 'ensure');
      let repaired = false;
      const notified = new Map<string, unknown>();
      const permission = createBotPermissionSync({
        getMakerIfReady: () => ports.getMakerIfReady(),
        broadcastSessionPatched(id, patch) {
          scope.assertDeliveryCurrent();
          if (notified.has(id) && notified.get(id) === patch.permissionMode) return;
          notified.set(id, patch.permissionMode);
          ports.broadcastSessionPatched(id, patch);
        },
      }, {
        guard: () => repaired ? scope.assertDeliveryCurrent() : scope.assertCurrent(),
        reconcile(client, sessionId, check) {
          if (client !== db || !client.withMemberDatabase) unavailable();
          const result = client.withMemberDatabase(handle => handle.transaction(() => {
            check();
            scope.assertCurrent();
            const fence = memberWriter.getStore();
            if (fence) assertMemberFence(handle, fence);
            const saved = tx(handle, { name: 'bots.reconcileLanePermission', args: { sessionId } }) as
              { mode: string | null; changed: boolean; canonicalSessionId?: string };
            scope.assertCurrent();
            return saved;
          }).immediate());
          repaired = true;
          return result;
        },
      });
      async function sync(id: string, linked: boolean) {
        if (linked && !scope.canContinueWriting()) return;
        try {
          if (linked) await permission.syncBotLinkedLanePermissions(id);
          else await permission.syncBotLanePermission(id);
        } catch (error) {
          if ((!linked && !repaired) || scope.canContinueWriting()) throw error;
        }
      }
      try {
        return await ensureDmThread({
          ...scope, userDataDir: accountDirectory,
          readPrimaryRoute: config => ports.readPrimaryRoute(config),
          syncBotLanePermission: id => sync(id, false),
          syncBotLinkedLanePermissions: id => sync(id, true),
          onCreated: (...args) => ports.onCreatedTopic(...args),
        }, root);
      } finally { scope.assertDeliveryCurrent(); }
    },
    async listTopics(input, guard) {
      const root = { ...input };
      const scope = bind(root, guard, 'list');
      try {
        return await listDmThreads({
          ...scope,
          flushAssistantSamplingMetadata: (id, check) => ports.autoResumeHistory(id).flushAssistantSamplingMetadata(id, check),
          isTurnRunning: id => ports.getMakerIfReady()?.getSession(id)?.isTurnRunning?.() === true,
        }, root.botId, root.rootSessionId);
      } finally { scope.assertDeliveryCurrent(); }
    },
  } satisfies Pick<AccountRecordPorts, 'assertTopicWriter' | 'ensureTopic' | 'listTopics'>;
}
