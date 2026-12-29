import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { trackMemoryWorker } from '../../process-monitor/worker-memory.js';

import { memberWriter } from '../../device-link/memberWriteFence.js';
import { markMainLoopOperation } from '../../diagnostics/eventLoopLagMonitorCore.js';
import {
  createDbTransportError,
  DB_TRANSPORT_NOT_SENT,
  DB_TRANSPORT_OUTCOME_UNKNOWN,
  DB_RPC_CANCELLED,
  DbLateReply,
  linkDbTransportLateReply,
  type CorruptionEvent,
  type DbTransport,
  type DbTransportTerminationInfo,
  type LogEvent,
  type RpcRequest,
  type RpcResponse,
  type VecStatusEvent,
  type WorkerMessage,
} from './DbTransport.js';
import { invokeDbTiming, type InvokeDbTiming } from './invokeDbTiming.js';
import { getInlineDbWorkerCode } from './inlineDbWorkerCode.js';
import { isSqliteCorruption, createCorruptDbUnavailableError } from './sqliteCorruption.js';
import { currentReplanRpcLimit, isBackgroundDbRpc, type ReplanRpcLimit } from './rpcAdmission.js';

interface RpcDispatch {
  op: string;
  target?: string;
  rawTarget?: string;
  enqueuedAt: number;
  dispatchedAt: number;
}

interface PendingRpc extends RpcDispatch {
  invokeTiming?: InvokeDbTiming;
  admitMember?: () => void;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  sentAtMs: number;
  background: boolean;
}

interface TimedOutRpc extends RpcDispatch {
  timedOutAt: number;
}

function elapsedMs(from: number, to: number): number {
  return Math.round(Math.max(0, to - from));
}

interface QueuedRpc {
  invokeTiming?: InvokeDbTiming;
  replan?: ReplanRpcLimit;
  preSend?: () => void;
  enqueuedAt: number;
  req: RpcRequest;
  transferList: unknown[];
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  budgetStartedAtMs: number;
  queueTimeout?: ReturnType<typeof setTimeout>;
  background: boolean;
}

const DB_WORKER_NAME = 'cindy-db';
const SLEEP_DETECTION_SLACK_MS = 5_000;
const RPC_SLOW_DEBUG_MS = 250;
const RPC_SLOW_WARN_MS = 1_000;
const MAX_SQL_INSPECT_CHARS = 16_384;
const MAX_SQL_FINGERPRINT_CHARS = 240;
const SAFE_TX_NAME_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const SQL_OPS = new Set(['rawAll', 'rawGet', 'query', 'queryOne', 'run', 'exec']);
const LOGGED_OPS = new Set([
  'rawAll',
  'rawGet',
  'query',
  'queryOne',
  'run',
  'exec',
  'tx',
  'closeDb',
  'worktreeReferences',
]);

function normalizeLoggedOp(op: string): string {
  return LOGGED_OPS.has(op) ? op : 'other';
}

function scanQuotedLiteral(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

function scanQuotedIdentifier(sql: string, start: number, close: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === close) {
      if (close !== ']' && sql[i + 1] === close) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

const SQL_NUMERIC_LITERAL_RE = /(?:0[xX][0-9A-Fa-f_]*|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)[A-Za-z0-9_$]*/y;

function scanNumericLiteral(sql: string, start: number): number {
  SQL_NUMERIC_LITERAL_RE.lastIndex = start;
  const match = SQL_NUMERIC_LITERAL_RE.exec(sql);
  return match ? start + match[0].length : start + 1;
}

function maskSqlLiteralsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "'") {
      i = scanQuotedLiteral(sql, i);
      out += '?';
    } else if (ch === '/' && next === '*') {
      const close = sql.indexOf('*/', i + 2);
      i = close === -1 ? sql.length : close + 2;
      out += ' ';
    } else if (ch === '-' && next === '-') {
      const newline = sql.indexOf('\n', i + 2);
      i = newline === -1 ? sql.length : newline;
      out += ' ';
    } else if (ch === '"' || ch === '`' || ch === '[') {
      const end = scanQuotedIdentifier(sql, i, ch === '[' ? ']' : ch);
      out += sql.slice(i, end);
      i = end;
    } else if (ch === '.' && /\d/.test(next ?? '') && !/[A-Za-z0-9_$"`\]]/.test(sql[i - 1] ?? '')) {
      i = scanNumericLiteral(sql, i);
      out += '?';
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end]!)) end += 1;
      const word = sql.slice(i, end);
      if (/^[xX]$/.test(word) && sql[end] === "'") {
        i = scanQuotedLiteral(sql, end);
        out += '?';
      } else if (/^\d/.test(word)) {
        i = scanNumericLiteral(sql, i);
        out += '?';
      } else {
        out += word;
        i = end;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

export function sanitizeSqlFingerprint(rawSql: string): string | undefined {
  const bounded = rawSql.length > MAX_SQL_INSPECT_CHARS
    ? rawSql.slice(0, MAX_SQL_INSPECT_CHARS)
    : rawSql;
  const collapsed = maskSqlLiteralsAndComments(bounded)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(\?,\s*){3,}\?/g, '?, ...');
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_SQL_FINGERPRINT_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_SQL_FINGERPRINT_CHARS - 3)}...`;
}

export function summarizeDbRpcTarget(op: string, args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  if (op === 'tx') {
    const name = (args as { name?: unknown }).name;
    return typeof name === 'string' && SAFE_TX_NAME_RE.test(name) ? name : undefined;
  }
  if (SQL_OPS.has(op)) {
    const sql = (args as { sql?: unknown }).sql;
    return typeof sql === 'string' ? sanitizeSqlFingerprint(sql) : undefined;
  }
  return undefined;
}

function captureRawTarget(op: string, args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  if (op === 'tx') {
    const name = (args as { name?: unknown }).name;
    return typeof name === 'string' && SAFE_TX_NAME_RE.test(name) ? name : undefined;
  }
  if (SQL_OPS.has(op)) {
    const sql = (args as { sql?: unknown }).sql;
    return typeof sql === 'string' ? sql : undefined;
  }
  return undefined;
}

function resolveDispatchTarget(rpc: RpcDispatch): string | undefined {
  if (rpc.target !== undefined) return rpc.target;
  if (rpc.rawTarget === undefined) return undefined;
  const resolved = rpc.op === 'tx' ? rpc.rawTarget : sanitizeSqlFingerprint(rpc.rawTarget);
  rpc.target = resolved;
  rpc.rawTarget = undefined;
  return resolved;
}

export type RpcTimeoutVerdict =
  { kind: 'reject'; wallElapsedMs: number } | { kind: 'rearm'; wallElapsedMs: number };

export function evaluateRpcTimeout(
  sentAtMs: number,
  nowMs: number,
  budgetMs: number,
): RpcTimeoutVerdict {
  const wallElapsedMs = nowMs - sentAtMs;
  if (wallElapsedMs > budgetMs + SLEEP_DETECTION_SLACK_MS) {
    return { kind: 'rearm', wallElapsedMs };
  }
  return { kind: 'reject', wallElapsedMs };
}

type EventName = 'log' | 'vec-status';

export interface WorkerThreadTransportOptions {
  userId?: string;
  dbPath?: string;
  drizzleDir?: string;
  sqliteVecExtPath?: string;
  nativeBinding?: string;
  betterSqliteModulePath?: string;
  workerScriptPath?: string;
  useInlineWorker?: boolean;
  optimizeInitialDelayMs?: number;
  maxInFlightRpcs?: number;
  maxQueuedRpcs?: number;
  rpcTimeoutMs?: number;
  maxBackgroundInFlightRpcs?: number;
  maxBackgroundQueuedRpcs?: number;
  onCorruption?: (error: Error) => void;
}

export class WorkerThreadTransport implements DbTransport {
  private static readonly RPC_TIMEOUT_MS = 30_000;
  private static readonly MAX_TIMED_OUT_RPCS = 128;
  private static readonly DEFAULT_MAX_IN_FLIGHT_RPCS = 128;
  private static readonly DEFAULT_MAX_QUEUED_RPCS = 512;
  private static readonly DEFAULT_MAX_BACKGROUND_IN_FLIGHT_RPCS = 16;
  private static readonly DEFAULT_MAX_BACKGROUND_QUEUED_RPCS = 32;

  private worker: Worker;
  private static nextId = 1;
  private closed = false;
  private closing = false;
  private workerTerminated = false;
  private closePromise: Promise<void> | undefined;
  private corruptionError: Error | null = null;
  private readonly corruptionFlag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  private vecLoaded = false;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly postedReplans = new Map<number, string>();
  private readonly replanCounts = new Map<string, number>();
  private readonly timedOut = new Map<number, TimedOutRpc>();
  private readonly lateMessageInserts = new Map<number, DbLateReply>();
  private readonly queued: QueuedRpc[] = [];
  private windowQueryRows = 0;
  private windowReplies = 0;
  private windowTransfers = 0;
  private readonly eventListeners = new Map<EventName, Set<(payload: unknown) => void>>();
  private readonly terminatedListeners = new Set<(info: DbTransportTerminationInfo) => void>();
  private readonly opts: WorkerThreadTransportOptions;

  constructor(opts: WorkerThreadTransportOptions = {}) {
    this.opts = opts;
    this.worker = this.spawnWorker();
  }

  send<R = unknown>(op: string, args?: unknown, transferList?: unknown[], preSend?: () => void): Promise<R> {
    if (this.closed || this.closing) {
      return Promise.reject(
        createDbTransportError(DB_TRANSPORT_NOT_SENT, 'db worker transport is closed'),
      );
    }
    if (this.corruptionError && op !== 'closeDb') {
      return Promise.reject(createCorruptDbUnavailableError(this.corruptionError));
    }
    const id = WorkerThreadTransport.nextId++;
    const req: RpcRequest = { id, op, args, memberFence: op === 'tx' ? memberWriter.getStore() : undefined };
    const replan = currentReplanRpcLimit();
    const background = isBackgroundDbRpc();
    return new Promise<R>((resolve, reject) => {
      const invokeTiming = invokeDbTiming.getStore();
      if (invokeTiming) invokeTiming.submitted++;
      const queued: QueuedRpc = {
        invokeTiming,
        replan,
        preSend,
        enqueuedAt: performance.timeOrigin + performance.now(),
        req,
        transferList: transferList ?? [],
        resolve: resolve as (value: unknown) => void,
        reject,
        budgetStartedAtMs: Date.now(),
        background,
      };
      if (this.canDispatchImmediately(queued)) {
        this.dispatch(queued);
        return;
      }
      if (!this.canEnqueue(queued)) {
        reject(
          createDbTransportError(
            DB_TRANSPORT_NOT_SENT,
            `db worker RPC queue overloaded: op="${op}" inFlight=${this.pending.size}` +
              ` queued=${this.queued.length}` +
              ` backgroundInFlight=${this.backgroundPendingCount()}` +
              ` backgroundQueued=${this.backgroundQueuedCount()}`,
          ),
        );
        return;
      }
      this.queued.push(queued);
      this.armQueuedTimeout(queued);
    });
  }

  on(event: 'log', cb: (payload: LogEvent) => void): void;
  on(event: 'vec-status', cb: (payload: VecStatusEvent) => void): void;
  on(
    event: EventName,
    cb: ((payload: LogEvent) => void) | ((payload: VecStatusEvent) => void),
  ): void {
    const listeners = this.eventListeners.get(event) ?? new Set<(payload: unknown) => void>();
    listeners.add(cb as (payload: unknown) => void);
    this.eventListeners.set(event, listeners);
  }

  onTerminated(cb: (info: DbTransportTerminationInfo) => void): void {
    this.terminatedListeners.add(cb);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const canCloseGracefully = !this.workerTerminated && this.worker.threadId !== -1 &&
      this.pending.size === 0 && this.queued.length === 0 && this.postedReplans.size === 0;
    const gracefulClose = canCloseGracefully ? this.send('closeDb') : null;
    this.closing = true;
    this.closePromise = this.finishClose(gracefulClose);
    return this.closePromise;
  }

  private async finishClose(gracefulClose: Promise<unknown> | null): Promise<void> {
    try {
      await gracefulClose;
    } finally {
      this.closed = true;
      this.rejectAllPending(
        createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'db worker transport closed'),
        createDbTransportError(DB_TRANSPORT_NOT_SENT, 'db worker transport closed'),
      );
      await this.worker.terminate();
    }
  }

  terminateForTest(): Promise<number> {
    return this.worker.terminate();
  }

  get isVecAvailable(): boolean {
    return this.vecLoaded;
  }

  private get maxInFlightRpcs(): number {
    return this.opts.maxInFlightRpcs ?? WorkerThreadTransport.DEFAULT_MAX_IN_FLIGHT_RPCS;
  }

  private get maxQueuedRpcs(): number {
    return this.opts.maxQueuedRpcs ?? WorkerThreadTransport.DEFAULT_MAX_QUEUED_RPCS;
  }

  private get rpcTimeoutMs(): number {
    return this.opts.rpcTimeoutMs ?? WorkerThreadTransport.RPC_TIMEOUT_MS;
  }

  private get maxBackgroundInFlightRpcs(): number {
    return Math.min(
      this.maxInFlightRpcs,
      this.opts.maxBackgroundInFlightRpcs ?? WorkerThreadTransport.DEFAULT_MAX_BACKGROUND_IN_FLIGHT_RPCS,
    );
  }

  private get maxBackgroundQueuedRpcs(): number {
    return Math.min(
      this.maxQueuedRpcs,
      this.opts.maxBackgroundQueuedRpcs ?? WorkerThreadTransport.DEFAULT_MAX_BACKGROUND_QUEUED_RPCS,
    );
  }

  private backgroundPendingCount(): number {
    let count = 0;
    for (const pending of this.pending.values()) {
      if (pending.background) count += 1;
    }
    return count;
  }

  private backgroundQueuedCount(): number {
    let count = 0;
    for (const item of this.queued) {
      if (item.background) count += 1;
    }
    return count;
  }

  private canDispatchImmediately(item: QueuedRpc): boolean {
    if (this.pending.size >= this.maxInFlightRpcs) return false;
    if (item.background && this.backgroundPendingCount() >= this.maxBackgroundInFlightRpcs) {
      return false;
    }
    return true;
  }

  private canEnqueue(item: QueuedRpc): boolean {
    if (this.queued.length >= this.maxQueuedRpcs) return false;
    if (item.background && this.backgroundQueuedCount() >= this.maxBackgroundQueuedRpcs) {
      return false;
    }
    return true;
  }

  private handleQueueTimeout(item: QueuedRpc, now: number): RpcTimeoutVerdict['kind'] {
    const verdict = evaluateRpcTimeout(item.budgetStartedAtMs, now, this.rpcTimeoutMs);
    if (verdict.kind === 'rearm') {
      item.budgetStartedAtMs = now;
    } else {
      if (item.invokeTiming) {
        item.invokeTiming.queueTimeouts++;
        item.invokeTiming.maxQueueMs = Math.max(item.invokeTiming.maxQueueMs,
          elapsedMs(item.enqueuedAt, performance.timeOrigin + performance.now()));
      }
      item.reject(
        createDbTransportError(
          DB_TRANSPORT_NOT_SENT,
          `db worker RPC queue timeout: op="${item.req.op}" id=${item.req.id}` +
            ` exceeded ${this.rpcTimeoutMs / 1000}s total budget`,
        ),
      );
    }
    return verdict.kind;
  }

  private armQueuedTimeout(item: QueuedRpc): void {
    const onTimeout = (): void => {
      const index = this.queued.indexOf(item);
      if (index < 0) return;
      if (this.handleQueueTimeout(item, Date.now()) === 'rearm') {
        item.queueTimeout = setTimeout(onTimeout, this.rpcTimeoutMs);
        return;
      }
      this.queued.splice(index, 1);
    };
    item.queueTimeout = setTimeout(onTimeout, this.rpcTimeoutMs);
  }

  private rejectIfQueueExpired(item: QueuedRpc): boolean {
    const now = Date.now();
    return now - item.budgetStartedAtMs >= this.rpcTimeoutMs && this.handleQueueTimeout(item, now) === 'reject';
  }

  private dispatch(item: QueuedRpc): void {
    const { id, op } = item.req;
    if (item.queueTimeout) {
      clearTimeout(item.queueTimeout);
      if (this.rejectIfQueueExpired(item)) return;
    }
    try {
      item.preSend?.();
    } catch (error) {
      item.reject(toError(error));
      return;
    }
    if (item.queueTimeout && item.preSend && this.rejectIfQueueExpired(item)) return;
    if (item.replan) {
      const { scheduleId, limit } = item.replan;
      const count = this.replanCounts.get(scheduleId) ?? 0;
      if (count >= limit) {
        item.reject(createDbTransportError(DB_TRANSPORT_NOT_SENT, 'replan RPC limit reached while awaiting worker replies'));
        return;
      }
      this.replanCounts.set(scheduleId, count + 1);
      this.postedReplans.set(id, scheduleId);
      item.req.startState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    }
    const { startState } = item.req;
    const onTimeout = (): void => {
      const pending = this.pending.get(id);
      if (!pending) return;
      const verdict = evaluateRpcTimeout(pending.sentAtMs, Date.now(), this.rpcTimeoutMs);
      if (verdict.kind === 'rearm') {
        this.emitClientLog('warn', {
          event: 'rpc.timeout.rearmedAfterSleep',
          op,
          id,
          wallElapsedMs: verdict.wallElapsedMs,
        });
        pending.sentAtMs = Date.now();
        pending.timeout = setTimeout(onTimeout, this.rpcTimeoutMs);
        return;
      }
      const cancelledBeforeStart = startState !== undefined &&
        Atomics.exchange(startState, 0, 1) === 0;
      this.pending.delete(id);
      if (pending.invokeTiming) pending.invokeTiming.timeouts++;
      const { enqueuedAt, dispatchedAt } = pending;
      const target = resolveDispatchTarget(pending);
      const timedOutAt = performance.timeOrigin + performance.now();
      const headOfLine = this.findHeadOfLine(id, dispatchedAt, timedOutAt);
      const dispatch: TimedOutRpc = {
        op,
        ...(target ? { target } : {}),
        enqueuedAt,
        dispatchedAt,
        timedOutAt,
      };
      if (this.timedOut.size >= WorkerThreadTransport.MAX_TIMED_OUT_RPCS) {
        const oldest = this.timedOut.keys().next().value;
        if (oldest !== undefined) this.timedOut.delete(oldest);
      }
      this.timedOut.set(id, dispatch);
      this.emitRpcDiagnostic('rpc.timeout', id, dispatch, timedOutAt, {
        dispatchedMs: elapsedMs(dispatchedAt, timedOutAt),
        workerTiming: 'unknown',
        ...(headOfLine ? { headOfLine } : {}),
        ...(cancelledBeforeStart ? { cancelledBeforeStart } : {}),
      });
      const error = createDbTransportError(
        cancelledBeforeStart ? DB_RPC_CANCELLED : DB_TRANSPORT_OUTCOME_UNKNOWN,
        `db worker RPC timeout: op="${op}" id=${id} exceeded ${this.rpcTimeoutMs / 1000}s` +
          ` wallElapsedMs=${verdict.wallElapsedMs}`,
      );
      if (transaction === 'message.insert' && !tx?.args?.publication && !cancelledBeforeStart) {
        const lateReply = new DbLateReply(() => { this.lateMessageInserts.delete(id); });
        this.lateMessageInserts.set(id, lateReply);
        linkDbTransportLateReply(error, lateReply);
      }
      pending.reject(error);
      this.drainQueue();
    };
    const budgetElapsedMs = Date.now() - item.budgetStartedAtMs;
    const remainingBudgetMs = Math.max(1, this.rpcTimeoutMs - budgetElapsedMs);
    const timeout = setTimeout(onTimeout, remainingBudgetMs);
    const tx = item.req.args as { name?: string; args?: { caller?: unknown; manualAcp?: unknown; requireHistoryWriter?: boolean; publication?: unknown } } | undefined;
    const transaction = tx?.name;
    const guarded = item.preSend && op === 'tx' && (transaction === 'orca.setWorkerFocus' ||
      transaction === 'orca.updateWorkerIdentity' || transaction === 'orca.markMemberRole' ||
      transaction === 'bots.deleteProfile' ||
      transaction === 'orca.promoteSideChatLead' || transaction === 'fork.session' || transaction === 'session.treeRehydrate' ||
      transaction === 'session.agentSwitchWithBoundary' ||
      (transaction === 'bots.createThreadLane' && tx?.args?.caller !== undefined) ||
      (transaction === 'rewind.commit' && tx?.args?.requireHistoryWriter === true) ||
      (transaction === 'context.rebuild' && tx?.args?.manualAcp !== undefined));
    const state = guarded ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    if (state) item.req.memberAdmission = state;
    const dispatchedAt = performance.timeOrigin + performance.now();
    if (item.invokeTiming) {
      item.invokeTiming.dispatched++;
      item.invokeTiming.maxQueueMs = Math.max(item.invokeTiming.maxQueueMs, elapsedMs(item.enqueuedAt, dispatchedAt));
    }
    this.pending.set(id, {
      invokeTiming: item.invokeTiming,
      admitMember: state && (() => {
        let admitted = -1;
        try {
          item.preSend!();
          admitted = 1;
        } catch {}
        Atomics.store(state, 0, admitted);
        Atomics.notify(state, 0);
      }),
      op,
      rawTarget: captureRawTarget(op, item.req.args),
      enqueuedAt: item.enqueuedAt,
      dispatchedAt,
      resolve: item.resolve,
      reject: item.reject,
      timeout,
      sentAtMs: item.budgetStartedAtMs,
      background: item.background,
    });
    try {
      markMainLoopOperation(`db-rpc:${normalizeLoggedOp(op)}`);
      const transferred = item.transferList.length
        ? item.transferList.reduce<number>((total, entry) => total + (entry instanceof ArrayBuffer ? entry.byteLength : 0), 0)
        : 0;
      this.worker.postMessage(item.req, item.transferList as never);
      this.windowTransfers += transferred;
    } catch (err) {
      clearTimeout(timeout);
      this.releaseReplan(id);
      this.pending.delete(id);
      item.reject(createDbTransportError(DB_TRANSPORT_NOT_SENT, toError(err).message, err));
      this.drainQueue();
    }
  }

  private takeNextQueued(): QueuedRpc | undefined {
    const interactiveIndex = this.queued.findIndex((item) => !item.background);
    if (interactiveIndex >= 0) {
      const next = this.queued[interactiveIndex];
      if (!this.canDispatchImmediately(next)) return undefined;
      this.queued.splice(interactiveIndex, 1);
      return next;
    }
    const backgroundIndex = this.queued.findIndex((item) => item.background);
    if (backgroundIndex < 0) return undefined;
    const next = this.queued[backgroundIndex];
    if (!this.canDispatchImmediately(next)) return undefined;
    this.queued.splice(backgroundIndex, 1);
    return next;
  }

  private drainQueue(): void {
    while (!this.closed && !this.corruptionError && this.pending.size < this.maxInFlightRpcs) {
      const next = this.takeNextQueued();
      if (!next) return;
      this.dispatch(next);
    }
  }

  private sampleRpcPressure() {
    const counters = {
      dbRpcInFlight: this.pending.size,
      dbRpcQueued: this.queued.length,
      dbRpcWindowReplies: this.windowReplies,
      dbRpcWindowQueryRows: this.windowQueryRows,
      dbRpcWindowTransferredBytes: this.windowTransfers,
    };
    this.windowReplies = this.windowQueryRows = this.windowTransfers = 0;
    return counters;
  }

  private spawnWorker(): Worker {
    const worker = this.createWorker();
    trackMemoryWorker('db', worker, () => this.sampleRpcPressure());
    let workerTerminated = false;
    worker.on('message', (msg: WorkerMessage) => this.handleMessage(msg));
    worker.on('error', (err) => {
      if (workerTerminated) return;
      workerTerminated = true;
      this.workerTerminated = true;
      const error = toError(err);
      this.rejectAllPending(
        createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, error.message, error),
        createDbTransportError(DB_TRANSPORT_NOT_SENT, error.message, error),
      );
      this.emitTerminated({ code: null, signal: null, error });
    });
    worker.on('exit', (code) => {
      if (workerTerminated) return;
      workerTerminated = true;
      this.workerTerminated = true;
      const err = new Error(`db worker exited with code ${code}`);
      this.rejectAllPending(
        createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, err.message, err),
        createDbTransportError(DB_TRANSPORT_NOT_SENT, err.message, err),
      );
      this.emitTerminated({ code, signal: null });
    });
    return worker;
  }

  private createWorker(): Worker {
    const { onCorruption: _onCorruption, ...options } = this.opts;
    const workerData = { ...options, corruptionFlag: this.corruptionFlag };
    if (this.opts.workerScriptPath) {
      return new Worker(this.resolveWorkerScriptPath(), { name: DB_WORKER_NAME, workerData });
    }
    if (this.shouldUseInlineWorker()) {
      return new Worker(getInlineDbWorkerCode(), { name: DB_WORKER_NAME, eval: true, workerData });
    }
    return new Worker(this.resolveWorkerScriptPath(), { name: DB_WORKER_NAME, workerData });
  }

  private shouldUseInlineWorker(): boolean {
    return this.opts.useInlineWorker === true || process.env.XDT_DB_WORKER_INLINE === 'true';
  }

  private resolveWorkerScriptPath(): string {
    if (this.opts.workerScriptPath) {
      if (fs.existsSync(this.opts.workerScriptPath)) return this.opts.workerScriptPath;
      throw new Error(`db worker script not found: ${this.opts.workerScriptPath}`);
    }
    const candidate = path.join(__dirname, 'dbWorker.js');
    if (fs.existsSync(candidate)) return candidate;
    throw new Error(
      `db worker script not found: ${candidate}; set XDT_DB_WORKER_INLINE=true only for temporary fallback`,
    );
  }

  private releaseReplan(id: number): void {
    const scheduleId = this.postedReplans.get(id);
    if (scheduleId === undefined) return;
    this.postedReplans.delete(id);
    const count = this.replanCounts.get(scheduleId)! - 1;
    if (count === 0) this.replanCounts.delete(scheduleId);
    else this.replanCounts.set(scheduleId, count);
  }

  recordCorruption(serialized: CorruptionEvent): void {
    if (this.corruptionError || !isSqliteCorruption(serialized)) return;
    Atomics.store(this.corruptionFlag, 0, 1);
    this.corruptionError = Object.assign(new Error(serialized.message), {
      code: serialized.code,
      ...(serialized.stack ? { stack: serialized.stack } : {}),
    });
    for (const queued of this.queued.splice(0)) {
      if (queued.queueTimeout) clearTimeout(queued.queueTimeout);
      queued.reject(createCorruptDbUnavailableError(this.corruptionError));
    }
    try { this.opts.onCorruption?.(this.corruptionError); } catch { }
  }

  private handleMessage(msg: WorkerMessage): void {
    if ('memberAdmission' in msg) { this.pending.get(msg.memberAdmission)?.admitMember?.(); return; }
    if ('id' in msg) {
      const pending = this.pending.get(msg.id);
      const op = pending?.op ?? this.timedOut.get(msg.id)?.op;
      if (op) markMainLoopOperation(`db-rpc:${normalizeLoggedOp(op)}`);
      this.releaseReplan(msg.id);
      if (!msg.ok && isSqliteCorruption(msg.error)) {
        this.recordCorruption(msg.error);
      }
      this.windowReplies++;
      if (pending?.op === 'query' && msg.ok && Array.isArray(msg.result)) this.windowQueryRows += msg.result.length;
      const receivedAt = performance.timeOrigin + performance.now();
      if (!pending) {
        const lateInsert = this.lateMessageInserts.get(msg.id);
        this.lateMessageInserts.delete(msg.id);
        lateInsert?.settle();
        const timedOut = this.timedOut.get(msg.id);
        if (timedOut) {
          this.timedOut.delete(msg.id);
          this.emitRpcDiagnostic('rpc.lateReply', msg.id, timedOut, receivedAt, {
            ...this.replyTiming(msg, timedOut, receivedAt),
            lateByMs: elapsedMs(timedOut.timedOutAt, receivedAt),
            ...(msg.timing ? { workerFinishedBeforeTimeout: msg.timing.finishedAt <= timedOut.timedOutAt } : {}),
          });
        }
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(pending.timeout);
      const db = pending.invokeTiming;
      if (db) {
        db.replies++;
        if (msg.timing) {
          const { startedAt, finishedAt } = msg.timing;
          db.measured++;
          db.maxWorkerWaitMs = Math.max(db.maxWorkerWaitMs ?? 0, elapsedMs(pending.dispatchedAt, startedAt));
          db.maxWorkerExecutionMs = Math.max(db.maxWorkerExecutionMs ?? 0, elapsedMs(startedAt, finishedAt));
          db.maxDeliveryMs = Math.max(db.maxDeliveryMs ?? 0, elapsedMs(finishedAt, receivedAt));
        }
      }
      if (receivedAt - pending.enqueuedAt >= RPC_SLOW_DEBUG_MS) {
        this.emitRpcDiagnostic('rpc.slow', msg.id, pending, receivedAt, this.replyTiming(msg, pending, receivedAt));
      }
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err = Object.assign(new Error(msg.error.message), {
          code: msg.error.code,
          stack: msg.error.stack,
        });
        pending.reject(err);
      }
      this.drainQueue();
      return;
    }

    if (msg.event === 'corruption') {
      this.recordCorruption(msg.payload);
      return;
    }

    const listeners = this.eventListeners.get(msg.event);
    if (msg.event === 'vec-status') this.vecLoaded = msg.payload.loaded;
    if (!listeners) return;
    for (const cb of listeners) cb(msg.payload);
  }

  private replyTiming(msg: RpcResponse, rpc: RpcDispatch, receivedAt: number) {
    if (!msg.timing) return { ok: msg.ok, workerTiming: 'unknown' };
    const { startedAt, finishedAt } = msg.timing;
    return {
      ok: msg.ok,
      workerWaitMs: elapsedMs(rpc.dispatchedAt, startedAt),
      workerExecutionMs: elapsedMs(startedAt, finishedAt),
      deliveryMs: elapsedMs(finishedAt, receivedAt),
    };
  }

  private findHeadOfLine(
    excludeId: number,
    excludeDispatchedAt: number,
    observedAt: number,
  ): { id: number; op: string; target?: string; dispatchedMs: number; alreadyTimedOut: boolean } | undefined {
    let best: { id: number; rpc: RpcDispatch; alreadyTimedOut: boolean } | undefined;
    const consider = (candidateId: number, candidate: RpcDispatch, alreadyTimedOut: boolean): void => {
      const earlierThanExcluded =
        candidate.dispatchedAt < excludeDispatchedAt
        || (candidate.dispatchedAt === excludeDispatchedAt && candidateId < excludeId);
      if (!earlierThanExcluded) return;
      const earlierThanBest =
        !best
        || candidate.dispatchedAt < best.rpc.dispatchedAt
        || (candidate.dispatchedAt === best.rpc.dispatchedAt && candidateId < best.id);
      if (earlierThanBest) {
        best = { id: candidateId, rpc: candidate, alreadyTimedOut };
      }
    };
    for (const [candidateId, candidate] of this.timedOut) {
      consider(candidateId, candidate, true);
    }
    for (const [candidateId, candidate] of this.pending) {
      consider(candidateId, candidate, false);
    }
    if (!best) return undefined;
    const target = resolveDispatchTarget(best.rpc);
    return {
      id: best.id,
      op: normalizeLoggedOp(best.rpc.op),
      ...(target ? { target } : {}),
      dispatchedMs: elapsedMs(best.rpc.dispatchedAt, observedAt),
      alreadyTimedOut: best.alreadyTimedOut,
    };
  }

  private emitRpcDiagnostic(
    event: 'rpc.timeout' | 'rpc.lateReply' | 'rpc.slow',
    id: number,
    rpc: RpcDispatch,
    observedAt: number,
    fields: object,
  ): void {
    try {
      const totalMs = elapsedMs(rpc.enqueuedAt, observedAt);
      const level: LogEvent['level'] =
        event === 'rpc.timeout' || event === 'rpc.lateReply' || totalMs >= RPC_SLOW_WARN_MS
          ? 'warn'
          : 'debug';
      const target = resolveDispatchTarget(rpc);
      this.emitClientLog(level, {
        event, id,
        op: normalizeLoggedOp(rpc.op),
        ...(target ? { target } : {}),
        queueMs: elapsedMs(rpc.enqueuedAt, rpc.dispatchedAt),
        totalMs,
        inFlight: this.pending.size,
        queued: this.queued.length,
        ...fields,
      });
    } catch {
    }
  }

  private emitClientLog(level: LogEvent['level'], payload: unknown): void {
    const listeners = this.eventListeners.get('log');
    if (!listeners) return;
    const event: LogEvent = { level, scope: 'db-rpc', payload };
    for (const cb of listeners) cb(event);
  }

  private rejectAllPending(pendingError: Error, queuedError: Error = pendingError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(pendingError);
    }
    this.pending.clear();
    this.timedOut.clear();
    const lateInserts = [...this.lateMessageInserts.values()];
    this.lateMessageInserts.clear();
    for (const lateInsert of lateInserts) lateInsert.settle();
    this.postedReplans.clear();
    this.replanCounts.clear();
    for (const queued of this.queued.splice(0)) {
      if (queued.queueTimeout) clearTimeout(queued.queueTimeout);
      queued.reject(queuedError);
    }
  }

  private emitTerminated(info: DbTransportTerminationInfo): void {
    for (const cb of this.terminatedListeners) cb(info);
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
