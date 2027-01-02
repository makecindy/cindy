import { randomUUID } from 'node:crypto';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { performMessageDeletion } from '../../../desktop/src/main/maker-ipc/messageDeleteHandler.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readLastUserMessageOrigin } from '../../../desktop/src/main/localDb/sessionLastUserMessageOrigin.js';
import { readReplayHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { createHostSessionClose } from '../agent/session-close.js';
import type { createHostAgentHandoffPending } from '../agent/handoff-pending.js';
import { createMessageDeleteRecovery } from '../agent/message-delete-recovery.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type Session = { status: string; agentKind: string; providerId: string | null; model: string; agentDeviceId: string | null };
type Caller = { owner: ReturnType<HostTaskWriteAdmissionDeps['readOwnerStamp']>; signal?: AbortSignal };
type Access = { assert(): void; recheck(): Promise<void> };
export interface MessageTurnPorts {
  admission: HostTaskWriteAdmissionDeps;
  stop: { close: ReturnType<typeof createHostSessionClose>; busy: { forIdleClose(id: string): boolean } };
  getLive(id: string): { isTurnRunning(): boolean } | null | undefined;
  drain(): Promise<void>;
  suspend<T>(id: string, work: () => Promise<T>): Promise<T | undefined>;
  window(id: string, route: Session): Promise<number | null>;
  pending: ReturnType<typeof createHostAgentHandoffPending>;
  publish(event: Record<string, unknown>): void;
  log: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string): void };
}

export function createHostMessageTurn(ports: MessageTurnPorts) {
  const recovery = createMessageDeleteRecovery({
    capture: getCurrentDbClientSnapshot, captureAdmission: () => captureHostTaskWriteAdmission(ports.admission),
    publish: ports.publish, warn: message => ports.log.warn(message),
  });
  async function erase(sessionId: string, clientId: string, caller?: Caller, remote?: Access) {
    const owner = getCurrentDbClientSnapshot();
    if (!owner || owner.userId !== (caller?.owner ?? ports.admission.readOwnerStamp()).dataOwnerId)
      throwIpcError('PRECONDITION_FAILED', 'Task account is not ready');
    const stamp = caller?.owner ?? ports.admission.readOwnerStamp();
    const sameAccount = () => getCurrentDbClientSnapshot() === owner && !ports.admission.isOwnerBoundaryPending()
      && matchesHostIpcOwnerStamp(stamp, ports.admission.readOwnerStamp());
    const admit = captureHostTaskWriteAdmission(ports.admission, caller);
    const check = () => {
      admit();
      remote?.assert();
      if (getCurrentDbClientSnapshot() !== owner) throwIpcError('OWNER_CHANGED', 'Task account changed');
    };
    const checkIdle = () => {
      check();
      if (ports.stop.busy.forIdleClose(sessionId)) throwIpcError('SESSION_RUNNING', 'Task is busy');
    };
    const verify = async () => { checkIdle(); await remote?.recheck(); checkIdle(); };
    const getSession = () => owner.client.queryOne<Session>(
      'SELECT status, agent_kind AS agentKind, provider_id AS providerId, model, agent_device_id AS agentDeviceId FROM sessions WHERE id = ?', [sessionId]);
    check();
    return withSendToSessionLock(sessionId, async () => {
      await verify();
      const result = await ports.suspend(sessionId, () => performMessageDeletion({
        getSessionRow: async () => (await getSession()) ?? null,
        getMessage: async () => {
          check();
          const target = await owner.client.tx('message.deleteTarget', { sessionId, clientId });
          return target && { ...target, id: clientId };
        },
        getLiveSession: ports.getLive,
        hasBackgroundActivity: ports.stop.busy.forIdleClose,
        withCloseSuppressed: (_id, fn) => fn(),
        closeSession: async () => {
          await verify();
          const closed = await ports.stop.close.underLock(sessionId, { onlyIfIdle: true, preserveWorkspace: true }, check);
          if (!closed) throwIpcError('SESSION_RUNNING', 'Task could not be closed');
        },
        drainPersistQueue: ports.drain,
        resolveHandoffWindow: async () => {
          const row = await getSession();
          check();
          return row ? ports.window(sessionId, row) : null;
        },
        listMessagesForContext: () => { check(); return readReplayHistoryPage(sessionId); },
        readPendingHandoffGeneration: id => ports.pending.readGeneration(id),
        setPendingHandoff: (id, handoff, generation) => {
          if (sameAccount()) ports.pending.set(id, handoff, generation);
        },
        commitDeletion: async (_id, clientIds, handoff, _window, handoffCoverage) => {
          await verify();
          const updatedAt = Date.now();
          const committed = await owner.client.tx('message.delete', {
            sessionId, clientIds, requestedClientId: clientId, updatedAt, contextMarker: {
              id: randomUUID(), clientId: 'context-rebuild:' + randomUUID(), createdAt: updatedAt,
              content: JSON.stringify({ handoff, handoffCoverage, consumed: false, reason: 'message-deletion' }),
            },
          }, undefined, checkIdle);
          await recovery.afterDelete(owner, sessionId, committed.messages, check);
          return { sessionId, deletedClientIds: committed.messages.map(row => row.clientId),
            subagentRunIds: committed.subagentRunIds, updatedAt, preview: null };
        },
        onCommitted: async payload => {
          if (!sameAccount()) return;
          const origin = await readLastUserMessageOrigin(owner.client, sessionId).catch(() => {
            ports.log.warn('Failed to refresh user message origin after deletion');
            return undefined;
          });
          if (!sameAccount()) return;
          try {
            ports.publish({ type: 'message_deleted', sessionId, clientId, clientIds: payload.deletedClientIds });
            for (const runId of payload.subagentRunIds) ports.publish({ type: 'subagent_runs_changed', sessionId, runId, created: false, firstForSession: false });
            ports.publish({ type: 'session_changed', sessionId, patch: {
              sdkSessionId: null, updatedAt: new Date(payload.updatedAt).toISOString(), ...origin,
            } });
          } catch { ports.log.warn('Committed message deletion notification deferred'); }
        },
        log: ports.log,
      }, { sessionId, clientId }));
      if (!result) throwIpcError('SESSION_RUNNING', 'Task input could not be suspended');
      return result;
    });
  }
  return { erase, sweep: recovery.sweep };
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly messageTurn: ReturnType<typeof createHostMessageTurn>; }
}

export const makerMessageTurnAssembly = {
  family: 'maker-message-turn',
  ports: { messageTurn: 'eager' },
  resultFields: { 'maker:message:delete': { result: { sessionId: 'required', clientId: 'required', clientIds: 'required' } } },
  replyChannels: ['maker:message:delete', 'maker:turn-change-sets:get'],
  replyScope: (ctx, channel) => channel === 'maker:message:delete' ? captureReplyIdentity(getCurrentDbClientSnapshot)
    : captureReplyIdentity(getCurrentDbClientSnapshot, () => ctx.profileHoldGeneration()),
  bind: ctx => ({
    'maker:message:delete': ([sid, cid], caller) => {
      const authorize = caller.assertCallerAuthorized;
      if (authorize) caller.checkBeforeReply?.(async () => authorize);
      return ctx.messageTurn.erase(sid as string, cid as string, caller);
    },
    'maker:turn-change-sets:get': async ([sid, ids], caller) => {
      const owner = getCurrentDbClientSnapshot();
      if (!owner || owner.userId !== caller.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Task account is not ready');
      const { getTurnChangeSets } = await import('../../../desktop/src/main/turn-change-set/store.js');
      if (getCurrentDbClientSnapshot() !== owner) throwIpcError('OWNER_CHANGED', 'Task account changed');
      return getTurnChangeSets(sid as string, ids as string[], () => owner.client, owner.userId);
    },
  }),
} satisfies HostFamilyAssembly;
