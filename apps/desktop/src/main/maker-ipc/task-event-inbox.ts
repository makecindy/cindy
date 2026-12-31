import { AsyncLocalStorage } from 'node:async_hooks';

export interface TaskEvent {
  sessionId: string;
  clientId: string;
  assertDispatchCurrent?: () => void;
  isCurrent?: () => boolean;
  revision?: () => number;
}

export interface TaskEventReceipt {
  ok: boolean;
  queuedMessageId?: string;
}

export type TaskEventWithdrawal = 'withdrawn' | 'in-flight' | 'absent';

export interface TaskEventPolicy<T extends TaskEvent> {
  prepare?(sessionId: string): Promise<void>;
  eligible(sessionId: string): boolean;
  deliver(event: T): Promise<TaskEventReceipt>;
  removeDelivered?(sessionId: string, clientId: string): boolean;
  onWaiting?(event: T): void;
  onDelivered?(event: T): void;
}

interface PendingEvent<T> {
  event: T;
  attempts: number;
  sourceHandoff: boolean;
  independentWake?: boolean;
  inSourceContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
}

interface SessionEvents<T> {
  entries: Map<string, PendingEvent<T> | null>;
  timer?: ReturnType<typeof setTimeout>;
  active?: PendingEvent<T>;
  wakeRequested?: boolean;
  fallbackTimer?: boolean;
}

type WaitingInbox = { notifyAvailability(sessionId: string): void };
const waitingInboxes = new Map<string, Set<WaitingInbox>>();

export function notifyTaskInboxAvailability(sessionId: string): void {
  for (const inbox of waitingInboxes.get(sessionId) ?? []) inbox.notifyAvailability(sessionId);
}

export class TaskEventInbox<T extends TaskEvent> {
  private readonly sessions = new Map<string, SessionEvents<T>>();
  private generation = 0;

  constructor(private readonly opts: {
    policy: TaskEventPolicy<T>;
    settleMs: number;
    availabilitySettleMs?: number;
    fallbackDelayMs?: (event: T) => number;
    maxAttempts: number;
    pollWhileBlocked?: boolean | ((sessionId: string) => boolean);
    unref?: boolean;
    log?: {
      debug?(message: string, meta?: Record<string, unknown>): void;
      warn(message: string, meta?: Record<string, unknown>): void;
    };
  }) {}

  enqueue(event: T, front = false): void {
    const { session, entry } = this.retain(event, true);
    if (front && entry) {
      session.entries.delete(event.clientId);
      session.entries = new Map([[event.clientId, entry], ...session.entries]);
    }
  }

  defer(event: T): void {
    const { session } = this.retain(event, true);
    const entry = session.entries.get(event.clientId);
    if (entry) entry.independentWake = true;
    this.wakeAfterDelay(event.sessionId);
  }

  wakeAfterDelay(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !this.next(session)) return;
    this.register(sessionId);
    this.schedule(sessionId, true);
  }

  count(sessionId: string, matches?: (event: T) => boolean): number {
    const entries = this.sessions.get(sessionId)?.entries;
    if (!matches) return entries?.size ?? 0;
    let count = 0;
    for (const entry of entries?.values() ?? []) if (entry && matches(entry.event)) count++;
    return count;
  }

  pending(sessionId: string): T[] {
    const events: T[] = [];
    for (const entry of this.sessions.get(sessionId)?.entries.values() ?? []) {
      if (entry) events.push(entry.event);
    }
    return events;
  }

  findPending(clientId: string): T | undefined {
    for (const session of this.sessions.values()) {
      const event = session.entries.get(clientId)?.event;
      if (event) return event;
    }
  }

  removePending(sessionId: string | undefined, matches: (event: T) => boolean): T[] {
    const removed: T[] = [];
    const sessions = sessionId === undefined ? this.sessions : [[sessionId, this.sessions.get(sessionId)]] as const;
    for (const [id, session] of sessions) {
      if (!session) continue;
      for (const [key, entry] of session.entries) {
        if (entry && matches(entry.event)) {
          session.entries.delete(key);
          removed.push(entry.event);
        }
      }
      this.prune(id, session);
    }
    return removed;
  }

  takeNext(sessionId: string, accept: (event: T) => void, matches?: (event: T) => boolean): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    for (const [id, entry] of session.entries) {
      if (!entry) continue;
      if (entry.inSourceContext(() => entry.event.isCurrent?.() === false)) {
        session.entries.delete(id);
        continue;
      }
      if (matches && !matches(entry.event)) continue;
      entry.inSourceContext(() => {
        entry.event.assertDispatchCurrent?.();
        session.entries.delete(id);
        this.disarm(sessionId, session);
        this.prune(sessionId, session);
        accept(entry.event);
      });
      return true;
    }
    this.prune(sessionId, session);
    return false;
  }

  clear(): void {
    this.generation++;
    for (const [sessionId, session] of this.sessions) {
      this.unregister(sessionId);
      if (session.timer) clearTimeout(session.timer);
      session.entries.clear();
    }
    this.sessions.clear();
  }

  has(sessionId: string, clientId: string): boolean {
    return !!this.sessions.get(sessionId)?.entries.get(clientId);
  }

  private retain(event: T, sourceHandoff = false): { session: SessionEvents<T>; entry?: PendingEvent<T> } {
    const session: SessionEvents<T> = this.sessions.get(event.sessionId) ?? { entries: new Map() };
    this.sessions.set(event.sessionId, session);
    if (session.entries.has(event.clientId) || (!sourceHandoff && session.active?.event.clientId === event.clientId)) {
      return { session };
    }
    const entry: PendingEvent<T> = { event, attempts: 0, sourceHandoff, inSourceContext: AsyncLocalStorage.snapshot() };
    session.entries.set(event.clientId, entry);
    if (!sourceHandoff) this.register(event.sessionId);
    return { session, entry };
  }

  async dispatch(event: T): Promise<TaskEventReceipt> {
    const generation = this.generation;
    await this.prepare(event.sessionId);
    if (generation !== this.generation || event.isCurrent?.() === false) return { ok: false };
    event.assertDispatchCurrent?.();
    const { session, entry } = this.retain(event);
    if (!entry) return this.retained(event);
    if (session.active) {
      session.wakeRequested = true;
      return this.retained(event);
    }
    if (!this.opts.policy.eligible(event.sessionId)) {
      this.opts.policy.onWaiting?.(event);
      return this.retained(event);
    }
    if (this.next(session) !== entry) {
      session.wakeRequested = true;
      this.notifyAvailability(event.sessionId);
      return this.retained(event);
    }
    return this.deliver(session, entry);
  }

  withdrawQueued(sessionId: string, clientId: string): TaskEventWithdrawal {
    const session = this.sessions.get(sessionId);
    if (session?.entries.delete(clientId)) {
      this.prune(sessionId, session);
      return 'withdrawn';
    }
    if (this.opts.policy.removeDelivered?.(sessionId, clientId)) return 'withdrawn';
    return session?.active?.event.clientId === clientId ? 'in-flight' : 'absent';
  }

  notifyAvailability(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.active) {
      session.wakeRequested = true;
      return;
    }
    try {
      const entry = this.next(session);
      if (this.opts.pollWhileBlocked && entry && !entry.inSourceContext(() => this.opts.policy.eligible(sessionId))) return;
    } catch (error) {
      this.opts.log?.debug?.('Task inbox eligibility check failed', { sessionId, error: String(error) });
      return;
    }
    this.schedule(sessionId, false);
  }

  async flushAvailable(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.active) {
      session.wakeRequested = true;
      return;
    }
    await this.drain(sessionId, session);
  }

  private schedule(sessionId: string, fallback: boolean): void {
    const session = this.sessions.get(sessionId);
    const next = session && this.next(session);
    if (!session || !next) return;
    if (session.timer) {
      if (fallback || !session.fallbackTimer || this.opts.availabilitySettleMs === undefined) return;
      clearTimeout(session.timer);
    }
    session.fallbackTimer = fallback;
    session.timer = setTimeout(() => {
      session.timer = undefined;
      void this.drain(sessionId, session).catch(error => {
        this.opts.log?.warn('Task inbox drain failed', { sessionId, error: String(error) });
      });
    }, fallback ? (this.opts.fallbackDelayMs?.(next.event) ?? this.opts.settleMs) : (this.opts.availabilitySettleMs ?? this.opts.settleMs));
    if (this.opts.unref !== false) session.timer.unref?.();
  }

  private next(session: SessionEvents<T>): PendingEvent<T> | undefined {
    for (const entry of session.entries.values()) {
      if (entry) return entry;
    }
  }

  private retained(event: T): TaskEventReceipt {
    return { ok: true, queuedMessageId: event.clientId };
  }

  private prune(sessionId: string, session: SessionEvents<T>): void {
    if (!this.next(session) && session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    if (!session.active && session.entries.size === 0 && this.sessions.get(sessionId) === session) {
      this.sessions.delete(sessionId);
    }
    const current = this.sessions.get(sessionId);
    if (!session.active && !this.next(session) && (!current || current === session)) this.unregister(sessionId);
  }

  private register(sessionId: string): void {
    let waiting = waitingInboxes.get(sessionId);
    if (!waiting) waitingInboxes.set(sessionId, waiting = new Set());
    waiting.add(this);
  }

  private hasIndependentWake(session: SessionEvents<T>): boolean {
    for (const entry of session.entries.values()) {
      if (entry && (entry.independentWake || !entry.sourceHandoff)) return true;
    }
    return false;
  }

  private disarm(sessionId: string, session: SessionEvents<T>): void {
    if (this.hasIndependentWake(session)) {
      this.wakeAfterDelay(sessionId);
      return;
    }
    if (session.timer) clearTimeout(session.timer);
    session.timer = undefined;
    this.unregister(sessionId);
  }

  private unregister(sessionId: string): void {
    const waiting = waitingInboxes.get(sessionId);
    if (waiting?.delete(this) && waiting.size === 0) waitingInboxes.delete(sessionId);
  }

  private async prepare(sessionId: string): Promise<void> {
    try {
      await this.opts.policy.prepare?.(sessionId);
    } catch (error) {
      this.opts.log?.debug?.('Task inbox preparation failed', { sessionId, error: String(error) });
    }
  }

  private async drain(sessionId: string, session: SessionEvents<T>): Promise<void> {
    if (session.active || this.sessions.get(sessionId) !== session) return;
    await this.next(session)?.inSourceContext(() => this.prepare(sessionId));
    if (session.active || this.sessions.get(sessionId) !== session) return;
    for (const [id, entry] of session.entries) {
      if (entry && entry.inSourceContext(() => entry.event.isCurrent?.() === false)) session.entries.delete(id);
    }
    this.prune(sessionId, session);
    const entry = this.next(session);
    if (!entry) return;
    if (!entry.inSourceContext(() => this.opts.policy.eligible(sessionId))) {
      this.opts.policy.onWaiting?.(entry.event);
      const poll = this.opts.pollWhileBlocked;
      if (typeof poll === 'function' ? poll(sessionId) : poll) this.schedule(sessionId, true);
      return;
    }
    await this.deliver(session, entry);
  }

  private async deliver(session: SessionEvents<T>, entry: PendingEvent<T>): Promise<TaskEventReceipt> {
    const { event } = entry;
    const { sessionId, clientId } = event;
    session.entries.delete(clientId);
    session.active = entry;
    if (entry.sourceHandoff) this.disarm(sessionId, session);
    const delivery: { outcome: 'rejected' | 'blocked' | 'stale' } = { outcome: 'rejected' };
    const revision = entry.inSourceContext(() => event.revision?.());
    try {
      try {
        const deliveryEvent = entry.inSourceContext(() => ({ ...event, assertDispatchCurrent: (): void => {
            try {
              if (this.sessions.get(sessionId) !== session || event.isCurrent?.() === false) {
                throw new Error('Task inbox event expired');
              }
              event.assertDispatchCurrent?.();
            } catch (error) {
              delivery.outcome = 'stale';
              throw error;
            }
            if (entry.inSourceContext(() => event.revision?.()) !== revision) {
              delivery.outcome = 'blocked';
              session.wakeRequested = true;
              throw new Error('Task inbox event changed before admission');
            }
            if (!entry.inSourceContext(() => this.opts.policy.eligible(sessionId))) {
              delivery.outcome = 'blocked';
              this.opts.policy.onWaiting?.(event);
              throw new Error('Task is not eligible for event admission');
            }
          },
        }));
        for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(event))) {
          if (key !== 'assertDispatchCurrent' && descriptor.get) Object.defineProperty(deliveryEvent, key, descriptor);
        }
        const result = await entry.inSourceContext(() => this.opts.policy.deliver(deliveryEvent));
        if (result.ok) {
          this.opts.policy.onDelivered?.(event);
          return result;
        }
      } catch (error) {
        if (delivery.outcome === 'stale') throw error;
        this.opts.log?.debug?.('Task inbox delivery deferred', { sessionId, clientId, error: String(error) });
      }
      if (this.sessions.get(sessionId) !== session || entry.inSourceContext(() => event.isCurrent?.() === false)) return { ok: false };
      entry.inSourceContext(() => event.assertDispatchCurrent?.());
      if (delivery.outcome === 'rejected') entry.attempts++;
      if (!session.entries.has(clientId)) {
        if (entry.attempts < this.opts.maxAttempts) session.entries.set(clientId, entry);
        else if (!entry.sourceHandoff) session.entries.set(clientId, null);
      }
      if (entry.attempts >= this.opts.maxAttempts) {
        this.opts.log?.warn('Task inbox delivery exhausted', { sessionId, clientId, attempts: entry.attempts });
      }
      this.opts.policy.onWaiting?.(event);
      return this.retained(event);
    } finally {
      session.active = undefined;
      this.prune(sessionId, session);
      if (this.sessions.get(sessionId) === session) {
        if (session.wakeRequested) {
          session.wakeRequested = false;
          this.notifyAvailability(sessionId);
        }
        if (entry.sourceHandoff && this.hasIndependentWake(session)) this.wakeAfterDelay(sessionId);
      }
    }
  }
}
