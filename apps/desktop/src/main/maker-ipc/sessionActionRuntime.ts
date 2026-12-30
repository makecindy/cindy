import { isRemoteAgentDeviceSource, isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { parseProviderShareAgentDeviceId } from '../device-link/providerShareGuestCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { withSendToSessionLock } from './sendToSessionLock.js';

export type SessionRuntimeAction = 'rewind' | 'pi-history' | 'compact';

interface StoredSession {
  status: string;
  agentKind: string | null;
  sdkSessionId: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  clearedAt?: number | null;
}

export function createSessionActionRuntime<Row extends StoredSession, Live>(deps: {
  getLive(sessionId: string): Live | undefined;
  load(sessionId: string): Promise<Row | undefined>;
  ownerGeneration(): number;
  hasPendingMessageRewind(sessionId: string, clearedAt: number | null): Promise<boolean>;
  resume(sessionId: string, row: Row, assertCurrent: () => void): Promise<Live>;
  close(sessionId: string, live: Live): Promise<void>;
  holdsPendingRewind(live: Live): boolean;
}) {
  const restored = new Map<string, Live>();
  const prepare = async (sessionId: string, action: SessionRuntimeAction): Promise<Live | null> => {
    const generation = deps.ownerGeneration();
    const assertCurrent = () => {
      if (deps.ownerGeneration() !== generation) {
        throwIpcError('PRECONDITION_FAILED', 'Account changed while preparing task history');
      }
    };
    return withSendToSessionLock(sessionId, async () => {
      assertCurrent();
      const live = deps.getLive(sessionId);
      if (live) return live;
      const row = await deps.load(sessionId);
      assertCurrent();
      if (!row) throwIpcError('NOT_FOUND', 'Task no longer exists');
      if (row.status !== 'active') {
        throwIpcError('PRECONDITION_FAILED', 'Task is archived or deleted');
      }
      if (action === 'pi-history' && row.agentKind !== 'pi') return null;
      if (action === 'compact' && row.agentKind !== 'pi' && row.agentKind !== 'codex' && row.agentKind !== 'acp') return null;
      const device = row.remoteHostId ? null : row.agentDeviceId;
      if (isProviderShareAgentDeviceId(device) && !parseProviderShareAgentDeviceId(device)) {
        throwIpcError('PRECONDITION_FAILED', 'Task has no valid shared model source');
      }
      if (action === 'rewind' && row.agentKind === 'acp') return null;
      const remoteAcpCompact = action === 'compact' && row.agentKind === 'acp' && isRemoteAgentDeviceSource(device);
      if (device && row.agentKind !== 'cc' && row.agentKind !== 'codex' && row.agentKind !== 'pi' && !remoteAcpCompact) {
        throwIpcError('PRECONDITION_FAILED', 'Restore this task on the computer that runs it first');
      }
      if (!row.sdkSessionId?.trim() || row.sdkSessionId.startsWith('<')) {
        if (!device && action === 'rewind' && row.agentKind === 'cc'
          && (!row.sdkSessionId || row.sdkSessionId === '<pending>')) return null;
        if (action === 'rewind' && row.sdkSessionId === null
          && (row.agentKind === 'codex' || row.agentKind === 'pi' || row.agentKind === 'cc')) {
          const pendingRewind = await deps.hasPendingMessageRewind(sessionId, row.clearedAt ?? null);
          assertCurrent();
          if (pendingRewind) return null;
        }
        throwIpcError('PRECONDITION_FAILED', 'Task has no native history to restore');
      }
      const resumed = await deps.resume(sessionId, row, assertCurrent);
      if (action !== 'pi-history') restored.set(sessionId, resumed);
      assertCurrent();
      return resumed;
    });
  };
  const release = (sessionId: string, opts?: { rewindCommitted?: boolean }): Promise<void> =>
    withSendToSessionLock(sessionId, async () => {
      const session = restored.get(sessionId);
      if (session === undefined) return;
      restored.delete(sessionId);
      if (opts?.rewindCommitted && deps.holdsPendingRewind(session)) return;
      if (deps.getLive(sessionId) === session) await deps.close(sessionId, session);
    });
  return Object.assign(prepare, { release });
}
