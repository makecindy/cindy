import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { trackMemoryWorker } from '../../process-monitor/worker-memory.js';

import { memberWriter } from '../../device-link/memberWriteFence.js';
import {
  createDbTransportError,
  DB_TRANSPORT_NOT_SENT,
  DB_TRANSPORT_OUTCOME_UNKNOWN,
  DB_RPC_CANCELLED,
  type CorruptionEvent,
  type DbTransport,
  type DbTransportTerminationInfo,
  type LogEvent,
  type RpcRequest,
  type RpcResponse,
  type VecStatusEvent,
  type WorkerMessage,
} from './DbTransport.js';
import { getInlineDbWorkerCode } from './inlineDbWorkerCode.js';
import { isSqliteCorruption, createCorruptDbUnavailableError } from './sqliteCorruption.js';
import { currentReplanRpcLimit, isBackgroundDbRpc, type ReplanRpcLimit } from './rpcAdmission.js';
import { describeErrorChain } from '../../utils/errorChain.js';

interface RpcDispatch {
  op: string;
  target?: string;
  rawTarget?: string;
  enqueuedAt: number;
  dispatchedAt: number;
}

interface PendingRpc extends RpcDispatch {
  admitMember?: () => void;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  sentAtMs: number;
  background: boolean;
  isSafeRead: boolean;
  bulkTxRowCount: number | null;
}

interface ReaderPendingRpc extends PendingRpc {
  item: QueuedRpc;
  worker: Worker;
}

interface TimedOutRpc extends RpcDispatch {
  timedOutAt: number;
}

interface ReaderTimedOutRpc extends TimedOutRpc {
  worker: Worker;
}

function elapsedMs(from: number, to: number): number {
  return Math.round(Math.max(0, to - from));
}

interface QueuedRpc {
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
  isSafeRead: boolean;
}

const DB_WORKER_NAME = 'cindy-db';
const DB_READONLY_WORKER_NAME = 'cindy-db-ro';
const SLEEP_DETECTION_SLACK_MS = 5_000;
const RPC_SLOW_DEBUG_MS = 250;
const RPC_SLOW_WARN_MS = 1_000;
const MAX_SQL_INSPECT_CHARS = 16_384;
const MAX_SQL_FINGERPRINT_CHARS = 240;
const SAFE_TX_NAME_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const SQL_OPS = new Set(['rawAll', 'rawGet', 'query', 'queryOne', 'run', 'exec']);
const READONLY_SQL_OPS = new Set(['rawAll', 'rawGet', 'query', 'queryOne']);
const BULK_TX_NAMES = new Set(['fork.session', 'session.importShare', 'session.treeRehydrate', 'sessionImport.execute']);
const SAFE_READONLY_LEADING_SELECT_RE = /^\s*SELECT\b/i;
const UNSAFE_READONLY_SYNTAX_RE = /--|\/\*/;
const UNSAFE_READONLY_WRITE_OR_CONTROL_RE =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|EXPLAIN|MATCH|RETURNING)\b/i;
const UNSAFE_READONLY_LOCAL_OR_EXT_RE =
  /\bpragma(?:_[a-z0-9_]+)?\b|\b(?:total_changes|changes|last_insert_rowid)\s*\(|(?:"temp"|`temp`|\[temp\]|\btemp)\s*\.|\bsqlite_temp_|\b(?:history_session_writes|auto_review_projection_batch|cindy_pending_message_publications|db_slimming_targets|db_slimming_bot_boundaries|cjk_seg|tool_result_diagnostics|cindy_authority_projection\w*|messages_fts|hook_group_messages_fts|chat_messages_vec\w*|vec_\w+|\w+_vec)\b/i;
const JOURNAL_MODE_MUTATION_RE = /\bpragma\s+(?:[a-z0-9_]+\s*\.\s*)?journal_mode\s*(?:=|\()/i;
const READER_FATAL_FALLBACK_CODES = new Set([
  'INIT_FAILED',
  'READONLY_NON_WAL',
  'READONLY_OP_FORBIDDEN',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CANTOPEN',
  'SQLITE_PROTOCOL',
  'SQLITE_IOERR',
  'SQLITE_READONLY',
]);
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

export function isSafeReadOnlySql(op: string, args: unknown): boolean {
  if (!READONLY_SQL_OPS.has(op) || !args || typeof args !== 'object') return false;
  const sql = (args as { sql?: unknown }).sql;
  if (typeof sql !== 'string' || sql.length === 0 || sql.length > MAX_SQL_INSPECT_CHARS) return false;
  if (!SAFE_READONLY_LEADING_SELECT_RE.test(sql)) return false;
  if (UNSAFE_READONLY_SYNTAX_RE.test(sql)) return false;
  const trimmed = sql.trim();
  const body = trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed;
  if (body.includes(';')) return false;
  if (UNSAFE_READONLY_WRITE_OR_CONTROL_RE.test(body)) return false;
  if (UNSAFE_READONLY_LOCAL_OR_EXT_RE.test(body)) return false;
  return true;
}

function getBulkTxRowCount(op: string, args: unknown): number | null {
  if (op !== 'tx' || !args || typeof args !== 'object') return null;
  const { name, args: txArgs } = args as { name?: unknown; args?: unknown };
  if (typeof name !== 'string' || !BULK_TX_NAMES.has(name)) return null;
  if (!txArgs || typeof txArgs !== 'object') return name === 'sessionImport.execute' ? null : 0;
  const payload = txArgs as Record<string, unknown>;
  if (name === 'fork.session') {
    return Array.isArray(payload.newMessageIds) ? payload.newMessageIds.length : 0;
  }
  if (name === 'session.treeRehydrate') {
    return Array.isArray(payload.messages) ? payload.messages.length : 0;
  }
  if (name === 'sessionImport.execute') {
    if (payload.action !== 'messages') return null;
    return Array.isArray(payload.rows) ? payload.rows.length : 0;
  }
  let total = Array.isArray(payload.messages) ? payload.messages.length : 0;
  if (payload.orca && typeof payload.orca === 'object') {
    const workers = (payload.orca as { workers?: unknown }).workers;
    if (Array.isArray(workers)) {
      for (const rawWorker of workers) {
        if (rawWorker && typeof rawWorker === 'object') {
          const workerMessages = (rawWorker as { messages?: unknown }).messages;
          if (Array.isArray(workerMessages)) total += workerMessages.length;
        }
      }
    }
  }
  return total;
}

function sqlMutatesJournalMode(op: string, args: unknown): boolean {
  if (!SQL_OPS.has(op) || !args || typeof args !== 'object') return false;
  const sql = (args as { sql?: unknown }).sql;
  return typeof sql === 'string' && JOURNAL_MODE_MUTATION_RE.test(sql);
}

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
  readerColdSpawnMinRows?: number;
  readerColdSpawnMinElapsedMs?: number;
  readerIdleCloseMs?: number;
  readerCrashCooldownMs?: number;
  onCorruption?: (error: Error) => void;
}

export class WorkerThreadTransport implements DbTransport {
  private static readonly RPC_TIMEOUT_MS = 30_000;
  private static readonly MAX_TIMED_OUT_RPCS = 128;
  private static readonly DEFAULT_MAX_IN_FLIGHT_RPCS = 128;
  private static readonly DEFAULT_MAX_QUEUED_RPCS = 512;
  private static readonly DEFAULT_MAX_BACKGROUND_IN_FLIGHT_RPCS = 16;
  private static readonly DEFAULT_MAX_BACKGROUND_QUEUED_RPCS = 32;
  private static readonly DEFAULT_READER_COLD_SPAWN_MIN_ROWS = 500;
  private static readonly DEFAULT_READER_COLD_SPAWN_MIN_ELAPSED_MS = 100;
  private static readonly DEFAULT_READER_IDLE_CLOSE_MS = 30_000;
  private static readonly DEFAULT_READER_CRASH_COOLDOWN_MS = 60_000;
  private static readonly READER_CLOSE_TIMEOUT_MS = 2_000;

  private worker: Worker;
  private readerWorker: Worker | null = null;
  private static nextId = 1;
  private closed = false;
  private closing = false;
  private primaryTerminated = false;
  private closePromise: Promise<void> | null = null;
  private primaryReady = false;
  private primaryJournalMode: string | null = null;
  private readerDisabled = false;
  private readerCooldownUntilMs = 0;
  private readerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private corruptionError: Error | null = null;
  private readonly corruptionFlag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  private vecLoaded = false;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly activeBulkTxIds = new Set<number>();
  private readonly readerPending = new Map<number, ReaderPendingRpc>();
  private readonly readerTimedOut = new Map<number, ReaderTimedOutRpc>();
  private readonly readerCloseResolvers = new Map<number, () => void>();
  private readonly terminatingReaders = new Set<Promise<unknown>>();
  private readonly intentionalReaderCloses = new WeakSet<Worker>();
  private readonly failedReaders = new WeakSet<Worker>();
  private readonly postedReplans = new Map<number, string>();
  private readonly replanCounts = new Map<string, number>();
  private readonly timedOut = new Map<number, TimedOutRpc>();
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
    if (op === 'closeDb' || sqlMutatesJournalMode(op, args)) {
      this.readerDisabled = true;
      this.clearReaderIdleTimer();
      if (this.readerWorker || this.terminatingReaders.size > 0) {
        const retryOnPrimary = op !== 'closeDb';
        return (async () => {
          await this.shutdownReader(this.readerPending.size === 0, retryOnPrimary);
          if (this.closed || this.closing) {
            throw createDbTransportError(DB_TRANSPORT_NOT_SENT, 'db worker transport is closed');
          }
          return this.enqueueOrDispatch<R>(op, args, transferList, preSend, false);
        })();
      }
      return this.enqueueOrDispatch<R>(op, args, transferList, preSend, false);
    }
    return this.enqueueOrDispatch<R>(op, args, transferList, preSend, true);
  }

  private enqueueOrDispatch<R>(
    op: string,
    args: unknown,
    transferList: unknown[] | undefined,
    preSend: (() => void) | undefined,
    allowReadOffload: boolean,
  ): Promise<R> {
    const id = WorkerThreadTransport.nextId++;
    const req: RpcRequest = { id, op, args, memberFence: op === 'tx' ? memberWriter.getStore() : undefined };
    const replan = currentReplanRpcLimit();
    const background = isBackgroundDbRpc();
    const isSafeRead = isSafeReadOnlySql(op, args);
    return new Promise<R>((resolve, reject) => {
      const queued: QueuedRpc = {
        replan,
        preSend,
        enqueuedAt: performance.timeOrigin + performance.now(),
        req,
        transferList: transferList ?? [],
        resolve: resolve as (value: unknown) => void,
        reject,
        budgetStartedAtMs: Date.now(),
        background,
        isSafeRead,
      };
      if (allowReadOffload && this.canOffloadRead(queued) && this.dispatchToReader(queued)) {
        return;
      }
      this.enqueueOrDispatchPrimary(queued);
    });
  }

  private enqueueOrDispatchPrimary(queued: QueuedRpc): void {
    if (this.canDispatchImmediately(queued)) {
      this.dispatch(queued);
      return;
    }
    if (!this.canEnqueue(queued)) {
      queued.reject(
        createDbTransportError(
          DB_TRANSPORT_NOT_SENT,
          `db worker RPC queue overloaded: op="${queued.req.op}" inFlight=${this.pending.size}` +
            ` queued=${this.queued.length}` +
            ` backgroundInFlight=${this.backgroundPendingCount()}` +
            ` backgroundQueued=${this.backgroundQueuedCount()}`,
        ),
      );
      return;
    }
    this.queued.push(queued);
    this.armQueuedTimeout(queued);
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
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.readerDisabled = true;
    this.clearReaderIdleTimer();
    const canCloseGracefully =
      !this.primaryTerminated &&
      this.pending.size === 0 &&
      this.queued.length === 0 &&
      this.postedReplans.size === 0 &&
      this.readerPending.size === 0;
    this.closing = true;
    if (this.readerWorker || this.terminatingReaders.size > 0) {
      await this.shutdownReader(canCloseGracefully);
    }
    const gracefulClose = canCloseGracefully && !this.primaryTerminated
      ? this.sendInternalPrimaryCloseDb()
      : null;
    try {
      await gracefulClose;
    } catch {
    } finally {
      this.closed = true;
      this.rejectAllPending(
        createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'db worker transport closed'),
        createDbTransportError(DB_TRANSPORT_NOT_SENT, 'db worker transport closed'),
      );
      if (this.readerWorker || this.terminatingReaders.size > 0) {
        await Promise.allSettled([
          this.shutdownReader(false),
          this.awaitTerminatingReaders(),
        ]);
      }
      await this.worker.terminate();
    }
  }

  private sendInternalPrimaryCloseDb(): Promise<unknown> {
    const id = WorkerThreadTransport.nextId++;
    const req: RpcRequest = { id, op: 'closeDb' };
    return new Promise<unknown>((resolve, reject) => {
      const item: QueuedRpc = {
        enqueuedAt: performance.timeOrigin + performance.now(),
        req,
        transferList: [],
        resolve,
        reject,
        budgetStartedAtMs: Date.now(),
        background: false,
        isSafeRead: false,
      };
      this.dispatch(item);
    });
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
    const remainingBudgetMs = Math.max(1, this.rpcTimeoutMs - (Date.now() - item.budgetStartedAtMs));
    item.queueTimeout = setTimeout(onTimeout, remainingBudgetMs);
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
      this.activeBulkTxIds.delete(id);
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
      pending.reject(
        createDbTransportError(
          cancelledBeforeStart ? DB_RPC_CANCELLED : DB_TRANSPORT_OUTCOME_UNKNOWN,
          `db worker RPC timeout: op="${op}" id=${id} exceeded ${this.rpcTimeoutMs / 1000}s` +
            ` wallElapsedMs=${verdict.wallElapsedMs}`,
        ),
      );
      this.drainQueue();
    };
    const budgetElapsedMs = Date.now() - item.budgetStartedAtMs;
    const remainingBudgetMs = Math.max(1, this.rpcTimeoutMs - budgetElapsedMs);
    const timeout = setTimeout(onTimeout, remainingBudgetMs);
    const tx = item.req.args as { name?: string; args?: { caller?: unknown; manualAcp?: unknown; requireHistoryWriter?: boolean } } | undefined;
    const transaction = tx?.name;
    const guarded = item.preSend && op === 'tx' && (transaction === 'orca.setWorkerFocus' ||
      transaction === 'orca.updateWorkerIdentity' || transaction === 'orca.markMemberRole' ||
      transaction === 'bots.deleteProfile' ||
      transaction === 'orca.promoteSideChatLead' || transaction === 'fork.session' || transaction === 'session.treeRehydrate' ||
      (transaction === 'bots.createThreadLane' && tx?.args?.caller !== undefined) ||
      (transaction === 'rewind.commit' && tx?.args?.requireHistoryWriter === true) ||
      (transaction === 'context.rebuild' && tx?.args?.manualAcp !== undefined));
    const state = guarded ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    if (state) item.req.memberAdmission = state;
    const bulkTxRowCount = getBulkTxRowCount(op, item.req.args);
    this.pending.set(id, {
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
      dispatchedAt: performance.timeOrigin + performance.now(),
      resolve: item.resolve,
      reject: item.reject,
      timeout,
      sentAtMs: item.budgetStartedAtMs,
      background: item.background,
      isSafeRead: item.isSafeRead,
      bulkTxRowCount,
    });
    try {
      const transferred = item.transferList.length
        ? item.transferList.reduce<number>((total, entry) => total + (entry instanceof ArrayBuffer ? entry.byteLength : 0), 0)
        : 0;
      this.worker.postMessage(item.req, item.transferList as never);
      if (bulkTxRowCount !== null) this.activeBulkTxIds.add(id);
      this.windowTransfers += transferred;
    } catch (err) {
      clearTimeout(timeout);
      this.releaseReplan(id);
      this.pending.delete(id);
      this.activeBulkTxIds.delete(id);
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
      dbRpcInFlight: this.pending.size + this.readerPending.size,
      dbRpcQueued: this.queued.length,
      dbRpcWindowReplies: this.windowReplies,
      dbRpcWindowQueryRows: this.windowQueryRows,
      dbRpcWindowTransferredBytes: this.windowTransfers,
    };
    this.windowReplies = this.windowQueryRows = this.windowTransfers = 0;
    return counters;
  }

  private get readerColdSpawnMinRows(): number {
    return this.opts.readerColdSpawnMinRows ?? WorkerThreadTransport.DEFAULT_READER_COLD_SPAWN_MIN_ROWS;
  }

  private get readerColdSpawnMinElapsedMs(): number {
    return this.opts.readerColdSpawnMinElapsedMs ?? WorkerThreadTransport.DEFAULT_READER_COLD_SPAWN_MIN_ELAPSED_MS;
  }

  private get readerIdleCloseMs(): number {
    return this.opts.readerIdleCloseMs ?? WorkerThreadTransport.DEFAULT_READER_IDLE_CLOSE_MS;
  }

  private get readerCrashCooldownMs(): number {
    return this.opts.readerCrashCooldownMs ?? WorkerThreadTransport.DEFAULT_READER_CRASH_COOLDOWN_MS;
  }

  private readerBackgroundPendingCount(): number {
    let count = 0;
    for (const pending of this.readerPending.values()) {
      if (pending.background) count += 1;
    }
    return count;
  }

  private findSingleActiveBulkTx(): { dispatchedAt: number; rowCount: number } | null {
    if (this.activeBulkTxIds.size !== 1 || this.timedOut.size > 0) return null;
    for (const item of this.queued) {
      if (!item.isSafeRead) return null;
    }
    let active: { dispatchedAt: number; rowCount: number } | null = null;
    for (const [pendingId, pending] of this.pending) {
      if (this.activeBulkTxIds.has(pendingId) && pending.bulkTxRowCount !== null) {
        if (active !== null) return null;
        active = { dispatchedAt: pending.dispatchedAt, rowCount: pending.bulkTxRowCount };
      } else if (!pending.isSafeRead) {
        return null;
      }
    }
    return active;
  }

  private canOffloadRead(item: QueuedRpc): boolean {
    if (this.closed || this.closing || this.corruptionError) return false;
    if (this.readerDisabled || !this.primaryReady || this.primaryJournalMode !== 'wal') return false;
    if (typeof this.opts.dbPath !== 'string' || !this.opts.dbPath || this.opts.dbPath === ':memory:') return false;
    if (Date.now() < this.readerCooldownUntilMs) return false;
    if (this.terminatingReaders.size > 0 || this.readerTimedOut.size > 0) return false;
    if (!item.isSafeRead || item.preSend || item.replan || item.req.memberFence || item.transferList.length > 0) {
      return false;
    }
    if (this.readerPending.size >= this.maxInFlightRpcs) return false;
    if (item.background && this.readerBackgroundPendingCount() >= this.maxBackgroundInFlightRpcs) return false;
    const activeBulk = this.findSingleActiveBulkTx();
    if (!activeBulk) return false;
    if (!this.readerWorker) {
      const elapsed = performance.timeOrigin + performance.now() - activeBulk.dispatchedAt;
      if (activeBulk.rowCount < this.readerColdSpawnMinRows && elapsed < this.readerColdSpawnMinElapsedMs) {
        return false;
      }
    }
    return true;
  }

  private ensureReaderWorker(): Worker {
    if (this.readerWorker) return this.readerWorker;
    const worker = this.createWorker(true);
    this.readerWorker = worker;
    trackMemoryWorker('db', worker);
    worker.on('message', (msg: WorkerMessage) => this.handleReaderMessage(worker, msg));
    worker.on('error', (err) => {
      if (this.intentionalReaderCloses.has(worker)) return;
      this.handleReaderFailure(worker, toError(err));
    });
    worker.on('exit', (code) => {
      if (this.intentionalReaderCloses.has(worker)) return;
      this.handleReaderFailure(worker, new Error(`readonly db worker exited with code ${code}`));
    });
    return worker;
  }

  private dispatchToReader(item: QueuedRpc): boolean {
    let reader: Worker;
    try {
      reader = this.ensureReaderWorker();
    } catch (err) {
      this.readerCooldownUntilMs = Date.now() + this.readerCrashCooldownMs;
      this.emitClientLog('warn', {
        event: 'dbWorker.readonly.spawnFailed',
        error: describeErrorChain(err),
      });
      return false;
    }
    this.clearReaderIdleTimer();
    const { id, op } = item.req;
    const onTimeout = (): void => {
      const pending = this.readerPending.get(id);
      if (!pending) return;
      const verdict = evaluateRpcTimeout(pending.sentAtMs, Date.now(), this.rpcTimeoutMs);
      if (verdict.kind === 'rearm') {
        this.emitClientLog('warn', {
          event: 'rpc.timeout.rearmedAfterSleep',
          worker: 'readonly',
          op,
          id,
          wallElapsedMs: verdict.wallElapsedMs,
        });
        pending.sentAtMs = Date.now();
        pending.timeout = setTimeout(onTimeout, this.rpcTimeoutMs);
        return;
      }
      this.readerPending.delete(id);
      const { enqueuedAt, dispatchedAt } = pending;
      const target = resolveDispatchTarget(pending);
      const timedOutAt = performance.timeOrigin + performance.now();
      const headOfLine = this.findHeadOfLineIn(this.readerPending, this.readerTimedOut, id, dispatchedAt, timedOutAt);
      const dispatch: ReaderTimedOutRpc = {
        op,
        ...(target ? { target } : {}),
        enqueuedAt,
        dispatchedAt,
        timedOutAt,
        worker: pending.worker,
      };
      if (this.readerTimedOut.size >= WorkerThreadTransport.MAX_TIMED_OUT_RPCS) {
        const oldest = this.readerTimedOut.keys().next().value;
        if (oldest !== undefined) this.readerTimedOut.delete(oldest);
      }
      this.readerTimedOut.set(id, dispatch);
      this.emitRpcDiagnostic('rpc.timeout', id, dispatch, timedOutAt, {
        worker: 'readonly',
        dispatchedMs: elapsedMs(dispatchedAt, timedOutAt),
        workerTiming: 'unknown',
        ...(headOfLine ? { headOfLine } : {}),
      });
      pending.reject(
        createDbTransportError(
          DB_TRANSPORT_OUTCOME_UNKNOWN,
          `readonly db worker RPC timeout: op="${op}" id=${id} exceeded ${this.rpcTimeoutMs / 1000}s` +
            ` wallElapsedMs=${verdict.wallElapsedMs}`,
        ),
      );
      this.scheduleReaderIdleCloseIfEmpty();
    };
    const budgetElapsedMs = Date.now() - item.budgetStartedAtMs;
    const remainingBudgetMs = Math.max(1, this.rpcTimeoutMs - budgetElapsedMs);
    const timeout = setTimeout(onTimeout, remainingBudgetMs);
    this.readerPending.set(id, {
      op,
      rawTarget: captureRawTarget(op, item.req.args),
      enqueuedAt: item.enqueuedAt,
      dispatchedAt: performance.timeOrigin + performance.now(),
      resolve: item.resolve,
      reject: item.reject,
      timeout,
      sentAtMs: item.budgetStartedAtMs,
      background: item.background,
      isSafeRead: true,
      bulkTxRowCount: null,
      item,
      worker: reader,
    });
    try {
      reader.postMessage(item.req);
      return true;
    } catch (err) {
      clearTimeout(timeout);
      this.readerPending.delete(id);
      this.handleReaderFailure(reader, toError(err));
      return false;
    }
  }

  private handleReaderMessage(worker: Worker, msg: WorkerMessage): void {
    if ('memberAdmission' in msg) return;
    if ('id' in msg) {
      const closeResolver = this.readerCloseResolvers.get(msg.id);
      if (closeResolver) {
        this.readerCloseResolvers.delete(msg.id);
        closeResolver();
        return;
      }
      this.windowReplies += 1;
      const pending = this.readerPending.get(msg.id);
      if (pending?.op === 'query' && msg.ok && Array.isArray(msg.result)) {
        this.windowQueryRows += msg.result.length;
      }
      const receivedAt = performance.timeOrigin + performance.now();
      if (!pending) {
        if (!msg.ok && isSqliteCorruption(msg.error)) {
          this.recordCorruption(msg.error);
        }
        const timedOut = this.readerTimedOut.get(msg.id);
        if (timedOut) {
          this.readerTimedOut.delete(msg.id);
          this.emitRpcDiagnostic('rpc.lateReply', msg.id, timedOut, receivedAt, {
            worker: 'readonly',
            ...this.replyTiming(msg, timedOut, receivedAt),
            lateByMs: elapsedMs(timedOut.timedOutAt, receivedAt),
            ...(msg.timing ? { workerFinishedBeforeTimeout: msg.timing.finishedAt <= timedOut.timedOutAt } : {}),
          });
        }
        this.scheduleReaderIdleCloseIfEmpty();
        return;
      }
      this.readerPending.delete(msg.id);
      clearTimeout(pending.timeout);
      if (!msg.ok && isSqliteCorruption(msg.error)) {
        this.recordCorruption(msg.error);
        const err = Object.assign(new Error(msg.error.message), {
          code: msg.error.code,
          stack: msg.error.stack,
        });
        pending.reject(err);
        return;
      }
      if (!msg.ok && READER_FATAL_FALLBACK_CODES.has(msg.error.code)) {
        const err = Object.assign(new Error(msg.error.message), {
          code: msg.error.code,
          stack: msg.error.stack,
        });
        this.handleReaderFailure(worker, err, msg.error.code === 'READONLY_NON_WAL', [pending.item]);
        return;
      }
      if (!msg.ok && msg.error.code === 'SQLITE_ERROR') {
        const err = Object.assign(new Error(msg.error.message), {
          code: msg.error.code,
          stack: msg.error.stack,
        });
        this.retryReadOnPrimary(pending.item, err);
        this.scheduleReaderIdleCloseIfEmpty();
        return;
      }
      if (receivedAt - pending.enqueuedAt >= RPC_SLOW_DEBUG_MS) {
        this.emitRpcDiagnostic('rpc.slow', msg.id, pending, receivedAt, {
          worker: 'readonly',
          ...this.replyTiming(msg, pending, receivedAt),
        });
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
      this.scheduleReaderIdleCloseIfEmpty();
      return;
    }

    if (msg.event === 'corruption') {
      this.recordCorruption(msg.payload);
      return;
    }
    if (msg.event === 'vec-status') return;
    if (msg.event === 'log') {
      const payload = msg.payload?.payload;
      if (payload && typeof payload === 'object') {
        const record = payload as { event?: unknown; code?: unknown; error?: unknown };
        if (record.event === 'dbWorker.init.failed') {
          const code = typeof record.code === 'string' ? record.code : 'INIT_FAILED';
          const message = typeof record.error === 'string' ? record.error : 'readonly db worker init failed';
          if (isSqliteCorruption({ code, message })) {
            this.recordCorruption({ code, message });
          } else {
            const initErr = Object.assign(new Error(message), { code });
            this.handleReaderFailure(worker, initErr, code === 'READONLY_NON_WAL');
          }
        }
      }
    }
    const listeners = this.eventListeners.get(msg.event);
    if (!listeners) return;
    for (const cb of listeners) cb(msg.payload);
  }

  private clearReaderTimedOutForWorker(worker: Worker): void {
    for (const [id, entry] of this.readerTimedOut) {
      if (entry.worker === worker) {
        this.readerTimedOut.delete(id);
      }
    }
  }

  private handleReaderFailure(
    worker: Worker,
    error: Error,
    disablePermanently = false,
    extraRetries: QueuedRpc[] = [],
  ): void {
    if (this.failedReaders.has(worker)) {
      for (const item of extraRetries) {
        this.retryReadOnPrimary(item, error);
      }
      return;
    }
    this.failedReaders.add(worker);
    this.intentionalReaderCloses.add(worker);
    this.clearReaderTimedOutForWorker(worker);
    if (this.readerWorker === worker) {
      this.readerWorker = null;
      this.clearReaderIdleTimer();
    }
    if (disablePermanently) {
      this.readerDisabled = true;
    } else {
      this.readerCooldownUntilMs = Date.now() + this.readerCrashCooldownMs;
    }
    this.emitClientLog('warn', {
      event: 'dbWorker.readonly.failed',
      error: describeErrorChain(error),
    });
    const toRetry: QueuedRpc[] = [...extraRetries];
    for (const [id, pending] of this.readerPending) {
      if (pending.worker !== worker) continue;
      clearTimeout(pending.timeout);
      this.readerPending.delete(id);
      toRetry.push(pending.item);
    }
    this.trackReaderTermination(worker.terminate().catch(() => undefined));
    for (const item of toRetry) {
      this.retryReadOnPrimary(item, error);
    }
  }

  private retryReadOnPrimary(item: QueuedRpc, fallbackError: Error): void {
    if (this.closed || this.closing) {
      item.reject(createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'db worker transport closed'));
      return;
    }
    if (this.corruptionError) {
      item.reject(createCorruptDbUnavailableError(this.corruptionError));
      return;
    }
    if (this.rejectIfQueueExpired(item)) return;
    if (this.canDispatchImmediately(item)) {
      this.dispatch(item);
      return;
    }
    if (this.canEnqueue(item)) {
      this.queued.push(item);
      this.armQueuedTimeout(item);
      return;
    }
    item.reject(createDbTransportError(DB_TRANSPORT_NOT_SENT, fallbackError.message, fallbackError));
  }

  private clearReaderIdleTimer(): void {
    if (this.readerIdleTimer !== null) {
      clearTimeout(this.readerIdleTimer);
      this.readerIdleTimer = null;
    }
  }

  private scheduleReaderIdleCloseIfEmpty(): void {
    this.clearReaderIdleTimer();
    if (!this.readerWorker || this.readerPending.size > 0 || this.closed || this.closing) return;
    this.readerIdleTimer = setTimeout(() => {
      this.readerIdleTimer = null;
      if (this.readerPending.size === 0 && this.readerWorker) {
        const hasTimedOut = this.readerTimedOut.size > 0;
        void this.shutdownReader(!hasTimedOut);
      }
    }, this.readerIdleCloseMs);
    this.readerIdleTimer.unref?.();
  }

  private trackReaderTermination(promise: Promise<unknown>): Promise<void> {
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    );
    this.terminatingReaders.add(tracked);
    void tracked.finally(() => {
      this.terminatingReaders.delete(tracked);
    });
    return tracked;
  }

  private async awaitTerminatingReaders(): Promise<void> {
    while (this.terminatingReaders.size > 0) {
      await Promise.allSettled([...this.terminatingReaders]);
    }
  }

  private shutdownReader(graceful: boolean, retryPendingOnPrimary = false): Promise<void> {
    this.clearReaderIdleTimer();
    const worker = this.readerWorker;
    this.readerWorker = null;
    if (worker) {
      void this.shutdownSpecificReader(worker, graceful, retryPendingOnPrimary);
    }
    return this.awaitTerminatingReaders();
  }

  private shutdownSpecificReader(
    worker: Worker,
    graceful: boolean,
    retryPendingOnPrimary = false,
  ): Promise<void> {
    this.intentionalReaderCloses.add(worker);
    this.clearReaderTimedOutForWorker(worker);
    const pendingError = this.corruptionError
      ? createCorruptDbUnavailableError(this.corruptionError)
      : createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'readonly db worker closed');
    const toRetry: QueuedRpc[] = [];
    for (const [id, pending] of this.readerPending) {
      if (pending.worker !== worker) continue;
      clearTimeout(pending.timeout);
      this.readerPending.delete(id);
      if (retryPendingOnPrimary) {
        toRetry.push(pending.item);
      } else {
        pending.reject(pendingError);
      }
    }
    const closeAndTerminate = async (): Promise<void> => {
      if (graceful) {
        const closeId = WorkerThreadTransport.nextId++;
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.readerCloseResolvers.delete(closeId);
            worker.off('exit', finish);
            resolve();
          };
          const timer = setTimeout(finish, WorkerThreadTransport.READER_CLOSE_TIMEOUT_MS);
          timer.unref?.();
          worker.once('exit', finish);
          this.readerCloseResolvers.set(closeId, finish);
          try {
            worker.postMessage({ id: closeId, op: 'closeDb' } satisfies RpcRequest);
          } catch {
            finish();
          }
        });
      }
      await worker.terminate().catch(() => undefined);
    };
    const tracked = this.trackReaderTermination(closeAndTerminate());
    for (const item of toRetry) {
      this.retryReadOnPrimary(item, pendingError);
    }
    return tracked;
  }

  private spawnWorker(): Worker {
    const worker = this.createWorker();
    trackMemoryWorker('db', worker, () => this.sampleRpcPressure());
    let workerTerminated = false;
    worker.on('message', (msg: WorkerMessage) => this.handleMessage(msg));
    worker.on('error', (err) => {
      if (workerTerminated) return;
      workerTerminated = true;
      this.primaryTerminated = true;
      this.readerDisabled = true;
      this.clearReaderIdleTimer();
      void this.shutdownReader(false);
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
      this.primaryTerminated = true;
      this.readerDisabled = true;
      this.clearReaderIdleTimer();
      void this.shutdownReader(false);
      const err = new Error(`db worker exited with code ${code}`);
      this.rejectAllPending(
        createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, err.message, err),
        createDbTransportError(DB_TRANSPORT_NOT_SENT, err.message, err),
      );
      this.emitTerminated({ code, signal: null });
    });
    return worker;
  }

  private createWorker(readonly = false): Worker {
    const {
      onCorruption: _onCorruption,
      readerColdSpawnMinRows: _readerColdSpawnMinRows,
      readerColdSpawnMinElapsedMs: _readerColdSpawnMinElapsedMs,
      readerIdleCloseMs: _readerIdleCloseMs,
      readerCrashCooldownMs: _readerCrashCooldownMs,
      optimizeInitialDelayMs,
      ...options
    } = this.opts;
    const workerData = readonly
      ? { ...options, readonly: true, corruptionFlag: this.corruptionFlag }
      : { ...options, optimizeInitialDelayMs, corruptionFlag: this.corruptionFlag };
    const name = readonly ? DB_READONLY_WORKER_NAME : DB_WORKER_NAME;
    if (this.opts.workerScriptPath) {
      return new Worker(this.resolveWorkerScriptPath(), { name, workerData });
    }
    if (this.shouldUseInlineWorker()) {
      return new Worker(getInlineDbWorkerCode(), { name, eval: true, workerData });
    }
    return new Worker(this.resolveWorkerScriptPath(), { name, workerData });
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
    this.readerDisabled = true;
    this.corruptionError = Object.assign(new Error(serialized.message), {
      code: serialized.code,
      ...(serialized.stack ? { stack: serialized.stack } : {}),
    });
    void this.shutdownReader(false);
    for (const queued of this.queued.splice(0)) {
      if (queued.queueTimeout) clearTimeout(queued.queueTimeout);
      queued.reject(createCorruptDbUnavailableError(this.corruptionError));
    }
    try { this.opts.onCorruption?.(this.corruptionError); } catch { }
  }

  private handleMessage(msg: WorkerMessage): void {
    if ('memberAdmission' in msg) { this.pending.get(msg.memberAdmission)?.admitMember?.(); return; }
    if ('id' in msg) {
      this.releaseReplan(msg.id);
      this.activeBulkTxIds.delete(msg.id);
      if (!msg.ok && isSqliteCorruption(msg.error)) {
        this.recordCorruption(msg.error);
      }
      this.windowReplies++;
      const pending = this.pending.get(msg.id);
      if (pending?.op === 'query' && msg.ok && Array.isArray(msg.result)) this.windowQueryRows += msg.result.length;
      const receivedAt = performance.timeOrigin + performance.now();
      if (!pending) {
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

    if (msg.event === 'log') {
      const payload = msg.payload?.payload;
      if (payload && typeof payload === 'object') {
        const record = payload as { event?: unknown; readonly?: unknown; journalMode?: unknown };
        if (record.readonly !== true) {
          if (record.event === 'dbWorker.init.ok') {
            this.primaryReady = true;
            this.primaryJournalMode = typeof record.journalMode === 'string'
              ? record.journalMode.toLowerCase()
              : null;
            if (this.primaryJournalMode !== 'wal') {
              this.readerDisabled = true;
            }
          } else if (record.event === 'dbWorker.init.failed') {
            this.primaryReady = false;
            this.readerDisabled = true;
          }
        }
      }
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
    return this.findHeadOfLineIn(this.pending, this.timedOut, excludeId, excludeDispatchedAt, observedAt);
  }

  private findHeadOfLineIn(
    pendingMap: ReadonlyMap<number, RpcDispatch>,
    timedOutMap: ReadonlyMap<number, RpcDispatch>,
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
    for (const [candidateId, candidate] of timedOutMap) {
      consider(candidateId, candidate, true);
    }
    for (const [candidateId, candidate] of pendingMap) {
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
        inFlight: this.pending.size + this.readerPending.size,
        ...(this.readerPending.size > 0 ? { readerInFlight: this.readerPending.size } : {}),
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
    this.activeBulkTxIds.clear();
    this.timedOut.clear();
    for (const pending of this.readerPending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(pendingError);
    }
    this.readerPending.clear();
    this.readerTimedOut.clear();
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
