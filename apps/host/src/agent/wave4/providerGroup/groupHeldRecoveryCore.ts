import {
  createProviderGroupHeldRecovery,
  createProviderGroupHeldTurnErrors,
  type HeldTurnErrorDetail,
} from '../../../../../desktop/src/main/provider-group/heldTurnErrors.js';
import { createProviderGroupHeldWorkerTerminals } from '../../../../../desktop/src/main/provider-group/heldWorkerTerminals.js';

export interface HostGroupHeldPorts<Row, Terminal extends { orcaTerminal: unknown; groupTerminal: unknown }> {
  capture(sessionId: string, data: unknown, agentMeta: unknown): Row | null;
  persist(sessionId: string, row: Row): void;
  surface(sessionId: string, detail: HeldTurnErrorDetail): void;
  settleFailure(sessionId: string): void;
  releaseHold(sessionId: string, holdId: number): boolean;
  deliverTerminal(sessionId: string, terminal: Terminal, restoredRecovery?: boolean): void;
  bookkeeping: {
    stashSuppressedError(sessionId: string, detail: HeldTurnErrorDetail, attemptToken: number): unknown;
    stashOrcaSuppressedTerminal(sessionId: string, terminal: NonNullable<Terminal['orcaTerminal']>): unknown;
    stashBotGroupSuppressedTerminal(sessionId: string, terminal: NonNullable<Terminal['groupTerminal']>): unknown;
  };
  noteUserAction(sessionId: string): void;
  ownerKey(): string;
  holdGeneration(): number;
  log: { info(message: string, meta?: Record<string, unknown>): void };
}

export function createHostGroupHeldRecovery<Row, Terminal extends { orcaTerminal: unknown; groupTerminal: unknown }>(
  ports: HostGroupHeldPorts<Row, Terminal>,
) {
  const ownerKey = () => `${ports.ownerKey()}:${ports.holdGeneration()}`;
  const stashed = new Map<string, Set<number>>();
  const continuing = new Set<string>();
  const forget = (sessionId: string, holdId: number) => {
    const holds = stashed.get(sessionId);
    holds?.delete(holdId);
    if (holds?.size === 0) stashed.delete(sessionId);
  };
  const remember = (sessionId: string, holdId: number) => {
    const holds = stashed.get(sessionId) ?? new Set<number>();
    holds.add(holdId);
    stashed.set(sessionId, holds);
  };

  const baseErrors = createProviderGroupHeldTurnErrors<Row>({
    capture: ports.capture, persist: ports.persist, surface: ports.surface, settleFailure: ports.settleFailure,
    releaseHold: ports.releaseHold, ownerKey, log: ports.log.info,
  });
  const baseTerminals = createProviderGroupHeldWorkerTerminals<Terminal>({
    deliver: ports.deliverTerminal, ownerKey, log: ports.log.info,
  });
  const errors: typeof baseErrors = {
    stash: (sessionId, holdId, data, agentMeta) => { remember(sessionId, holdId); return baseErrors.stash(sessionId, holdId, data, agentMeta); },
    takeForRecovery: (sessionId, holdId) => { forget(sessionId, holdId); return baseErrors.takeForRecovery(sessionId, holdId); },
    discard: (sessionId, holdId) => { forget(sessionId, holdId); baseErrors.discard(sessionId, holdId); },
    release: (sessionId, holdId) => { forget(sessionId, holdId); baseErrors.release(sessionId, holdId); },
  };
  const terminals: typeof baseTerminals = {
    ...baseTerminals,
    stash: (sessionId, holdId, terminal) => { remember(sessionId, holdId); baseTerminals.stash(sessionId, holdId, terminal); },
    takeForRecovery: (sessionId, holdId) => { forget(sessionId, holdId); return baseTerminals.takeForRecovery(sessionId, holdId); },
    discard: (sessionId, holdId) => { forget(sessionId, holdId); baseTerminals.discard(sessionId, holdId); },
    release: (sessionId, holdId, restored) => { forget(sessionId, holdId); baseTerminals.release(sessionId, holdId, restored); },
  };
  const recovery = createProviderGroupHeldRecovery({
    errors, terminals, settleFailure: ports.settleFailure, ownerKey,
  });

  return {
    errors,
    terminals,
    hasPendingContinuation: recovery.hasPendingContinuation,
    settleContinuation(sessionId: string, dispatched: boolean, restoredRecovery?: boolean) {
      continuing.delete(sessionId);
      recovery.settleContinuation(sessionId, dispatched, restoredRecovery);
    },
    held: {
      release: (sessionId: string, holdId: number) => recovery.release(sessionId, holdId),
      discard: (sessionId: string, holdId: number) => { continuing.add(sessionId); recovery.discard(sessionId, holdId); },
      adopt(sessionId: string, holdId: number, attemptToken: number) {
        const detail = errors.takeForRecovery(sessionId, holdId);
        if (detail) ports.bookkeeping.stashSuppressedError(sessionId, detail, attemptToken);
        const terminal = terminals.takeForRecovery(sessionId, holdId);
        if (terminal?.orcaTerminal) ports.bookkeeping.stashOrcaSuppressedTerminal(sessionId, terminal.orcaTerminal as never);
        if (terminal?.groupTerminal) ports.bookkeeping.stashBotGroupSuppressedTerminal(sessionId, terminal.groupTerminal as never);
      },
      hasWorkerTerminal: (sessionId: string, holdId: number) => terminals.has(sessionId, holdId),
      noteUserAction: ports.noteUserAction,
    },
    settleAll() {
      for (const [sessionId, holds] of [...stashed]) {
        for (const holdId of [...holds]) recovery.release(sessionId, holdId);
      }
      for (const sessionId of [...continuing]) { continuing.delete(sessionId); recovery.settleContinuation(sessionId, false); }
    },
    pendingCount: () => [...stashed.values()].reduce((sum, holds) => sum + holds.size, 0) + continuing.size,
  };
}
