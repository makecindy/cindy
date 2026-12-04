import type { NativeTurnObservation } from '../base-agent.js';
import type { AgentEvent } from '../../types/events.js';

type Observer = NonNullable<ReturnType<NativeTurnObservation['onAccepted']>>;
type Identity = Parameters<NativeTurnObservation['onAccepted']>[0];
const LIMIT = 128;

/** Exact native turn IDs only. No payload buffering, active-turn fallback or wire fields. */
export class NativeTurnObservations {
  private readonly observers = new Map<string, Observer>();
  private readonly seen = new Map<string, NativeTurnObservation>();
  private scope: string | undefined;
  private closed = false;
  private readonly terminalReceipts = new Set<string>();
  private readonly consumedTerminals = new Set<string>();

  private key(threadId: unknown, turnId: unknown): string | undefined {
    return typeof threadId === 'string' && threadId.length > 0 && threadId.length <= 512
      && typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 512
      ? JSON.stringify([threadId, turnId]) : undefined;
  }

  accept(identity: Identity, observation: NativeTurnObservation | undefined): void {
    if (!observation || this.closed) return;
    const key = this.key(identity.threadId, identity.turnId);
    if (key && this.seen.has(key)) return;
    if (key && this.consumedTerminals.has(key)) {
      try { observation.onUnavailable?.('invalid-identity'); } catch { /* A late start ACK cannot reconstruct the native span. */ }
      return;
    }
    if (!key || this.seen.size >= LIMIT) {
      try { observation.onUnavailable?.(!key ? 'invalid-identity' : 'capacity'); } catch { /* fail-soft */ }
      return;
    }
    this.seen.set(key, observation);
    try {
      const observer = observation.onAccepted(identity);
      if (!observer) return;
      this.observers.set(key, observer);
    } catch { /* Observation must never affect an accepted vendor turn. */ }
  }

  observe(event: AgentEvent): void {
    if (!this.scope || event.turnScope === 'background') return;
    try { this.observers.get(this.scope)?.onEvent(event); } catch { /* fail-soft */ }
  }

  /** Continuations inherit only from a provider-proven origin, including after completion. */
  source(threadId: unknown, turnId: unknown): NativeTurnObservation | undefined {
    const key = this.key(threadId, turnId);
    return !this.closed && key ? this.seen.get(key) : undefined;
  }

  /** Only synchronous emissions inherit a notification's explicit native identity. */
  wrap<T extends object>(handlers: T, options: { deferTerminalClose?: boolean } = {}): T {
    const wrapped = { ...handlers };
    for (const name of Object.keys(handlers) as Array<keyof T>) {
      const fn = handlers[name];
      if (typeof fn !== 'function') continue;
      wrapped[name] = ((...args: unknown[]) => {
        const data = args[0] as { threadId?: unknown; turnId?: unknown; turn?: { id?: unknown } } | undefined;
        const key = this.key(data?.threadId, data?.turnId ?? data?.turn?.id);
        if (name === 'turnCompleted' && key && this.terminalReceipts.size < LIMIT) this.terminalReceipts.add(key);
        const previous = this.scope;
        this.scope = key;
        try { return fn.apply(handlers, args); }
        finally {
          this.scope = previous;
          if (name === 'turnCompleted' && key && !options.deferTerminalClose) {
            this.closeOne(key);
          }
        }
      }) as T[keyof T];
    }
    return wrapped;
  }

  /** Deferred handlers re-enter with their provider-proven identity, never current-turn state. */
  withTurn<T>(threadId: unknown, turnId: unknown, run: () => T): T {
    const previous = this.scope;
    this.scope = this.key(threadId, turnId);
    try { return run(); } finally { this.scope = previous; }
  }

  /** Called after business code consumes a terminal; buffered/synthetic terminals cannot close. */
  consumeTerminal(threadId: unknown, turnId: unknown): void {
    const key = this.key(threadId, turnId);
    if (!key || !this.terminalReceipts.has(key)) return;
    if (this.consumedTerminals.size < LIMIT) this.consumedTerminals.add(key);
    this.closeOne(key);
  }

  private closeOne(key: string): void {
    const observer = this.observers.get(key);
    this.observers.delete(key);
    try { observer?.onClosed(); } catch { /* fail-soft */ }
  }

  close(): void {
    this.closed = true;
    for (const key of this.observers.keys()) this.closeOne(key);
    this.seen.clear(); this.terminalReceipts.clear(); this.consumedTerminals.clear();
  }
}
