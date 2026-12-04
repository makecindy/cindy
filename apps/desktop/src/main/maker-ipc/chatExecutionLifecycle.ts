export interface ChatExecutionRef {
  id: string;
  epoch: number;
}

export type ChatExecutionLifecycleState =
  | 'claimed'
  | 'dispatched'
  | 'settling'
  | 'settled'
  | 'cancelled';

export interface ChatExecutionLifecycle<TTerminal> {
  readonly ref: ChatExecutionRef;
  readonly state: ChatExecutionLifecycleState;
  readonly terminal: TTerminal | undefined;
  markDispatched(): boolean;
  beginSettlement(terminal: TTerminal, cancelled?: boolean): boolean;
  markSettled(): boolean;
}

/**
 * Creates the one-shot state machine for one server execution epoch.
 *
 * This diagnostic record tracks local transitions independently of delivery.
 * Cancellation is terminal here, even when markSettled runs. A concurrent
 * direct-room handoff can still send a complete receipt while this record
 * remains cancelled. Read the delivery result from the Chat Server receipt.
 */
export function createChatExecutionLifecycle<TTerminal>(ref: ChatExecutionRef): ChatExecutionLifecycle<TTerminal> {
  let state: ChatExecutionLifecycleState = 'claimed';
  let terminal: TTerminal | undefined;
  return {
    ref,
    get state() { return state; },
    get terminal() { return terminal; },
    markDispatched() {
      if (state !== 'claimed') return false;
      state = 'dispatched';
      return true;
    },
    beginSettlement(next, cancelled = false) {
      if (state === 'settled' || state === 'cancelled') return false;
      if (state === 'settling' && !cancelled) return false;
      terminal = next;
      state = cancelled ? 'cancelled' : 'settling';
      return true;
    },
    markSettled() {
      if (state !== 'settling' && state !== 'cancelled') return false;
      if (state === 'settling') state = 'settled';
      return true;
    },
  };
}

/** Stable operation IDs for non-heartbeat execution updates. */
export function chatExecutionOperationId(ref: ChatExecutionRef, action: string): string {
  return `chat:${ref.id}:${ref.epoch}:${action}`;
}
