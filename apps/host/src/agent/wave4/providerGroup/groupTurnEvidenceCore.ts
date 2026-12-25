import { mixedPoolRecoveryDisposition } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';

type Signals = Parameters<typeof mixedPoolRecoveryDisposition>[0];

export interface HostTurnEvidenceSession {
  getTurnGeneration(): number;
  agentDeviceId?: unknown;
  remoteHostId?: unknown;
}

export interface HostTurnEvidenceEvent {
  type: string;
  source?: string;
  turnScope?: string;
  sessionTurnGeneration?: number;
}

export interface HostTurnEvidencePorts<S extends HostTurnEvidenceSession> {
  getSession(sessionId: string): S | undefined;
  isLocalAccountPoolTurn(sessionId: string): boolean;
  hasLocalAccountGroupBinding(sessionId: string): boolean;
  isTerminalError(event: HostTurnEvidenceEvent): boolean;
}

const DELIVERED = new Set(['text', 'tool_use', 'tool_result', 'tool_result_full', 'image', 'thinking',
  'interaction_request', 'turn_diff', 'agent_task_update']);

export function createHostTurnEvidence<S extends HostTurnEvidenceSession>(ports: HostTurnEvidencePorts<S>) {
  const evidenceBySession = new WeakMap<S, { generation: number; delivered: boolean; failed: boolean }>();
  return {
    record(session: S, event: HostTurnEvidenceEvent): void {
      const generation = event.sessionTurnGeneration ?? session.getTurnGeneration();
      if (event.turnScope === 'background' || generation !== session.getTurnGeneration() || session.agentDeviceId
        || session.remoteHostId || (event.source !== 'codex' && event.source !== 'pi')) return;
      let evidence = evidenceBySession.get(session);
      if (evidence?.generation !== generation) {
        evidence = { generation, delivered: false, failed: false };
        evidenceBySession.set(session, evidence);
      }
      if (DELIVERED.has(event.type)) evidence.delivered = true;
      if (event.type === 'error' && ports.isTerminalError(event)) evidence.failed = true;
    },
    canRetry(sessionId: string, signals: Signals, worker: boolean): boolean {
      const poolTurn = ports.isLocalAccountPoolTurn(sessionId);
      if (!poolTurn && !ports.hasLocalAccountGroupBinding(sessionId)) return true;
      const session = ports.getSession(sessionId);
      const evidence = session ? evidenceBySession.get(session) : undefined;
      return evidence?.generation === session?.getTurnGeneration()
        && mixedPoolRecoveryDisposition(signals, evidence?.delivered, worker && poolTurn) !== null;
    },
  };
}
