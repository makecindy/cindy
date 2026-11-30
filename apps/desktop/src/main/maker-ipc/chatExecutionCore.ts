/**
 * Electron-free invariants shared by Chat Server execution adapters.
 *
 * The transport and Agent dispatch remain adapter responsibilities. This module
 * only owns execution identity, one-shot lifecycle transitions, and bounded
 * context shaping so Desktop and Host cannot grow different rules.
 */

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
 * A late SDK callback, duplicate event, or repeated stop request must not
 * replace the terminal result selected by the first valid boundary.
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

export interface ChatExecutionContextMessage {
  text: string;
  author: string;
}

export interface ChatExecutionContextOptions {
  maxMessages: number;
  maxChars: number;
  omittedLabel?: string;
}

export interface ChatExecutionContextResult<T extends ChatExecutionContextMessage> {
  lines: string[];
  included: T[];
  omitted: boolean;
}

/** Build bounded, deterministic context lines for a model turn. */
export function buildChatExecutionContext<T extends ChatExecutionContextMessage>(
  messages: readonly T[],
  options: ChatExecutionContextOptions,
): ChatExecutionContextResult<T> {
  const newest = messages.slice(-options.maxMessages);
  const included: T[] = [];
  const lines: string[] = [];
  for (const message of newest) {
    const text = message.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    included.push(message);
    const shortened = text.length > options.maxChars ? `${text.slice(0, options.maxChars)}…` : text;
    lines.push(`${message.author}：${shortened}`);
  }
  return { lines, included, omitted: messages.length > newest.length };
}

