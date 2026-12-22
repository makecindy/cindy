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

export function chatExecutionOperationId(ref: ChatExecutionRef, action: string): string {
  return `chat:${ref.id}:${ref.epoch}:${action}`;
}
