import type { AgentEvent, Session } from '@cindy/maker-core';
import type { AgentMeta } from '../../../desktop/src/renderer/lib/ccAgent.types.ts';
import {
  claimContextRecoveryTerminal,
  deferContextRecoveryTerminal,
  settleContextRecoveryTerminal,
  type ContextRecoveryTerminalPorts,
} from '../../../desktop/src/main/maker-ipc/contextRecoveryTerminal.ts';
import {
  isAcpPoisonedMediaErrorData,
  isContextOverflowErrorData,
  isOversizedHistoryErrorData,
  isUnsupportedRequestOptionErrorData,
  type createContextOverflowRollover,
  type OverflowClaimResult,
} from '../../../desktop/src/main/maker-ipc/contextOverflowRollover.ts';
import { isTerminalTurnErrorEvent } from '../../../desktop/src/main/maker-ipc/sessionTurnActivityTracker.ts';
import { explicitPorts } from './explicit-ports.ts';

export const RECOVERY_SHUTDOWN_WAIT_MS = 5_000;

type Rollover = Pick<ReturnType<typeof createContextOverflowRollover>, 'claim' | 'tryRecover'>;

export interface RecoveryHistory {
  reserveTurnErrorPersistId: ContextRecoveryTerminalPorts['reserveTurnErrorPersistId'];
  releaseReservedTurnErrorPersistId: ContextRecoveryTerminalPorts['releaseReservedTurnErrorPersistId'];
  onTurnErrorEvent: ContextRecoveryTerminalPorts['onTurnErrorEvent'];
  drain(): Promise<void>;
}

interface Recovering {
  terminal: RecoveryTerminal;
  done: Promise<void>;
  surfacedAtShutdown: boolean;
}

interface HeldBroadcast {
  sessionId: string;
  event: AgentEvent;
  persistId?: string;
  resolvedContent?: unknown;
  fields: Record<string, unknown>;
}

export interface RecoveryTerminal {
  session: Session;
  event: AgentEvent;
  history: RecoveryHistory;
  fields: Record<string, unknown>;
  isStopping: boolean;
  isGatewayProxyTokenRecovery: boolean;
  deferProductTurn?: () => void;
  notifyProductTurn?: () => void;
}

export type HostContextRecovery = ReturnType<typeof createHostContextRecovery>;

export type ContextRecoveryKind =
  | 'context-overflow'
  | 'oversized-history'
  | 'unsupported-request-option'
  | 'acp-poisoned-media';

export function contextRecoveryKind(data: unknown, agentKind?: string): ContextRecoveryKind | null {
  if (isContextOverflowErrorData(data)) return 'context-overflow';
  if (isOversizedHistoryErrorData(data)) return 'oversized-history';
  if (isUnsupportedRequestOptionErrorData(data)) return 'unsupported-request-option';
  if (isAcpPoisonedMediaErrorData(data, agentKind)) return 'acp-poisoned-media';
  return null;
}

export function holdsOverflowBroadcast(
  session: Pick<Session, 'remoteHostId'> & Partial<Pick<Session, 'agentKind'>>,
  event: AgentEvent,
): boolean {
  return !session.remoteHostId && event.type === 'error' && isTerminalTurnErrorEvent(event)
    && (isContextOverflowErrorData(event.data) || isOversizedHistoryErrorData(event.data)
      || isUnsupportedRequestOptionErrorData(event.data)
      || isAcpPoisonedMediaErrorData(event.data, session.agentKind));
}

export function createHostContextRecovery(deps: {
  getRollover(): Rollover | null;
  isRecoverable?(data: unknown, agentKind?: string): boolean;
  publish(sessionId: string, event: AgentEvent, fields: Record<string, unknown>): void;
  isErrorSuppressed?(sessionId: string, event: AgentEvent): boolean;
  log: { warn(message: string, fields?: Record<string, unknown>): void };
}) {
  const held = new Map<string, HeldBroadcast>();
  const recovering = new Map<string, Recovering>();
  const ended = (sessionId: string, entry: Recovering) => {
    if (recovering.get(sessionId) === entry) recovering.delete(sessionId);
  };

  function ports(history: RecoveryHistory, rollover: () => Rollover | null): ContextRecoveryTerminalPorts {
    return explicitPorts<ContextRecoveryTerminalPorts>({
      getRollover: rollover,
      getSuppressedBroadcasts: () => held as unknown as ReturnType<ContextRecoveryTerminalPorts['getSuppressedBroadcasts']>,
      isTerminalTurnErrorEvent: event => isTerminalTurnErrorEvent(event),
      isContextOverflowErrorData: data => isContextOverflowErrorData(data),
      isOversizedHistoryErrorData: data => isOversizedHistoryErrorData(data),
      isUnsupportedRequestOptionErrorData: data => isUnsupportedRequestOptionErrorData(data),
      isAcpPoisonedMediaErrorData: (data, agentKind) => isAcpPoisonedMediaErrorData(data, agentKind),
      reserveTurnErrorPersistId: (...args) => history.reserveTurnErrorPersistId(...args),
      releaseReservedTurnErrorPersistId: (...args) => history.releaseReservedTurnErrorPersistId(...args),
      onTurnErrorEvent: (...args) => history.onTurnErrorEvent(...args),
      broadcastToAllWindows: (_channel, payload) => {
        const broadcast = payload as HeldBroadcast;
        deps.publish(broadcast.sessionId, broadcast.event, {
          ...broadcast.fields, ...(broadcast.persistId ? { persistId: broadcast.persistId } : {}),
        });
      },
      handleAgentIslandEventAfterBroadcast: () => {},
      eventChannel: () => 'agent-event',
      log: deps.log,
    });
  }

  function input(terminal: RecoveryTerminal) {
    const eventAgentMeta = (terminal.event.agentMeta as AgentMeta | null | undefined) ?? null;
    return {
      session: terminal.session,
      event: terminal.event,
      attributedEvent: terminal.event,
      broadcastEvent: terminal.event,
      eventAgentMeta,
      isPlannedUpgradeClose: terminal.isStopping,
      isRemoteAuthRetry: false,
      isGatewayProxyTokenRecovery: terminal.isGatewayProxyTokenRecovery,
      autoResumeSuppressesPersist: deps.isErrorSuppressed?.(terminal.session.id, terminal.event) === true,
      inputClientId: typeof terminal.fields.inputClientId === 'string' ? terminal.fields.inputClientId : undefined,
      persistId: undefined,
    };
  }

  return {
    claim(terminal: RecoveryTerminal): OverflowClaimResult {
      const { session, event } = terminal;
      const holds = holdsOverflowBroadcast(session, event);
      if (holds && deps.isRecoverable && !deps.isRecoverable(event.data, session.agentKind)) return 'idle';
      if (holds) held.set(session.id, { sessionId: session.id, event, fields: terminal.fields });
      const result = claimContextRecoveryTerminal(ports(terminal.history, deps.getRollover), input(terminal));
      deferContextRecoveryTerminal(ports(terminal.history, deps.getRollover), input(terminal), result, () => {
        if (result === 'claimed' || result === 'in-flight') terminal.deferProductTurn?.();
      });
      if (holds && result === 'idle' && held.get(session.id)?.event === event) held.delete(session.id);
      return result;
    },

    settle(terminal: RecoveryTerminal, result: OverflowClaimResult, settled: () => Promise<unknown>): void {
      const rollover = deps.getRollover();
      const sessionId = terminal.session.id;
      const waiting: Rollover | null = rollover && {
        claim: (...args) => rollover.claim(...args),
        tryRecover: (...args) => {
          const entry = { terminal, surfacedAtShutdown: false } as Recovering;
          recovering.set(sessionId, entry);
          const recovery = settled().catch(() => undefined).then(() => rollover.tryRecover(...args)).then(
            recovered => { ended(sessionId, entry); return entry.surfacedAtShutdown || recovered; },
            error => { ended(sessionId, entry); if (entry.surfacedAtShutdown) return true; throw error; });
          entry.done = recovery.then(() => undefined, () => undefined);
          return recovery;
        },
      };
      settleContextRecoveryTerminal(ports(terminal.history, () => waiting), input(terminal), result, () => terminal.notifyProductTurn?.());
    },

    noteRebuilt(sessionId: string): void {
      recovering.delete(sessionId);
    },

    isRecovering(sessionId: string): boolean {
      return recovering.has(sessionId);
    },

    replayClientId(sessionId: string): string | undefined {
      const clientId = recovering.get(sessionId)?.terminal.fields.inputClientId;
      return typeof clientId === 'string' ? clientId : undefined;
    },

    async drainForShutdown(): Promise<void> {
      if (recovering.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, RECOVERY_SHUTDOWN_WAIT_MS); });
      try {
        await Promise.race([Promise.allSettled([...recovering.values()].map(entry => entry.done)), limit]);
      } finally { clearTimeout(timer); }
      await new Promise(resolve => setImmediate(resolve));
      for (const [sessionId, entry] of [...recovering]) {
        recovering.delete(sessionId);
        entry.surfacedAtShutdown = true;
        if (held.get(sessionId)?.event === entry.terminal.event) held.delete(sessionId);
        const { history, event } = entry.terminal;
        const payload = event.data as Parameters<RecoveryHistory['onTurnErrorEvent']>[1];
        const agentMeta = (event.agentMeta as AgentMeta | null | undefined) ?? null;
        try {
          const persistId = history.reserveTurnErrorPersistId(sessionId, payload, agentMeta);
          history.onTurnErrorEvent(sessionId, payload, agentMeta, persistId);
          await history.drain();
        } catch (error) {
          deps.log.warn('context recovery error row was not written at shutdown', {
            sessionId, error: error instanceof Error ? error.message : String(error) });
        }
      }
    },
  };
}
