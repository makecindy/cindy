import { SessionLanes, type SessionLane, type SessionSendOptions } from './lanes.js';
import type { SessionWire } from '../types.js';

export type SessionResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export interface SessionRequest { id: string; channel: string; args: unknown[]; lane: SessionLane; extra?: Record<string, unknown> }

type Message =
  | { t: 'open'; id: string; payload: unknown }
  | { t: 'accept'; id: string; payload: unknown; at?: number }
  | { t: 'reject'; id: string; code: string; message: string }
  | { t: 'close'; reason: string }
  | { t: 'invoke'; id: string; channel: string; args: unknown[]; x?: Record<string, unknown>; at?: number; ms?: number; deadline?: number }
  | { t: 'cancel'; id: string }
  | { t: 'result'; id: string; result: SessionResult; at?: number }
  | { t: 'push'; channel: string; payload: unknown }
  | { t: 'presence'; payload: unknown };

export type SessionRole = 'both' | 'call' | 'serve';
const SENDS: Record<Exclude<SessionRole, 'both'>, ReadonlySet<string>> = {
  call: new Set(['open', 'invoke', 'cancel', 'close']),
  serve: new Set(['accept', 'reject', 'result', 'push', 'close']),
};
const RECEIVES: Record<Exclude<SessionRole, 'both'>, ReadonlySet<string>> = { call: SENDS.serve, serve: SENDS.call };

export interface SessionPeerOptions {
  wire: SessionWire;
  canStartRequest?(): boolean;
  role?: SessionRole;
  bodies?: boolean;
  laneFor(channel: string, background?: boolean): SessionLane;
  onOpen?(id: string, payload: unknown): void | Promise<void>;
  onClose?(reason: string): void | Promise<void>;
  onRequest?(request: SessionRequest): void | Promise<void>;
  onPush?(channel: string, payload: unknown): void | Promise<void>;
  onPresence?(payload: unknown): void | Promise<void>;
  onDrain?(): void;
  onResultDropped?(id: string): void;
  onBroken?(code: string): void;
}

export type SessionHandlers = Omit<SessionPeerOptions, 'wire' | 'laneFor' | 'role' | 'canStartRequest'>;
export interface SessionConfig {
  laneFor(channel: string, background?: boolean): SessionLane;
  handlers(deviceId: string): SessionHandlers;
  delegatedOnly?: boolean;
}

export interface SessionRequestOptions {
  timeoutMs?: number; background?: boolean; lane?: SessionLane; extra?: Record<string, unknown>;
  id?: string;
  unordered?: boolean;
  onSettled?(result: SessionResult): void;
  onResultStarted?(): void;
  onResultProgress?(complete: boolean): void;
}
export type SessionOpenOutcome = { opened: unknown } | { error: Error };

export type SessionHandle = Pick<SessionPeer, 'open' | 'accept' | 'reject' | 'close' | 'presence' | 'request' | 'respond' | 'push'
  | 'dispose' | 'bufferedAmount' | 'closedReason' | 'cancelRequest' | 'canStartRequest'>;

interface Pending {
  resolve(result: SessionResult): void; timer: ReturnType<typeof setTimeout> | null; written: boolean;
  sentAt: number;
  progressAt?: number;
  progressNotifiedAt?: number;
  onResultStarted?(): void;
  onResultProgress?(complete: boolean): void;
  complete?: boolean;
}

export const RESULT_STALL_MS = 15_000;
export const EXPIRED_BEFORE_DELIVERY = 'request expired before delivery';

const MAX_CANCELLED_REQUESTS = 1024;
const MAX_RESULT_CLOCK_ANCHOR_RTT_MS = 2_000;

let nextId = 0;
const newId = () => `s${Date.now().toString(36)}-${(++nextId).toString(36)}`;
export const newSessionRequestId = newId;

export class SessionPeer {
  private readonly lanes: SessionLanes;
  private readonly pending = new Map<string, Pending>();
  private readonly opening = new Map<string, { resolve(payload: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; sentAt: number }>();
  private readonly inboundLane = new Map<string, SessionLane>();
  private broken: string | null = null;
  private readonly cancelled = new Set<string>();
  private receivedAt = 0;
  private readonly cancelledInFlight = new Set<string>();
  private lagFloor: number | null = null;
  private peerClockLowerBound: number | undefined;

  readonly canStartRequest?: () => boolean;

  constructor(private readonly options: SessionPeerOptions) {
    this.canStartRequest = options.canStartRequest;
    const openBody = options.bodies ? options.wire.openBody?.bind(options.wire) : undefined;
    this.lanes = new SessionLanes({
      write: (lane, bytes) => options.wire.write(lane, bytes),
      deliver: (message, lane) => this.deliver(message as Message, lane),
      onError: (error) => this.dispose(error.message),
      ...(openBody ? { openBody } : {}),
      onProgress: (id, received, total) => this.progress(id, received >= total),
      onInlineResult: (id, complete) => {
        this.resultStarted(id);
        this.reportResultProgress(id, complete);
      },
    });
    options.wire.onData((lane, bytes) => { this.receivedAt = performance.now(); this.lanes.receive(lane, bytes); });
    options.wire.onBody?.((key, bytes) => { this.receivedAt = performance.now(); this.lanes.receiveBody(key, bytes); });
    options.wire.onDrain?.(() => options.onDrain?.());
  }

  get bufferedAmount(): number { return this.options.wire.bufferedAmount; }
  get closedReason(): string | null { return this.broken; }

  open(payload: unknown, timeoutMs: number, onSettled?: (outcome: SessionOpenOutcome) => void): Promise<unknown> {
    const fail = (error: Error) => { onSettled?.({ error }); return Promise.reject(error); };
    if (this.broken) return fail(new SessionError(this.broken, 'session closed'));
    if (!this.maySend('open')) return fail(forbidden('open'));
    const id = newId();
    return new Promise((resolve, reject) => {
      const accepted = (opened: unknown) => { onSettled?.({ opened }); resolve(opened); };
      const refused = (error: Error) => { onSettled?.({ error }); reject(error); };
      const sentAt = performance.now();
      const timer = setTimeout(() => { this.opening.delete(id); refused(new SessionError('LINK_TIMEOUT', 'no answer to session open')); }, timeoutMs);
      this.opening.set(id, { resolve: accepted, reject: refused, timer, sentAt });
      try {
        this.send('control', 'control', { t: 'open', id, payload });
      } catch (error) {
        if (!this.opening.delete(id)) return;
        clearTimeout(timer);
        refused(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  accept(id: string, payload: unknown): void { this.send('control', 'control', { t: 'accept', id, payload, at: performance.now() }); }
  reject(id: string, code: string, message: string): void { this.send('control', 'control', { t: 'reject', id, code, message }); }
  close(reason: string): void { if (!this.broken) this.send('control', 'control', { t: 'close', reason }, { afterEarlier: true }); }
  presence(payload: unknown): void { if (!this.broken) this.send('control', 'control', { t: 'presence', payload }); }

  request(channel: string, args: unknown[], options: SessionRequestOptions = {}): Promise<SessionResult> {
    const settled = (result: SessionResult) => { options.onSettled?.(result); return Promise.resolve(result); };
    if (this.broken) return settled(failure(this.broken, 'session closed'));
    if (!this.maySend('invoke')) return settled(failure('FORBIDDEN', forbidden('invoke').message));
    const id = options.id ?? newId();
    if (this.pending.has(id)) return settled(failure('NOT_SENT', 'request id already in flight on this session'));
    const lane = options.lane ?? this.options.laneFor(channel, options.background);
    return new Promise<SessionResult>((done) => {
      const now = performance.now();
      const resolve = (result: SessionResult) => { options.onSettled?.(result); done(result); };
      const entry: Pending = { resolve, timer: null, written: false, sentAt: now, onResultStarted: options.onResultStarted,
        onResultProgress: options.onResultProgress };
      const timeoutMs = options.timeoutMs;
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => this.expire(id, entry, `no result within ${timeoutMs}ms`), timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        const deadline = timeoutMs !== undefined && this.peerClockLowerBound !== undefined
          ? now + timeoutMs + this.peerClockLowerBound : undefined;
        this.send(lane, 'request', { t: 'invoke', id, channel, args, ...(options.extra ? { x: options.extra } : {}),
          at: Math.round(now),
          ...(timeoutMs !== undefined ? { ms: timeoutMs } : {}),
          ...(deadline !== undefined ? { deadline } : {}) },
        { unordered: options.unordered });
        entry.written = true;
      } catch (error) {
        this.settle(id, failure(error instanceof Error && error.message === 'PAYLOAD_TOO_LARGE' ? 'PAYLOAD_TOO_LARGE' : 'NOT_SENT', String(error)));
      }
    });
  }

  respond(id: string, result: SessionResult): void {
    if (this.cancelledInFlight.delete(id)) { this.inboundLane.delete(id); this.options.onResultDropped?.(id); return; }
    const lane = this.inboundLane.get(id) ?? 'normal';
    this.send(lane, 'result', { t: 'result', id, result, at: performance.now() }, { id });
    this.inboundLane.delete(id);
  }

  cancelRequest(id: string): void {
    const entry = this.pending.get(id);
    if (entry) this.expire(id, entry, 'request was cancelled');
  }

  private expire(id: string, entry: Pending, message: string): void {
    if (this.pending.get(id) !== entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.written && !this.broken) {
      try { this.send('control', 'control', { t: 'cancel', id }); } catch { }
    }
    entry.resolve(failure('INVOKE_TIMEOUT', message));
  }

  private resultStarted(id: string, entry = this.pending.get(id)): void {
    if (!entry?.onResultStarted) return;
    const notify = entry.onResultStarted;
    entry.onResultStarted = undefined;
    queueMicrotask(() => {
      if (this.pending.get(id) === entry) notify();
    });
  }

  private reportResultProgress(id: string, complete: boolean, entry = this.pending.get(id)): void {
    if (!entry?.onResultProgress) return;
    const now = performance.now();
    if (!complete && entry.progressNotifiedAt !== undefined && now - entry.progressNotifiedAt < 500) return;
    entry.progressNotifiedAt = now;
    const notify = entry.onResultProgress;
    if (complete) entry.onResultProgress = undefined;
    queueMicrotask(() => {
      if (this.pending.get(id) === entry) notify(complete);
    });
  }

  private progress(id: string, complete: boolean): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    const first = entry.progressAt === undefined;
    entry.progressAt = performance.now();
    entry.complete ||= complete;
    this.reportResultProgress(id, complete, entry);
    if (!first) return;
    this.resultStarted(id, entry);
    if (!entry.timer) return;
    clearTimeout(entry.timer);
    const check = () => {
      const idle = performance.now() - (entry.complete ? Math.max(entry.progressAt!, this.receivedAt) : entry.progressAt!);
      if (idle >= RESULT_STALL_MS) this.expire(id, entry, `result stalled for ${RESULT_STALL_MS}ms`);
      else entry.timer = setTimeout(check, RESULT_STALL_MS - idle);
    };
    entry.timer = setTimeout(check, RESULT_STALL_MS);
  }

  push(channel: string, payload: unknown): void { this.send('normal', 'push', { t: 'push', channel, payload }); }

  dispose(code: string): void {
    if (this.broken) return;
    this.broken = code;
    this.lanes.close();
    const writtenCode = code === 'SESSION_REPLACED' ? 'SESSION_REPLACED' : 'DEVICE_OFFLINE';
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve(failure(entry.written ? writtenCode : 'NOT_SENT', `session ${code}`));
    }
    for (const [id, open] of this.opening) { clearTimeout(open.timer); this.opening.delete(id); open.reject(new SessionError(writtenCode, `session ${code}`)); }
    this.inboundLane.clear();
    this.cancelledInFlight.clear();
    this.options.onBroken?.(code);
  }

  private send(lane: SessionLane, kind: 'control' | 'request' | 'result' | 'push', message: Message, options?: SessionSendOptions): SessionLane {
    if (this.broken) throw new SessionError(this.broken, 'session closed');
    if (!this.maySend(message.t)) throw forbidden(message.t);
    return this.lanes.send(lane, kind, message, options);
  }

  private maySend(type: Message['t']): boolean {
    const role = this.options.role ?? 'both';
    return role === 'both' || SENDS[role].has(type);
  }

  private observePeerClock(
    source: 'accept' | 'result',
    peerAt: unknown,
    recvMono: number,
    sentMono?: number,
  ): void {
    if (typeof peerAt !== 'number' || !Number.isFinite(peerAt)) return;
    const sampleLower = peerAt - recvMono;
    const sampleUpper = sentMono !== undefined ? peerAt - sentMono : undefined;
    const tightSample = sentMono !== undefined && recvMono - sentMono <= MAX_RESULT_CLOCK_ANCHOR_RTT_MS;
    if (this.peerClockLowerBound !== undefined && sampleUpper !== undefined && this.peerClockLowerBound > sampleUpper) {
      this.peerClockLowerBound = sampleLower;
      return;
    }
    if (this.peerClockLowerBound === undefined) {
      if (source === 'accept' || tightSample) this.peerClockLowerBound = sampleLower;
      return;
    }
    if (sampleLower > this.peerClockLowerBound) {
      this.peerClockLowerBound = sampleLower;
    }
  }

  private isExpired(message: { id: string; at?: unknown; ms?: unknown; deadline?: unknown }): boolean {
    if (typeof message.deadline === 'number' && Number.isFinite(message.deadline)) {
      return performance.now() >= message.deadline;
    }
    const arrivedLag = lag(message);
    if (arrivedLag === null) return false;
    this.lagFloor = this.lagFloor === null ? arrivedLag : Math.min(this.lagFloor, arrivedLag);
    return typeof message.ms === 'number' && arrivedLag - this.lagFloor >= message.ms;
  }

  private settle(id: string, result: SessionResult): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(result);
  }

  private deliver(message: Message, arrivedOn: SessionLane): void | Promise<void> {
    const role = this.options.role ?? 'both';
    if (role !== 'both' && !RECEIVES[role].has(message?.t)) return;
    switch (message?.t) {
      case 'invoke': {
        if (typeof message.id !== 'string' || typeof message.channel !== 'string' || !Array.isArray(message.args)) return;
        if (this.cancelled.delete(message.id)) return;
        if (this.isExpired(message)) {
          if (this.maySend('result') && !this.broken) {
            try {
              this.send(arrivedOn, 'result', {
                t: 'result', id: message.id,
                result: failure('INVOKE_TIMEOUT', EXPIRED_BEFORE_DELIVERY),
                at: performance.now(),
              });
            } catch { }
          }
          return;
        }
        const onRequest = this.options.onRequest;
        if (!onRequest) return;
        this.inboundLane.set(message.id, arrivedOn);
        const extra = message.x && typeof message.x === 'object' && !Array.isArray(message.x) ? message.x : undefined;
        try {
          const pending = onRequest({ id: message.id, channel: message.channel, args: message.args, lane: arrivedOn, ...(extra ? { extra } : {}) });
          if (pending && typeof (pending as PromiseLike<void>).then === 'function') {
            return Promise.resolve(pending).catch((error) => {
              this.inboundLane.delete(message.id);
              this.cancelledInFlight.delete(message.id);
              throw error;
            });
          }
          return pending;
        } catch (error) {
          this.inboundLane.delete(message.id);
          this.cancelledInFlight.delete(message.id);
          throw error;
        }
      }
      case 'result': {
        const entry = this.pending.get(message.id);
        this.observePeerClock('result', message.at, performance.now(), entry?.sentAt);
        this.settle(message.id, message.result);
        return;
      }
      case 'push': return this.options.onPush?.(message.channel, message.payload);
      case 'open': return this.options.onOpen?.(message.id, message.payload);
      case 'accept': case 'reject': {
        const open = this.opening.get(message.id);
        if (!open) return;
        this.opening.delete(message.id);
        clearTimeout(open.timer);
        if (message.t === 'accept') {
          this.observePeerClock('accept', message.at, performance.now(), open.sentAt);
          open.resolve(message.payload);
        } else open.reject(new SessionError(message.code, message.message));
        return;
      }
      case 'cancel': {
        if (typeof message.id !== 'string') return;
        if (this.lanes.abandonResult(message.id)) return;
        if (this.inboundLane.has(message.id)) {
          if (this.options.bodies) {
            if (this.cancelledInFlight.size >= MAX_CANCELLED_REQUESTS) this.cancelledInFlight.delete(this.cancelledInFlight.values().next().value as string);
            this.cancelledInFlight.add(message.id);
          }
          return;
        }
        if (this.cancelled.size >= MAX_CANCELLED_REQUESTS) this.cancelled.delete(this.cancelled.values().next().value as string);
        this.cancelled.add(message.id);
        return;
      }
      case 'close': return this.options.onClose?.(message.reason);
      case 'presence': return this.options.onPresence?.(message.payload);
    }
  }
}

function lag(message: { at?: unknown; ms?: unknown }): number | null {
  return typeof message.at === 'number' && Number.isFinite(message.at) ? performance.now() - message.at : null;
}

export class SessionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const failure = (code: string, message: string): SessionResult => ({ ok: false, error: { code, message } });
const forbidden = (type: string) => new SessionError('FORBIDDEN', `this side of a one-way session does not send ${type}`);
