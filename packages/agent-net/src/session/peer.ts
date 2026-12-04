/**
 * One Agent-Net session with one peer (docs/agent-net-session-plan.md §10.1): requests with results, pushes, opening
 * and closing the control link, presence. Runs on the three lanes of `SessionLanes` over the peer's encrypted
 * connection; delivery and retransmission belong to the core, so nothing here acknowledges, resends or resets on
 * slowness. Independent of Device Link: it knows channels and payloads only as opaque values, and the caller decides
 * which lane a channel uses (`laneFor`).
 */
import { SessionLanes, type SessionLane, type SessionSendOptions } from './lanes.js';
import type { SessionWire } from '../types.js';

export type SessionResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

/** `extra`: request fields beyond channel and args that the caller's protocol carries (e.g. transfer options). */
export interface SessionRequest { id: string; channel: string; args: unknown[]; lane: SessionLane; extra?: Record<string, unknown> }

type Message =
  | { t: 'open'; id: string; payload: unknown }
  | { t: 'accept'; id: string; payload: unknown; at?: number }
  | { t: 'reject'; id: string; code: string; message: string }
  | { t: 'close'; reason: string }
  // `deadline`: optional deadline on the receiver's monotonic clock, derived from a link acceptance. Older peers use `at` and `ms`.
  | { t: 'invoke'; id: string; channel: string; args: unknown[]; x?: Record<string, unknown>; at?: number; ms?: number; deadline?: number }
  /** The caller gave up on this request (its time limit passed): if it has not been handed to the business yet, it never is. */
  | { t: 'cancel'; id: string }
  | { t: 'result'; id: string; result: SessionResult; at?: number }
  | { t: 'push'; channel: string; payload: unknown }
  | { t: 'presence'; payload: unknown };

/**
 * Which end of the control link this side may be. `both` (the default) between devices that control each other. A session
 * inside a delegation (a guest admitted to one resource) is one-way: `call` on the guest, which opens, requests, cancels
 * and closes; `serve` on the resource's computers, which accept or reject, answer, push and close. A message the peer may
 * not send is dropped before any handler sees it, and this side's own calls outside its role fail with `FORBIDDEN`: the
 * same boundary as the scoped Device Link frames these sessions replace (`scopedRoutes.ts`).
 */
export type SessionRole = 'both' | 'call' | 'serve';
const SENDS: Record<Exclude<SessionRole, 'both'>, ReadonlySet<string>> = {
  call: new Set(['open', 'invoke', 'cancel', 'close']),
  serve: new Set(['accept', 'reject', 'result', 'push', 'close']),
};
const RECEIVES: Record<Exclude<SessionRole, 'both'>, ReadonlySet<string>> = { call: SENDS.serve, serve: SENDS.call };

export interface SessionPeerOptions {
  wire: SessionWire;
  role?: SessionRole;
  /**
   * Session v2: the peer declared `agent-net-session-v2`, so large messages may go on body streams of their own (lanes.ts). This
   * side reads the peer's body streams whenever the wire offers them (it declared v2 itself).
   */
  bodies?: boolean;
  /** Lane for a request channel (and its result). Pushes always use the normal lane in v1 (one order across topics). */
  laneFor(channel: string, background?: boolean): SessionLane;
  /** The peer opened its control link to us (Device Link's `link-open`); answer with `accept` or `reject`. */
  onOpen?(id: string, payload: unknown): void | Promise<void>;
  onClose?(reason: string): void | Promise<void>;
  onRequest?(request: SessionRequest): void | Promise<void>;
  onPush?(channel: string, payload: unknown): void | Promise<void>;
  onPresence?(payload: unknown): void | Promise<void>;
  /** Send backlog drained (`SessionWire.onDrain` or worker backlog report). */
  onDrain?(): void;
  /** The session is unusable (bad frame, backlog, connection gone); pending requests have been failed. */
  onBroken?(code: string): void;
}

/** What the upper layer handles for one peer's session; everything except the wire, lane policy and role. */
export type SessionHandlers = Omit<SessionPeerOptions, 'wire' | 'laneFor' | 'role'>;
/**
 * Turns sessions on for a socket: the lane policy for requests and the handlers for each peer. `handlers` gets the peer's
 * session key: the device id between devices of one account; inside a delegation, the scoped peer the delegation names
 * (the same key a scoped Device Link frame from that peer decodes to). `delegatedOnly`: sessions only inside delegations,
 * for a socket that serves shared resources and must not carry control between devices of one account.
 */
export interface SessionConfig {
  laneFor(channel: string, background?: boolean): SessionLane;
  handlers(deviceId: string): SessionHandlers;
  delegatedOnly?: boolean;
}

/**
 * `lane` overrides `laneFor`: the session in the Agent-Net worker gets the lane Main chose for the request.
 * `onSettled` is called synchronously the moment the result is known, before the returned promise resolves: a host that
 * forwards results (the Agent-Net worker to Main) passes them on in the same turn, so a push the peer sent after the result
 * cannot overtake it (a promise callback would run only after the lanes have handed over the next message).
 */
export interface SessionRequestOptions {
  timeoutMs?: number; background?: boolean; lane?: SessionLane; extra?: Record<string, unknown>;
  /**
   * The request id, instead of a new one: the same request sent again on a new session after the previous one broke with it
   * in flight. The peer's business keys its duplicate check by this id (Desktop dispatch: the result it remembers, or the run
   * still in progress), so the request runs at most once and its result reaches the caller, as Device Link's resend does.
   */
  id?: string;
  /**
   * An idempotent read: it neither waits for an earlier request moved to the background lane for its size nor makes later
   * ones wait for it (lanes.ts). Writes keep their order.
   */
  unordered?: boolean;
  onSettled?(result: SessionResult): void;
}
/** See `SessionRequestOptions.onSettled`: the same for opening a link. */
export type SessionOpenOutcome = { opened: unknown } | { error: Error };

/** What the business side uses of a session, the same whether it runs on this thread or in the Agent-Net worker. */
export type SessionHandle = Pick<SessionPeer, 'open' | 'accept' | 'reject' | 'close' | 'presence' | 'request' | 'respond' | 'push'
  | 'dispose' | 'bufferedAmount' | 'closedReason' | 'cancelRequest'> & {
  /** True only when the underlying wire enforces `authorizeSend` right before writing queued bytes. */
  readonly supportsAuthorizedSend?: boolean;
};

interface Pending {
  resolve(result: SessionResult): void; timer: ReturnType<typeof setTimeout> | null; written: boolean;
  sentAt: number;
  /** Session v2: when bytes of its result last arrived; set once the result started arriving on a body stream. */
  progressAt?: number;
  /** Session v2: all of its result arrived; it may still wait for messages before it on its lane (v1 order). */
  complete?: boolean;
}

/**
 * Session v2: once a request's result is arriving on a body stream, its time limit no longer counts; it fails only if this long
 * passes without a byte of it. On a slow line a large result took longer than the request's limit to transfer, timed out, and was
 * asked for again with the same size (remote task polls: the same cursor until the task was given up, docs/agent-net-session-plan.md
 * 10.2). Half of the core's 30 s for declaring a silent connection dead.
 */
export const RESULT_STALL_MS = 15_000;

/** Cancelled request ids kept until the request arrives; one entry per timed-out request, oldest dropped first. */
const MAX_CANCELLED_REQUESTS = 1024;
/**
 * Maximum round-trip duration for a `result` sample to establish an initial or re-anchored clock bound.
 * Prevents a slow v2 body stream or head-of-line delayed reply (whose `at` was stamped before streaming)
 * from anchoring `peerClockLowerBound` with a huge negative bias that would prematurely expire later requests.
 */
const MAX_RESULT_CLOCK_ANCHOR_RTT_MS = 2_000;

let nextId = 0;
const newId = () => `s${Date.now().toString(36)}-${(++nextId).toString(36)}`;
/** A new request id for `SessionRequestOptions.id` (unique within this process, as the ones a session makes itself). */
export const newSessionRequestId = newId;

export class SessionPeer {
  private readonly lanes: SessionLanes;
  private readonly pending = new Map<string, Pending>();
  private readonly opening = new Map<string, { resolve(payload: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; sentAt: number }>();
  /** Lane each inbound request arrived on, so its result goes back on the same lane. */
  private readonly inboundLane = new Map<string, SessionLane>();
  private broken: string | null = null;
  private readonly cancelled = new Set<string>();
  /** When bytes of anything last arrived on this session (lanes or bodies). */
  private receivedAt = 0;
  /** Session v2: requests with the business whose caller gave up: their result is not sent (results wait on no count). */
  private readonly cancelledInFlight = new Set<string>();
  /**
   * Smallest (this side's clock when a request arrived − the sender's clock when it wrote it) on this session: the offset
   * between the two clocks plus the fastest trip. How much later than that a request arrives is how long it was held up
   * (a stalled path, a retransmission, a wait in this side's lane queue); neither clock has to agree with the other.
   */
  private lagFloor: number | null = null;
  /** Receiver clock minus sender clock, measured from authenticated peer replies. Travel time makes this a lower bound. */
  private peerClockLowerBound: number | undefined;

  constructor(private readonly options: SessionPeerOptions) {
    const openBody = options.bodies ? options.wire.openBody?.bind(options.wire) : undefined;
    this.lanes = new SessionLanes({
      write: (lane, bytes, writeOptions) => options.wire.write(lane, bytes, writeOptions),
      deliver: (message, lane) => this.deliver(message as Message, lane),
      onError: (error) => this.dispose(error.message),
      ...(openBody ? { openBody } : {}),
      onProgress: (id, received, total) => this.progress(id, received >= total),
    });
    options.wire.onData((lane, bytes) => { this.receivedAt = performance.now(); this.lanes.receive(lane, bytes); });
    options.wire.onBody?.((key, bytes) => { this.receivedAt = performance.now(); this.lanes.receiveBody(key, bytes); });
    options.wire.onDrain?.(() => options.onDrain?.());
  }

  get bufferedAmount(): number { return this.options.wire.bufferedAmount; }
  get supportsAuthorizedSend(): boolean { return this.options.wire.supportsAuthorizedSend === true; }
  get closedReason(): string | null { return this.broken; }

  /** Ask the peer for its control link; resolves with its accept payload. */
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
        // The worker forwards onSettled to Main. A rejected promise alone
        // would leave Main waiting for a handshake that could not be sent.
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

  /**
   * Calls a channel on the peer. A request that was never written fails with `NOT_SENT` and is safe to retry; one that was
   * written and then lost to a timeout or a dropped connection may have run (`INVOKE_TIMEOUT` / `DEVICE_OFFLINE`).
   * After a timeout the peer does not start it any more (docs/agent-net-session-plan.md §5.4): a cancel goes out on the
   * control lane, and a request that reaches the peer later than its time limit is dropped there, which also covers a
   * cancel overtaken by the request's own retransmission after a stall.
   */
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
      const entry: Pending = { resolve, timer: null, written: false, sentAt: now };
      const timeoutMs = options.timeoutMs;
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => this.expire(id, entry, `no result within ${timeoutMs}ms`), timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        const deadline = timeoutMs !== undefined && this.peerClockLowerBound !== undefined
          ? now + timeoutMs + this.peerClockLowerBound : undefined;
        // Always stamp `at` and `deadline` (when anchored) so §5.4 late-invoke protection is never weakened,
        // including after NTP adjustments or against older peers that do not echo `result.at`.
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

  respond(
    id: string,
    result: SessionResult,
    options?: {
      authorizeSend?: () => boolean;
      ephemeral?: boolean;
      fallbackResult?: SessionResult;
    },
  ): void {
    if (this.cancelledInFlight.delete(id)) { this.inboundLane.delete(id); return; }
    const lane = this.inboundLane.get(id) ?? 'normal';
    const at = performance.now();
    this.send(lane, 'result', { t: 'result', id, result, at }, {
      id,
      ...(options?.authorizeSend ? { authorizeSend: options.authorizeSend } : {}),
      ...(options?.ephemeral ? { ephemeral: true } : {}),
      ...(options?.fallbackResult ? { fallbackMessage: { t: 'result', id, result: options.fallbackResult, at } } : {}),
    });
    this.inboundLane.delete(id);
  }

  cancelRequest(id: string): void {
    const entry = this.pending.get(id);
    if (entry) this.expire(id, entry, 'request was cancelled');
  }

  /** The request timed out (`INVOKE_TIMEOUT`, it may have run): tell the peer, so it does not start it or stops sending its result. */
  private expire(id: string, entry: Pending, message: string): void {
    if (this.pending.get(id) !== entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.written && !this.broken) {
      try { this.send('control', 'control', { t: 'cancel', id }); } catch { /* the session is closing; the peer drops it as late */ }
    }
    entry.resolve(failure('INVOKE_TIMEOUT', message));
  }

  /**
   * Session v2: bytes of the result for `id` arrived on its body stream; from now on only a stall fails it (RESULT_STALL_MS). Once all
   * of it arrived it waits for what is before it on its lane (a larger result still arriving, v1 order): then it fails only if nothing
   * at all arrives on the session for that long.
   */
  private progress(id: string, complete: boolean): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    const first = entry.progressAt === undefined;
    entry.progressAt = performance.now();
    entry.complete ||= complete;
    if (!first || !entry.timer) return;
    clearTimeout(entry.timer);
    const check = () => {
      const idle = performance.now() - (entry.complete ? Math.max(entry.progressAt!, this.receivedAt) : entry.progressAt!);
      if (idle >= RESULT_STALL_MS) this.expire(id, entry, `result stalled for ${RESULT_STALL_MS}ms`);
      else entry.timer = setTimeout(check, RESULT_STALL_MS - idle);
    };
    entry.timer = setTimeout(check, RESULT_STALL_MS);
  }

  push(channel: string, payload: unknown): void { this.send('normal', 'push', { t: 'push', channel, payload }); }

  /** The connection is gone or unusable: fail everything still waiting. Idempotent. */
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

  /**
   * Refine `peerClockLowerBound` from an authenticated peer timestamp (`accept` or `result`).
   * Because `peerAt <= H(recvMono)`, `peerAt - recvMono` is always a valid lower bound on `H - C`
   * (tightening upward whenever a lower-latency reply or expired-invoke feedback arrives). When `sentMono`
   * is known, `peerAt - sentMono` is an upper bound on `H - C`; if our stored lower bound exceeds it, the
   * remote monotonic clock paused relative to ours and we tighten downward without ever clearing `deadline`
   * protection. Establishing an initial bound from `result` requires a tight RTT so slow streaming bodies or
   * HOL-delayed results never inject a large negative bias into subsequent deadlines.
   */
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
      // Remote monotonic clock paused relative to ours: always re-anchor with `sampleLower` (a proven
      // lower bound <= H - C), never `sampleUpper`, so `deadline` can never slip late and violate §5.4.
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

  /** The request's time limit passed before it got here (see `lagFloor` and `deadline`). */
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
    // Not the peer's to send in a one-way session: dropped here, the same as an out-of-scope Device Link frame.
    if (role !== 'both' && !RECEIVES[role].has(message?.t)) return;
    switch (message?.t) {
      case 'invoke': {
        if (typeof message.id !== 'string' || typeof message.channel !== 'string' || !Array.isArray(message.args)) return;
        // The caller has already given up: it reported a timeout (`INVOKE_TIMEOUT`, may have run), so nothing waits for a result.
        if (this.cancelled.delete(message.id)) return;
        if (this.isExpired(message)) {
          // Still never execute late requests (§5.4), but reply with a fresh clock sample so a skewed caller self-heals
          // in one RTT instead of silently hanging until timeout on every subsequent request.
          if (this.maySend('result') && !this.broken) {
            try {
              this.send(arrivedOn, 'result', {
                t: 'result', id: message.id,
                result: failure('INVOKE_TIMEOUT', 'request expired before delivery'),
                at: performance.now(),
              });
            } catch { /* session is closing or cannot write */ }
          }
          return;
        }
        // The result goes back on the lane the request came on: the caller chose it (including its background hint).
        this.inboundLane.set(message.id, arrivedOn);
        const extra = message.x && typeof message.x === 'object' && !Array.isArray(message.x) ? message.x : undefined;
        return this.options.onRequest?.({ id: message.id, channel: message.channel, args: message.args, lane: arrivedOn, ...(extra ? { extra } : {}) });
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
        // Session v2: its result is on its way as a body: the rest of it is not sent.
        if (this.lanes.abandonResult(message.id)) return;
        // Already with the business: too late to stop; the result goes back and the caller ignores it (v1), or is not sent (v2).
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

/** `at` and `ms` are what `SessionPeer.request` stamps on an invoke; peers that do not send them are never treated as late. */
function lag(message: { at?: unknown; ms?: unknown }): number | null {
  return typeof message.at === 'number' && Number.isFinite(message.at) ? performance.now() - message.at : null;
}

export class SessionError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const failure = (code: string, message: string): SessionResult => ({ ok: false, error: { code, message } });
const forbidden = (type: string) => new SessionError('FORBIDDEN', `this side of a one-way session does not send ${type}`);
